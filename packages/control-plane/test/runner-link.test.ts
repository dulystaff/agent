import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import type { Sha, StepName } from '@dulystaff/contract';
import { RUNNER_MESSAGE_MAX_BYTES, type BundleRef, type StartStep } from '@dulystaff/contract/runner';
import { BundleRefused } from '../src/bundles.ts';
import { GuardRefused } from '../src/github.ts';
import type { ApprovalRow } from '../src/decisions.ts';
import type { Log } from '../src/log.ts';
import type { Effect, EffectContext, Effects, RunnerEvents } from '../src/ports.ts';
import { createRunnerLink, type RunnerLink } from '../src/runner-link.ts';
import { serveFakeRunner, type SocketRunner } from './helpers/fake-runner.ts';
import { tempDir } from './helpers/tmp.ts';

const R = 'alex/larch-site';
const BASE = 'a'.repeat(40), C1 = '1'.repeat(40), C2 = '2'.repeat(40);
const BUNDLE: BundleRef = { file: `task-1-${C2}.bundle`, sha256: 'b'.repeat(64), size: 10 };
const T = '2026-12-16T10:00:00.000Z';
const committed = (o: { commit?: Sha; stepId?: number; taskId?: number } = {}) =>
  ({ type: 'committed', stepId: o.stepId ?? 9, taskId: o.taskId ?? 1, commit: o.commit ?? C2, bundle: BUNDLE, restarted: false }) as const;
const stepEnded = (stepId = 9) => ({ type: 'step_ended', stepId, outcome: 'done', report: '{}', lastCommit: C2, planShare: 0.01 }) as const;
const progress = (stepId = 9) => ({ type: 'progress', stepId, at: T, tool: 'Read', target: 'src/footer.ts' }) as const;
const start = (o: Partial<StartStep> = {}): StartStep => ({ stepId: 10, taskId: 1, step: 'coder', agent: 'coder', cli: 'claude', model: 'opus', effort: null,
  tools: ['Read'], maxTurns: 200, reportKind: 'change', inbound: { file: 'b.bundle', sha256: 'c'.repeat(64), size: 1, base: BASE, branch: 'agent/task-1', tip: null },
  fromCommit: BASE, prompt: 'Fix the footer.', budget: { maxPlanShare: 0.05, maxMinutes: 60 }, policy: { tools: ['Read'], allowOnce: [], hash: 'd'.repeat(64) },
  restartSessions: false, ...o });

async function until(ok: () => boolean, what: string): Promise<void> {
  const end = Date.now() + 5_000;
  while (!ok()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 5));
  }
}
const deferred = () => { let release!: () => void; const done = new Promise<void>((r) => { release = r; }); return { done, release }; };

type Status = { running: number[]; signedIn: boolean | null };
interface Knobs {
  steps: Map<number, { taskId: number; step: StepName; running: boolean }>; lastPushed: Map<number, Sha>;
  paused: boolean; refuse: boolean; duringTake: (() => void) | null; ask: boolean;
  pushGate: { done: Promise<void>; release(): void } | null; // each push waits for it; released at the end, so a failed test does not hang close
  forgetGate: { done: Promise<void>; release(): void } | null; // and each forget
  approval: number | null; // the approval the fake decisions hold for the push's card
}

