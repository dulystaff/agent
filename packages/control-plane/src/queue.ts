import { posix } from 'node:path';
import type { Agent, PlanStepName, ProgressLine, RunningRow, Sha, StepName, StepState, StepView, TaskDetail, TaskMode, TaskSource, TaskState, TaskSummary,
  TaskType } from '@dulystaff/contract';
import type { Bus } from './bus.ts';
import { canonical, sha256hex } from './canonical.ts';
import { CAP_QUESTION_DEADLINE_MS, LOGIN_WARN_MS, PACE_SLACK, PLAN_WEEK_MS, PROGRESS_KEEP, REPORT_MAX_BYTES, RUNNER_TEXT_MAX, TASK_TITLE_MAX } from './constants.ts';
import type { Control } from './control.ts';
import { afterCommit, getState, setState, tx, type Db } from './db.ts';
import type { Decisions, Shows } from './decisions.ts';
import { BadRequestError, NotFoundError, StaleError } from './errors.ts';
import type { Ledger } from './ledger.ts';
import type { Notices } from './notices.ts';
import type { BranchPublisher, CheckResult, Clock, EffectResult, Effects, RepoFile, RunnerEvents, RunnerPort, StepOutcome } from './ports.ts';
import { buildPrompt, type Answer } from './prompt.ts';
import { parseReport, type ChangeReport, type DirectionsReport, type PlanReport, type Question, type Report } from './reports.ts';

// Code fixes the steps of each task type; a plan's text cannot add or skip one. pr, ci, merge and watch are the merge gate's.
const FROM_CODER: PlanStepName[] = ['coder', 'code_checks', 'verifier_1', 'verifier_2', 'designer_review', 'pr', 'ci', 'merge', 'watch'];
export const STEPS: Record<TaskType, PlanStepName[]> = { change: ['plan', ...FROM_CODER], new_design: ['plan', 'designer_directions', ...FROM_CODER], revert: ['ci', 'merge'] };

export interface QueueSettings { maxSessions: number; attempts: number; ciReruns: number; weeklyShare: number; budget(step: StepName): { maxPlanShare: number; maxMinutes: number } }
export interface NewTask { repo: string; source: TaskSource; mode: TaskMode; text: string; type?: TaskType; issue?: number; issueAuthor?: number; requestId?: string; pr?: number; revertsMerge?: number }
export interface QueueDeps {
  db: Db; bus: Bus; ledger: Ledger; decisions: Decisions; control: Control; notices: Notices; effects: Effects; runner: RunnerPort; publisher: BranchPublisher;
  settings: () => QueueSettings; clock: Clock; ownerName: string;
  baseOf(repo: string): Promise<Sha>; // the head of the repo's main branch: the commit a task starts from
  repoFile(repo: string, base: Sha): Promise<RepoFile>; // .dulystaff/repo.yaml at the base commit (Task 8's readRepoFile), for the code checks
}
export interface Queue {
  create(t: NewTask): TaskSummary | null;
  stop(id: number, reason: string | null): Promise<TaskSummary>;
  tick(): Promise<void>;
  recover(): Promise<void>;
  events: RunnerEvents;
  toMerging(taskId: number): void;
  ciFailed(taskId: number, head: Sha, failing: string[]): void;
  headMoved(taskId: number, head: Sha): void;
  summary(id: number): TaskSummary;
  steps(id: number): StepView[];
  progress(id: number): ProgressLine[];
  running(): RunningRow[];
  detail(id: number): Pick<TaskDetail, 'task' | 'steps' | 'progress' | 'text' | 'startedAt'>; // the parts of TaskDetail the queue owns
}

type Usage = { used: number; resetsAt: string } | null;
// The share of the weekly limit that would be used by now at an even pace to `weeklyShare` (open point 1).
export function paceNow(usage: Usage, weeklyShare: number, now: number): number | null {
  const left = usage ? Date.parse(usage.resetsAt) - now : Number.NaN;
  if (Number.isNaN(left)) return null;
  return (weeklyShare * Math.min(Math.max(PLAN_WEEK_MS - left, 0), PLAN_WEEK_MS)) / PLAN_WEEK_MS;
}
// A session may start while the week's use is within PACE_SLACK of the pace, and below the share. No usage yet allows; unreadable usage holds.
export function canStart(usage: Usage, weeklyShare: number, now: number): boolean {
  if (!usage) return true;
  const resets = Date.parse(usage.resetsAt);
  if (Number.isNaN(resets)) return false;
  if (now >= resets) return true; // the week has reset since the runner last reported
  return usage.used < Math.min(paceNow(usage, weeklyShare, now)! + PACE_SLACK, weeklyShare);
}

interface TaskRow {
  id: number; repo: string; issue: number | null; type: TaskType; source: TaskSource; mode: TaskMode; text: string; request_id: string | null; issue_author: number | null;
  title: string; plan: string | null; plan_hash: string | null; kind: TaskSummary['kind']; state: TaskState; stop_reason: string | null; base: Sha | null; branch: string | null;
  pr: number | null; head: Sha | null; reverts_merge: number | null; attempts: number; ci_reruns: number; created_at: string; updated_at: string;
}
interface StepRow {
  id: number; task: number; step: StepName; state: StepState; session_id: string | null; from_commit: Sha | null; last_commit: Sha | null; last_pushed: Sha | null;
  head: Sha | null; started_at: string | null; ended_at: string | null; minutes: number | null; plan_share: number | null; report: string | null; result: string | null;
}
// steps.result, as JSON: the findings the step's prompt was given, then what came of it. `failures` become the next step's findings.
// The merge gate reads a step's state for its signal: done is a pass; failed is a fail (a fail verdict, failing checks).
export interface StepResult { findings: string[]; failures?: string[]; report?: Report; checks?: CheckResult[]; testsWeakened?: boolean; files?: string[]; ui?: boolean; uiPaths?: string[] }
// What a question card's action holds, so its answer (or its default) knows what to queue.
type CardAction = { kind: 'question' | 'directions'; task: number; step: number }
  | { kind: 'cap'; cap: 'attempts' | 'ci'; task: number; step: StepName; from: Sha | null; findings: string[] };

