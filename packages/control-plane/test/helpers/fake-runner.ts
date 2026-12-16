import { randomUUID } from 'node:crypto';
import { createServer, type Socket } from 'node:net';
import type { Sha } from '@dulystaff/contract';
import { encodeRunnerLine, parseRunnerLine, type Ack, type FromControlPlane, type FromRunner, type Unenveloped } from '@dulystaff/contract/runner';
import type { BranchPublisher, CheckResult, Effect, EffectContext, EffectResult, Effects, RunChecks, RunnerEvents, RunnerPort, StartStep, StepOutcome, StopWhy } from '../../src/ports.ts';

// Every effect answers done: issues and PRs get rising numbers. `before` runs first, for a test that acts while an effect is in flight
// (a promise it returns holds the effect until it settles); `reply` overrides the answer. `results` holds each answer, in call order.
export interface FakeEffects extends Effects {
  calls: Effect[]; contexts: EffectContext[]; results: EffectResult[];
  before: ((e: Effect, ctx: EffectContext) => void | Promise<void>) | null; reply: ((e: Effect) => EffectResult | null) | null;
}
export function fakeEffects(): FakeEffects {
  let receipt = 0, number = 0;
  const f: FakeEffects = {
    calls: [], contexts: [], results: [], before: null, reply: null,
    async perform(effect, ctx) {
      f.calls.push(effect); f.contexts.push(ctx);
      await f.before?.(effect, ctx);
      const r: EffectResult = f.reply?.(effect)
        ?? { status: 'done', receipt: ++receipt, data: effect.kind === 'open_issue' || effect.kind === 'open_pr' ? { number: ++number } : {} };
      f.results.push(r);
      return r;
    },
  };
  return f;
}

export interface FakePublisher extends BranchPublisher { head: Sha; calls: [number, string][] }
export function fakePublisher(head: Sha): FakePublisher {
  const p: FakePublisher = { head, calls: [], async publish(taskId, branch) { p.calls.push([taskId, branch]); return { head: p.head }; } };
  return p;
}

// Records what the queue asks of the runner, and plays the runner's messages back. `onStart` runs inside startStep, for a test that
// acts while a start is in flight.
export interface FakeRunner extends RunnerPort {
  started: StartStep[]; stopped: [number, StopWhy][]; stoppedAll: StopWhy[]; checks: RunChecks[]; cleaned: number[];
  statusReply: { running: number[]; signedIn: boolean | null };
  onStart: ((m: StartStep) => void) | null;
  attach(e: RunnerEvents): void;
  // The runner link pushes a commit and only then reports it (committed), before the step's end. planShare: the share of the plan week the step used.
  end(stepId: number, outcome: StepOutcome, report: object | string, lastCommit?: Sha, planShare?: number | null): void;
  // checks: the lines to send, in place of the one line `pass` makes
  checksEnded(taskId: number, head: Sha, pass: boolean, o?: { files?: string[]; testsWeakened?: boolean; checks?: CheckResult[] }): void;
  login(signedIn: boolean, until?: string | null): void;
}
export function fakeRunner(): FakeRunner {
  let events: RunnerEvents | null = null;
  const on = () => { if (!events) throw new Error('fakeRunner: attach the queue\'s events first'); return events; };
  const r: FakeRunner = {
    started: [], stopped: [], stoppedAll: [], checks: [], cleaned: [], statusReply: { running: [], signedIn: true }, onStart: null,
    async startStep(m) { r.started.push(m); r.onStart?.(m); },
    async stopStep(stepId, why) { r.stopped.push([stepId, why]); },
    async stopAll(why) { r.stoppedAll.push(why); },
    async status() { return r.statusReply; },
    async runChecks(m) { r.checks.push(m); },
    async cleanup(taskId) { r.cleaned.push(taskId); },
    attach(e) { events = e; },
    end(stepId, outcome, report, lastCommit, planShare = 0.01) {
      if (lastCommit) on().committed(stepId, lastCommit, false);
      on().stepEnded({ stepId, outcome, report: typeof report === 'string' ? report : JSON.stringify(report), lastCommit: lastCommit ?? null, planShare });
    },
    checksEnded(taskId, head, pass, o = {}) {
      on().checksEnded({ taskId, head, checks: o.checks ?? [{ name: 'tests', pass, preExisting: false, detail: pass ? 'all pass' : 'test/footer.test.ts failed' }],
        testsWeakened: o.testsWeakened ?? false, files: o.files ?? ['src/footer.ts'] });
    },
    login(signedIn, until = null) { on().login(signedIn, until); },
  };
  return r;
}

// The runner's end of the socket, for the runner link: it serves the protocol on a unix socket, checks every line the control plane
// sends, answers each status with statusReply and acks the rest with `ack` (null: no ack at all). onConnect runs on each new
// connection before anything is read, as the runner sends its unpushed commits again there.
export interface SocketRunner {
  received: FromControlPlane[];
  next(): Promise<FromControlPlane>; // the next message the control plane sent, in order
  last(type: FromControlPlane['type']): FromControlPlane | undefined;
  send(m: Unenveloped<FromRunner>): void;
  write(text: string): void; // a raw line, to the current connection
  statusReply: { running: number[]; signedIn: boolean | null };
  ack: Ack | null;
  onConnect: (() => void) | null;
  connections: number;
  restart(statusReply?: { running: number[]; signedIn: boolean | null }): Promise<void>; // ends the connection, as a runner that restarts
  close(): Promise<void>;
}
export async function serveFakeRunner(socket: string): Promise<SocketRunner> {
  let current: Socket | null = null; let read = 0;
  const all = new Set<Socket>();
  const f: SocketRunner = {
    received: [], statusReply: { running: [], signedIn: true }, ack: { ok: true, reason: null }, onConnect: null, connections: 0,
    async next() {
      const end = Date.now() + 10_000;
      while (f.received.length <= read) {
        if (Date.now() > end) throw new Error('no message from the control plane');
        await new Promise((r) => setTimeout(r, 5));
      }
      return f.received[read++]!;
    },
    last: (type) => f.received.filter((m) => m.type === type).at(-1),
    send(m) { f.write(encodeRunnerLine({ v: 1, id: randomUUID(), ...m } as FromRunner)); },
    write(text) { if (!current) throw new Error('fakeRunner: no control plane connected'); current.write(text); },
    async restart(statusReply) {
      if (statusReply) f.statusReply = statusReply;
      const was = current; was?.destroy();
      if (was) await new Promise<void>((r) => { if (was.closed) r(); else was.once('close', () => r()); });
    },
    close: () => new Promise<void>((r) => { for (const s of all) s.destroy(); server.close(() => r()); }),
  };
  const server = createServer((sock) => {
    current = sock; f.connections++; all.add(sock);
    sock.on('close', () => { all.delete(sock); if (current === sock) current = null; });
    sock.on('error', () => {});
    f.onConnect?.();
    let buf = '';
    sock.setEncoding('utf8');
    sock.on('data', (chunk: string) => {
      buf += chunk;
      for (let i = buf.indexOf('\n'); i !== -1; i = buf.indexOf('\n')) {
        const line = buf.slice(0, i); buf = buf.slice(i + 1);
        const r = parseRunnerLine(line, 'control_plane');
        if (!r.ok) throw new Error(`the control plane sent a line the runner would refuse (${r.reason})`);
        const m = r.msg as FromControlPlane;
        f.received.push(m);
        if (m.type === 'status') f.send({ type: 'status', re: m.id, ...f.statusReply });
        else if (f.ack) f.send({ type: 'ack', re: m.id, ...f.ack });
      }
    });
  });
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(socket, () => resolve()); });
  return f;
}