// A link to a fake runner on a socket of its own. Every call the link makes is written to `order`, in the order made: the bundle checks
// (take), the push_branch effect, the push itself, and each event. The effect calls the link's publisher, as the effects module does.
async function setup(t: TestContext, o: { ackMs?: number; socket?: string; before?: (fake: SocketRunner) => void } = {}) {
  const dir = tempDir();
  const fake = await serveFakeRunner(join(dir, 'runner.sock'));
  o.before?.(fake);
  const k: Knobs = { steps: new Map([[9, { taskId: 1, step: 'coder', running: true }]]), lastPushed: new Map([[1, C1]]), paused: false, refuse: false, ask: false,
    duringTake: null, pushGate: null, forgetGate: null, approval: null };
  const order: string[] = []; const logged: string[] = []; const connectedCalls: Status[] = []; const effects: [Effect, EffectContext][] = []; const forgot: number[] = [];
  const committedArgs: unknown[][] = [];
  const keep = (level: string): Log['info'] => (msg, fields) => { logged.push(`${level} ${msg} ${JSON.stringify(fields ?? {})}`); };
  const log: Log = { info: keep('info'), warn: keep('warn'), error: keep('error') };
  let link!: RunnerLink;
  const fakeEffects: Effects = {
    async perform(e, ctx) {
      order.push('push_branch effect'); effects.push([e, ctx]);
      if (k.ask && ctx.approvalId !== k.approval) return { status: 'needs_approval', rule: 'Rule: commit_in_own_worktree is ask in rules.yaml', decision: 5 }; // its card is 5
      try {
        const p = await link.publisher.publish(ctx.taskId!, e.kind === 'push_branch' ? e.ref.slice('refs/heads/'.length) : '');
        return { status: 'done', receipt: 1, data: { sha: p!.head } };
      } catch (err) { // as the effects module answers
        return err instanceof GuardRefused ? { status: 'held', reason: 'paused' } : { status: 'failed', receipt: 1, error: String(err) };
      }
    },
  };
  link = createRunnerLink({
    socket: o.socket ?? join(dir, 'runner.sock'), effects: () => fakeEffects, guard: { allows: (a) => a !== 'github_write' || !k.paused }, log, clock: { now: Date.now },
    ackMs: o.ackMs,
    bundles: {
      inbound: () => Promise.reject(new Error('not used')),
      async take(taskId, repo, b, commit, base, lastPushed) {
        order.push('take'); assert.deepEqual([taskId, repo, b, base], [1, R, BUNDLE, BASE]); assert.equal(lastPushed, k.lastPushed.get(taskId) ?? null);
        k.duringTake?.();
        if (k.refuse) throw new BundleRefused('rewrite', 'its commit does not descend from the last pushed one');
        void commit;
      },
      async push(taskId, _repo, _branch, allowed) { // as Bundles does: it asks `allowed` in the mirror's queue, after its wait there
        await k.pushGate?.done;
        if (allowed && !allowed()) throw new GuardRefused('github_write');
        order.push('push'); k.lastPushed.set(taskId, C2); return C2;
      },
      async forget(taskId) { await k.forgetGate?.done; forgot.push(taskId); },
      async prune() { order.push('prune'); },
    },
    tasks: { repoOf: () => R, baseOf: () => BASE, lastPushed: (id) => k.lastPushed.get(id) ?? null, stepOf: (id) => k.steps.get(id) ?? null },
    decisions: { unusedApproval: (id) => (id === 5 && k.approval !== null ? { id: k.approval } as ApprovalRow : null) },
    async connected(s) { order.push('connected'); connectedCalls.push(s); },
  });
  const events: RunnerEvents = {
    stepStarted: () => { order.push('events.stepStarted'); },
    committed: (...a) => { order.push('events.committed'); committedArgs.push(a); },
    progress: () => { order.push('events.progress'); },
    usage: () => { order.push('events.usage'); },
    unknownAction: () => { order.push('events.unknownAction'); },
    notice: () => { order.push('events.notice'); },
    stepEnded: () => { order.push('events.stepEnded'); },
    checksEnded: () => { order.push('events.checksEnded'); },
    login: () => { order.push('events.login'); },
  };
  link.attach(events);
  t.after(async () => { k.pushGate?.release(); k.forgetGate?.release(); await link.close(); await fake.close(); });
  const ready = () => until(() => connectedCalls.length > 0, 'the link to connect');
  return { link, fake, k, order, logged, connectedCalls, effects, forgot, committedArgs, ready };
}
const count = (order: string[], what: string) => order.filter((x) => x === what).length;

test('after a connect it asks for the status first', async (t) => {
  const { fake } = await setup(t);
  assert.equal((await fake.next()).type, 'status');
});

test('a message that fails its schema, is too large or has an unknown type is dropped and logged', async (t) => {
  const { fake, order, logged, ready } = await setup(t);
  await ready();
  const marker = 'REPORT-TEXT-MARKER';
  fake.write(`${JSON.stringify({ v: 1, type: 'progress', id: 'a', stepId: 9, marker })}\n`);
  fake.write(`${JSON.stringify({ v: 1, type: 'progress', id: 'b', stepId: 9, at: T, tool: 'Read', target: marker.repeat(RUNNER_MESSAGE_MAX_BYTES / marker.length + 1) })}\n`);
  fake.write(`${JSON.stringify({ v: 1, type: 'cleanup', id: 'c', taskId: 1, marker })}\n`); // a type only the control plane sends
  fake.send(progress()); // and a good line after them is read
  await until(() => order.includes('events.progress'), 'the good line');
  assert.deepEqual(order, ['connected', 'events.progress']);
  const dropped = logged.filter((l) => l.includes('dropped a line'));
  assert.deepEqual(dropped.map((l) => /"reason":"(\w+)"/.exec(l)?.[1]), ['field', 'too_large', 'type']);
  assert.equal(logged.some((l) => l.includes(marker)), false);
});