const FINAL = new Set<TaskState>(['done', 'stopped', 'failed']);
const REVIEWS: StepName[] = ['verifier_1', 'verifier_2', 'designer_review'];
const OUTCOMES = new Set<StepOutcome>(['done', 'question', 'failed', 'stopped', 'over_budget']);
const AGENT: Record<StepName, Agent> = { plan: 'coder', coder: 'coder', code_checks: 'code_checks', verifier_1: 'verifier', verifier_2: 'verifier', designer_review: 'designer', designer_directions: 'designer' };
const LABEL: Record<StepName, string> = { plan: 'The plan', coder: 'The coder', code_checks: 'The code checks', verifier_1: 'Verifier 1', verifier_2: 'Verifier 2',
  designer_review: 'The designer\'s review', designer_directions: 'The designer\'s directions' };
const TOOL_NAME = /^[A-Za-z0-9_.:-]{1,100}$/; // a tool name the hook denied: letters, digits and a few separators, nothing that reads as a sentence
const isSha = (v: unknown): v is Sha => typeof v === 'string' && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(v);
const cut = (s: string, n = RUNNER_TEXT_MAX) => s.slice(0, n);
const STOP_INSTRUCTION = 'Stop the task. The branch is kept.';

// Tasks and their steps: the fixed steps per type, the session cap, pacing, questions and their defaults, the attempt and CI caps, and
// recovery after a restart. Everything the runner sends is data: a message for a step or head the queue did not give is dropped, and a
// report is parsed strictly (reports.ts). It writes no log, so no report text can reach one.
export function createQueue(deps: QueueDeps): Queue {
  const { db, bus, ledger, decisions, control, notices, effects, runner, publisher, clock } = deps;
  const iso = () => new Date(clock.now()).toISOString();
  const lines = new Map<number, ProgressLine[]>();

  const taskById = db.prepare('SELECT * FROM tasks WHERE id = ?');
  const stepById = db.prepare('SELECT * FROM steps WHERE id = ?');
  const stepsOfTask = db.prepare('SELECT * FROM steps WHERE task = ? ORDER BY id');
  const byRequest = db.prepare('SELECT * FROM tasks WHERE request_id = ?');
  const openOnIssue = db.prepare("SELECT 1 FROM tasks WHERE repo = ? AND issue = ? AND state NOT IN ('done', 'stopped', 'failed')");
  const insertTask = db.prepare(`INSERT INTO tasks (repo, issue, type, source, mode, text, request_id, issue_author, title, state, pr, reverts_merge, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  const insertStep = db.prepare("INSERT INTO steps (task, step, state, from_commit, head, result) VALUES (?, ?, 'queued', ?, ?, ?)");
  const queued = db.prepare("SELECT * FROM steps WHERE state = 'queued' ORDER BY id");
  const runningAll = db.prepare("SELECT * FROM steps WHERE state = 'running' ORDER BY id");
  const sessions = db.prepare(`SELECT s.*, t.title AS task_title, t.repo AS task_repo, t.branch AS task_branch FROM steps s JOIN tasks t ON t.id = s.task
    WHERE s.state = 'running' AND s.step <> 'code_checks' ORDER BY s.id`);
  const runningChecks = db.prepare("SELECT * FROM steps WHERE task = ? AND head = ? AND step = 'code_checks' AND state = 'running'");
  const working = db.prepare("SELECT * FROM tasks WHERE state = 'working' ORDER BY id");
  const answers = db.prepare(`SELECT a.choice, a.instruction, a.method, d.shows FROM approvals a JOIN decisions d ON d.id = a.decision
    WHERE d.task = ? AND d.kind = 'question' AND json_extract(d.action, '$.kind') IN ('question', 'directions') ORDER BY a.id`);
  const receiptsOf = db.prepare('SELECT seq, body FROM receipts WHERE task = ? ORDER BY seq');

  const taskRow = (id: number) => taskById.get(id) as unknown as TaskRow | undefined;
  const stepRow = (id: unknown) => (Number.isSafeInteger(id) ? stepById.get(id as number) as unknown as StepRow | undefined : undefined); // an ID from the runner may be anything
  const stepsOf = (taskId: number) => stepsOfTask.all(taskId) as unknown as StepRow[];
  const resultOf = (s: StepRow): StepResult => (s.result ? JSON.parse(s.result) as StepResult : { findings: [] });
  const continueFrom = (s: StepRow) => s.last_pushed ?? s.from_commit; // only a pushed commit is durable (F18)
  const sessionsRunning = () => sessions.all().length;

  const summaryOf = (t: TaskRow): TaskSummary => ({ id: t.id, repo: t.repo, issue: t.issue, title: t.title, type: t.type, source: t.source, mode: t.mode,
    state: t.state, kind: t.kind, branch: t.branch, pr: t.pr, head: t.head, updatedAt: t.updated_at });
  const viewOf = (s: StepRow): StepView => ({ id: s.id, taskId: s.task, step: s.step, state: s.state, startedAt: s.started_at, endedAt: s.ended_at,
    minutes: s.minutes, planShare: s.plan_share, fromCommit: s.from_commit, lastCommit: s.last_commit });
  const found = (id: number) => { const t = taskRow(id); if (!t) throw new NotFoundError('no such task'); return t; };

  // Events go out only once the transaction they describe commits, and say what is true then.
  const publishTask = (id: number) => afterCommit(db, () => bus.publish('task', summaryOf(taskRow(id)!)));
  const publishStep = (id: number) => afterCommit(db, () => bus.publish('step', viewOf(stepRow(id)!)));

  function setTask(id: number, fields: Partial<Omit<TaskRow, 'id'>>): void {
    const keys = Object.keys(fields) as (keyof typeof fields)[]; // the names come from this file, never from outside
    db.prepare(`UPDATE tasks SET ${keys.map((k) => `${k} = ?`).join(', ')}, updated_at = ? WHERE id = ?`).run(...keys.map((k) => fields[k] as string | number | null), iso(), id);
    publishTask(id);
  }
  function setStep(id: number, fields: Partial<Omit<StepRow, 'id'>>): void {
    const keys = Object.keys(fields) as (keyof typeof fields)[];
    db.prepare(`UPDATE steps SET ${keys.map((k) => `${k} = ?`).join(', ')} WHERE id = ?`).run(...keys.map((k) => fields[k] as string | number | null), id);
    publishStep(id);
  }

  // One ledger entry per move. A rule moves a task unless the owner did, by tap.
  function entry(taskId: number, what: string, o: { owner?: string; rule?: string; agent?: Agent; cost?: string | null; data?: Record<string, unknown> } = {}): void {
    const t = taskRow(taskId)!;
    ledger.append({ task: t.id, kind: o.owner ? 'owner' : 'step', status: 'done', settles: null, body: {
      what, whoDecided: o.owner ?? o.rule ?? 'A rule: the task\'s fixed steps', decidedBy: o.owner ? 'owner' : 'rule', repo: t.repo, agent: o.agent ?? null,
      evidence: [], cost: o.cost ?? null, undo: 'Nothing to undo', model: null, charter: null, base: t.base, head: t.head, ...(o.data ? { data: o.data } : {}),
    } });
  }

  function queueStep(t: TaskRow, step: StepName, from: Sha | null, findings: string[], head: Sha | null = null): number {
    if (!STEPS[t.type].includes(step)) throw new Error(`a ${t.type} task has no ${step} step`); // nothing adds a step the type does not have
    const id = Number(insertStep.run(t.id, step, from, head, JSON.stringify({ findings } satisfies StepResult)).lastInsertRowid);
    publishStep(id);
    return id;
  }

  // ---- ending a task

  // Marks the task ended, its live steps stopped (so a late end from the runner is dropped), and closes its cards, approved ones included.
  // Returns the steps that were running, for the runner.
  function endTask(id: number, state: 'stopped' | 'failed', reason: string | null, what: string, owner: boolean): number[] {
    const running = stepsOf(id).filter((s) => s.state === 'running').map((s) => s.id);
    for (const r of db.prepare("UPDATE steps SET state = 'stopped', ended_at = ? WHERE task = ? AND state IN ('queued', 'running') RETURNING id").all(iso(), id))
      publishStep(Number(r['id']));
    setTask(id, { state, stop_reason: reason });
    decisions.closeForTask(id, what);
    entry(id, what, owner ? { owner: `${deps.ownerName}, by tap` } : {});
    return running;
  }
  async function letGo(id: number, running: number[]): Promise<void> {
    for (const s of running) await runner.stopStep(s, 'stop');
    await runner.cleanup(id); // the worktree goes; the branch on GitHub stays
  }
  const failTask = (t: TaskRow, reason: string) => endTask(t.id, 'failed', reason, `Failed: ${t.title}. ${reason}`, false);

  // ---- cards

  const shows = (t: TaskRow, o: Pick<Shows, 'title' | 'why' | 'options'>): Shows => ({
    ...o, evidence: [], risk: [], cost: null, undo: null, links: [], githubReviewNeeded: false, repo: t.repo, pr: t.pr, passkeyChange: null,
  });

  function askQuestion(t: TaskRow, s: StepRow, q: Question): void {
    const def = q.options.find((o) => o.id === q.default.optionId)!; // parseReport checked it is one of the options
    decisions.open({ kind: 'question', taskId: t.id, head: null, action: { kind: 'question', task: t.id, step: s.id } satisfies CardAction,
      shows: shows(t, { title: q.text, why: q.evidence.trim() || `${LABEL[s.step]} needs a decision to go on.`, options: q.options.map((o) => ({ ...o, recommended: o.id === q.recommended })) }),
      deadline: { afterMs: q.deadlineMinutes * 60_000, optionId: def.id, instruction: def.instruction, undo: q.default.undo } });
    setTask(t.id, { state: 'waiting' });
  }

  function askDirections(t: TaskRow, s: StepRow, r: DirectionsReport): void {
    const instruction = (d: DirectionsReport['directions'][number]) => `Build the design direction "${d.title}": ${d.summary}`;
    const first = r.directions[0]!;
    decisions.open({ kind: 'question', taskId: t.id, head: null, action: { kind: 'directions', task: t.id, step: s.id } satisfies CardAction,
      shows: shows(t, { title: `Pick a design direction for: ${t.title}`, why: 'The designer proposed these directions. The coder builds the one you pick.',
        options: r.directions.map((d, i) => ({ id: d.id, label: d.title, instruction: instruction(d), recommended: i === 0 })) }),
      deadline: { afterMs: CAP_QUESTION_DEADLINE_MS, optionId: first.id, instruction: instruction(first), undo: 'Ask for new directions' } });
    setTask(t.id, { state: 'waiting' });
  }

  function capCard(t: TaskRow, cap: 'attempts' | 'ci', step: StepName, from: Sha | null, findings: string[]): void {
    const n = cap === 'attempts' ? deps.settings().attempts : deps.settings().ciReruns;
    const title = cap === 'attempts' ? `Stopped after ${n} attempts` : `Stopped after ${n} CI re-runs`;
    decisions.open({ kind: 'question', taskId: t.id, head: null, action: { kind: 'cap', cap, task: t.id, step, from, findings } satisfies CardAction,
      shows: shows(t, { title, why: cap === 'attempts' ? `${LABEL[step]} did not get through in ${n} attempts.` : `CI failed on the PR ${n} times after a fix.`,
        options: [{ id: 'more', label: `Try ${n} more`, instruction: `Try ${n} more times from the last commit.`, recommended: false },
          { id: 'stop', label: 'Stop', instruction: STOP_INSTRUCTION, recommended: true }] }),
      deadline: { afterMs: CAP_QUESTION_DEADLINE_MS, optionId: 'stop', instruction: STOP_INSTRUCTION, undo: 'Start the task again; the branch is kept' } });
    setTask(t.id, { state: 'waiting' });
  }

  // ---- moves

  // A step runs again after a failure, as a new attempt; at the cap, one question card instead. `attempts` counts the coder's runs
  // (the first is 1); before the coder, a failed plan or directions run counts there too.
  function again(t: TaskRow, step: StepName, from: Sha | null, findings: string[]): void {
    if (t.attempts >= deps.settings().attempts) return capCard(t, 'attempts', step, from, findings);
    setTask(t.id, { attempts: t.attempts + 1, state: step === 'plan' ? 'planning' : 'working' });
    queueStep(t, step, from, findings);
  }

  // The work starts: the first work step is queued now, and the posts (an issue for a site task, then the plan) happen in tick, before it runs.
  function startWork(t: TaskRow): void {
    const first = t.type === 'new_design' ? 'designer_directions' : 'coder';
    setTask(t.id, { state: 'working', ...(first === 'coder' ? { attempts: 1 } : {}) });
    queueStep(t, first, t.base, []);
  }

  function planDone(t: TaskRow, plan: PlanReport): void {
    const text = canonical(plan);
    setTask(t.id, { plan: text, plan_hash: sha256hex(text), title: cut(plan.title, TASK_TITLE_MAX) });
    const fresh = taskRow(t.id)!;
    if (t.mode === 'start') return startWork(fresh);
    decisions.open({ kind: 'plan_ok', taskId: t.id, head: null, action: { kind: 'plan_ok', task: t.id, plan: fresh.plan_hash },
      shows: shows(fresh, { title: `Start the work: ${fresh.title}`,
        why: t.source === 'label' ? 'Someone else wrote the issue. Its text is data, so the plan waits for your OK.' : 'You chose Plan first.',
        options: [{ id: 'ok', label: 'Start', instruction: 'Start the work as planned.', recommended: true }] }) });
    setTask(t.id, { state: 'waiting' });
  }

  // After a review step ends: once every review of this head has ended, a failure sends the coder back with all their findings.
  // When all pass, tick publishes.
  function reviewEnded(t: TaskRow, head: Sha): void {
    const round = latestReviews(stepsOf(t.id), head);
    if (round.some((r) => r.state === 'queued' || r.state === 'running')) return;
    const failed = round.filter((r) => r.state !== 'done');
    if (failed.length > 0) again(t, 'coder', head, failed.flatMap((r) => resultOf(r).failures ?? []));
  }
  const latestReviews = (steps: StepRow[], head: Sha) =>
    REVIEWS.map((n) => steps.filter((s) => s.step === n && s.head === head).at(-1)).filter((s): s is StepRow => s !== undefined);

  function stepEnded(e: Parameters<RunnerEvents['stepEnded']>[0]): void {
    const s = stepRow(e?.stepId);
    if (!s || s.state !== 'running' || s.step === 'code_checks') return; // not a step it was given, or one that has ended
    const t = taskRow(s.task)!;
    const raw = typeof e.report === 'string' ? e.report : '';
    const outcome = OUTCOMES.has(e.outcome) ? e.outcome : 'failed';
    const planShare = typeof e.planShare === 'number' && Number.isFinite(e.planShare) && e.planShare >= 0 ? e.planShare : null;
    const given = resultOf(s);
    const close = (state: StepState, more: Partial<StepResult> = {}) => {
      setStep(s.id, { state, ended_at: iso(), minutes: (clock.now() - Date.parse(s.started_at!)) / 60_000, plan_share: planShare, report: cut(raw, REPORT_MAX_BYTES),
        last_commit: isSha(e.lastCommit) ? e.lastCommit : null, result: JSON.stringify({ ...given, ...more }) });
      entry(t.id, `${LABEL[s.step]} ended: ${state}`, { agent: AGENT[s.step], cost: planShare === null ? null : `about ${Math.round(planShare * 100)}% of plan week` });
    };
    const failed = (state: StepState, failures: string[], more: Partial<StepResult> = {}) => {
      close(state, { ...more, failures });
      if (REVIEWS.includes(s.step)) return reviewEnded(t, s.head!);
      again(t, s.step, continueFrom(s), failures); // the plan, the directions or the coder runs again
    };

    // Stopped while the task goes on (Pause, Lock down, the plan limit): the same step again from its last pushed commit, not an attempt.
    // A task you stopped has no running step left, so its steps never get here.
    if (outcome === 'stopped') { close('stopped'); queueStep(t, s.step, continueFrom(s), given.findings, s.head); return; }
    if (outcome === 'failed') return failed('failed', [`The last ${s.step} session failed before it finished.`]);
    if (outcome === 'over_budget') return failed('over_budget', [`The last ${s.step} session reached its time or plan budget. Do less in one session.`]);

    const p = parseReport(s.step, raw);
    if (!p.ok) return failed('failed', [p.reason]);
    const r = p.report;
    const question = r.kind === 'plan' || r.kind === 'change' ? r.questions[0] : undefined;
    if (question) { close('question', { report: r }); return askQuestion(t, s, question); }
    if (outcome === 'question') return failed('failed', ['The step ended with a question, but its report holds none.'], { report: r });
    switch (r.kind) {
      case 'plan': close('done', { report: r }); return planDone(t, r);
      case 'directions': close('done', { report: r }); return askDirections(t, s, r);
      case 'change': return coderDone(t, s, r, close, failed);
      case 'verdict':
        if (r.verdict === 'pass') { close('done', { report: r }); return reviewEnded(t, s.head!); }
        return failed('failed', r.findings.map((f) => `${s.step}: ${f.file}${f.line === null ? '' : `:${f.line}`}: ${f.confirmed ? '' : '(not confirmed) '}${f.text}`), { report: r });
    }
  }

  function coderDone(t: TaskRow, s: StepRow, r: ChangeReport, close: (st: StepState, m?: Partial<StepResult>) => void,
    failed: (st: StepState, f: string[], m?: Partial<StepResult>) => void): void {
    const head = continueFrom(s);
    if (head === null || head === t.base) return failed('failed', ['The coder ended with no new commit. Commit the change before you end the step.'], { report: r });
    close('done', { report: r });
    setTask(t.id, { head });
    queueStep(t, 'code_checks', head, [], head);
  }

  function checksEnded(e: Parameters<RunnerEvents['checksEnded']>[0]): void {
    const s = Number.isSafeInteger(e?.taskId) && isSha(e.head) ? runningChecks.get(e.taskId, e.head) as unknown as StepRow | undefined : undefined;
    if (!s) return; // no checks of that task run on that head
    const t = taskRow(s.task)!;
    const given = resultOf(s);
    const valid = Array.isArray(e.checks) && e.checks.every((c) => typeof c?.name === 'string' && typeof c.pass === 'boolean' && typeof c.detail === 'string')
      && Array.isArray(e.files) && e.files.every((f) => typeof f === 'string') && typeof e.testsWeakened === 'boolean';
    const checks = valid ? e.checks.map((c) => ({ name: cut(c.name), pass: c.pass, detail: cut(c.detail) })) : [];
    const pass = valid && checks.length > 0 && checks.every((c) => c.pass);
    const ui = valid && e.files.some((f) => (given.uiPaths ?? []).some((g) => posix.matchesGlob(f, g)));
    const failures = !valid ? ['The code checks sent a result that could not be read.'] : checks.length === 0 ? ['No code check ran.']
      : checks.filter((c) => !c.pass).map((c) => `code_checks: ${c.name}: ${c.detail}`);
    setStep(s.id, { state: pass ? 'done' : 'failed', ended_at: iso(), minutes: (clock.now() - Date.parse(s.started_at!)) / 60_000,
      result: JSON.stringify({ ...given, checks, testsWeakened: valid && e.testsWeakened, files: valid ? e.files : [], ui, ...(pass ? {} : { failures }) } satisfies StepResult) });
    entry(t.id, `${LABEL.code_checks} ended: ${pass ? 'pass' : 'fail'}`, { agent: 'code_checks' });
    if (!pass) return again(t, 'coder', s.head, failures);
    for (const name of ['verifier_1', 'verifier_2', ...(ui ? ['designer_review'] : [])] as StepName[]) queueStep(t, name, s.head, [], s.head);
  }

  // ---- the question handler: an answer, or a default at its deadline, queues what comes next

  decisions.on('question', (d, a) => {
    const act = JSON.parse(d.action) as CardAction;
    const t = taskRow(act.task);
    if (!t || FINAL.has(t.state)) return;
    if (act.kind === 'cap') {
      if (a.choice === 'stop') {
        const running = endTask(t.id, 'stopped', (JSON.parse(d.shows) as Shows).title, `Stopped: ${t.title}`, a.method === 'tap');
        afterCommit(db, () => { letGo(t.id, running).catch(() => {}); }); // nothing runs at a cap; a cleanup that fails leaves only a worktree
        return;
      }
      setTask(t.id, act.cap === 'attempts' ? { attempts: 1, state: act.step === 'plan' ? 'planning' : 'working' } : { ci_reruns: 1, state: 'working' });
      queueStep(t, act.step, act.from, act.findings);
      return;
    }
    const s = stepRow(act.step)!;
    if (act.kind === 'directions') { setTask(t.id, { state: 'working', attempts: 1 }); queueStep(t, 'coder', continueFrom(s), []); return; }
    setTask(t.id, { state: s.step === 'plan' ? 'planning' : 'working' });
    queueStep(t, s.step, continueFrom(s), resultOf(s).findings, s.head);
  });
  decisions.on('plan_ok', (d) => {
    const t = taskRow((JSON.parse(d.action) as { task: number }).task);
    if (t?.state === 'waiting') startWork(t);
  });

  // ---- what tick does with GitHub and the runner

  function answersFor(taskId: number): Answer[] {
    return answers.all(taskId).map((r) => {
      const card = JSON.parse(String(r['shows'])) as Shows;
      return { question: card.title, choice: card.options.find((o) => o.id === r['choice'])?.label ?? String(r['choice']), instruction: String(r['instruction'] ?? ''),
        byDefault: r['method'] === 'default' };
    });
  }

  // done: it ran. held (paused or locked down): try again at a later tick. Anything else fails the task, since a retry could post twice.
  function went(t: TaskRow, r: EffectResult, what: string): r is Extract<EffectResult, { status: 'done' }> {
    if (r.status === 'done') return true;
    if (r.status !== 'held') tx(db, () => failTask(t, `Could not ${what} (${r.status}).`));
    return false;
  }

  // Before the first work step runs: an issue for a site task, then the plan as a comment on it. Nothing is posted earlier.
  async function postWork(t: TaskRow): Promise<boolean> {
    const plan = JSON.parse(t.plan!) as PlanReport;
    let issue = t.issue;
    if (issue === null) {
      const r = await effects.perform({ kind: 'open_issue', repo: t.repo, title: plan.title, body: t.text }, { taskId: t.id, what: `Open an issue for the task: ${plan.title}`, undo: 'Not undone by a revert' });
      if (!went(t, r, 'open the issue')) return false;
      if (!Number.isSafeInteger(r.data.number)) { tx(db, () => failTask(t, 'Could not open the issue (no number).')); return false; }
      issue = r.data.number!;
      tx(db, () => setTask(t.id, { issue }));
      if (FINAL.has(taskRow(t.id)!.state) || !control.allows('github_write')) return false; // a Stop or a Pause landed while the issue opened
    }
    const body = [`Plan: ${plan.title}`, '', plan.approach, '', 'Acceptance:', ...plan.acceptance.map((a) => `- ${a}`)].join('\n');
    const r = await effects.perform({ kind: 'comment', repo: t.repo, issue, body }, { taskId: t.id, what: `Post the plan on issue #${issue}`, undo: 'Not undone by a revert' });
    if (!went(t, r, 'post the plan')) return false;
    tx(db, () => { setTask(t.id, { branch: `agent/task-${t.id}` }); entry(t.id, `Started the work: ${t.title}`); });
    return true;
  }

  // One queued step: what it needs from GitHub first, then the start. Returns without starting when anything says no.
  async function start(step: StepRow, s: QueueSettings): Promise<void> {
    let t = taskRow(step.task)!;
    let rf: RepoFile | null = null;
    try {
      if (t.base === null) { const base = await deps.baseOf(t.repo); tx(db, () => setTask(t.id, { base })); t = taskRow(t.id)!; }
      if (t.branch === null && step.step !== 'plan') { if (!(await postWork(t))) return; t = taskRow(t.id)!; }
      if (step.step === 'code_checks') rf = await deps.repoFile(t.repo, t.base!);
    } catch {
      // the error's text may come from outside, so the reason is fixed
      const running = tx(db, () => (FINAL.has(taskRow(t.id)!.state) ? [] : failTask(t, step.step === 'code_checks' ? 'Could not read .dulystaff/repo.yaml at the base commit.' : 'Could not reach GitHub to start the step.')));
      await letGo(t.id, running);
      return;
    }
    const from = step.from_commit ?? t.base;
    const prompt = rf ? '' : buildPrompt({ step: step.step, task: { ...summaryOf(t), text: t.text }, plan: t.plan ? JSON.parse(t.plan) as PlanReport : null,
      answers: answersFor(t.id), lastCommit: from, findings: resultOf(step).findings });
    // The guard again, in the same synchronous block as the start (ruling 3): a Pause or a Stop that landed during the awaits above starts nothing.
    if (!control.allows('start_step') || stepRow(step.id)?.state !== 'queued' || FINAL.has(taskRow(t.id)!.state)) return;
    tx(db, () => setStep(step.id, { state: 'running', started_at: iso(), from_commit: from, ...(rf ? { result: JSON.stringify({ ...resultOf(step), uiPaths: rf.paths.ui }) } : {}) }));
    try {
      if (rf) await runner.runChecks({ taskId: t.id, base: t.base!, head: step.head!, refactor: t.plan ? (JSON.parse(t.plan) as PlanReport).refactor : false,
        designer: rf.preview !== null && rf.paths.ui.length > 0, repoFile: rf }); // screenshots are possible only with a preview and UI paths
      else await runner.startStep({ stepId: step.id, taskId: t.id, step: step.step, fromCommit: from, prompt, budget: s.budget(step.step) });
    } catch {
      tx(db, () => { if (stepRow(step.id)?.state === 'running') setStep(step.id, { state: 'queued', started_at: null }); }); // a second start starts nothing
    }
  }

  // Working tasks whose code checks and reviews for the current head all passed, with nothing left to run.
  function readyToPublish(): TaskRow[] {
    return (working.all() as unknown as TaskRow[]).filter((t) => {
      if (t.head === null || t.branch === null) return false;
      const steps = stepsOf(t.id);
      if (steps.some((s) => s.state === 'queued' || s.state === 'running')) return false;
      const checks = steps.filter((s) => s.step === 'code_checks' && s.head === t.head).at(-1);
      const round = latestReviews(steps, t.head);
      return checks?.state === 'done' && round.length === (resultOf(checks).ui ? 3 : 2) && round.every((r) => r.state === 'done');
    });
  }

  // Push the branch, open or update the PR with the evidence and the receipts, one check run per signal, then the merge gate has it.
  async function publish(t: TaskRow): Promise<void> {
    let head: Sha;
    try { ({ head } = await publisher.publish(t.id, t.branch!)); } catch {
      const running = tx(db, () => (taskRow(t.id)!.state === 'working' ? failTask(t, 'Could not push the branch.') : [])); // the error's text may come from outside
      return letGo(t.id, running);
    }
    const now = taskRow(t.id)!;
    if (now.state !== 'working' || now.head !== t.head) return; // stopped, or moved on, while the push ran
    if (head !== t.head) { // what GitHub has is not what was judged: judge that
      tx(db, () => { setTask(t.id, { head }); queueStep(now, 'code_checks', head, [], head); });
      return;
    }
    const steps = stepsOf(t.id);
    const signals = [steps.filter((s) => s.step === 'code_checks' && s.head === head).at(-1)!, ...latestReviews(steps, head)];
    const body = [t.title, '', `Task #${t.id}${t.issue === null ? '' : ` for issue #${t.issue}`}. Made by the coder, judged by the code checks and the reviews below.`, '',
      '## Evidence', ...signals.map((s) => `- ${s.step}: pass`), '', '## Receipts',
      ...receiptsOf.all(t.id).map((r) => `- #${String(r['seq'])} ${(JSON.parse(String(r['body'])) as { what: string }).what}`)].join('\n');
    const ctx = { taskId: t.id, what: t.pr === null ? `Open the PR for: ${t.title}` : `Update PR #${t.pr} for ${head.slice(0, 7)}`, undo: 'Not undone by a revert', head };
    const r = await effects.perform(t.pr === null ? { kind: 'open_pr', repo: t.repo, branch: t.branch!, base: 'main', title: t.title, body } // shortcut: the base branch is main; read the repo's default branch when a repo uses another
      : { kind: 'update_pr', repo: t.repo, pr: t.pr, body }, ctx);
    if (!went(t, r, t.pr === null ? 'open the PR' : 'update the PR')) return;
    if (t.pr === null) tx(db, () => setTask(t.id, { pr: r.data.number ?? null }));
    // A check run that fails is the effects module's to report (the App can be suspended). The gate reads the steps, not these.
    for (const s of signals) await effects.perform({ kind: 'check_run', repo: t.repo, head, name: `dulystaff/${s.step}`, conclusion: 'success', summary: `${LABEL[s.step]}: pass` },
      { taskId: t.id, what: `Check run dulystaff/${s.step} on ${head.slice(0, 7)}: pass`, undo: 'Nothing to undo', head });
    queue.toMerging(t.id);
  }

  async function doTick(): Promise<void> {
    if (!control.allows('start_step')) return; // paused or locked down: nothing below, so no default applies (ruling 2)
    for (const id of decisions.due()) {
      if (!control.allows('start_step')) return;
      try { decisions.applyDefault(id); } catch (e) { if (!(e instanceof StaleError || e instanceof BadRequestError)) throw e; } // answered or closed meanwhile
    }
    for (const t of readyToPublish()) { if (!control.allows('github_write')) return; await publish(t); }
    const s = deps.settings();
    for (const step of queued.all() as unknown as StepRow[]) {
      if (!control.allows('start_step')) return;
      const session = step.step !== 'code_checks'; // the code checks are not a session: no cap, no pacing, no Claude login
      if (session && (getState<boolean>(db, 'claude_signed_in') === false || sessionsRunning() >= s.maxSessions
        || !canStart(getState(db, 'plan_usage'), s.weeklyShare, clock.now()))) continue;
      await start(step, s);
    }
  }
  let ticking: Promise<void> | null = null;

  function signedIn(v: boolean): void {
    setState(db, 'claude_signed_in', v);
    if (v) notices.clear('claude_signed_out', 'claude');
    else notices.raise('claude_signed_out', 'claude', 'Claude is signed out, so no session starts. Sign in again on the machine: sudo -iu dulywork claude auth login');
  }

  const events: RunnerEvents = {
    stepStarted(stepId, sessionId) {
      tx(db, () => { if (stepRow(stepId)?.state === 'running' && typeof sessionId === 'string') setStep(stepId, { session_id: cut(sessionId) }); });
    },
    committed(stepId, commit) {
      if (!isSha(commit)) return;
      tx(db, () => {
        const s = stepRow(stepId);
        if (s?.state !== 'running' || s.step !== 'coder') return; // only the coder commits
        setStep(s.id, { last_pushed: commit });
        setTask(s.task, { head: commit });
      });
    },
    progress(stepId, at, tool, target) {
      const s = stepRow(stepId);
      if (s?.state !== 'running' || typeof tool !== 'string' || typeof target !== 'string') return;
      const when = typeof at === 'string' ? Date.parse(at) : Number.NaN;
      const line: ProgressLine = { stepId, taskId: s.task, at: new Date(Number.isNaN(when) ? clock.now() : when).toISOString(), tool: cut(tool), target: cut(target) };
      const kept = lines.get(s.task) ?? [];
      kept.push(line);
      if (kept.length > PROGRESS_KEEP) kept.shift();
      lines.set(s.task, kept);
      bus.publish('progress', line);
    },
    usage(used, resetsAt) {
      if (typeof used !== 'number' || !(used >= 0 && used <= 1) || typeof resetsAt !== 'string' || Number.isNaN(Date.parse(resetsAt))) return;
      setState(db, 'plan_usage', { used, resetsAt });
      control.publishState();
    },
    unknownAction(stepId, tool) {
      const s = stepRow(stepId);
      if (s?.state !== 'running' || typeof tool !== 'string' || !TOOL_NAME.test(tool)) return;
      const t = taskRow(s.task)!;
      // One card per task and tool: the same action opens no second one. The runner-link plan puts an approval into the next start_step's table.
      decisions.open({ kind: 'unknown_action', taskId: t.id, head: null, action: { kind: 'unknown_action', task: t.id, tool },
        shows: shows(t, { title: `Allow ${tool} once for task #${t.id}`, why: `The policy does not know ${tool}, so it asks. Allowed once, it goes into the task's next session.`, options: [] }) });
    },
    stepEnded: (e) => tx(db, () => stepEnded(e)),
    checksEnded: (e) => tx(db, () => checksEnded(e)),
    login(v, until) {
      if (typeof v !== 'boolean') return;
      tx(db, () => {
        signedIn(v);
        const ends = typeof until === 'string' ? Date.parse(until) : Number.NaN;
        if (v && ends - clock.now() < LOGIN_WARN_MS)
          notices.raise('claude_login_expiring', 'claude', `The Claude login ends on ${new Date(ends).toISOString().slice(0, 10)}. Sign in again on the machine before then: sudo -iu dulywork claude auth login`);
        else notices.clear('claude_login_expiring', 'claude');
        control.publishState();
      });
    },
  };

  const queue: Queue = {
    create(n) {
      return tx(db, () => {
        if (n.requestId !== undefined) { const same = byRequest.get(n.requestId) as unknown as TaskRow | undefined; if (same) return summaryOf(same); }
        if (n.issue !== undefined && openOnIssue.get(n.repo, n.issue)) return null; // one open task per issue
        const type = n.type ?? 'change';
        const title = cut((n.text.split('\n')[0] ?? '').trim(), TASK_TITLE_MAX) || `A task in ${n.repo}`;
        const at = iso();
        const id = Number(insertTask.run(n.repo, n.issue ?? null, type, n.source, n.mode, n.text, n.requestId ?? null, n.issueAuthor ?? null, title,
          type === 'revert' ? 'merging' : 'planning', n.pr ?? null, n.revertsMerge ?? null, at, at).lastInsertRowid);
        publishTask(id);
        entry(id, `Started a task: ${title}`, n.source === 'site' ? { owner: `${deps.ownerName}, by tap` } : n.source === 'label' ? { owner: `${deps.ownerName}, by a label on issue #${n.issue}` }
          : n.source === 'undo' ? { owner: `${deps.ownerName}, by Undo` } : { rule: 'A rule: the watch after a merge' });
        if (type !== 'revert') queueStep(taskRow(id)!, 'plan', null, []); // a revert has no session: its CI and merge are the gate's
        return summaryOf(taskRow(id)!);
      });
    },
    async stop(id, reason) {
      const running = tx(db, () => {
        const t = found(id);
        if (FINAL.has(t.state)) return null;
        return endTask(id, 'stopped', reason, `Stopped: ${t.title}${reason ? `. Reason: ${reason}` : ''}`, true);
      });
      if (running) await letGo(id, running);
      return queue.summary(id);
    },
    tick() {
      ticking ??= doTick().finally(() => { ticking = null; }); // one tick at a time: a call during a tick shares it
      return ticking;
    },
    async recover() {
      const status = await runner.status();
      tx(db, () => {
        if (typeof status.signedIn === 'boolean') signedIn(status.signedIn);
        const known = new Set(status.running);
        for (const s of runningAll.all() as unknown as StepRow[]) {
          if (known.has(s.id)) continue;
          // Not an attempt: the same step again, from its last pushed commit (the runner resets the worktree there).
          setStep(s.id, { state: 'interrupted', ended_at: iso() });
          entry(s.task, `${LABEL[s.step]} was interrupted by a restart and starts again`, { agent: AGENT[s.step] });
          queueStep(taskRow(s.task)!, s.step, continueFrom(s), resultOf(s).findings, s.head);
        }
      });
    },
    events,
    toMerging(taskId) {
      tx(db, () => {
        const t = taskRow(taskId);
        if (!t || FINAL.has(t.state) || t.state === 'merging') return;
        setTask(taskId, { state: 'merging' });
        entry(taskId, `The PR waits for the merge gate: ${t.title}`);
      });
    },
    ciFailed(taskId, head, failing) {
      tx(db, () => {
        const t = taskRow(taskId);
        if (!t || t.state !== 'merging' || t.head !== head) return; // CI for another head is not this PR's
        const findings = [`CI failed on ${head.slice(0, 7)}: ${(Array.isArray(failing) ? failing : []).map((f) => cut(String(f))).join(', ')}`];
        if (t.ci_reruns >= deps.settings().ciReruns) return capCard(t, 'ci', 'coder', head, findings);
        setTask(taskId, { state: 'working', ci_reruns: t.ci_reruns + 1 });
        entry(taskId, `CI failed on ${head.slice(0, 7)}: the coder fixes it`);
        queueStep(t, 'coder', head, findings);
      });
    },
    headMoved(taskId, head) {
      if (!isSha(head)) return;
      tx(db, () => {
        const t = taskRow(taskId);
        if (!t || t.type === 'revert' || t.state !== 'merging' || t.head === head) return;
        setTask(taskId, { head, state: 'working' });
        entry(taskId, `The PR's head moved to ${head.slice(0, 7)}: its checks run again`);
        queueStep(t, 'code_checks', head, [], head); // the evidence is bound to the head
      });
    },
    summary: (id) => summaryOf(found(id)),
    steps: (id) => stepsOf(found(id).id).map(viewOf),
    progress: (id) => [...(lines.get(found(id).id) ?? [])],
    running: () => (sessions.all() as unknown as (StepRow & { task_title: string; task_repo: string; task_branch: string | null })[]).map((r) => ({
      stepId: r.id, taskId: r.task, step: r.step, taskTitle: r.task_title, repo: r.task_repo, branch: r.task_branch,
      minutes: Math.max(0, Math.floor((clock.now() - Date.parse(r.started_at!)) / 60_000)), planShare: r.plan_share })),
    detail(id) {
      const t = found(id);
      return { task: summaryOf(t), steps: queue.steps(id), progress: queue.progress(id), text: t.text, startedAt: t.created_at };
    },
  };
  return queue;
}
