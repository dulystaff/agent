import type { Agent, AgentState, ChangeKind, ProgressLine, RefusalLayer, RunningRow, Sha, StepName, StepState, StepView, TaskDetail, TaskMode, TaskSource, TaskState,
  TaskSummary, TaskType } from '@dulystaff/contract';
import { cut as cutTo, redactAndCut } from '@dulystaff/contract';
import { REFUSAL_TARGET_MAX, REFUSALS_PER_STEP, noProgressKey, signIn, type Inbound, type Window } from '@dulystaff/contract/runner';
import type { Bus } from './bus.ts';
import { canonical, sha256hex } from './canonical.ts';
import { runModel, type AgentHeader } from './charter.ts';
import { BASE_BRANCH, CAP_QUESTION_DEADLINE_MS, CHECK_RUNS, LOGIN_WARN_MS, PR_BODY_MAX_CHARS, PUSH_RERUNS, PACE_SLACK, PLAN_WEEK_MS, PROGRESS_KEEP, REPORT_MAX_BYTES, RUNNER_TEXT_MAX, SESSION_MAX_TURNS, STEPS,
  TASK_TITLE_MAX, TOOL_NAME_MAX, UI_CHECK_FILES_MAX } from './constants.ts';
import type { Control } from './control.ts';
import { afterCommit, getState, setState, tx, type Db } from './db.ts';
import type { Decisions, Shows } from './decisions.ts';
import { neutralize, performApproved } from './effects.ts';
import { BadRequestError, NotFoundError, StaleError } from './errors.ts';
import type { Ledger } from './ledger.ts';
import type { Log } from './log.ts';
import type { Notices } from './notices.ts';
import { policyTable } from './policy.ts';
import type { BranchPublisher, CheckResult, Clock, Effect, EffectContext, EffectResult, Effects, PlanUsage, RepoFile, RunnerEvents, RunnerPort, StartStep, StepOutcome } from './ports.ts';
import { buildPrompt, quote, type Answer } from './prompt.ts';
import { DiffError, matches, pathOk, pathTooLong } from './repo-file.ts';
import { counted, criterionLine, cutBytes, parseReport, REPORT_KIND, TAG_LABEL, withMarks, type ChangeReport, type DirectionsReport, type Handoff, type PlanReport, type Question, type Report } from './reports.ts';

export interface QueueSettings { maxSessions: number; attempts: number; ciReruns: number; weeklyShare: number; budget(step: StepName): { maxPlanShare: number; maxMinutes: number };
  brief(step: StepName): string; // the brief of the step's agent in the Charter: the text under its header
  agent(name: Agent): AgentHeader | null; // the agent's header in the Charter: its model, planning model, runs and tools; null when the Charter has no such agent
  restartSessions: boolean } // the Charter's runner.restart_sessions
export interface NewTask { repo: string; source: TaskSource; mode: TaskMode; text: string; type?: TaskType; issue?: number; issueAuthor?: number; requestId?: string; pr?: number; revertsMerge?: number;
  head?: Sha } // a revert's head: the one GitHub made it with, from the revert's receipt. The gate merges a revert only at that head.
export interface QueueDeps {
  db: Db; bus: Bus; ledger: Ledger; decisions: Decisions; control: Control; notices: Notices; effects: Effects; runner: RunnerPort; publisher: BranchPublisher;
  settings: () => QueueSettings; clock: Clock; agentName: string; ownerName: string;
  charterCommit(): Sha | null; // the trusted Charter's commit, which each entry the queue writes records; null before one is trusted
  baseOf(repo: string): Promise<Sha>; // the head of the repo's main branch: the commit a task starts from
  repoFile(repo: string, base: Sha): Promise<RepoFile>; // .dulystaff/repo.yaml at the base commit (Task 8's readRepoFile), for the code checks
  // The bundle a step starts from (Task 8's Bundles.inbound). A failure here or in changeOf is temporary: the step stays queued and the next tick tries again.
  inbound(taskId: number, repo: string, base: Sha, branch: string): Promise<Inbound>;
  // The kind of the change from base to head, and its changed test files that exist at the head, for the code checks.
  changeOf(repo: string, base: Sha, head: Sha, rf: RepoFile, refactor: boolean): Promise<{ kind: ChangeKind; tests: string[] }>;
  log?: Log; // a step it could not prepare is logged here, with the error of GitHub or git, never a report
}
export interface Queue {
  create(t: NewTask): TaskSummary | null;
  stop(id: number, reason: string | null): Promise<TaskSummary>;
  tick(): Promise<void>;
  // Steps marked running that the runner no longer runs start again. status: the runner's reply on a new connection, which the runner
  // link passes; without one it asks the runner.
  recover(status?: { running: number[]; signedIn: boolean | null }): Promise<void>;
  events: RunnerEvents;
  toMerging(taskId: number): void;
  ciFailed(taskId: number, head: Sha, failing: string[]): void;
  headMoved(taskId: number, head: Sha): void;
  fail(taskId: number, reason: string): Promise<void>; // a fixed reason: the gate's, never text from outside
  merged(taskId: number, what: string): void; // the gate merged the task's PR: done, its cards close and its worktree goes after the commit
  setKind(taskId: number, kind: ChangeKind): void; // the kind of change, from the classification of the PR's diff
  summary(id: number): TaskSummary;
  steps(id: number): StepView[];
  progress(id: number): ProgressLine[];
  running(): RunningRow[];
  detail(id: number): Pick<TaskDetail, 'task' | 'steps' | 'progress' | 'text' | 'startedAt'>; // the parts of TaskDetail the queue owns
}

// baseOf found no base: the repo has no BASE_BRANCH, or GitHub no longer shows the repo. The task fails with these fixed words.
export class NoBase extends Error {
  constructor(why: 'no_branch' | 'no_repo') {
    super(why === 'no_branch' ? `This repo has no ${BASE_BRANCH} branch. Dulystaff v0.1 works on ${BASE_BRANCH} only.` : 'Could not reach the repo on GitHub.');
    this.name = new.target.name;
  }
}

// The share of the weekly limit that would be used by now at an even pace to `weeklyShare` (open point 1).
export function paceNow(usage: PlanUsage | null, weeklyShare: number, now: number): number | null {
  const left = usage ? Date.parse(usage.weekly.resetsAt) - now : Number.NaN;
  if (Number.isNaN(left)) return null;
  return (weeklyShare * Math.min(Math.max(PLAN_WEEK_MS - left, 0), PLAN_WEEK_MS)) / PLAN_WEEK_MS;
}
// A session may start while the week's use is within PACE_SLACK of the pace, and below the share, and the five-hour window is not full until
// its reset. No usage yet allows; unreadable usage holds.
export function canStart(usage: PlanUsage | null, weeklyShare: number, now: number): boolean {
  if (!usage) return true;
  const five = usage.fiveHour;
  if (five && five.used >= 1 && !(now >= Date.parse(five.resetsAt))) return false; // the limit is reached: new sessions wait for its reset
  const resets = Date.parse(usage.weekly.resetsAt);
  if (Number.isNaN(resets)) return false;
  if (now >= resets) return true; // the week has reset since the runner last reported
  return usage.weekly.used < Math.min(paceNow(usage, weeklyShare, now)! + PACE_SLACK, weeklyShare);
}
// A window from the runner, copied; null when it is not a share of 0 to 1 and a time.
function windowOf(w: unknown): Window | null {
  const { used, resetsAt } = (w ?? {}) as Partial<Window>;
  return typeof used === 'number' && used >= 0 && used <= 1 && typeof resetsAt === 'string' && !Number.isNaN(Date.parse(resetsAt)) ? { used, resetsAt } : null;
}