test('startStep resolves on an ack, and rejects on a refusal or on no ack in time', async (t) => {
  const { link, fake, ready } = await setup(t, { ackMs: 300 });
  await ready();
  await link.startStep(start());
  assert.equal(fake.last('start_step')?.type, 'start_step');
  fake.ack = { ok: false, reason: 'signed_out' };
  await assert.rejects(link.startStep(start()), /signed_out/);
  fake.ack = null;
  await assert.rejects(link.startStep(start()), /did not answer start_step/);
});

test('a committed bundle that passes its checks is pushed before anything else of that task', async (t) => {
  const { fake, order, effects, committedArgs, ready } = await setup(t);
  await ready();
  fake.send(committed()); fake.send(stepEnded());
  await until(() => order.includes('events.stepEnded'), 'the step to end');
  assert.deepEqual(order, ['connected', 'take', 'push_branch effect', 'push', 'events.committed', 'events.stepEnded']);
  assert.deepEqual(effects.map(([e, ctx]) => [e, ctx.taskId, ctx.head]), [[{ kind: 'push_branch', repo: R, ref: 'refs/heads/agent/task-1', force: false }, 1, C2]]);
  assert.deepEqual(committedArgs, [[9, C2, false]]);
  await until(() => fake.last('pushed') !== undefined, 'pushed');
  const p = fake.last('pushed');
  assert.deepEqual(p?.type === 'pushed' && [p.taskId, p.commit], [1, C2]);
});

test('a committed bundle that fails its checks is not pushed, and the task\'s later messages still arrive', async (t) => {
  const { fake, k, order, ready } = await setup(t);
  await ready();
  k.refuse = true;
  fake.send(committed()); fake.send(stepEnded());
  await until(() => order.includes('events.stepEnded'), 'the step to end');
  assert.deepEqual(order, ['connected', 'take', 'events.stepEnded']);
  assert.equal(fake.last('pushed'), undefined);
});

test('a commit whose step no longer runs is not pushed', async (t) => {
  const { fake, k, order, logged, ready } = await setup(t);
  await ready();
  k.steps.set(9, { taskId: 1, step: 'coder', running: false });
  fake.send(committed()); fake.send(stepEnded());
  await until(() => order.includes('events.stepEnded'), 'the step end, which the queue drops itself');
  assert.deepEqual(order, ['connected', 'events.stepEnded']);
  assert.equal(logged.filter((l) => l.includes('not pushed')).length, 1);
});

test('a message whose taskId is not its step\'s task is dropped and logged, and nothing is pushed', async (t) => {
  const { fake, order, logged, ready } = await setup(t);
  await ready();
  fake.send(committed({ taskId: 2 })); // step 9 is task 1's
  fake.send({ type: 'checks_ended', stepId: 9, taskId: 2, head: C2, checks: [], testsWeakened: false, files: [] });
  fake.send(progress());
  await until(() => order.includes('events.progress'), 'the next message');
  assert.deepEqual(order, ['connected', 'events.progress']);
  assert.equal(logged.filter((l) => l.includes('its step\'s')).length, 2);
});

test('a commit from a step that is not a coder step is not pushed', async (t) => {
  const { fake, k, order, logged, ready } = await setup(t);
  await ready();
  k.steps.set(9, { taskId: 1, step: 'verifier_1', running: true });
  fake.send(committed()); fake.send(progress());
  await until(() => order.includes('events.progress'), 'the next message');
  assert.deepEqual(order, ['connected', 'events.progress']);
  assert.equal(logged.filter((l) => l.includes('not pushed')).length, 1);
});

