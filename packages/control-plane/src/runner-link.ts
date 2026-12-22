// The control plane's end of the runner protocol (docs/design.md, "The runner protocol"): a client of the runner's unix socket, one JSON
// message per line, each line checked by parseRunnerLine before it is used. Every commit the runner reports is checked as a bundle and
// pushed at once, and only then does the queue hear of it; each task's messages reach the queue in order, after that task's pushes.
// Messages from the runner have no ack, so a step's end lost at a disconnect is recovered from the status reply on the next connection.
import { randomUUID } from 'node:crypto';
import { connect, type Socket } from 'node:net';
import type { Sha, StepName } from '@dulystaff/contract';
import { RUNNER_MESSAGE_MAX_BYTES, RUNNER_PROTOCOL, encodeRunnerLine, parseRunnerLine, type FromControlPlane, type FromRunner, type Unenveloped }
  from '@dulystaff/contract/runner';
import { BundleRefused, type Bundles } from './bundles.ts';
import { RUNNER_ACK_TIMEOUT_MS, RUNNER_RECONNECT_MS } from './constants.ts';
import type { Decisions } from './decisions.ts';
import { performApproved, scanCommitText } from './effects.ts';
import type { Log } from './log.ts';
import type { BranchPublisher, Clock, Effects, Guard, RunnerEvents, RunnerPort } from './ports.ts';

type Status = { running: number[]; signedIn: boolean | null };
type Committed = Extract<FromRunner, { type: 'committed' }>;
type OfStep = Extract<FromRunner, { stepId: number }>; // the messages of a task's step, which go on its chain
export interface RunnerLinkDeps {
  socket: string; bundles: Bundles; effects(): Effects;
  guard: Guard; // Bundles has no guard of its own: the link gives each push this one's github_write
  decisions: Pick<Decisions, 'unusedApproval'>; // a push the Charter asks for goes out with its card's approval, as the queue's writes do
  tasks: {
    repoOf(taskId: number): string; baseOf(taskId: number): Sha;
    lastPushed(taskId: number): Sha | null; // the head of the task's branch on GitHub, as the control plane knows it
    stepOf(stepId: number): { taskId: number; step: StepName; running: boolean } | null;
  };
  // Every connection's first status reply, once the pushes that came before it are done: a runner that restarted alone strands no step.
  connected(status: Status): Promise<void>;
  log: Log; clock: Clock;
  ackMs?: number; // RUNNER_ACK_TIMEOUT_MS; smaller only in tests
}
// retryHeld: each held push is tried again now, on its task's chain; it resolves once they have been. Main calls it at Resume, when a
// card changes, after each settling of unfinished writes, and before it recovers the steps on a new connection.
export type RunnerLink = RunnerPort & { attach(e: RunnerEvents): void; close(): Promise<void>; publisher: BranchPublisher; retryHeld(): Promise<void> };

const NOT_CONNECTED = 'The runner is not connected.';
const NEWLINE = 0x0a;

