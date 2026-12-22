// The policy socket the hook asks about every tool call (docs/design.md, "The policy hook"). One JSON question per line, from hook.ts;
// one answer per line, {"decision":"allow"} or {"decision":"deny","reason":"..."}. The hook asks even when it will deny anyway, so every
// denial of a registered session is counted here. It decides from the table of the step the session runs (start_step's policy), and
// the hook's own staticDeny stands, apart from the one an allowance lifts. The control plane checks every effect again itself. Each denial
// of a registered session is also a refusal on the ledger (refusals.ts), and the registry keeps those for Sessions to add the other layers'.
import { createHash } from 'node:crypto';
import { chmodSync, lstatSync, mkdirSync, unlinkSync } from 'node:fs';
import { createServer, type Socket } from 'node:net';
import { dirname } from 'node:path';
import type { PolicyTable } from '@dulystaff/contract/runner';
import type { Clock } from './clock.ts';
import { DENIALS_IN_A_ROW, DENIALS_PER_TASK, POLICY_LINE_MAX_CHARS } from './constants.ts';
import type { PolicyQuestion } from './hook.ts';
import type { Link } from './link.ts';
import type { Log } from './log.ts';
import { createRefusals, type Refusals } from './refusals.ts';

export interface PolicyOptions {
  socket: string; send: Link['send']; log: Log; clock: Pick<Clock, 'now'>;
  // The task's denial count, kept where the workspace keeps the task's state (main passes its taskState).
  state: { read(taskId: number): { denials: number }; update(taskId: number, patch: { denials: number }): void };
}

export interface PolicyRegistry {
  // A session runs one step with the table its start_step carried. A restarted session of the same step is registered again. Throws,
  // registering nothing, when the table's hash does not match its content.
  register(sessionId: string, s: { stepId: number; taskId: number; table: PolicyTable }): void;
  unregister(sessionId: string): void;
  // Called once for a step, when it reaches a denial cap: Sessions ends it as denied (Task 13). From then on every call of that session is denied.
  onLimit(f: (stepId: number) => void): void;
  refusals: Refusals; // every step's refusals: the hook's go in here, and Sessions adds a deny rule's and the sandbox's
  close(): Promise<void>;
}

// hook.ts's words for the one static denial an allowance may lift; a test runs the real hook against this socket and holds them equal.
const UNKNOWN = 'unknown tool: ';
const NOT_STARTED = 'This session was not started by the runner.';
const ENDING = 'This step has reached its limit of denied calls and is ending.';
const NOT_UNDERSTOOD = 'The policy did not understand the question.';
const KEYS = ['v', 'event', 'sessionId', 'toolUseId', 'tool', 'target', 'staticDeny'];

// The hash the control plane gives a table: SHA-256 of the canonical JSON of tools and allowOnce, keys sorted and no spaces. For two lists
// of strings that is exactly what JSON.stringify writes here.
const tableHash = (t: PolicyTable): string => createHash('sha256').update(JSON.stringify({ allowOnce: t.allowOnce, tools: t.tools })).digest('hex');

type Answer = { decision: 'allow' } | { decision: 'deny'; reason: string };
const ALLOW: Answer = { decision: 'allow' };
const deny = (reason: string): Answer => ({ decision: 'deny', reason });

// Exactly the seven fields of a PolicyQuestion, each of its type; anything else is not the hook's question.
function parseQuestion(line: string): PolicyQuestion | null {
  let v: unknown;
  try { v = JSON.parse(line); } catch { return null; }
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return null;
  const q = v as Record<string, unknown>;
  const text = (k: string) => typeof q[k] === 'string' && q[k] !== '';
  const ok = Object.keys(q).length === KEYS.length && KEYS.every((k) => Object.hasOwn(q, k)) && q['v'] === 1
    && (q['event'] === 'PreToolUse' || q['event'] === 'PreSkillShellCommand') && text('sessionId') && text('toolUseId') && text('tool')
    && typeof q['target'] === 'string' && (q['staticDeny'] === null || typeof q['staticDeny'] === 'string');
  return ok ? (q as unknown as PolicyQuestion) : null;
}

interface Session { stepId: number; taskId: number; table: PolicyTable; inRow: number; limited: boolean }
// What a step has used, kept for the process even when its session is restarted: toolUseId per tool allowed once, and the tools told once.
interface StepMemory { used: Map<string, string>; told: Set<string> }