test('status() resolves only after the pushes of the committed messages that came before its reply; login and usage do not wait', async (t) => {
  const { link, fake, k, order, ready } = await setup(t);
  await ready();
  const gate = deferred(); k.pushGate = gate;
  fake.send(committed());
  await until(() => order.includes('push_branch effect'), 'the push to start');
  const status = link.status().then((s) => { order.push('status'); return s; });
  fake.send({ type: 'login', signedIn: false, until: null });
  await until(() => order.includes('events.login'), 'the login');
  await new Promise((r) => setTimeout(r, 100));
  assert.deepEqual(order, ['connected', 'take', 'push_branch effect', 'events.login']);
  gate.release();
  assert.deepEqual(await status, { running: [], signedIn: true });
  assert.deepEqual(order.slice(-3), ['push', 'events.committed', 'status']);
});

test('on every connect, the status reply goes to connected(), after the pushes that came before it', async (t) => {
  const gate = deferred();
  const { fake, k, order, connectedCalls } = await setup(t, { before: (f) => {
    f.statusReply = { running: [3], signedIn: true };
    f.onConnect = () => f.send(committed()); // the runner sends its unpushed commit again on every new connection, before anything else
  } });
  k.pushGate = gate; k.lastPushed.set(1, C1);
  await until(() => order.includes('push_branch effect'), 'the push');
  await new Promise((r) => setTimeout(r, 100));
  assert.deepEqual(connectedCalls, [], 'the reply waits for the push');
  gate.release();
  await until(() => connectedCalls.length === 1, 'connected');
  k.lastPushed.set(1, C1); // as if GitHub had not got it: the commit sent again is pushed again
  await fake.restart();
  await until(() => connectedCalls.length === 2, 'connected again');
  assert.deepEqual(connectedCalls, [{ running: [3], signedIn: true }, { running: [3], signedIn: true }]);
  assert.deepEqual(order.filter((x) => x === 'push' || x === 'connected'), ['push', 'connected', 'push', 'connected']);
});

test('held by a Pause, a push waits, and goes out before the task\'s next message once the Pause ends', async (t) => {
  const { fake, k, order, committedArgs, ready } = await setup(t);
  await ready();
  k.paused = true;
  fake.send(committed()); fake.send(progress());
  await until(() => order.includes('events.progress'), 'the next message');
  assert.deepEqual(order, ['connected', 'events.progress'], 'nothing is taken or pushed while paused');
  k.paused = false;
  fake.send(stepEnded());
  await until(() => order.includes('events.stepEnded'), 'the step to end');
  assert.deepEqual(order.slice(2), ['take', 'push_branch effect', 'push', 'events.committed', 'events.stepEnded']);
  assert.deepEqual(committedArgs, [[9, C2, false]]);
});

test('a Pause that lands while the bundle is checked holds the push too: the link asks before every push', async (t) => {
  const { fake, k, order, ready } = await setup(t);
  await ready();
  k.duringTake = () => { k.paused = true; };
  fake.send(committed()); fake.send(progress());
  await until(() => order.includes('events.progress'), 'the next message');
  assert.deepEqual(order, ['connected', 'take', 'push_branch effect', 'events.progress']);
  assert.equal(fake.last('pushed'), undefined);
});

test('held by a Pause, a push waits; when a new step of the task starts, the held bundle is dropped', async (t) => {
  const { link, fake, k, order, ready } = await setup(t);
  await ready();
  k.paused = true;
  fake.send(committed()); fake.send(progress());
  await until(() => order.includes('events.progress'), 'the held push');
  k.paused = false;
  await link.startStep(start({ stepId: 10, taskId: 1 }));
  fake.send(progress()); // step 9 is still marked running here: only the drop keeps its commit from going out
  await until(() => count(order, 'events.progress') === 2, 'the next message');
  assert.deepEqual(order, ['connected', 'events.progress', 'events.progress']);
  assert.equal(fake.last('pushed'), undefined);
});

test('the publisher answers the last pushed head without pushing again', async (t) => {
  const { link, k, order, ready } = await setup(t);
  await ready();
  k.lastPushed.set(1, C2);
  assert.deepEqual(await link.publisher.publish(1, 'agent/task-1'), { head: C2 });
  assert.equal(order.includes('push'), false);
  await assert.rejects(link.publisher.publish(2, 'agent/task-2'), /nothing pushed/);
});