// It connects once attach gives it the queue's events. Calls are refused until a connection's first status reply has gone to connected().
export function createRunnerLink(deps: RunnerLinkDeps): RunnerLink {
  const { tasks, bundles, log } = deps;
  const ackMs = deps.ackMs ?? RUNNER_ACK_TIMEOUT_MS;
  let events: RunnerEvents | null = null;
  let sock: Socket | null = null;
  let ready = false; // the connection's first status reply came: calls may go out
  let recovering = false; // connected() runs: no step starts and no checks run until the steps are recovered
  let closing = false; let retry: NodeJS.Timeout | undefined;
  const waiting = new Map<string, { resolve(m: FromRunner): void; reject(e: Error): void; timer: NodeJS.Timeout }>(); // by message ID
  const chains = new Map<number, Promise<void>>(); // one per task: its messages reach the queue in order, after its pushes
  // A commit whose push a Pause, a card or a write still settling held, per task, and the task's messages that came after it. They wait
  // there, off the chain, until the push is settled: pushed, refused, or dropped when a new step of the task starts or the task ends.
  // So the queue hears of a step's end only after its last commit, and a status reply never waits for a card.
  // card: the card a push waits on; it is tried again only once that card holds an approval.
  const held = new Map<number, { m: Committed; later: OfStep[]; card?: number }>();
  const background = new Set<Promise<void>>(); // work close waits for, which no status reply waits for
  const pushing = new Map<number, Sha>(); // the commit take just accepted, while its push_branch effect runs

  const line = (m: Unenveloped<FromControlPlane>, id: string) => encodeRunnerLine({ v: RUNNER_PROTOCOL, id, ...m } as FromControlPlane);
  // One message and its answer, an ack or a status reply, on the connection `s`. Fails with no answer in ackMs, or when it closes.
  function ask(m: Unenveloped<FromControlPlane>, s: Socket | null): Promise<FromRunner> {
    if (s === null) return Promise.reject(new Error(NOT_CONNECTED));
    return new Promise((resolve, reject) => {
      const id = randomUUID(); const text = line(m, id); // throws for a message over the limit, before anything waits for it
      const timer = setTimeout(() => { waiting.delete(id); reject(new Error(`The runner did not answer ${m.type} in ${ackMs} ms.`)); }, ackMs);
      waiting.set(id, { resolve, reject, timer });
      s.write(text);
    });
  }
  async function call(m: Unenveloped<FromControlPlane>): Promise<FromRunner> {
    if (!ready || (recovering && (m.type === 'start_step' || m.type === 'run_checks'))) throw new Error(NOT_CONNECTED);
    const a = await ask(m, sock);
    if (a.type === 'ack' && !a.ok) throw new Error(`The runner refused ${m.type}${a.reason ? `: ${a.reason}` : ''}.`);
    return a;
  }
  const tell = (m: Unenveloped<FromControlPlane>) => { if (sock?.writable) sock.write(line(m, randomUUID())); }; // no wait for its ack

  // A status reply waits for every task's chain that was open when it came, so what the runner reported before it has reached the queue.
  // A step whose end waits behind a held push still counts as running, so recovery does not start it again meanwhile.
  function answered(m: Extract<FromRunner, { type: 'ack' | 'status' }>): void {
    const w = waiting.get(m.re);
    if (!w) return; // an answer that came too late
    waiting.delete(m.re); clearTimeout(w.timer);
    if (m.type === 'ack') { w.resolve(m); return; }
    void Promise.all([...chains.values()]).then(() => {
      const ending = [...held.values()].flatMap((h) => h.later.filter((x) => x.type === 'step_ended' || x.type === 'checks_ended').map((x) => x.stepId));
      w.resolve({ ...m, running: [...new Set([...m.running, ...ending])] });
    });
  }
  const enqueue = (taskId: number, f: () => Promise<void>): Promise<void> => {
    const p = (chains.get(taskId) ?? Promise.resolve()).then(f)
      .catch((e: unknown) => { log.error('runner link: a message of a task could not be handled', { taskId, error: e }); });
    chains.set(taskId, p);
    void p.then(() => { if (chains.get(taskId) === p) chains.delete(taskId); });
    return p;
  };
  const safely = (type: string, f: () => void) => { try { f(); } catch (e) { log.error('runner link: the queue could not take a message', { type, error: e }); } };

  // The commit is pushed only for a running coder step of its task, only while writes are allowed, and only once the bundle passed every
  // check: take then push as one unit, on the task's chain. Then `pushed` tells the runner, and the queue hears of the SHA the push returned.
  // A held push tried again passes the same check: its step's end waits behind it, so its step still runs, unless the queue itself has
  // interrupted or stopped it since, and then GitHub must stay where the queue knows it.
  async function push(m: Committed): Promise<void> {
    const { taskId, stepId, commit } = m;
    if (commit === tasks.lastPushed(taskId)) { tell({ type: 'pushed', taskId, commit }); return; } // on GitHub already: the runner's pushed was lost
    const s = tasks.stepOf(stepId);
    if (s?.running !== true || s.step !== 'coder') { log.warn('runner link: a commit not of a running coder step is not pushed', { taskId, stepId, commit }); return; }
    const hold = (card?: number) => { held.set(taskId, { m, later: [], ...(card === undefined ? {} : { card }) }); };
    if (!deps.guard.allows('github_write')) return hold(); // paused or locked down
    const repo = tasks.repoOf(taskId); const base = tasks.baseOf(taskId); const last = tasks.lastPushed(taskId);
    try { await bundles.take(taskId, repo, m.bundle, commit, base, last); } catch (e) {
      if (!(e instanceof BundleRefused)) log.warn('runner link: a bundle could not be checked, so it is not pushed', { taskId, stepId, commit, error: e });
      return; // a refusal is logged by bundles, with its reason
    }
    // Each new commit's message and added lines, scanned for a secret's shape: a finding holds the push on a Face ID card (effects.ts).
    const findings = await bundles.scan(taskId, repo, last ?? base, scanCommitText);
    pushing.set(taskId, commit);
    const r = await performApproved(deps.effects(), deps.decisions, { kind: 'push_branch', repo, ref: `refs/heads/agent/task-${taskId}`, force: false },
      { taskId, what: `Push ${commit.slice(0, 7)} to agent/task-${taskId}`, undo: 'Not undone by a revert', head: commit, findings }) // head: the commit its card and settling are bound to
      .finally(() => pushing.delete(taskId));
    if (r.status === 'done' && typeof r.data.sha === 'string') {
      const sha = r.data.sha;
      tell({ type: 'pushed', taskId, commit: sha });
      events!.committed(stepId, sha, m.restarted);
      return;
    }
    if (r.status === 'held') return hold();
    if (r.status === 'needs_approval') return hold(r.decision);
    log.warn('runner link: a commit was not pushed', { taskId, stepId, commit, status: r.status });
    // GitHub refused it: a push whose answer was lost may have moved the branch there past what the queue knows. Adopt that head.
    const tip = await bundles.ahead(taskId, repo, `agent/task-${taskId}`, last ?? base).catch((e: unknown) => {
      log.warn('runner link: the branch on GitHub could not be read', { taskId, error: e }); return null;
    });
    if (tip === null) return;
    log.warn('runner link: adopted the branch head on GitHub, past the last pushed commit', { taskId, stepId, head: tip });
    events!.committed(stepId, tip, m.restarted);
  }

  // A message of a task's step, on its chain: behind a held push it waits with it.
  async function handle(taskId: number, m: OfStep): Promise<void> {
    const h = held.get(taskId);
    if (h) { h.later.push(m); return; }
    if (m.type === 'committed') return push(m);
    safely(m.type, () => deliver(m));
  }
  // The held push of a task tried again, then what waited behind it, unless it is held again.
  async function release(taskId: number, drop: boolean): Promise<void> {
    const h = held.get(taskId);
    if (!h || (!drop && h.card !== undefined && deps.decisions.unusedApproval(h.card) === null)) return; // its card waits: nothing to try yet
    held.delete(taskId);
    if (drop) log.warn('runner link: a held push is dropped', { taskId, stepId: h.m.stepId, commit: h.m.commit });
    else await push(h.m).catch((e: unknown) => { log.error('runner link: a held push could not be tried again', { taskId, error: e }); });
    const again = held.get(taskId);
    if (again) { again.later.push(...h.later); return; }
    for (const x of h.later) await handle(taskId, x);
  }

  function deliver(m: FromRunner): void {
    const e = events!;
    switch (m.type) {
      case 'step_started': return e.stepStarted(m.stepId, m.sessionId, m.restarted);
      case 'progress': return e.progress(m.stepId, m.at, m.tool, m.target);
      case 'unknown_action': return e.unknownAction(m.stepId, m.tool);
      case 'step_ended': return e.stepEnded({ stepId: m.stepId, outcome: m.outcome, report: m.report, lastCommit: m.lastCommit, planShare: m.planShare });
      case 'checks_ended': return e.checksEnded({ taskId: m.taskId, head: m.head, checks: m.checks, testsWeakened: m.testsWeakened, files: m.files });
      case 'usage': return e.usage(m.weekly, m.fiveHour);
      case 'login': return e.login(m.signedIn, m.until);
      case 'notice': return e.notice(m.kind, m.key, m.text);
      case 'refusal': return e.refusal(m.stepId, { at: m.at, layer: m.layer, tool: m.tool, target: m.target });
      case 'refusals_more': return e.refusalsMore(m.stepId, m.more);
    }
  }

  // Logs only what kind of line it was and why it went, never the line: a report or a path may be in it.
  function receive(text: string): void {
    const r = parseRunnerLine(text, 'runner');
    if (!r.ok) { log.warn('runner link: dropped a line', { reason: r.reason }); return; }
    const m = r.msg as FromRunner;
    if (m.type === 'ack' || m.type === 'status') return answered(m);
    // No task's: at once. The runner sends a sign-out, and the usage that stopped a step, before that step's end. A refusal of a known step
    // at once too: the queue needs only its step's row, and behind a held push it would sit in memory, lost if the control plane restarts.
    if (m.type === 'usage' || m.type === 'login' || m.type === 'notice') return safely(m.type, () => deliver(m));
    const s = tasks.stepOf(m.stepId);
    if (s === null) { log.warn('runner link: dropped a message for a step the control plane does not have', { type: m.type, stepId: m.stepId }); return; }
    if (m.type === 'refusal' || m.type === 'refusals_more') return safely(m.type, () => deliver(m));
    if ((m.type === 'committed' || m.type === 'checks_ended') && m.taskId !== s.taskId) {
      log.warn('runner link: dropped a message whose task is not its step\'s', { type: m.type, stepId: m.stepId, taskId: m.taskId }); return;
    }
    void enqueue(s.taskId, () => handle(s.taskId, m));
  }

  function open(): void {
    if (closing) return;
    const s = connect(deps.socket);
    let replied = false;
    let pending = Buffer.alloc(0); let skipping = false; // the start of a line with no newline yet; the rest of one that was too long
    s.on('connect', () => {
      sock = s;
      log.info('runner link: connected');
      ask({ type: 'status' }, s).then(async (reply) => {
        if (sock !== s || reply.type !== 'status') return;
        replied = true; ready = true; recovering = true; // a stop may go out meanwhile; a start waits for the recovery
        try { await deps.connected({ running: reply.running, signedIn: reply.signedIn }); } catch (e) { log.error('runner link: recovery after a connect failed', { error: e }); }
        if (sock === s) recovering = false;
      }, () => s.destroy()); // no reply: connect again
    });
    s.on('data', (chunk: Buffer) => {
      let rest = chunk;
      for (let nl = rest.indexOf(NEWLINE); nl !== -1; nl = rest.indexOf(NEWLINE)) {
        const head = rest.subarray(0, nl); rest = rest.subarray(nl + 1);
        if (skipping) skipping = false; // its end: logged already
        else {
          const text = Buffer.concat([pending, head]).toString('utf8'); pending = Buffer.alloc(0);
          try { receive(text); } catch (e) { log.error('runner link: a line could not be handled', { error: e }); } // a database read failed: the next line still is
        }
      }
      if (skipping) return;
      pending = Buffer.concat([pending, rest]);
      if (pending.length > RUNNER_MESSAGE_MAX_BYTES) { log.warn('runner link: dropped a line', { reason: 'too_large' }); pending = Buffer.alloc(0); skipping = true; }
    });
    s.on('error', (e: NodeJS.ErrnoException) => { if (sock === s) log.warn('runner link: connection error', { code: e.code ?? 'unknown' }); });
    s.on('close', () => {
      if (sock === s) {
        sock = null; ready = false;
        for (const [id, w] of waiting) { clearTimeout(w.timer); w.reject(new Error(NOT_CONNECTED)); waiting.delete(id); }
        log.warn('runner link: disconnected');
      }
      // A connection that worked ended, as when the runner restarts: try again at once. One that never got its reply waits first.
      if (!closing) retry = setTimeout(open, replied ? 0 : RUNNER_RECONNECT_MS);
    });
  }

  return {
    attach(e) { const first = events === null; events = e; if (first) open(); },
    async retryHeld() { await Promise.all([...held.keys()].map((taskId) => enqueue(taskId, () => release(taskId, false)))); },
    async startStep(m) { // a new step of the task: a held push is dropped, and what waited behind it reaches the queue
      if (!ready || recovering) throw new Error(NOT_CONNECTED);
      if (held.has(m.taskId)) void enqueue(m.taskId, () => release(m.taskId, true));
      await call({ type: 'start_step', ...m });
    },
    async stopStep(stepId, why) { await call({ type: 'stop_step', stepId, why }); },
    async stopAll(why) { await call({ type: 'stop_all', why }); },
    async runChecks(m) { await call({ type: 'run_checks', ...m }); },
    async status() {
      const r = await call({ type: 'status' });
      if (r.type !== 'status') throw new Error('The runner answered status with an ack.');
      return { running: r.running, signedIn: r.signedIn };
    },
    async cleanup(taskId) {
      if (held.has(taskId)) void enqueue(taskId, () => release(taskId, true));
      // After the task's pushes, but on no chain: a status reply never waits for it. The queue does not wait for it either.
      const p = (chains.get(taskId) ?? Promise.resolve()).then(() => bundles.forget(taskId))
        .catch((e: unknown) => { log.warn('runner link: a task\'s bundles could not be forgotten', { taskId, error: e }); })
        .finally(() => background.delete(p));
      background.add(p);
      await call({ type: 'cleanup', taskId });
    },
    publisher: {
      // The queue's publish goes through effects to here: it answers what is on GitHub. Only the link's own push, of the commit take
      // just accepted, pushes.
      async publish(taskId, branch) {
        if (!pushing.has(taskId)) {
          const head = tasks.lastPushed(taskId);
          if (head === null) throw new Error(`Task ${taskId} has nothing pushed`);
          return { head };
        }
        // Asked in the mirror's queue just before git pushes: a Pause that lands while the bundle is checked, or while the push waits, holds it.
        return { head: await bundles.push(taskId, tasks.repoOf(taskId), branch, () => deps.guard.allows('github_write')) };
      },
    },
    async close() {
      closing = true; clearTimeout(retry);
      sock?.destroy();
      await Promise.allSettled([...chains.values(), ...background]);
    },
  };
}