export async function servePolicy(o: PolicyOptions): Promise<PolicyRegistry> {
  const { socket, log } = o;
  mkdirSync(dirname(socket), { recursive: true, mode: 0o700 });
  chmodSync(dirname(socket), 0o700); // mkdir's mode is cut by the umask, and the folder may be there already
  // A socket left by a runner that was killed would refuse the bind. Anything else at the path is left alone, and the bind fails on it.
  try { if (lstatSync(socket).isSocket()) unlinkSync(socket); } catch { /* nothing there */ }

  const sessions = new Map<string, Session>();
  const memory = new Map<number, StepMemory>();
  const listeners: ((stepId: number) => void)[] = [];
  const refusals = createRefusals(o.send, o.clock);

  function allowed(s: Session, q: PolicyQuestion): Answer {
    s.inRow = 0;
    o.send({ type: 'progress', stepId: s.stepId, at: new Date(o.clock.now()).toISOString(), tool: q.tool, target: q.target });
    return ALLOW;
  }

  // A denial of a registered session. At a cap the step ends, and the task's count starts again: a denied step is followed only by the
  // owner's Stop (the task ends) or "Try more" (a new step that gets the full cap again), so the reset needs no field in start_step.
  // A task state that cannot be read ends the step too, and a count the disk refuses stays in memory: the caps never turn off.
  function denied(s: Session, why: string): Answer {
    s.inRow += 1;
    let cap: 'in_a_row' | 'per_task' | 'no_state' | null;
    try {
      const total = o.state.read(s.taskId).denials + 1;
      cap = s.inRow >= DENIALS_IN_A_ROW ? 'in_a_row' : total >= DENIALS_PER_TASK ? 'per_task' : null;
      void o.state.update(s.taskId, { denials: cap === null ? total : 0 }); // a read sees it at once; the answer does not wait for the disk
    } catch (e) {
      log.error('cannot count a denial', { taskId: s.taskId, error: e instanceof Error ? e.name : 'unknown' });
      cap = 'no_state';
    }
    if (cap !== null) {
      s.limited = true;
      log.info('denial cap reached', { stepId: s.stepId, taskId: s.taskId, cap });
      for (const f of listeners) { try { f(s.stepId); } catch (e) { log.error('a limit listener failed', { error: e instanceof Error ? e.name : 'unknown' }); } }
    }
    return deny(why);
  }

  function decide(q: PolicyQuestion): Answer {
    const s = sessions.get(q.sessionId);
    if (s === undefined) return deny(NOT_STARTED); // not counted: it belongs to no step
    const a = judge(s, q);
    if (a.decision === 'deny') refusals.add(s.stepId, q.toolUseId, 'hook', q.tool, q.target);
    return a;
  }
  function judge(s: Session, q: PolicyQuestion): Answer {
    if (s.limited) return deny(ENDING);
    const mem = memory.get(s.stepId) ?? { used: new Map(), told: new Set() };
    memory.set(s.stepId, mem);
    const unknown = q.staticDeny === `${UNKNOWN}${q.tool}`; // the only static denial an allowance lifts: never `runs claude`, never one inside .git
    const once = unknown && s.table.allowOnce.includes(q.tool);
    if (once && (mem.used.get(q.tool) ?? q.toolUseId) === q.toolUseId) { // one use for each allowance; the same call asked again is that use
      mem.used.set(q.tool, q.toolUseId);
      return allowed(s, q);
    }
    if (unknown && !mem.told.has(q.tool)) {
      mem.told.add(q.tool);
      o.send({ type: 'unknown_action', stepId: s.stepId, tool: q.tool });
    }
    if (once) return denied(s, `The one-time allowance for ${q.tool} was used already.`);
    if (q.staticDeny !== null) return denied(s, q.staticDeny);
    if (!s.table.tools.includes(q.tool)) return denied(s, `${q.tool} is not one of this step's tools.`);
    return allowed(s, q);
  }

  function answer(line: string): string {
    let a: Answer;
    const q = line.length > POLICY_LINE_MAX_CHARS ? null : parseQuestion(line);
    if (q === null) { // the reason only, never the line
      log.warn('dropped a question', { reason: line.length > POLICY_LINE_MAX_CHARS ? 'too_large' : 'invalid' });
      a = deny(NOT_UNDERSTOOD);
    } else {
      try { a = decide(q); } catch (e) {
        log.error('could not decide', { error: e instanceof Error ? e.name : 'unknown' }); // never its message: it may hold a path
        a = deny('The policy could not decide.');
      }
    }
    return `${JSON.stringify(a)}\n`;
  }

  const connections = new Set<Socket>();
  const server = createServer((sock) => {
    connections.add(sock);
    sock.setEncoding('utf8');
    let pending = ''; // the start of a line whose newline has not come
    sock.on('data', (chunk: string) => {
      pending += chunk;
      for (let nl = pending.indexOf('\n'); nl !== -1; nl = pending.indexOf('\n')) {
        const line = pending.slice(0, nl);
        pending = pending.slice(nl + 1);
        if (sock.writable) sock.write(answer(line));
      }
      if (pending.length > POLICY_LINE_MAX_CHARS) { // no newline yet and already too long: it is not the hook's question
        sock.end(answer(pending));
        pending = '';
      }
    });
    sock.on('error', (e: NodeJS.ErrnoException) => log.warn('connection error', { code: e.code ?? 'unknown' }));
    sock.on('close', () => connections.delete(sock));
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(socket, () => { server.off('error', reject); resolve(); });
  });
  server.on('error', (e: NodeJS.ErrnoException) => log.error('socket error', { code: e.code ?? 'unknown' }));
  chmodSync(socket, 0o600); // until now it has the umask's mode; the folder (0700) keeps everyone else out meanwhile

  let closing: Promise<void> | undefined;
  return {
    register: (sessionId, s) => {
      if (s.table.hash !== tableHash(s.table)) throw new Error('The step\'s policy table does not match its hash');
      sessions.set(sessionId, { ...s, inRow: 0, limited: false });
    },
    unregister: (sessionId) => { sessions.delete(sessionId); },
    onLimit: (f) => { listeners.push(f); },
    refusals,
    close: () => (closing ??= new Promise<void>((resolve) => { for (const c of connections) c.destroy(); server.close(() => resolve()); })), // closing the server removes the socket file
  };
}