test('a commit the control plane pushed already is answered with pushed again, and is not pushed twice', async (t) => {
  const { fake, k, order, ready } = await setup(t);
  await ready();
  k.lastPushed.set(1, C2); k.steps.set(9, { taskId: 1, step: 'coder', running: false }); // the runner's pushed was lost, and its step has ended
  fake.send(committed());
  await until(() => fake.last('pushed') !== undefined, 'pushed');
  const p = fake.last('pushed');
  assert.deepEqual(p?.type === 'pushed' && [p.taskId, p.commit], [1, C2]);
  assert.deepEqual(order, ['connected']);
});

test('cleanup asks the runner to clean up and forgets the task\'s bundles', async (t) => {
  const { link, fake, forgot, ready } = await setup(t);
  await ready();
  await link.cleanup(1);
  const c = fake.last('cleanup');
  assert.deepEqual(c?.type === 'cleanup' && c.taskId, 1);
  await until(() => forgot.length === 1, 'forget');
  assert.deepEqual(forgot, [1]);
});

test('while the runner is not connected, every RunnerPort call rejects', async (t) => {
  const { link } = await setup(t, { socket: join(tempDir(), 'nothing-here.sock') });
  for (const call of [() => link.startStep(start()), () => link.stopStep(9, 'stop'), () => link.stopAll('pause'), () => link.status(),
    () => link.runChecks({ stepId: 11, taskId: 1, base: BASE, head: C2, kind: 'behaviour', tests: [], inbound: start().inbound, repo: { install: null, test: 'npm test', newTests: null, docsBuild: null } }),
    () => link.cleanup(1)]) {
    await assert.rejects(call(), /not connected/);
  }
});

test('a Pause that lands while the push waits in the mirror\'s queue holds it: the link gives the push its guard', async (t) => {
  const { fake, k, order, ready } = await setup(t);
  await ready();
  const gate = deferred(); k.pushGate = gate;
  fake.send(committed()); fake.send(progress());
  await until(() => order.includes('push_branch effect'), 'the push to wait');
  k.paused = true; gate.release();
  await until(() => order.includes('events.progress'), 'the next message');
  assert.deepEqual(order, ['connected', 'take', 'push_branch effect', 'events.progress']);
  assert.equal(fake.last('pushed'), undefined);
});

test('retryHeld sends a push the Pause held, with no new message from the runner', async (t) => {
  const { link, fake, k, order, committedArgs, ready } = await setup(t);
  await ready();
  k.paused = true;
  fake.send(committed()); fake.send(progress());
  await until(() => order.includes('events.progress'), 'the held push');
  link.retryHeld(); // still paused: it stays held
  await new Promise((r) => setTimeout(r, 50));
  assert.deepEqual(order, ['connected', 'events.progress']);
  k.paused = false;
  link.retryHeld(); // Resume
  await until(() => order.includes('events.committed'), 'the push');
  assert.deepEqual(order.slice(2), ['take', 'push_branch effect', 'push', 'events.committed']);
  assert.deepEqual(committedArgs, [[9, C2, false]]);
  await until(() => fake.last('pushed') !== undefined, 'pushed');
});

test('a push the Charter asks for waits on its card, and goes out with the approval once it is approved', async (t) => {
  const { link, fake, k, order, effects, ready } = await setup(t);
  await ready();
  k.ask = true;
  fake.send(committed()); fake.send(progress());
  await until(() => order.includes('events.progress'), 'the card');
  assert.deepEqual(order, ['connected', 'take', 'push_branch effect', 'events.progress']);
  k.approval = 77; // approved with Face ID
  link.retryHeld();
  await until(() => order.includes('events.committed'), 'the push');
  assert.deepEqual(order.slice(4), ['take', 'push_branch effect', 'push_branch effect', 'push', 'events.committed']);
  assert.deepEqual(effects.map(([, ctx]) => ctx.approvalId), [undefined, undefined, 77]);
});

test('a status reply does not wait for a cleanup\'s forget, and the link prunes nothing', async (t) => {
  const { link, k, order, forgot, ready } = await setup(t);
  await ready();
  const gate = deferred(); k.forgetGate = gate;
  await link.cleanup(1);
  const timedOut = new Promise((_, reject) => { setTimeout(() => reject(new Error('the status reply waited for the forget')), 1_000); });
  assert.deepEqual(await Promise.race([link.status(), timedOut]), { running: [], signedIn: true });
  assert.deepEqual(forgot, [], 'the forget still waits');
  gate.release();
  await until(() => forgot.length === 1, 'forget');
  assert.equal(order.includes('prune'), false);
});
