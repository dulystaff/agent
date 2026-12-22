// Sessions (docs/design.md, "Sessions"): one headless `claude -p` per step, from the fixed flag list, in the step's clone, with the
// clean environment and the prompt on standard input. Each runs in a process group of its own, so a stop reaches its children too.
// From what a session prints the runner reads only the result's structured_output, result, is_error and subtype, and sends the report
// on as text. Restarts happen only here, while the runner runs: after the runner restarts, a task's next step starts a fresh session.
// Each running session's process group is on record in <stateDir>/sessions/<group>, which holds its session ID and which sessions cannot
// read, so a runner that starts after a crash ends what the last one left running (endOrphans).
import { execFile, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { closeSync, constants, createReadStream, fstatSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { noProgressKey, REPORT_SCHEMAS, RUNNER_MESSAGE_MAX_BYTES, signIn, type Ack, type Outcome, type StartStep, type StopWhy } from '@dulystaff/contract/runner';
import type { Clock } from './clock.ts';
import type { RunnerConfig } from './config.ts';
import { COMMIT_POLL_MS, NO_PROGRESS_MS, ORPHAN_CHECK_MS, PROGRESS_SAMPLE_MS, SESSION_OUTPUT_MAX_BYTES, STOP_GRACE_MS, TRANSCRIPT_SCAN_MAX_BYTES } from './constants.ts';
import { targetOf } from './hook.ts';
import type { Link } from './link.ts';
import type { Log } from './log.ts';
import type { PolicyRegistry } from './policy.ts';
import { CHECK_MARK } from './sandbox.ts';
import { cleanEnv, repoSettingsRefusal, startArgs, type LoginProblem } from './start.ts';
import { atLimit, type Usage } from './usage.ts';
import { CloneChanged, type Workspace } from './workspace.ts';

export interface Sample { transcriptBytes: number; childCpuMs: number }
export interface SessionsDeps {
  config: RunnerConfig; workspace: Workspace; policy: PolicyRegistry; send: Link['send'];
  login(): Promise<LoginProblem>; // the login watch's check, so a start or a failed session that finds a change sends it
  locks(): string[]; // what is wrong with the locked settings files (locks.ts), each naming its path; none when every lock is in place
  sample(pid: number, sessionId: string): Promise<Sample>; clock: Clock; log: Log;
  usage: Usage; // plan usage: a step's share and budget, the plan limit, and whether usage can be read at all
}
export interface Sessions {
  start(m: StartStep): Promise<Ack>;
  stop(stepId: number, why: StopWhy | 'denied' | 'over_budget'): Promise<void>; // resolves once the step's step_ended is sent
  stopAll(why: StopWhy): Promise<void>;
  // The runner's own stop: every session ends, and no step_ended goes out for any, so to the control plane it is the same as a crash. Its
  // next status lists none of them, and it recovers each as interrupted, with no attempt used (design: "After an interruption"). A step
  // that ends on its own still sends its step_ended. A start after this is not done.
  shutdown(): Promise<void>;
  running(): number[];
}

const OK: Ack = { ok: true, reason: null };
// What a restarted session reads on standard input: --resume gives it its transcript, the step's prompt included.
export const RESUME_PROMPT = 'The runner restarted this session after it was interrupted. Go on with the same work from where it stopped, and end with your report.';
const wrongLogin = (claude: string) => `Claude is signed in with a method other than a Claude plan (claude.ai), so no session starts. Sign in with your plan on the machine: ${signIn(claude)}`;
const locksBroken = (problems: string[]) => `The settings files Claude Code reads are not all locked, so no session starts. Run the installer again on the machine. ${problems.join(' ')}`;

type End = [Outcome, string]; // the outcome and the report
interface Run {
  m: StartStep; sessionId: string; dir: string; startedAt: number;
  stopping: { end: End; restart: boolean } | null; // why the runner stops it; restart: a stall, which a restart may follow
  changed: boolean; // the clone changed outside the runner: no git runs there again
  kill: (() => void) | null; // stops the running session's process group
  lastCommit: string | null; polling: Promise<void> | null;
  ended: PromiseWithResolvers<void>;
}

export function createSessions(deps: SessionsDeps): Sessions {
  const { config, workspace, policy, send, clock, log } = deps;
  const runs = new Map<number, Run>();
  let closing = false; // shutdown has begun
  const records = join(config.stateDir, 'sessions');
  mkdirSync(records, { recursive: true, mode: 0o700 });
  const changedText = (file: string) => `${file} changed outside the runner. No git runs in this task's clone again.`;

  // The first reason to stop wins, but a stop that allows no restart wins over a stall that does: a Stop then ends the step.
  const halt = (run: Run, end: End, restart = false) => {
    if (run.stopping === null || (run.stopping.restart && !restart)) run.stopping = { end, restart };
    run.kill?.();
  };
  const stop: Sessions['stop'] = async (stepId, why) => {
    const run = runs.get(stepId);
    if (run === undefined) return;
    halt(run, why === 'over_budget' ? [why, `The session reached its plan-share budget of ${+(run.m.budget.maxPlanShare * 100).toFixed(1)}%.`] : [why === 'denied' ? why : 'stopped', '']);
    await run.ended.promise;
  };
  policy.onLimit((stepId) => { void stop(stepId, 'denied'); });

  // Sends the clone's new commit, if there is one. A changed clone stops the session, whatever else stops it, and its step ends refused.
  function poll(run: Run): Promise<void> {
    if (run.changed) return Promise.resolve();
    run.polling ??= (async () => {
      try {
        const c = await workspace.newCommit(run.m.taskId, run.m.stepId);
        if (c === null) return;
        run.lastCommit = c.commit;
        send({ type: 'committed', stepId: run.m.stepId, taskId: run.m.taskId, ...c, restarted: workspace.taskState.read(run.m.taskId).restarted });
      } catch (e) {
        if (!(e instanceof CloneChanged)) { log.warn('could not look for a new commit', { stepId: run.m.stepId, error: e instanceof Error ? e.name : 'unknown' }); return; }
        run.changed = true; run.stopping = { end: ['refused', changedText(e.file)], restart: false }; run.kill?.();
      }
    })().finally(() => { run.polling = null; });
    return run.polling;
  }

  // One claude process, from spawn to exit, watched for progress and the step's time budget. Resolves with what it printed, or null when
  // it did not start or printed too much.
  function session(run: Run, resume: boolean): Promise<Buffer | null> {
    const { m } = run;
    const args = startArgs({ model: m.model, effort: m.effort, tools: m.tools, maxTurns: m.maxTurns, schema: REPORT_SCHEMAS[m.reportKind], sessionId: run.sessionId, resume });
    const child = spawn(config.claude.bin, args, { cwd: run.dir, env: cleanEnv(config, run.dir), detached: true, stdio: ['pipe', 'pipe', 'ignore'] });
    return new Promise((resolve) => {
      const out: Buffer[] = []; let size = 0;
      child.once('error', (e: NodeJS.ErrnoException) => { log.error('a session did not start', { stepId: m.stepId, code: e.code ?? 'unknown' }); resolve(null); });
      child.once('close', () => resolve(size > SESSION_OUTPUT_MAX_BYTES ? null : Buffer.concat(out)));
      child.stdout.on('data', (b: Buffer) => { size += b.length; if (size <= SESSION_OUTPUT_MAX_BYTES) out.push(b); });
      child.stdin.on('error', () => {}); // a session that exits before it reads its prompt
      child.stdin.end(resume ? RESUME_PROMPT : m.prompt);
      const pid = child.pid;
      if (pid === undefined) return;
      send({ type: 'step_started', stepId: m.stepId, sessionId: run.sessionId, restarted: resume });

      const group = (signal: NodeJS.Signals) => { try { process.kill(-pid, signal); } catch { /* the group is gone */ } };
      let cancelKill = () => {};
      run.kill = () => { run.kill = null; group('SIGTERM'); cancelKill = clock.after(STOP_GRACE_MS, () => group('SIGKILL')); };
      const record = join(records, String(pid));
      try { writeFileSync(record, run.sessionId, { mode: 0o600 }); } catch (e) { // unrecorded, a crash of the runner would leave it running
        log.error('could not record a session', { stepId: m.stepId, code: (e as NodeJS.ErrnoException).code ?? 'unknown' });
        halt(run, ['failed', '']);
      }
      // No progress counts from the start: a session that never writes its transcript is as stuck as one that stopped writing it.
      let seen: Sample = { transcriptBytes: 0, childCpuMs: 0 }; let progressAt = clock.now(); let sampling = false;
      const stopSampling = clock.every(PROGRESS_SAMPLE_MS, async () => {
        if (sampling || run.stopping !== null) return;
        const now = clock.now();
        if (now - run.startedAt >= m.budget.maxMinutes * 60_000) return halt(run, ['over_budget', `The session ran past its time budget of ${m.budget.maxMinutes} minutes.`]);
        sampling = true;
        try {
          const s = await deps.sample(pid, run.sessionId);
          if (s.transcriptBytes !== seen.transcriptBytes || s.childCpuMs !== seen.childCpuMs) { seen = s; progressAt = now; }
          else if (now - progressAt >= NO_PROGRESS_MS && run.stopping === null) {
            const minutes = NO_PROGRESS_MS / 60_000;
            send({ type: 'notice', kind: 'no_progress', key: noProgressKey(m.stepId), text: `The ${m.step} session of task #${m.taskId} made no progress for ${minutes} minutes, so the runner stopped it.` });
            halt(run, ['over_budget', `The session made no progress for ${minutes} minutes.`], true);
          }
        } catch (e) {
          log.warn('could not sample a session', { stepId: m.stepId, error: e instanceof Error ? e.name : 'unknown' });
        } finally { sampling = false; }
      });
      child.once('exit', () => { // whatever it left running goes with it, and then its record
        stopSampling(); cancelKill(); run.kill = null; group('SIGKILL');
        rmSync(record, { force: true });
      });
    });
  }

  // How the step ends once its session has exited, or 'restart'. A session that fails while signed out, or while a plan window is full,
  // ends stopped, so the step waits for the sign-in or the reset and uses up no attempt; one that stalled or exited with no result is
  // restarted once per task, when the step allows it.
  async function outcome(run: Run, out: Buffer | null): Promise<End | 'restart'> {
    // Reads the log now, which sends a reading the poll has not seen, so the control plane holds new sessions until the window resets.
    const planLimitReached = () => { const { newest } = deps.usage.check(); return newest !== null && atLimit(newest, clock.now()); };
    const canRestart = () => { try { return run.m.restartSessions && !workspace.taskState.read(run.m.taskId).restarted; } catch { return false; } };
    if (run.stopping?.restart === true && canRestart()) { run.stopping = null; return 'restart'; }
    if (run.stopping !== null) return run.stopping.end;
    const r = out === null ? null : parseResult(out);
    if (r !== null && r.subtype === 'error_max_turns') return ['over_budget', r.report];
    if (r !== null && !r.isError) return ['done', r.report];
    if (r !== null && planLimitReached()) return ['stopped', r.report];
    if ((await deps.login().catch(() => null)) === 'signed_out') return ['stopped', r?.report ?? ''];
    if (r === null && canRestart()) return 'restart';
    return ['failed', r?.report ?? ''];
  }

  // No session starts while a lock is broken, a restart neither: a settings file anyone but root can change could open the sandbox.
  // Says so in the log and in one notice.
  function refusedForLocks(): boolean {
    const broken = deps.locks();
    if (broken.length === 0) return false;
    log.warn('a settings file Claude Code reads is not locked', { problems: broken.length });
    send({ type: 'notice', kind: 'locks_broken', key: 'locks', text: locksBroken(broken) });
    return true;
  }

  // The step after its ack: the clone, the checks, the session and any restart. Throws only for a failure before the session.
  async function steps(run: Run): Promise<End> {
    const { m } = run;
    try { policy.register(run.sessionId, { stepId: m.stepId, taskId: m.taskId, table: m.policy }); }
    catch { return ['refused', 'The policy table of this step does not match its hash.']; }
    run.dir = await workspace.prepare(m);
    const refusal = repoSettingsRefusal(run.dir);
    if (refusal !== null) return ['refused', refusal.setting === null ? `${refusal.file} cannot be read as settings` : `${refusal.file} names ${refusal.setting}, a setting that runs a command`];
    deps.usage.check(); deps.usage.start(m.stepId, m.budget.maxPlanShare); // the log read first, so the step's rises count from here
    const inTaskClone = run.dir === join(config.workDir, `task-${m.taskId}`, 'repo'); // a review's throwaway clone is never bundled
    const stopPolling = inTaskClone ? clock.every(COMMIT_POLL_MS, () => poll(run)) : () => {};
    try {
      for (let resume = false; ; resume = true) {
        if (run.stopping !== null) return run.stopping.end; // stopped while its clone was made, or before a restart
        if (resume && refusedForLocks()) return ['stopped', '']; // a restart starts a session too
        const out = await session(run, resume);
        if (inTaskClone) { await run.polling; await poll(run); } // one last look, after the exit
        await noteRefusals(run, out);
        const end = await outcome(run, out);
        if (end !== 'restart') return end;
        void workspace.taskState.update(m.taskId, { restarted: true }); // a read sees it at once
        log.info('session restarted', { stepId: m.stepId, taskId: m.taskId });
      }
    } finally { stopPolling(); }
  }

  // The refusals Claude Code makes itself, which never reach the hook: a deny rule's, listed in the result, and the sandbox's, noted in the
  // tool results of the transcripts, where the deny rule's are too: a session the runner stopped (Stop, Pause, no progress, a budget)
  // leaves no result, and the result may list the main thread's only. Each names what the call named, as the hook does. Never throws.
  async function noteRefusals(run: Run, out: Buffer | null): Promise<void> {
    try {
      const add = (layer: 'deny_rule' | 'sandbox', c: Call) => policy.refusals.add(run.m.stepId, c.id, layer, c.tool, targetOf(c.tool, c.input, run.dir));
      // Both lists: the result may name the main thread's only. The result's first, so a transcript that fails takes none of them with it;
      // a call in both is sent once (refusals.ts).
      for (const c of (out === null ? null : parseResult(out))?.denials ?? []) add('deny_rule', c);
      const seen = await transcriptRefusals(config.claude.configDir, run.sessionId, log);
      for (const c of seen.denied) add('deny_rule', c);
      for (const c of seen.sandbox) add('sandbox', c);
    } catch (e) { log.error('could not read a session\'s refusals', { stepId: run.m.stepId, error: e instanceof Error ? e.name : 'unknown' }); }
  }

  // The step's plan share: the readings up to its end count for it first. Never throws.
  function shareOf(run: Run): number | null {
    try { deps.usage.check(); } catch (e) { log.error('could not read plan usage', { stepId: run.m.stepId, error: e instanceof Error ? e.name : 'unknown' }); }
    return deps.usage.end(run.m.stepId);
  }

  // Never rejects: whatever happens, the step ends with one step_ended, and its stop and its clone go with it.
  async function begin(run: Run): Promise<void> {
    let end: End;
    try { end = await steps(run); } catch (e) {
      if (e instanceof CloneChanged) end = ['refused', changedText(e.file)];
      else { log.error('a step failed before its session', { stepId: run.m.stepId, error: e instanceof Error ? e.name : 'unknown' }); end = ['failed', '']; }
    }
    const planShare = shareOf(run);
    try {
      policy.unregister(run.sessionId);
      await workspace.drop(run.m.stepId);
    } catch (e) { log.error('could not clear a step', { stepId: run.m.stepId, error: e instanceof Error ? e.name : 'unknown' }); }
    runs.delete(run.m.stepId);
    try {
      policy.refusals.end(run.m.stepId); // the count past the cap, before the end
      if (closing) log.info('step ended at shutdown, with no step_ended', { stepId: run.m.stepId, taskId: run.m.taskId });
      else {
        send({ type: 'step_ended', stepId: run.m.stepId, outcome: end[0], report: fit(end[1]), lastCommit: run.lastCommit, planShare });
        log.info('step ended', { stepId: run.m.stepId, taskId: run.m.taskId, outcome: end[0] });
      }
    } finally { run.ended.resolve(); }
  }

  return {
    // Answers once the login and the locks are checked; the clone and the session come after the ack. A step that already runs starts nothing new.
    async start(m) {
      if (closing) return { ok: false, reason: null }; // not done: the queue tries again, on the next runner
      if (runs.has(m.stepId)) return OK;
      const problem = await deps.login();
      if (problem === 'wrong_login') send({ type: 'notice', kind: 'wrong_login', key: 'login', text: wrongLogin(config.claude.bin) });
      if (problem !== null) return { ok: false, reason: problem === 'unknown' ? null : problem }; // unknown: not done, so the queue tries again
      if (runs.has(m.stepId)) return OK;
      if (refusedForLocks()) return { ok: false, reason: 'locks' }; // before the ack
      if (!deps.usage.check().readable) return { ok: false, reason: null }; // fail closed: not done, so the queue tries again; no start as if usage were zero
      const run: Run = { m, sessionId: randomUUID(), dir: '', startedAt: clock.now(), stopping: null, changed: false, kill: null, lastCommit: null, polling: null,
        ended: Promise.withResolvers<void>() };
      runs.set(m.stepId, run);
      setImmediate(() => { void begin(run); }); // after the ack has gone out
      return OK;
    },
    stop,
    stopAll: async (why) => { await Promise.all([...runs.keys()].map((id) => stop(id, why))); },
    shutdown: async () => { closing = true; await Promise.all([...runs.keys()].map((id) => stop(id, 'stop'))); },
    running: () => [...runs.keys()],
  };
}

// At start-up, before anything else: ends each session and each code check command a runner that crashed or stopped left running, and
// clears every record. A recorded group gets SIGTERM, then SIGKILL after STOP_GRACE_MS, only if its leader was the process recorded: run by
// this user, with the session's ID or the check's mark on its command line. A process ID reused by any other process is left alone. So is a
// group whose leader had exited before the start, which cannot be checked. A checked group whose leader exits in the grace still gets
// SIGKILL: while any member lives the group keeps its ID, which no other process can take.
export async function endOrphans(config: RunnerConfig, clock: Clock, log: Log): Promise<void> {
  const records = join(config.stateDir, 'sessions');
  const group = (pid: number, signal: NodeJS.Signals) => { try { process.kill(-pid, signal); } catch { /* the group is gone */ } };
  const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch (e) { return (e as NodeJS.ErrnoException).code === 'EPERM'; } };
  const left: { pid: number; record: string }[] = [];
  for (const name of entries(records).map((e) => e.name)) {
    let record = '';
    try { record = readFileSync(join(records, name), 'utf8'); } catch { /* unreadable: nothing to check it against */ }
    rmSync(join(records, name), { force: true });
    const pid = /^[1-9]\d*$/.test(name) ? Number(name) : 0;
    if (pid === 0 || !(await isRecorded(pid, record))) { log.info('a recorded process is not running', { pid: name }); continue; }
    log.warn('ending a process the last runner left running', { pid });
    group(pid, 'SIGTERM');
    left.push({ pid, record });
  }
  if (left.length === 0) return;
  await new Promise<void>((resolve) => {
    const gone = () => left.every(({ pid }) => { try { process.kill(pid, 0); return false; } catch { return true; } });
    let stopChecks = () => {};
    const cancel = clock.after(STOP_GRACE_MS, () => { stopChecks(); resolve(); });
    stopChecks = clock.every(ORPHAN_CHECK_MS, () => { if (gone()) { stopChecks(); cancel(); resolve(); } });
  });
  for (const { pid, record } of left) if (!alive(pid) || await isRecorded(pid, record)) group(pid, 'SIGKILL'); // a live leader is checked again: its ID may be reused
}

// Whether `pid` is the process its record names, run by this user: a session's claude, with the session's ID on its command line, or a
// code check's shell, whose command line carries the record's text, its mark (sandbox.ts).
const CHECK_RECORD = new RegExp(`^${CHECK_MARK} [A-Za-z0-9_-]{22}$`);
async function isRecorded(pid: number, record: string): Promise<boolean> {
  const check = CHECK_RECORD.test(record);
  if (!check && !/^[0-9a-f-]{36}$/.test(record)) return false;
  const out = await new Promise<string>((resolve) => {
    execFile('/bin/ps', ['-ww', '-o', 'uid=,args=', '-p', String(pid)], (e, stdout) => resolve(e ? '' : stdout)); // -ww: the whole command line
  });
  const m = /^\s*(\d+)\s+(.*)$/s.exec(out.trim());
  if (m === null || Number(m[1]) !== process.getuid!()) return false;
  const args = m[2]!;
  return check ? args.includes(record) : args.includes('claude') && (args.includes(`--session-id ${record}`) || args.includes(`--resume ${record}`));
}

// A tool call as the runner reads it after a session: its ID, its tool and its input.
interface Call { id: string; tool: string; input: Record<string, unknown> }
const isMap = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

// The fields of claude's result the runner reads, and nothing else. The report is the structured output as JSON, or the result's text.
// denials: the calls permission_denials lists, the authoritative record of what Claude Code's permissions refused (a deny rule's, and the
// hook's, which refusals.ts sends once). https://code.claude.com/docs/en/agent-sdk/typescript#sdkpermissiondenial
export function parseResult(out: Buffer): { subtype: unknown; isError: boolean; report: string; denials: Call[] } | null {
  let v: unknown;
  try { v = JSON.parse(out.toString('utf8')); } catch { return null; }
  if (!isMap(v)) return null;
  const r = v;
  const report = r['structured_output'] !== undefined ? JSON.stringify(r['structured_output']) : typeof r['result'] === 'string' ? r['result'] : '';
  const denials = (Array.isArray(r['permission_denials']) ? r['permission_denials'] : []).flatMap((d: unknown): Call[] =>
    isMap(d) && typeof d['tool_use_id'] === 'string' && typeof d['tool_name'] === 'string' && d['tool_name'] !== ''
      ? [{ id: d['tool_use_id'], tool: d['tool_name'], input: isMap(d['tool_input']) ? d['tool_input'] : {} }] : []);
  return { subtype: r['subtype'], isError: r['is_error'] === true, report, denials };
}

// The refusals in the session's transcripts, its subagents' included, each with the call it answers. sandbox: a tool result that holds the
// note Claude Code adds when the sandbox refused something the command did. denied: an error result in the words Claude Code answers a deny
// rule with ("Permission to use Read has been denied.", https://code.claude.com/docs/en/permissions). Both matches are plain text, so
// output that prints them counts too.
// - A result over Claude Code's inline limit is kept as a <persisted-output> preview, and the line's toolUseResult holds only the output's
//   first 30,000 characters, while the note comes at its end. So the whole output is read from the file Claude Code names in
//   toolUseResult.persistedOutputPath, never from a path in the output's own text: a plain file only, not a link or a FIFO, inside the
//   config folder's projects, under TRANSCRIPT_SCAN_MAX_BYTES. toolUseResult alone counts only when persistedOutputSize shows it was not
//   cut. A result neither holds is logged, never lost silently.
// - A tool result is judged once by its ID, the line with a toolUseResult first: api-request-blob lines repeat results without one.
// - Only the .jsonl transcripts are read, line by line, up to `cap` bytes in all; reaching it logs one line. A saved output file is no
//   transcript, and a line in it must not name a call.
const SANDBOX_NOTE = '<sandbox_violations>';
const PERSISTED = '<persisted-output>';
const DENIED = /^Permission to [^\n]{1,400} has been denied\./;
type Line = Record<string, unknown>;
export async function transcriptRefusals(configDir: string, sessionId: string, log: Log, cap = TRANSCRIPT_SCAN_MAX_BYTES): Promise<{ sandbox: Call[]; denied: Call[] }> {
  const calls = new Map<string, Omit<Call, 'id'>>();
  const results = new Map<string, { block: Line; line: Line }>(); // by tool-use ID, in the order first seen
  const projects = join(configDir, 'projects');
  // The bytes read so far, the transcripts' and the saved files', against `cap`. Reaching it logs once, and nothing more is read.
  const budget = { read: 0, hit: false };
  const spend = (bytes: number): boolean => {
    if (budget.hit || budget.read + bytes > cap) { if (!budget.hit) log.warn('the transcripts are past the cap read for refusals', { cap }); budget.hit = true; return false; }
    budget.read += bytes; return true;
  };
  for (const file of transcripts(projects, sessionId).filter((f) => f.endsWith('.jsonl'))) {
    if (budget.hit) break;
    if (sizeOf(file) === 0) continue;
    const stream = createReadStream(file, { encoding: 'utf8' });
    const lines = createInterface({ input: stream, crlfDelay: Infinity });
    try {
      for await (const text of lines) {
        if (!spend(Buffer.byteLength(text) + 1)) break;
        take(text);
      }
    } catch (e) { // one that cannot be read (ENOENT, EISDIR) is skipped: the others still count
      log.warn('a transcript could not be read for refusals', { code: (e as NodeJS.ErrnoException).code ?? 'unknown' });
    } finally { lines.close(); stream.destroy(); } // an early stop closes its descriptor too
  }
  function take(text: string): void { // one transcript line: the calls it names, and its tool results
    if (!text.includes('"tool_')) return;
    let v: unknown;
    try { v = JSON.parse(text); } catch { return; }
    const content = isMap(v) && isMap(v['message']) ? v['message']['content'] : undefined;
    for (const b of Array.isArray(content) ? content : []) {
      if (!isMap(b)) continue;
      if (b['type'] === 'tool_use' && typeof b['id'] === 'string' && typeof b['name'] === 'string' && b['name'] !== '') calls.set(b['id'], { tool: b['name'], input: isMap(b['input']) ? b['input'] : {} });
      if (b['type'] !== 'tool_result' || typeof b['tool_use_id'] !== 'string' || !isMap(v)) continue;
      const had = results.get(b['tool_use_id']);
      if (had === undefined || (had.line['toolUseResult'] === undefined && v['toolUseResult'] !== undefined)) results.set(b['tool_use_id'], { block: b, line: v });
    }
  }
  const refused: string[] = []; const denied: string[] = [];
  for (const [id, { block: b, line }] of results) {
    const said = typeof b['content'] === 'string' ? b['content'] : Array.isArray(b['content']) && isMap(b['content'][0]) ? b['content'][0]['text'] : undefined;
    const shown = JSON.stringify(b['content'] ?? '');
    if (shown.includes(SANDBOX_NOTE)) refused.push(id);
    else if (shown.includes(PERSISTED) && calls.get(id)?.tool === 'Bash') { // only shell commands run in the sandbox
      const full = wholeOutput(line['toolUseResult'], projects, spend);
      if (full === null) log.warn('a large tool result could not be read for refusals', { toolUseId: id.slice(0, 64) });
      else if (full.includes(SANDBOX_NOTE)) refused.push(id);
    }
    if (b['is_error'] === true && typeof said === 'string' && DENIED.test(said)) denied.push(id);
  }
  const of = (id: string, tool: string) => ({ id, ...(calls.get(id) ?? { tool, input: {} }) });
  return { sandbox: refused.map((id) => of(id, 'Bash')), denied: denied.flatMap((id) => (calls.has(id) ? [of(id, '')] : [])) }; // only shell commands run in the sandbox
}

// A large result's whole output: the file toolUseResult names, when it is safe to read, or else toolUseResult itself, when it was not cut.
// Null when neither holds it.
function wholeOutput(result: unknown, projects: string, spend: (bytes: number) => boolean): string | null {
  if (!isMap(result)) return null;
  const path = result['persistedOutputPath'];
  if (typeof path === 'string') { const text = savedOutput(path, projects, spend); if (text !== null) return text; }
  const kept = `${typeof result['stdout'] === 'string' ? result['stdout'] : ''}${typeof result['stderr'] === 'string' ? result['stderr'] : ''}`;
  const size = result['persistedOutputSize'];
  return typeof size === 'number' && size <= kept.length ? kept : null;
}
// The saved file, read only when lstat finds a plain file, neither a link nor a FIFO, inside the projects folder, its folder by its real path
// too, and its size fits what is left of the read cap. It is opened with O_NOFOLLOW and O_NONBLOCK, and the open file must be the one lstat
// saw (its device and inode), so a swap in between is caught.
function savedOutput(path: string, projects: string, spend: (bytes: number) => boolean): string | null {
  const inside = (p: string, root: string) => p.startsWith(`${root}/`);
  let fd: number | undefined;
  try {
    const st = lstatSync(path);
    if (!st.isFile() || !inside(resolve(path), projects) || !inside(join(realpathSync(dirname(path)), basename(path)), realpathSync(projects))) return null;
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const again = fstatSync(fd);
    if (!again.isFile() || again.dev !== st.dev || again.ino !== st.ino || again.size !== st.size || !spend(st.size)) return null;
    return readFileSync(fd, 'utf8');
  } catch { return null; } finally { if (fd !== undefined) closeSync(fd); }
}

// The report as one message can carry it. A real one is a few kilobytes; one too long is cut, so its step_ended still goes out.
function fit(report: string): string {
  const room = RUNNER_MESSAGE_MAX_BYTES - 4_096; // the other fields of step_ended
  let r = report;
  while (Buffer.byteLength(JSON.stringify(r)) > room) r = r.slice(0, Math.floor(r.length * 0.9));
  return r;
}

// The real sample: the bytes of the session's transcripts in the config folder, its subagents' included, and the CPU time of all the
// session's descendants from ps. A child's output goes to Claude Code, which the runner cannot read, so its CPU time stands in for it.
export function sampler(configDir: string): SessionsDeps['sample'] {
  const projects = join(configDir, 'projects');
  return async (pid, sessionId) => ({ transcriptBytes: transcriptBytes(projects, sessionId), childCpuMs: await childCpuMs(pid) });
}

const entries = (dir: string, recursive = false) => { try { return readdirSync(dir, { withFileTypes: true, recursive }); } catch { return []; } };
const sizeOf = (file: string) => { try { return statSync(file).size; } catch { return 0; } };
// Claude Code keeps <projects>/<folder>/<session>.jsonl, and its subagents' transcripts under <projects>/<folder>/<session>/.
function transcripts(projects: string, sessionId: string): string[] {
  const files: string[] = [];
  for (const p of entries(projects)) {
    if (!p.isDirectory()) continue;
    files.push(join(projects, p.name, `${sessionId}.jsonl`));
    for (const f of entries(join(projects, p.name, sessionId), true)) if (f.isFile()) files.push(join(f.parentPath, f.name));
  }
  return files;
}
const transcriptBytes = (projects: string, sessionId: string): number => transcripts(projects, sessionId).reduce((n, f) => n + sizeOf(f), 0);

async function childCpuMs(pid: number): Promise<number> {
  const out = await new Promise<string>((resolve, reject) => {
    execFile('/bin/ps', ['-A', '-o', 'pid=,ppid=,time='], { maxBuffer: 16_777_216 }, (e, stdout) => { if (e) reject(e); else resolve(stdout); });
  });
  const children = new Map<number, { pid: number; ms: number }[]>();
  for (const line of out.split('\n')) {
    const [p, parent, time] = line.trim().split(/\s+/);
    const ms = cpuMs(time ?? '');
    if (ms === null) continue;
    const list = children.get(Number(parent)) ?? [];
    list.push({ pid: Number(p), ms });
    children.set(Number(parent), list);
  }
  let total = 0;
  for (const queue = [pid]; queue.length > 0;) for (const c of children.get(queue.pop()!) ?? []) { total += c.ms; queue.push(c.pid); }
  return total;
}
// ps's CPU time, [[dd-]hh:]mm:ss[.ss] (macOS prints the fraction, Linux does not), in milliseconds.
function cpuMs(t: string): number | null {
  const m = /^(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+(?:\.\d+)?)$/.exec(t);
  return m ? Math.round((((Number(m[1] ?? 0) * 24 + Number(m[2] ?? 0)) * 60 + Number(m[3])) * 60 + Number(m[4])) * 1000) : null;
}