interface TaskRow {
  id: number; repo: string; issue: number | null; type: TaskType; source: TaskSource; mode: TaskMode; text: string; request_id: string | null; issue_author: number | null;
  title: string; plan: string | null; plan_hash: string | null; kind: TaskSummary['kind']; state: TaskState; stop_reason: string | null; base: Sha | null; branch: string | null;
  pr: number | null; head: Sha | null; reverts_merge: number | null; attempts: number; ci_reruns: number; created_at: string; updated_at: string; restarted: number;
}
interface StepRow {
  id: number; task: number; step: StepName; state: StepState; session_id: string | null; from_commit: Sha | null; last_commit: Sha | null; last_pushed: Sha | null;
  head: Sha | null; started_at: string | null; ended_at: string | null; minutes: number | null; plan_share: number | null; report: string | null; result: string | null; restarted: number;
  refusals: number;
}
// steps.result, as JSON: the findings the step's prompt was given, then what came of it. `failures` become the next step's findings.
// `tries`: the run's number among the plan's (or the directions') runs; the coder's runs are tasks.attempts. `posted`, on the code checks
// of a head: what is on GitHub for that head so far ('push', 'pr', then each signal's check run), so a publish held by a Pause posts nothing twice.
// The merge gate reads a step's state for its signal: done is a pass; failed is a fail (a fail verdict, failing checks).
// `fixHead`: on a coder run queued to fix findings on a head already judged (a verifier, code-check or CI send-back), that head. It goes with
// every run that follows, a continuation after a question, a Pause, the plan limit or a restart included. A run that ends on it is a
// failed attempt, so a judged head is never judged again; any other run needs only a head that is not the base.
// `rerun`, on a code checks run: the second run a PR with a commit from a restarted session gets once its reviews pass, on a fresh clone of the head
// (the runner clones afresh for every run). It asks for no reviews, since the head's reviews are done. It goes with every run that follows it.
// `unpushed`, on a coder run: how many runs before it, in a row and in one attempt, ended done on a commit that did not reach GitHub.
export interface StepResult { findings: string[]; failures?: string[]; report?: Report; checks?: CheckResult[]; testsWeakened?: boolean; files?: string[]; ui?: boolean;
  uiPaths?: string[]; docs?: boolean; docsPaths?: string[]; tries?: number; posted?: string[]; fixHead?: Sha; rerun?: boolean; unpushed?: number }
// What a question card's action holds, so its answer (or its default) knows what to queue.
type CapKind = 'attempts' | 'ci' | 'denials' | 'budget'; // denials: the policy hook's caps ended the step; budget: the task's plan share for the coder is spent
type CardAction = { kind: 'question' | 'directions'; task: number; step: number }
  | { kind: 'cap'; cap: CapKind; task: number; step: StepName; from: Sha | null; findings: string[]; fixHead: Sha | null };

const FINAL = new Set<TaskState>(['done', 'stopped', 'failed']);
const REVIEWS: StepName[] = ['verifier_1', 'verifier_2', 'designer_review'];
// The reviews a head's code checks call for: none for docs only, the designer too for UI files. A task with a commit from a restarted
// session always gets both verifier runs, docs only or not.
const reviewsOf = (r: Pick<StepResult, 'ui' | 'docs'>, restarted: boolean): StepName[] =>
  (r.docs === true && !restarted ? [] : ['verifier_1', 'verifier_2', ...(r.ui === true ? ['designer_review' as const] : [])]);
const OUTCOMES = new Set<StepOutcome>(['done', 'question', 'failed', 'stopped', 'over_budget', 'refused', 'denied']);
const OLD_FAILURES = new Set(['full_suite', 'docs_build']); // the only code checks that can be pre-existing: a new test fails on the base by design, install runs first
const FLAG_CHECKS = new Set(['tests_weakened', 'ran_tests']); // flags, not gates: they never fail the code checks, and what they find sets testsWeakened, so the gate asks
const RUNNER_NOTICES = new Set<string>(['wrong_login', 'locks_broken', 'no_progress', 'usage_unreadable', 'usage_missing']); // the kinds the runner may raise; it cannot touch the control plane's own
const REFUSED = 'The repo\'s settings were refused'; // when the runner gave no words
const AGENT: Record<StepName, Agent> = { plan: 'coder', coder: 'coder', code_checks: 'code_checks', verifier_1: 'verifier', verifier_2: 'verifier', designer_review: 'designer', designer_directions: 'designer' };
const LABEL: Record<StepName, string> = { plan: 'The plan', coder: 'The coder', code_checks: 'The code checks', verifier_1: 'Verifier 1', verifier_2: 'Verifier 2',
  designer_review: 'The designer\'s review', designer_directions: 'The designer\'s directions' };
const TOOL_NAME = new RegExp(`^[A-Za-z0-9_.:-]{1,${TOOL_NAME_MAX}}$`); // a tool name the hook denied: letters, digits and a few separators, nothing that reads as a sentence
// A refusal's layer: the words its receipt says it with, and who decided.
const REFUSED_BY: Record<RefusalLayer, { by: string; rule: string }> = { hook: { by: 'the policy hook', rule: 'A rule: the policy hook' },
  deny_rule: { by: 'a deny rule', rule: 'A rule: a deny rule in the managed settings' }, sandbox: { by: 'the sandbox', rule: 'A rule: the sandbox' } };
const ISO_TIME = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)$/;
const isSha = (v: unknown): v is Sha => typeof v === 'string' && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(v);
const cut = (s: string, n = RUNNER_TEXT_MAX) => cutTo(s, n); // the runner's texts default to RUNNER_TEXT_MAX
const STOP_INSTRUCTION = 'Stop the task. The branch is kept.';
const DIFF_UNREADABLE = 'Could not read the whole diff from GitHub, so the code checks cannot tell what changed.';
const PLAN_TOOLS = ['Read', 'Grep', 'Glob'];
// The model, effort and tools of a session, from its agent's header. The plan and the designer's directions run on the planning model, the
// plan with read tools only; each verifier run takes its own run's model and effort (runModel keeps a Codex run on Claude until S10 passes).
export function sessionOf(step: StepName, a: AgentHeader): Pick<StartStep, 'cli' | 'model' | 'effort' | 'tools'> {
  const run = step === 'verifier_1' ? 0 : step === 'verifier_2' ? 1 : null;
  const { cli, model } = run === null ? { cli: 'claude' as const, model: step === 'plan' || step === 'designer_directions' ? a.planningModel ?? a.model : a.model } : runModel(a, run);
  return { cli, model, effort: run === null ? null : a.runs?.[run]?.effort ?? null, tools: [...(step === 'plan' ? PLAN_TOOLS : a.tools)] };
}

// Tasks and their steps: the fixed steps per type, the session cap, pacing, questions and their defaults, the attempt and CI caps, and
// recovery after a restart. Everything the runner sends is data: a message for a step or head the queue did not give is dropped, and a
// report is parsed strictly (reports.ts). It logs only a step it could not prepare, with the error of GitHub or git, so no report text can reach a log.
export function createQueue(deps: QueueDeps): Queue {
  const { db, bus, ledger, decisions, control, notices, effects, runner, publisher, clock } = deps;
  const iso = () => new Date(clock.now()).toISOString();
  const lines = new Map<number, ProgressLine[]>();
  // Pauses, Lock downs and sign-outs the queue has seen (a state event, a held tick or login(false)), and the count when each running session
  // started: a stop that comes later knows whether one fell inside its run, whatever the order of the events. In memory: a restart re-queues every run.
  let pauses = 0;
  const pausesAtStart = new Map<number, number>();

  const taskById = db.prepare('SELECT * FROM tasks WHERE id = ?');
  const stepById = db.prepare('SELECT * FROM steps WHERE id = ?');
  const countRefusal = db.prepare('UPDATE steps SET refusals = ? WHERE id = ?'); // no step event: the receipt is the event
  const stepsOfTask = db.prepare('SELECT * FROM steps WHERE task = ? ORDER BY id');
  const byRequest = db.prepare('SELECT * FROM tasks WHERE request_id = ?');
  const openOnIssue = db.prepare("SELECT 1 FROM tasks WHERE repo = ? AND issue = ? AND state NOT IN ('done', 'stopped', 'failed')");
  const insertTask = db.prepare(`INSERT INTO tasks (repo, issue, type, source, mode, text, request_id, issue_author, title, state, pr, reverts_merge, head, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  const insertStep = db.prepare("INSERT INTO steps (task, step, state, from_commit, head, result) VALUES (?, ?, 'queued', ?, ?, ?)");
  const queued = db.prepare("SELECT * FROM steps WHERE state = 'queued' ORDER BY id");
  const runningAll = db.prepare("SELECT * FROM steps WHERE state = 'running' ORDER BY id");
  const sessions = db.prepare(`SELECT s.*, t.title AS task_title, t.repo AS task_repo, t.branch AS task_branch FROM steps s JOIN tasks t ON t.id = s.task
    WHERE s.state = 'running' AND s.step <> 'code_checks' ORDER BY s.id`);
  const runningChecks = db.prepare("SELECT * FROM steps WHERE task = ? AND head = ? AND step = 'code_checks' AND state = 'running'");
  const coderShare = db.prepare("SELECT COALESCE(SUM(plan_share), 0) AS used FROM steps WHERE task = ? AND step = 'coder' AND id <> ?");
  // Unknown actions the owner allowed once with Face ID, whose approval no session has used yet.
  const allowedOnce = db.prepare("SELECT id, action FROM decisions WHERE task = ? AND kind = 'unknown_action' AND state = 'approved' AND json_extract(action, '$.kind') = 'unknown_action' ORDER BY id");
  const working = db.prepare("SELECT * FROM tasks WHERE state = 'working' ORDER BY id");
  const answers = db.prepare(`SELECT a.choice, a.instruction, a.method, d.shows FROM approvals a JOIN decisions d ON d.id = a.decision
    WHERE d.task = ? AND d.kind = 'question' AND json_extract(d.action, '$.kind') IN ('question', 'directions') ORDER BY a.id`);
  // The PR body's receipts: not the answers and approvals, so a Face ID approval of the PR itself does not change the body it approved, and
  // not the refusals, which stay in the ledger: the body gets one count for each step (refusalCounts), never a target.
  const receiptsOf = db.prepare("SELECT seq, body FROM receipts WHERE task = ? AND kind <> 'decision' AND json_extract(body, '$.data.refusal') IS NULL ORDER BY seq");
  const refusalCounts = db.prepare(`SELECT s.id, s.step, COUNT(*) - COUNT(json_extract(r.body, '$.data.refusal.more')) + COALESCE(SUM(json_extract(r.body, '$.data.refusal.more')), 0) AS n
    FROM receipts r JOIN steps s ON s.id = json_extract(r.body, '$.data.refusal.stepId') WHERE r.task = ? AND json_extract(r.body, '$.data.refusal') IS NOT NULL GROUP BY s.id ORDER BY s.id`);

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
  function entry(taskId: number, what: string, o: { owner?: string; rule?: string; agent?: Agent; cost?: string | null; data?: Record<string, unknown>; restarted?: boolean } = {}): void {
    const t = taskRow(taskId)!;
    ledger.append({ task: t.id, kind: o.owner ? 'owner' : 'step', status: 'done', settles: null, body: {
      what, whoDecided: o.owner ?? o.rule ?? 'A rule: the task\'s fixed steps', decidedBy: o.owner ? 'owner' : 'rule', repo: t.repo, agent: o.agent ?? null,
      evidence: [], cost: o.cost ?? null, undo: 'Nothing to undo', model: null, charter: deps.charterCommit(), base: t.base, head: t.head, ...(o.data ? { data: o.data } : {}),
      ...(o.restarted ? { restarted: true as const } : {}), // a restarted session's step; the ledger adds it to every entry once the task has a pushed commit of one
    } });
  }

  type Carry = Pick<StepResult, 'tries' | 'fixHead' | 'rerun' | 'unpushed'>; // what a step passes on to the run that follows it
  const carried = (s: StepRow): Carry => { const r = resultOf(s); return { tries: r.tries, fixHead: r.fixHead, rerun: r.rerun, unpushed: r.unpushed }; };
  function queueStep(t: TaskRow, step: StepName, from: Sha | null, findings: string[], head: Sha | null = null, o: Carry = {}): number {
    if (!STEPS[t.type].includes(step)) throw new Error(`a ${t.type} task has no ${step} step`); // nothing adds a step the type does not have
    const id = Number(insertStep.run(t.id, step, from, head, JSON.stringify({ findings, ...(o.tries ? { tries: o.tries } : {}), ...(o.fixHead ? { fixHead: o.fixHead } : {}), ...(o.rerun ? { rerun: true } : {}), ...(o.unpushed ? { unpushed: o.unpushed } : {}) } satisfies StepResult)).lastInsertRowid);
    publishStep(id);
    return id;
  }

  // ---- ending a task

  // Marks the task ended, its live steps stopped (so a late end from the runner is dropped), and closes its cards, approved ones included,
  // and its steps' no_progress notices. Returns the steps that were running, for the runner.
  function endTask(id: number, state: 'done' | 'stopped' | 'failed', reason: string | null, what: string, owner: boolean): number[] {
    const steps = stepsOf(id);
    const running = steps.filter((s) => s.state === 'running').map((s) => s.id);
    for (const s of steps) notices.clear('no_progress', noProgressKey(s.id));
    for (const r of db.prepare("UPDATE steps SET state = 'stopped', ended_at = ? WHERE task = ? AND state IN ('queued', 'running') RETURNING id").all(iso(), id)) {
      publishStep(Number(r['id'])); pausesAtStart.delete(Number(r['id']));
    }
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
  // Fails the task with a fixed reason (an error's own text may come from outside) and lets its runs go. Nothing is tried again blindly:
  // a retry could post twice. A cleanup that fails leaves only a worktree, and must not stop the tick.
  async function fail(t: TaskRow, reason: string): Promise<void> {
    const running = tx(db, () => (FINAL.has(taskRow(t.id)!.state) ? null : failTask(t, reason)));
    if (running) await letGo(t.id, running).catch(() => {});
  }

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

  // A task has at most one open question card (decisions refuses a second). While one is open the task waits on you.
  const openQuestion = (taskId: number) => decisions.forTask(taskId).some((c) => c.kind === 'question');

  function capCard(t: TaskRow, cap: CapKind, step: StepName, from: Sha | null, findings: string[], fixHead: Sha | null): void {
    // One cap card per round: a second review that reaches its cap while the first one's card is open has ended with no verdict, and waits
    // on that card, whose Try again re-runs it too. Only reviews run side by side, so no other step can find a card open here.
    if (openQuestion(t.id)) return;
    const n = cap === 'ci' ? deps.settings().ciReruns : deps.settings().attempts;
    const words = {
      attempts: { title: `Stopped after ${n} attempts`, why: `${LABEL[step]} did not get through in ${n} attempts.` },
      ci: { title: `Stopped after ${n} CI re-runs`, why: `CI failed on the PR ${n} times after a fix.` },
      denials: { title: `${LABEL[step]} was denied too many times`, why: `The policy denied what ${LABEL[step].toLowerCase()} tried to do too many times, so its session stopped.` },
      budget: { title: 'The task\'s plan share is spent', why: `${LABEL[step]} used all the plan share your Charter gives a task. Raise it in the coder's agent file, then try again.` },
    }[cap];
    const more = cap === 'budget' ? { label: 'Try again', instruction: 'Try again from the last commit, with the plan share your Charter gives now.' }
      : { label: `Try ${n} more`, instruction: `Try ${n} more times from the last commit.` };
    decisions.open({ kind: 'question', taskId: t.id, head: null, action: { kind: 'cap', cap, task: t.id, step, from, findings, fixHead } satisfies CardAction,
      shows: shows(t, { ...words,
        options: [{ id: 'more', ...more, recommended: false }, { id: 'stop', label: 'Stop', instruction: STOP_INSTRUCTION, recommended: true }] }),
      deadline: { afterMs: CAP_QUESTION_DEADLINE_MS, optionId: 'stop', instruction: STOP_INSTRUCTION, undo: 'Start the task again; the branch is kept' } });
    setTask(t.id, { state: 'waiting' });
  }

  // ---- moves

  // A step runs again after a failure, as a new attempt; at the cap, one question card instead. `attempts` counts the coder's runs only
  // (the first is 1). The plan, the directions and a review count their own runs on the step (`tries`, the failed run's number), with the
  // same cap; a review runs again on the head it judges (`from`). `fixHead`: the coder runs again to fix findings on that head (see StepResult).
  function again(t: TaskRow, step: StepName, from: Sha | null, findings: string[], o: Carry = {}): void {
    const coder = step === 'coder', tries = o.tries ?? 1, fixHead = coder ? o.fixHead : undefined;
    if ((coder ? t.attempts : tries) >= deps.settings().attempts) return capCard(t, 'attempts', step, from, findings, fixHead ?? null);
    const state: Partial<TaskRow> = openQuestion(t.id) ? {} : { state: step === 'plan' ? 'planning' : 'working' }; // a cap card open: still waiting on you
    if (coder) setTask(t.id, { attempts: t.attempts + 1, ...state }); else if (state.state) setTask(t.id, state);
    queueStep(t, step, from, findings, REVIEWS.includes(step) ? from : null, coder ? { fixHead } : { tries: tries + 1 });
  }

  // The work starts: the first work step is queued now, and the posts (an issue for a site task, then the plan) happen in tick, before it runs.
  function startWork(t: TaskRow): void {
    const first = t.type === 'new_design' ? 'designer_directions' : 'coder';
    setTask(t.id, { state: 'working', ...(first === 'coder' ? { attempts: 1 } : {}) });
    queueStep(t, first, t.base, []);
  }

  // A refactor is judged by other evidence (docs/design.md, "Evidence by kind of change"), and the plan alone says so.
  const REFACTOR_LINE = { title: 'Refactor', text: 'Yes, the refactor evidence rule applies: no test file changes, and both verifier runs confirm the behaviour is unchanged.' };
  function planDone(t: TaskRow, plan: PlanReport): void {
    const text = canonical(plan);
    setTask(t.id, { plan: text, plan_hash: sha256hex(text), title: cut(plan.title, TASK_TITLE_MAX) });
    const fresh = taskRow(t.id)!;
    if (t.mode === 'start') return startWork(fresh);
    // Its lines are what Start sends into every later prompt, whole: the title when the heading cuts it, the approach, each criterion, then
    // the answers in force, from answersFor, as the coder's prompt will quote them. An option's label alone could hide its instruction.
    const lines = [...(fresh.title === plan.title ? [] : [{ title: 'The whole title', text: plan.title }]), { title: 'The approach', text: plan.approach },
      ...plan.acceptance.map((c, i) => ({ title: `Acceptance criterion ${i + 1}`, text: criterionLine(c) })), ...(plan.refactor ? [REFACTOR_LINE] : []),
      ...answersFor(t.id).map((a) => ({ title: `${a.question} ${a.byDefault ? 'The default' : 'You chose'}: ${a.choice}`, text: a.instruction }))];
    decisions.open({ kind: 'plan_ok', taskId: t.id, head: null, action: { kind: 'plan_ok', task: t.id, plan: fresh.plan_hash },
      shows: { ...shows(fresh, { title: `Start the work: ${fresh.title}`,
        why: t.source === 'label' ? 'This issue was not written and edited only by you, so the plan waits for your OK.' : 'You chose Plan first.',
        options: [{ id: 'ok', label: 'Start', instruction: 'Start the work as planned.', recommended: true }] }), lines } });
    setTask(t.id, { state: 'waiting' });
  }

  // After a review step ends: once every review of this head has a verdict, a fail verdict sends the coder back with all the findings.
  // A review that ended with no verdict runs again (or waits on its cap card) instead, so the round waits for it. When all pass, tick publishes.
  function reviewEnded(t: TaskRow, head: Sha): void {
    const round = latestReviews(stepsOf(t.id), head);
    if (round.some((r) => r.state !== 'done' && resultOf(r).report?.kind !== 'verdict')) return; // queued, running, or ended with no verdict
    const failed = round.filter((r) => r.state !== 'done');
    if (failed.length > 0) return again(t, 'coder', head, failed.flatMap((r) => resultOf(r).failures ?? []), { fixHead: head });
    // A PR with a commit from a restarted session gets its code checks once more, on a fresh clone, now that its reviews pass.
    const checks = latestChecks(stepsOf(t.id), head);
    if (t.restarted === 1 && t.head === head && checks && resultOf(checks).rerun !== true) queueStep(t, 'code_checks', head, [], head, { rerun: true });
  }
  const latestChecks = (steps: StepRow[], head: Sha) => steps.filter((s) => s.step === 'code_checks' && s.head === head).at(-1);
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
      setStep(s.id, { state, ended_at: iso(), minutes: (clock.now() - Date.parse(s.started_at!)) / 60_000, plan_share: planShare, report: cutBytes(raw, REPORT_MAX_BYTES),
        last_commit: isSha(e.lastCommit) ? e.lastCommit : null, result: JSON.stringify({ ...given, ...more }) });
      entry(t.id, `${LABEL[s.step]} ended: ${state}`, { agent: AGENT[s.step], cost: planShare === null ? null : `about ${Math.round(planShare * 100)}% of plan week`, restarted: s.restarted === 1 });
    };
    const failed = (state: StepState, failures: string[], more: Partial<StepResult> = {}) => {
      close(state, { ...more, failures });
      if (REVIEWS.includes(s.step)) {
        if (more.report?.kind === 'verdict') return reviewEnded(t, s.head!); // a fail verdict
        return again(t, s.step, s.head, failures, { tries: given.tries }); // no verdict: the same review again on the same head, never the coder
      }
      again(t, s.step, continueFrom(s), failures, carried(s)); // the plan, the directions or the coder runs again
    };

    // Stopped by Pause or Lock down, by the plan limit, or by a sign-out: the same step again from its last pushed commit, not an attempt, and
    // it waits for Resume, the reset or the sign-in. That is so while work is held now, while pacing holds at the plan limit, or when the queue
    // saw a Pause, a Lock down or a sign-out since the step started (a stop can come after a quick Resume, or before the usage that caused
    // it). Any other stop counts as a failed run. A task you stopped has no running step left.
    if (outcome === 'stopped') {
      const pausedSince = (pausesAtStart.get(s.id) ?? -1) < pauses; // unknown after a restart: the restart was the interruption
      pausesAtStart.delete(s.id);
      if (control.allows('start_step') && !pausedSince && canStart(getState(db, 'plan_usage'), deps.settings().weeklyShare, clock.now()))
        return failed('stopped', [`The last ${s.step} session was stopped before it finished.`]);
      close('stopped'); queueStep(t, s.step, continueFrom(s), given.findings, s.head, carried(s)); return;
    }
    pausesAtStart.delete(s.id);
    if (outcome === 'refused') { // the repo's settings run a command: the task ends, and nothing starts for it again
      const why = cut(raw) || REFUSED;
      close('failed', { failures: [why] });
      const running = failTask(t, why);
      notices.raise('repo_settings', `task-${t.id}`, `Task #${t.id}: ${why}. Nothing starts for it.`);
      afterCommit(db, () => { letGo(t.id, running).catch(() => {}); }); // a cleanup that fails leaves only a worktree
      return;
    }
    if (outcome === 'denied') { // the hook's denial caps: one card, as at the attempt cap
      const failures = [`The last ${s.step} session was stopped: the policy denied it too many times.`];
      close('failed', { failures });
      return capCard(t, 'denials', s.step, REVIEWS.includes(s.step) ? s.head : continueFrom(s), failures, s.step === 'coder' ? given.fixHead ?? null : null);
    }
    if (outcome === 'failed') return failed('failed', [`The last ${s.step} session failed before it finished.`]);
    if (outcome === 'over_budget') return failed('over_budget', [`The last ${s.step} session reached its time or plan budget. Do less in one session.`]);

    const p = parseReport(s.step, raw);
    if (!p.ok) return failed('failed', [p.reason]);
    const r = p.report;
    const question = r.kind === 'plan' || r.kind === 'change' ? r.questions[0] : undefined;
    if (question) { close('question', { report: r }); return askQuestion(t, s, question); }
    // A review's report is kept only with a done outcome: a review that ends with a question has no verdict, and runs again as a review.
    if (outcome === 'question') return failed('failed', ['The step ended with a question, but its report holds none.'], REVIEWS.includes(s.step) ? {} : { report: r });
    switch (r.kind) {
      case 'plan': close('done', { report: r }); return planDone(t, r);
      case 'directions': close('done', { report: r }); return askDirections(t, s, r);
      case 'change': return coderDone(t, s, r, e.lastCommit, close, failed);
      case 'verdict': {
        const v = counted(r, checksOf(t.id, s.head!)); // a pre-existing tag the code checks do not back counts as Important
        if (v.verdict === 'pass') { close('done', { report: v }); return reviewEnded(t, s.head!); }
        return failed('failed', v.findings.map((f) => `${s.step}: ${f.file}${f.line === null ? '' : `:${f.line}`}: ${TAG_LABEL[f.tag]}: ${f.confirmed ? '' : '(not confirmed) '}${f.text}`), { report: v });
      }
    }
  }

  // The lines the latest code checks of a head ended with.
  const checksOf = (taskId: number, head: Sha): CheckResult[] => {
    const s = stepsOf(taskId).filter((x) => x.step === 'code_checks' && x.head === head).at(-1);
    return s ? resultOf(s).checks ?? [] : [];
  };
  // The handoff note of the task's newest coder step whose report parses, whatever its outcome. An interrupted session ended with no
  // report, so it leaves none, and the note before it stands.
  function lastHandoff(taskId: number): Handoff | null {
    for (const s of stepsOf(taskId).reverse()) {
      if (s.step !== 'coder' || !s.report) continue;
      const p = parseReport('coder', s.report);
      if (p.ok && p.report.kind === 'change') return p.report.handoff;
    }
    return null;
  }

  function coderDone(t: TaskRow, s: StepRow, r: ChangeReport, last: unknown, close: (st: StepState, m?: Partial<StepResult>) => void,
    failed: (st: StepState, f: string[], m?: Partial<StepResult>) => void): void {
    const head = continueFrom(s);
    // The session's last commit did not reach GitHub (its push failed, or its bundle was refused), so the head it would be judged on is an
    // older one. It runs again from its last pushed commit, as after an interruption, with no attempt used; after PUSH_RERUNS, the task fails.
    if (isSha(last) && last !== s.last_pushed) {
      const n = (resultOf(s).unpushed ?? 0) + 1;
      close(n > PUSH_RERUNS ? 'failed' : 'interrupted', { report: r });
      if (n <= PUSH_RERUNS) { queueStep(t, 'coder', head, resultOf(s).findings, s.head, { ...carried(s), unpushed: n }); return; }
      const running = failTask(t, `The coder's last commit did not reach GitHub in ${n} tries.`);
      afterCommit(db, () => { letGo(t.id, running).catch(() => {}); }); // a cleanup that fails leaves only a worktree
      return;
    }
    // A run that ends on the head it was sent to fix leaves that judged head as it was: a failed attempt. Any run needs a head that is not the base.
    if (head === null || head === t.base || head === resultOf(s).fixHead) return failed('failed', ['The coder ended with no new commit. Commit the change before you end the step.'], { report: r });
    close('done', { report: r });
    setTask(t.id, { head });
    queueStep(t, 'code_checks', head, [], head);
  }

  function checksEnded(e: Parameters<RunnerEvents['checksEnded']>[0]): void {
    const s = Number.isSafeInteger(e?.taskId) && isSha(e.head) ? runningChecks.get(e.taskId, e.head) as unknown as StepRow | undefined : undefined;
    if (!s) return; // no checks of that task run on that head
    const t = taskRow(s.task)!;
    const given = resultOf(s);
    const valid = Array.isArray(e.checks) && e.checks.every((c) => typeof c?.name === 'string' && typeof c.pass === 'boolean' && typeof c.preExisting === 'boolean' && typeof c.detail === 'string')
      && Array.isArray(e.files) && e.files.every((f) => typeof f === 'string') && typeof e.testsWeakened === 'boolean';
    // A mark of pre-existing is kept only on a line that can have it (open point 10). A line that is old or a flag does not fail the code checks.
    const checks = valid ? e.checks.map((c) => { const name = cut(c.name); return { name, pass: c.pass, preExisting: c.preExisting && OLD_FAILURES.has(name), detail: cut(c.detail) }; }) : [];
    const minutes = (clock.now() - Date.parse(s.started_at!)) / 60_000;
    // A failing setup line is the runner's fault, not the code's: the checks run again on the next tick, with no coder attempt, at most
    // CHECK_RUNS times, and one notice says so. A setup failure after that fails the task. The words are fixed: the runner's are data.
    if (checks.some((c) => c.name === 'setup' && !c.pass)) {
      const tries = given.tries ?? 1;
      const last = tries > CHECK_RUNS;
      setStep(s.id, { state: last ? 'failed' : 'interrupted', ended_at: iso(), minutes, result: JSON.stringify({ ...given, checks } satisfies StepResult) });
      if (last) {
        notices.clear('checks_setup', `task-${t.id}`);
        const running = failTask(t, `The runner could not set up the code checks in ${tries} tries.`);
        afterCommit(db, () => { letGo(t.id, running).catch(() => {}); }); // a cleanup that fails leaves only a worktree
        return;
      }
      notices.raise('checks_setup', `task-${t.id}`, `The runner could not set up the code checks of task ${t.id}, so they run again.`);
      entry(t.id, `${LABEL.code_checks} could not be set up, and start again`, { agent: 'code_checks' });
      queueStep(t, 'code_checks', s.head, [], s.head, { tries: tries + 1, rerun: given.rerun });
      return;
    }
    notices.clear('checks_setup', `task-${t.id}`);
    const fails = (c: CheckResult) => !c.pass && !c.preExisting && !FLAG_CHECKS.has(c.name);
    const pass = valid && checks.length > 0 && !checks.some(fails);
    // The repo-file matcher in wide mode, dot files included. More files than UI_CHECK_FILES_MAX, or a path too long to check, counts
    // as a UI change unchecked: the designer runs, so a doubt asks for more review, never less.
    const ui = valid && (e.files.length > UI_CHECK_FILES_MAX || e.files.some((f) => pathTooLong(f) || matches(f, given.uiPaths ?? [], true)));
    // Docs only: every changed path, checked one by one, is strictly a docs path, as classify counts it. Then no verifier runs (design:
    // "Evidence by kind of change"). The gate classifies the PR's own diff again, and stops a task whose diff is not docs only.
    const docs = valid && e.files.length > 0 && e.files.length <= UI_CHECK_FILES_MAX
      && e.files.every((f) => pathOk(f) && !pathTooLong(f) && matches(f, given.docsPaths ?? []));
    const failures = !valid ? ['The code checks sent a result that could not be read.'] : checks.length === 0 ? ['No code check ran.']
      : checks.filter(fails).map((c) => `code_checks: ${c.name}: ${c.detail}`);
    setStep(s.id, { state: pass ? 'done' : 'failed', ended_at: iso(), minutes,
      result: JSON.stringify({ ...given, checks, testsWeakened: valid && (e.testsWeakened || checks.some((c) => !c.pass && FLAG_CHECKS.has(c.name))), files: valid ? e.files : [], ui, docs, ...(pass ? {} : { failures }) } satisfies StepResult) });
    entry(t.id, `${LABEL.code_checks} ended: ${pass ? 'pass' : 'fail'}`, { agent: 'code_checks' });
    if (!pass) return again(t, 'coder', s.head, failures, { fixHead: s.head! });
    if (given.rerun !== true) for (const name of reviewsOf({ ui, docs }, t.restarted === 1)) queueStep(t, name, s.head, [], s.head); // a second run: the head's reviews are done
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
      const coder = act.step === 'coder';
      setTask(t.id, act.cap === 'ci' ? { ci_reruns: 1, state: 'working' } : coder ? { attempts: 1, state: 'working' } : { state: act.step === 'plan' ? 'planning' : 'working' });
      if (REVIEWS.includes(act.step)) { // every review of that head that ended with no verdict runs again, each with fresh tries
        for (const r of latestReviews(stepsOf(t.id), act.from!))
          if (r.state !== 'queued' && r.state !== 'running' && resultOf(r).report?.kind !== 'verdict') // a done review always holds its verdict
            queueStep(t, r.step, act.from, resultOf(r).failures ?? [], act.from, { tries: 1 });
        return;
      }
      queueStep(t, act.step, act.from, act.findings, null, coder ? { fixHead: act.fixHead ?? undefined } : { tries: 1 });
      return;
    }
    const s = stepRow(act.step)!;
    if (act.kind === 'directions') { setTask(t.id, { state: 'working', attempts: 1 }); queueStep(t, 'coder', continueFrom(s), []); return; }
    setTask(t.id, { state: s.step === 'plan' ? 'planning' : 'working' });
    queueStep(t, s.step, continueFrom(s), resultOf(s).findings, s.head, carried(s)); // a continuation: not an attempt, and a fix run stays one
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

  // One write to GitHub for a task. It goes out only while the task is live (in `state`, when given) and writes are allowed, checked right
  // before the call, so a Stop or a Pause that landed since the last look posts nothing. Done gives the result; held, or a Face ID card
  // the Charter's ask opened (it stays open, and its approval is used at a later tick), gives null, to try again at a later tick;
  // anything else, or a throw, fails the task.
  async function post(t: TaskRow, effect: Effect, ctx: EffectContext, what: string, state?: TaskState): Promise<Extract<EffectResult, { status: 'done' }> | null> {
    const now = taskRow(t.id)!;
    if (FINAL.has(now.state) || (state !== undefined && now.state !== state) || !control.allows('github_write')) return null;
    let r: EffectResult;
    try { r = await performApproved(effects, decisions, effect, ctx); } catch { await fail(t, `Could not ${what}.`); return null; }
    if (r.status === 'done') return r;
    // A check run in a repo without the App: its notice is up, and the gate reads the steps, not check runs. Counted as posted.
    if (r.status === 'failed' && r.why === 'app_not_installed') return { status: 'done', receipt: r.receipt, data: {} };
    if (r.status !== 'held' && r.status !== 'needs_approval') await fail(t, `Could not ${what} (${r.status}).`);
    return null;
  }

  // Before the first work step runs: an issue for a site task, then the plan as a comment on it. Nothing is posted earlier. The title is
  // cut to TASK_TITLE_MAX; the plan, which a model wrote, goes on GitHub only inside a quote, below the control plane's own line.
  async function postWork(t: TaskRow): Promise<boolean> {
    const plan = JSON.parse(t.plan!) as PlanReport;
    let issue = t.issue;
    if (issue === null) {
      const r = await post(t, { kind: 'open_issue', repo: t.repo, title: t.title, body: t.text }, { taskId: t.id, what: `Open an issue for the task: ${t.title}`, undo: 'Not undone by a revert' }, 'open the issue');
      if (!r) return false;
      if (!Number.isSafeInteger(r.data.number)) { await fail(t, 'Could not open the issue (no number).'); return false; }
      issue = r.data.number!;
      tx(db, () => setTask(t.id, { issue }));
    }
    const body = ['The plan for this task, as the coder wrote it:', '',
      quote([`Title: ${plan.title}`, '', 'Approach:', plan.approach, '', 'Acceptance:', ...plan.acceptance.map((a) => `- ${criterionLine(a)}`)].join('\n'))].join('\n');
    if (!(await post(t, { kind: 'comment', repo: t.repo, issue, body }, { taskId: t.id, what: `Post the plan on issue #${issue}`, undo: 'Not undone by a revert' }, 'post the plan'))) return false;
    return tx(db, () => {
      if (FINAL.has(taskRow(t.id)!.state)) return false; // stopped while the plan posted: the work never started
      setTask(t.id, { branch: `agent/task-${t.id}` }); entry(t.id, `Started the work: ${t.title}`);
      return true;
    });
  }

  // One queued step: what it needs from GitHub first, then the start. Returns without starting when anything says no.
  async function start(seen: StepRow, s: QueueSettings): Promise<void> {
    const step = stepRow(seen.id)!;
    let t = taskRow(step.task)!;
    if (step.state !== 'queued' || FINAL.has(t.state)) return; // the tick's list is older than this: a Stop came first
    let rf: RepoFile | null = null;
    try {
      if (t.base === null) { const base = await deps.baseOf(t.repo); tx(db, () => setTask(t.id, { base })); t = taskRow(t.id)!; }
      if (t.branch === null && step.step !== 'plan') { if (!(await postWork(t))) return; t = taskRow(t.id)!; }
      if (step.step === 'code_checks') rf = await deps.repoFile(t.repo, t.base!);
    } catch (e) {
      return fail(t, e instanceof NoBase ? e.message : step.step === 'code_checks' ? 'Could not read .dulystaff/repo.yaml at the base commit.' : 'Could not reach GitHub to start the step.');
    }
    const from = step.from_commit ?? t.base!;
    const header = rf ? null : s.agent(AGENT[step.step]);
    // The Charter has no such agent (it requires none): the step waits, and starts when the agent is added. One notice says why, per agent, and
    // goes when a step of that agent starts. The agent's name is one of ours, so the words are fixed.
    if (!rf && header === null) { notices.raise('agent_missing', AGENT[step.step], `No ${AGENT[step.step]} agent in your Charter, so its steps wait. Add agents/${AGENT[step.step]}.md to the Charter repo.`); return; }
    if (!rf) notices.clear('agent_missing', AGENT[step.step]);
    // The bundle the runner starts from and, for the code checks, the kind and test files of the change. GitHub or git failing here can pass:
    // the step stays queued, and the next tick tries again. A diff that cannot be read in full never will (DiffError): it fails the task,
    // once, in fixed words (GitHub's own are not copied into the task). NoBase and an unreadable repo file fail the task above.
    const refactor = t.plan ? (JSON.parse(t.plan) as PlanReport).refactor : false;
    let inbound: Inbound; let change: Awaited<ReturnType<QueueDeps['changeOf']>> | null = null;
    try {
      inbound = await deps.inbound(t.id, t.repo, t.base!, `agent/task-${t.id}`);
      if (rf) change = await deps.changeOf(t.repo, t.base!, step.head!, rf, refactor);
    } catch (e) {
      if (e instanceof DiffError) { deps.log?.warn('queue: the diff cannot be read in full, so the task fails', { step: step.id, task: t.id, error: e }); return fail(t, DIFF_UNREADABLE); }
      deps.log?.warn('queue: a step could not be prepared, so it stays queued', { step: step.id, task: t.id, error: e }); return;
    }
    const prompt = rf ? '' : buildPrompt({ agentName: deps.agentName, step: step.step, task: { ...summaryOf(t), text: t.text }, plan: t.plan ? JSON.parse(t.plan) as PlanReport : null,
      answers: answersFor(t.id), lastCommit: from, findings: resultOf(step).findings, brief: s.brief(step.step), handoff: step.step === 'coder' ? lastHandoff(t.id) : null,
      checks: REPORT_KIND[step.step] === 'verdict' && step.head ? checksOf(t.id, step.head) : [] });
    // The guard again, in the same synchronous block as the start (ruling 3): a Pause or a Stop that landed during the awaits above starts nothing.
    if (!control.allows('start_step') || stepRow(step.id)?.state !== 'queued' || FINAL.has(taskRow(t.id)!.state)) return;
    // A coder with no plan share left starts no session, since one with a share of 0 stops at once: its step ends, and one card asks.
    if (!rf && step.step === 'coder' && budgetOf(step, s).maxPlanShare <= 0) {
      tx(db, () => {
        setStep(step.id, { state: 'stopped', ended_at: iso() });
        entry(t.id, `${LABEL.coder} did not start: the task's plan share is spent`, { agent: 'coder' });
        capCard(t, 'budget', 'coder', from, resultOf(step).findings, resultOf(step).fixHead ?? null);
      });
      return;
    }
    const once = rf ? [] : (allowedOnce.all(t.id) as { id: number; action: string }[]).flatMap((r) => { const a = decisions.unusedApproval(r.id); return a ? [{ approval: a.id, tool: String((JSON.parse(r.action) as { tool: unknown }).tool) }] : []; });
    // Each allowance is used up in the transaction that marks the step running, before the start is sent: it can never be used twice, whatever
    // follows (a start that fails, a crash after the runner's ack). A start that fails costs the allowance, and the owner can approve it again. One that
    // went stale meanwhile (a Stop) is no matter.
    tx(db, () => {
      setStep(step.id, { state: 'running', started_at: iso(), from_commit: from,
        ...(rf ? { result: JSON.stringify({ ...resultOf(step), uiPaths: rf.paths.ui, docsPaths: rf.paths.docs }) } : {}) });
      for (const o of once) { try { decisions.markUsed(o.approval); } catch (e) { if (!(e instanceof StaleError)) throw e; } }
    });
    if (!rf) pausesAtStart.set(step.id, pauses);
    try {
      if (rf) await runner.runChecks({ stepId: step.id, taskId: t.id, base: t.base!, head: step.head!, kind: change!.kind, tests: change!.tests, inbound,
        repo: { install: rf.install, test: rf.test, newTests: rf.newTests, docsBuild: rf.docsBuild } });
      else {
        const spec = sessionOf(step.step, header!);
        await runner.startStep({ stepId: step.id, taskId: t.id, step: step.step, agent: AGENT[step.step], ...spec, maxTurns: SESSION_MAX_TURNS, reportKind: REPORT_KIND[step.step]!,
          inbound, fromCommit: from, prompt, budget: budgetOf(step, s), policy: policyTable(spec.tools, [...new Set(once.map((o) => o.tool))]), restartSessions: s.restartSessions });
      }
    } catch {
      tx(db, () => { if (stepRow(step.id)?.state === 'running') setStep(step.id, { state: 'queued', started_at: null }); }); // a second start starts nothing
    }
  }

  // A step's budget, as its agent file sets it. The coder's plan share is per task: a coder step gets what the task has left.
  function budgetOf(step: StepRow, s: QueueSettings): { maxPlanShare: number; maxMinutes: number } {
    const b = s.budget(step.step);
    if (step.step !== 'coder') return b;
    const used = Number(coderShare.get(step.task, step.id)!['used']);
    return { ...b, maxPlanShare: Math.max(0, Math.round((b.maxPlanShare - used) * 1e6) / 1e6) }; // rounded: 0.05 - 0.02 is 0.030000000000000002
  }

  // Working tasks whose code checks and reviews for the current head all passed, with nothing left to run.
  function readyToPublish(): TaskRow[] {
    return (working.all() as unknown as TaskRow[]).filter((t) => {
      if (t.head === null || t.branch === null) return false;
      const steps = stepsOf(t.id);
      if (steps.some((s) => s.state === 'queued' || s.state === 'running')) return false;
      const checks = steps.filter((s) => s.step === 'code_checks' && s.head === t.head).at(-1);
      const round = latestReviews(steps, t.head);
      // A restarted session's PR waits for the second code checks run, which reviewEnded queues.
      return checks?.state === 'done' && (t.restarted === 0 || resultOf(checks).rerun === true) && round.length === reviewsOf(resultOf(checks), t.restarted === 1).length
        && round.every((r) => r.state === 'done');
    });
  }

  // Push the branch, open or update the PR with the evidence and the receipts, one check run per signal, then the merge gate has it.
  // Each part done is recorded on the head's code checks (`posted`), and read back across every code checks run of that head, so a head
  // never posts twice: not after a Pause held its publish, and not when it is judged again.
  async function publish(seen: TaskRow): Promise<void> {
    const t = taskRow(seen.id)!;
    if (t.state !== 'working' || t.head !== seen.head || !control.allows('github_write')) return; // the tick's list is older than this
    const head = t.head!;
    const steps = stepsOf(t.id);
    const ofHead = steps.filter((s) => s.step === 'code_checks' && s.head === head);
    const checks = ofHead.at(-1)!;
    const signals = [checks, ...latestReviews(steps, head)];
    const posted = new Set(ofHead.flatMap((s) => resultOf(s).posted ?? []));
    const mark = (part: string) => tx(db, () => { const r = resultOf(stepRow(checks.id)!); setStep(checks.id, { result: JSON.stringify({ ...r, posted: [...(r.posted ?? []), part] } satisfies StepResult) }); });

    if (!posted.has('push')) {
      let pushed: Sha;
      try { const p = await publisher.publish(t.id, t.branch!); if (p === null) return; pushed = p.head; } catch { return fail(t, 'Could not push the branch.'); } // null: held
      const now = taskRow(t.id)!;
      if (now.state !== 'working' || now.head !== head) return; // stopped, or moved on, while the push ran
      if (pushed !== head) { // what GitHub has is not what was judged: judge that
        tx(db, () => { setTask(t.id, { head: pushed }); queueStep(now, 'code_checks', pushed, [], pushed); });
        return;
      }
      mark('push');
    }
    if (!posted.has('pr')) {
      const pr = taskRow(t.id)!.pr;
      const body = prBody(t, signals);
      const ctx = { taskId: t.id, what: pr === null ? `Open the PR for: ${t.title}` : `Update PR #${pr} for ${head.slice(0, 7)}`, undo: 'Not undone by a revert', head };
      const r = await post(t, pr === null ? { kind: 'open_pr', repo: t.repo, branch: t.branch!, base: BASE_BRANCH, title: t.title, body }
        : { kind: 'update_pr', repo: t.repo, pr, body }, ctx, pr === null ? 'open the PR' : 'update the PR', 'working');
      if (!r) return;
      if (pr === null) {
        if (!Number.isSafeInteger(r.data.number)) return fail(t, 'Could not open the PR (no number).');
        tx(db, () => setTask(t.id, { pr: r.data.number! }));
      }
      mark('pr');
    }
    // The gate reads the steps for its signals, not these check runs; they show the verdicts on GitHub.
    for (const s of signals) {
      if (posted.has(s.step)) continue;
      if (!(await post(t, { kind: 'check_run', repo: t.repo, head, name: `dulystaff/${s.step}`, conclusion: 'success', summary: `${LABEL[s.step]}: pass` },
        { taskId: t.id, what: `Check run dulystaff/${s.step} on ${head.slice(0, 7)}: pass`, undo: 'Nothing to undo', head }, 'post a check run', 'working'))) return;
      mark(s.step);
    }
    queue.toMerging(t.id);
  }

  // The PR body: the control plane's own lines, and the receipts, which hold titles a model wrote, only inside a quote. Each step's refusals
  // are one count. Over PR_BODY_MAX_CHARS, the oldest receipt lines go first, and one line says how many are in the ledger only.
  function prBody(t: TaskRow, signals: { step: StepName }[]): string {
    const refused = refusalCounts.all(t.id).map((r) => `- ${LABEL[r['step'] as StepName]} (step ${String(r['id'])}): ${String(r['n'])} calls refused, listed in the ledger`);
    let lines = receiptsOf.all(t.id).map((r) => `#${String(r['seq'])} ${(JSON.parse(String(r['body'])) as { what: string }).what}`);
    let dropped = 0;
    const build = () => [`Task #${t.id}${t.issue === null ? '' : ` for issue #${t.issue}`}. Made by the coder, judged by the code checks and the reviews below.`, '',
      '## Evidence', ...signals.map((s) => `- ${s.step}: pass`), '', '## Receipts',
      quote([...(dropped > 0 ? [`${dropped} earlier receipts are in the ledger only.`] : []), ...lines].join('\n')), ...(refused.length > 0 ? ['', '## Refusals', ...refused] : [])].join('\n');
    let body = build(), size = neutralize(body).length; // measured as effects sends it: neutralize adds zero-width spaces
    while (size > PR_BODY_MAX_CHARS && lines.length > 0) {
      const cut = Math.max(1, Math.ceil(lines.length * (size - PR_BODY_MAX_CHARS) / size)); // about the share that is over
      lines = lines.slice(cut); dropped += cut; body = build(); size = neutralize(body).length;
    }
    return body;
  }

  // Every step marked running that the runner no longer runs starts again from its last pushed commit, not as an attempt (the runner
  // resets the worktree there). After a restart that is every step; after a Pause or a Lock down, the code checks (see `blocked`).
  // While the record is broken it writes no entry: the record then gets only the pause's own receipt and what you do (design: "The hash chain").
  function requeueLost(status: { running: number[] }, only?: StepName): void {
    if (!Array.isArray(status?.running)) return; // an answer that cannot be read changes nothing
    tx(db, () => {
      const known = new Set(status.running);
      for (const s of runningAll.all() as unknown as StepRow[]) {
        if (known.has(s.id) || (only !== undefined && s.step !== only)) continue;
        setStep(s.id, { state: 'interrupted', ended_at: iso() });
        if (!control.recordBroken()) entry(s.task, `${LABEL[s.step]} was interrupted and starts again`, { agent: AGENT[s.step] });
        pausesAtStart.delete(s.id);
        queueStep(taskRow(s.task)!, s.step, continueFrom(s), resultOf(s).findings, s.head, carried(s));
      }
    });
  }

  // A Pause or a Lock down stops the sessions only: the code checks run on and send checks_ended. But checks the runner lost meanwhile, as
  // in a restart of it, send no end. So the first tick that may work again after one re-queues the checks the runner no longer runs. A
  // state event marks a Pause too, so one that begins and ends between two ticks is not missed.
  let blocked = false;
  const sawPause = () => { blocked = true; pauses++; };
  bus.subscribe((e) => { if (e.name === 'state' && (e.data as AgentState).paused) sawPause(); });

  async function doTick(): Promise<void> {
    if (!control.allows('start_step')) { sawPause(); return; } // paused or locked down: nothing below, so no default applies (ruling 2)
    if (blocked) {
      blocked = false;
      try { requeueLost(await runner.status(), 'code_checks'); } catch { blocked = true; } // the runner cannot be reached: ask again next tick
    }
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
    if (!v) pauses++; // a stop after a sign-out is not the step's fault either
    setState(db, 'claude_signed_in', v);
    if (v) notices.clear('claude_signed_out', 'claude');
    else notices.raise('claude_signed_out', 'claude', `Claude is signed out, so no session starts. Sign in again on the machine: ${signIn()}`);
  }

  const events: RunnerEvents = {
    // A step's session restarted: the step keeps the mark for good. A step that is not running, or never given, changes nothing.
    stepStarted(stepId, sessionId, restarted) {
      tx(db, () => {
        if (stepRow(stepId)?.state !== 'running' || typeof sessionId !== 'string') return;
        setStep(stepId, { session_id: cut(sessionId), ...(restarted === true ? { restarted: 1 } : {}) });
        // The runner starts no new session while it cannot read its plan usage, or while a settings file is not locked. So one that starts
        // ends both notices: only a reading would clear the first otherwise, and nothing the second. A restart of a session that is already
        // going says nothing about them.
        if (restarted !== true) { notices.clearKind('usage_unreadable'); notices.clearKind('locks_broken'); }
      });
    },
    // The task is marked from the step that made the commit (its restarted, from stepStarted), never from committed's flag: the runner's is
    // for the whole task, so a later fresh step of a task that once restarted would be marked by it. The mark on the task stays for good.
    committed(stepId, commit) {
      if (!isSha(commit)) return;
      tx(db, () => {
        const s = stepRow(stepId);
        if (s?.state !== 'running' || s.step !== 'coder') return; // only the coder commits
        setStep(s.id, { last_pushed: commit });
        setTask(s.task, { head: commit, ...(s.restarted === 1 ? { restarted: 1 } : {}) });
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
    usage(weekly, fiveHour) {
      const w = windowOf(weekly), f = fiveHour === null ? null : windowOf(fiveHour);
      if (!w || (fiveHour !== null && !f)) return; // a reading that cannot be read changes nothing
      setState(db, 'plan_usage', { weekly: w, fiveHour: f } satisfies PlanUsage);
      notices.clearKind('usage_unreadable'); notices.clearKind('usage_missing'); // a reading came, so the runner can read its usage again
      control.publishState();
    },
    notice(kind, key, text) {
      if (!RUNNER_NOTICES.has(kind) || typeof key !== 'string' || key === '' || typeof text !== 'string' || text === '') return;
      // a step's no_progress that comes after its task ended, whose end cleared it already: nothing would clear it again
      const late = kind === 'no_progress' ? stepRow(Number(/^step-(\d+)$/.exec(key)?.[1])) : undefined;
      if (late !== undefined && FINAL.has(taskRow(late.task)!.state)) return;
      notices.raise(kind, cut(key), cut(text)); // one open notice per kind and key, so a runner that says it twice raises it once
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
    // Every refusal inside a session is a receipt (the owner's decision of 2026-12-16), of a step that has started, in whatever state it is
    // now: a step you stopped sends its last refusals after the queue has ended it. steps.refusals counts the receipts, so a runner past its
    // own cap writes no more than REFUSALS_PER_STEP and one summary. The target is the runner's text: redacted and cut again here. While the
    // record is broken, none is written (requeueLost).
    refusal(stepId, r) {
      tx(db, () => {
        const s = stepRow(stepId);
        if (!s?.started_at || control.recordBroken() || s.refusals >= REFUSALS_PER_STEP || typeof r?.layer !== 'string' || !Object.hasOwn(REFUSED_BY, r.layer) || typeof r.tool !== 'string'
          || !TOOL_NAME.test(r.tool) || typeof r.target !== 'string' || typeof r.at !== 'string' || !ISO_TIME.test(r.at) || Number.isNaN(Date.parse(r.at))) return;
        const target = redactAndCut(r.target, REFUSAL_TARGET_MAX);
        countRefusal.run(s.refusals + 1, s.id);
        entry(s.task, `Refused by ${REFUSED_BY[r.layer].by}: ${r.tool}${target ? ` ${target}` : ''}`, { rule: REFUSED_BY[r.layer].rule, agent: AGENT[s.step],
          restarted: s.restarted === 1, data: { refusal: { stepId: s.id, at: new Date(Date.parse(r.at)).toISOString(), layer: r.layer, tool: r.tool, target } } });
      });
    },
    refusalsMore(stepId, more) {
      tx(db, () => {
        const s = stepRow(stepId);
        if (!s?.started_at || control.recordBroken() || s.refusals > REFUSALS_PER_STEP || !Number.isSafeInteger(more) || more < 1) return;
        countRefusal.run(REFUSALS_PER_STEP + 1, s.id); // the summary is the last one
        entry(s.task, `Refused ${more} more calls in this step, not listed one by one`, { rule: `A rule: at most ${REFUSALS_PER_STEP} refusals of one step are listed`,
          agent: AGENT[s.step], restarted: s.restarted === 1, data: { refusal: { stepId: s.id, more } } });
      });
    },
    login(v, until) {
      if (typeof v !== 'boolean') return;
      tx(db, () => {
        signedIn(v);
        if (v) notices.clearKind('wrong_login'); // signed in again, with a login the runner accepts
        const ends = typeof until === 'string' ? Date.parse(until) : Number.NaN;
        if (v && ends - clock.now() < LOGIN_WARN_MS)
          notices.raise('claude_login_expiring', 'claude', `The Claude login ends on ${new Date(ends).toISOString().slice(0, 10)}. Sign in again on the machine before then: ${signIn()}`);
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
        // Your words or someone else's issue, quoted in every step's prompt and shown on the task page: a hidden character becomes a visible mark.
        // shortcut: a mark is up to 8 times its character's size, so words of mostly such characters grow past ISSUE_TEXT_MAX_BYTES; cut after marking if that matters.
        const text = withMarks(n.text);
        const title = cut((text.split('\n')[0] ?? '').trim(), TASK_TITLE_MAX) || `A task in ${n.repo}`;
        const at = iso();
        const id = Number(insertTask.run(n.repo, n.issue ?? null, type, n.source, n.mode, text, n.requestId ?? null, n.issueAuthor ?? null, title,
          type === 'revert' ? 'merging' : 'planning', n.pr ?? null, n.revertsMerge ?? null, type === 'revert' && isSha(n.head) ? n.head : null, at, at).lastInsertRowid);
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
      // The Stop is saved, so a runner that does not confirm it is a notice, never a 500 (main's runner link logs the error).
      if (running) await letGo(id, running).catch(() => notices.raise('runner_stop_unconfirmed', `task-${id}`,
        `The runner did not confirm that task #${id} stopped, so its session may still run on the machine. Nothing more starts for it. Check the runner on the machine.`));
      return queue.summary(id);
    },
    tick() {
      ticking ??= doTick().finally(() => { ticking = null; }); // one tick at a time: a call during a tick shares it
      return ticking;
    },
    async recover(given) {
      const status = given ?? await runner.status();
      tx(db, () => {
        if (typeof status?.signedIn === 'boolean') signedIn(status.signedIn);
        requeueLost(status);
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
        if (t.ci_reruns >= deps.settings().ciReruns) return capCard(t, 'ci', 'coder', head, findings, head);
        setTask(taskId, { state: 'working', ci_reruns: t.ci_reruns + 1 });
        entry(taskId, `CI failed on ${head.slice(0, 7)}: the coder fixes it`);
        queueStep(t, 'coder', head, findings, null, { fixHead: head });
      });
    },
    headMoved(taskId, head) {
      if (!isSha(head)) return;
      tx(db, () => {
        const t = taskRow(taskId);
        if (!t || t.type === 'revert' || t.state !== 'merging' || t.head === head) return; // a revert stays bound to the head GitHub made it with
        setTask(taskId, { head, state: 'working' });
        entry(taskId, `The PR's head moved to ${head.slice(0, 7)}: its checks run again, and approvals for the old head no longer count`);
        queueStep(t, 'code_checks', head, [], head); // the evidence is bound to the head
      });
    },
    async fail(id, reason) { const t = taskRow(id); if (t) await fail(t, reason); },
    merged(id, what) {
      tx(db, () => {
        const t = taskRow(id);
        if (!t || FINAL.has(t.state)) return;
        const running = endTask(id, 'done', null, what, false);
        afterCommit(db, () => { letGo(id, running).catch(() => {}); }); // a cleanup that fails leaves only a worktree
      });
    },
    setKind(id, kind) { tx(db, () => { const t = taskRow(id); if (t && t.kind !== kind) setTask(id, { kind }); }); },
    summary: (id) => summaryOf(found(id)),
    steps: (id) => stepsOf(found(id).id).map(viewOf),
    progress: (id) => [...(lines.get(found(id).id) ?? [])],
    running: () => (sessions.all() as unknown as (StepRow & { task_title: string; task_repo: string; task_branch: string | null })[]).map((r) => ({
      stepId: r.id, taskId: r.task, step: r.step, taskTitle: r.task_title, repo: r.task_repo, branch: r.task_branch,
      minutes: Math.max(0, Math.floor((clock.now() - Date.parse(r.started_at!)) / 60_000)), planShare: r.plan_share, restarted: r.restarted === 1 })),
    detail(id) {
      const t = found(id);
      return { task: summaryOf(t), steps: queue.steps(id), progress: queue.progress(id), text: t.text, startedAt: t.created_at };
    },
  };
  return queue;
}
