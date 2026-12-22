import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { RUNNER_MESSAGE_MAX_BYTES, encodeRunnerLine, type Ack, type FromControlPlane } from '@dulystaff/contract/runner';
import { RUNNER_OUTBOX_MAX } from '../src/constants.ts';
import { serveLink, type Link } from '../src/link.ts';
import { createLog } from '../src/log.ts';
import { createWorkspace } from '../src/workspace.ts';
import { connectPeer, tempDir, testConfig, until } from './helpers.ts';

type Handle = (m: FromControlPlane) => Promise<Ack>;
const OK: Ack = { ok: true, reason: null };
const T = '2026-12-15T10:00:00.000Z';
const cleanup = (id: string, taskId = 7): FromControlPlane => ({ v: 1, type: 'cleanup', id, taskId });
const progress = (i: number) => ({ type: 'progress', stepId: 1, at: T, tool: 'Read', target: String(i) }) as const;
// Each task's state file, in the folder a runner's workspace keeps it in. A second call on the same folder is a runner that restarted.
const stateIn = (dir: string) => createWorkspace(testConfig(dir), createLog(null), async () => []).taskState;

// A link on a socket in a folder of its own, and the log it writes to. Removed when the test ends.
async function setup(t: TestContext, o: { handle?: Handle; status?: () => { running: number[]; signedIn: boolean | null } } = {}) {
  const dir = tempDir();
  const socket = join(dir, 'share', 'runner.sock');
  const logFile = join(dir, 'runner.log');
  const handled: FromControlPlane[] = [];
  const state = stateIn(dir);
  const link = await serveLink({
    socket, log: createLog(logFile), state,
    handle: o.handle ?? (async (m) => { handled.push(m); return OK; }),
    status: o.status ?? (() => ({ running: [4], signedIn: true })),
  });
  t.after(async () => { await link.close(); rmSync(dir, { recursive: true, force: true }); });
  return { dir, socket, link, handled, state, logText: () => (existsSync(logFile) ? readFileSync(logFile, 'utf8') : '') };
}

test('the socket is made 0660 in a folder the runner made 0750', async (t) => {
  const { socket } = await setup(t);
  assert.equal(statSync(socket).mode & 0o777, 0o660);
  assert.equal(statSync(dirname(socket)).mode & 0o777, 0o750);
});

test('a folder that is there already is set to 0750 too', async (t) => {
  const dir = tempDir();
  const socket = join(dir, 'share', 'runner.sock');
  mkdirSync(dirname(socket), { mode: 0o700 });
  const link = await serveLink({ socket, log: createLog(null), state: stateIn(dir), handle: async () => OK, status: () => ({ running: [], signedIn: null }) });
  t.after(async () => { await link.close(); rmSync(dir, { recursive: true, force: true }); });
  assert.equal(statSync(dirname(socket)).mode & 0o777, 0o750);
});

test('every control-plane message but status gets an ack with its ID; a bad line gets none and is logged with its reason', async (t) => {
  const { socket, logText } = await setup(t);
  const cp = await connectPeer(socket);
  cp.write(encodeRunnerLine({ v: 1, type: 'cleanup', id: 'c1', taskId: 7 }));
  const { id, ...ack } = await cp.next();
  assert.match(id, /^[A-Za-z0-9-]{1,64}$/);
  assert.deepEqual(ack, { v: 1, type: 'ack', re: 'c1', ok: true, reason: null });
  cp.write('{"v":1,"type":"cleanup","id":"c2"}\n');
  assert.equal(await cp.nothingFor(200), true);
  assert.match(logText(), /dropped.*field/);
});

test('every kind of bad line is logged with its reason and never with its content', async (t) => {
  const { socket, logText } = await setup(t);
  const cp = await connectPeer(socket);
  const marker = 'PROMPT-TEXT-MARKER';
  const bad: [string, string][] = [
    [`not json ${marker}`, 'not_json'],
    [JSON.stringify({ v: 2, type: 'status', id: 'a', marker }), 'version'],
    [JSON.stringify({ v: 1, type: 'ack', id: 'a', re: 'x', ok: true, reason: null, marker }), 'type'], // a type only the runner sends
    [JSON.stringify({ v: 1, type: 'cleanup', id: 'a', taskId: 1, marker }), 'field'],
    [JSON.stringify({ v: 1, type: 'cleanup', id: 'a', taskId: 1, marker: marker + 'x'.repeat(RUNNER_MESSAGE_MAX_BYTES) }), 'too_large'],
  ];
  for (const [line] of bad) cp.write(line + '\n');
  assert.equal(await cp.nothingFor(500), true);
  const log = logText();
  for (const [, reason] of bad) assert.match(log, new RegExp(`dropped.*"reason":"${reason}"`), reason);
  assert.equal(log.includes(marker), false);
});

test('a line that passes RUNNER_MESSAGE_MAX_BYTES before its newline is dropped and logged at once, and the next line is read', async (t) => {
  const { socket, logText, handled } = await setup(t);
  const cp = await connectPeer(socket);
  cp.write('x'.repeat(RUNNER_MESSAGE_MAX_BYTES + 10)); // no newline yet
  assert.equal(await cp.nothingFor(300), true);
  assert.match(logText(), /dropped.*"reason":"too_large"/); // logged before the newline arrived
  cp.write('x'.repeat(100_000)); // more of the same line: dropped, not logged again
  cp.write('\n' + encodeRunnerLine(cleanup('c9')));
  assert.equal((await cp.next()).type, 'ack');
  assert.equal(logText().match(/dropped/g)?.length, 1);
  assert.deepEqual(handled.map((m) => m.id), ['c9']);
});

test('a line of exactly RUNNER_MESSAGE_MAX_BYTES is read', async (t) => {
  const { socket, handled } = await setup(t);
  const cp = await connectPeer(socket);
  const step = (prompt: string): FromControlPlane => ({ v: 1, type: 'start_step', id: 'st', stepId: 1, taskId: 1, step: 'coder', agent: 'coder', cli: 'claude',
    model: 'opus', effort: null, tools: ['Read'], maxTurns: 200, reportKind: 'change',
    inbound: { file: 'b.bundle', sha256: 'c'.repeat(64), size: 1, base: 'a'.repeat(40), branch: 'agent/larch-site/1', tip: null },
    fromCommit: 'a'.repeat(40), prompt, budget: { maxPlanShare: 0.1, maxMinutes: 60 }, policy: { tools: ['Read'], allowOnce: [], hash: 'd'.repeat(64) }, restartSessions: false });
  const full = JSON.stringify(step('x'.repeat(RUNNER_MESSAGE_MAX_BYTES - Buffer.byteLength(JSON.stringify(step(''))))));
  assert.equal(Buffer.byteLength(full), RUNNER_MESSAGE_MAX_BYTES);
  cp.write(full + '\n');
  assert.equal((await cp.next()).type, 'ack');
  assert.deepEqual(handled.map((m) => m.type), ['start_step']);
});

test('status is answered with the running steps and the login state, and gets no ack', async (t) => {
  const { socket, handled } = await setup(t);
  const cp = await connectPeer(socket);
  cp.send({ v: 1, type: 'status', id: 's1' });
  const { id, ...reply } = await cp.next();
  assert.match(id, /^[A-Za-z0-9-]{1,64}$/);
  assert.deepEqual(reply, { v: 1, type: 'status', re: 's1', running: [4], signedIn: true });
  assert.equal(await cp.nothingFor(200), true);
  assert.deepEqual(handled, []);
});

test('a message is acked after handle settles, in order, and a handle that fails gets ok false and is logged by name only', async (t) => {
  const { socket, logText } = await setup(t, {
    handle: async (m) => {
      if (m.id === 'slow') await new Promise((r) => setTimeout(r, 150));
      if (m.id === 'boom') throw new Error('SECRET-ARGUMENTS');
      if (m.id === 'out') return { ok: false, reason: 'signed_out' };
      return OK;
    },
  });
  const cp = await connectPeer(socket);
  for (const id of ['slow', 'fast', 'boom', 'out']) cp.send(cleanup(id));
  const acks = await cp.take(4);
  assert.deepEqual(acks.map((a) => a.type === 'ack' && [a.re, a.ok, a.reason]), [['slow', true, null], ['fast', true, null], ['boom', false, null], ['out', false, 'signed_out']]);
  assert.match(logText(), /Error/);
  assert.equal(logText().includes('SECRET-ARGUMENTS'), false);
});

test('handling is one at a time across connections: a message on a new connection waits for the one still being handled on the old', async (t) => {
  const events: string[] = [];
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  let started!: () => void;
  const slowStarted = new Promise<void>((r) => { started = r; });
  const { socket } = await setup(t, {
    handle: async (m) => {
      events.push(`start ${m.id}`);
      if (m.id === 'slow') { started(); await gate; }
      events.push(`end ${m.id}`);
      return OK;
    },
  });
  const first = await connectPeer(socket);
  first.send(cleanup('slow'));
  await slowStarted;
  const second = await connectPeer(socket); // the control plane reconnected, and sends again
  await first.closed;
  second.send(cleanup('fast'));
  assert.equal(await second.nothingFor(300), true);
  assert.deepEqual(events, ['start slow']); // not started yet
  release();
  const ack = await second.next();
  assert.deepEqual(ack.type === 'ack' && ack.re, 'fast');
  assert.deepEqual(events, ['start slow', 'end slow', 'start fast', 'end fast']);
});

test('a newer connection replaces an older one', async (t) => {
  const { socket, link } = await setup(t);
  const first = await connectPeer(socket);
  first.send(cleanup('a'));
  await first.next();
  const second = await connectPeer(socket);
  await first.closed;
  link.send({ type: 'login', signedIn: true, until: null });
  assert.equal((await second.next()).type, 'login');
  second.send(cleanup('b'));
  assert.equal((await second.next()).type, 'ack');
});

test('messages sent while no control plane is connected go out in order on the next connection', async (t) => {
  const { socket, link } = await setup(t);
  link.send({ type: 'login', signedIn: false, until: null });
  link.send({ type: 'progress', stepId: 1, at: T, tool: 'Read', target: 'a.ts' });
  const cp = await connectPeer(socket);
  assert.deepEqual((await cp.take(2)).map((m) => m.type), ['login', 'progress']);
  link.send({ type: 'login', signedIn: true, until: null }); // connected now: goes out at once
  assert.equal((await cp.next()).type, 'login');
});

test('messages sent while the control plane is away after it was connected also wait for the next connection', async (t) => {
  const { socket, link } = await setup(t);
  const first = await connectPeer(socket);
  first.end();
  await first.closed;
  await new Promise((r) => setTimeout(r, 100)); // the runner sees the close a moment after the other end does
  link.send({ type: 'login', signedIn: false, until: null });
  const second = await connectPeer(socket);
  assert.equal((await second.next()).type, 'login');
});

test('past RUNNER_OUTBOX_MAX the oldest progress lines go first; no other message is dropped', async (t) => {
  const { socket, link } = await setup(t);
  link.send({ type: 'step_ended', stepId: 1, outcome: 'done', report: 'r', lastCommit: null, planShare: null }); // the oldest of all, and not progress
  for (let i = 0; i < RUNNER_OUTBOX_MAX + 5; i++) link.send(progress(i));
  const cp = await connectPeer(socket);
  const got = await cp.take(RUNNER_OUTBOX_MAX);
  assert.equal(await cp.nothingFor(200), true);
  assert.equal(got[0]?.type, 'step_ended'); // kept, and still first
  const targets = got.filter((m) => m.type === 'progress').map((m) => (m.type === 'progress' ? Number(m.target) : -1));
  assert.equal(targets[0], 6); // the six oldest progress lines went
  assert.equal(targets.at(-1), RUNNER_OUTBOX_MAX + 4);
  assert.equal(targets.length, RUNNER_OUTBOX_MAX - 1);
});

test('messages that are not progress are kept even past RUNNER_OUTBOX_MAX', async (t) => {
  const { socket, link } = await setup(t);
  for (let i = 0; i <= RUNNER_OUTBOX_MAX; i++) link.send({ type: 'unknown_action', stepId: 1, tool: `t${i}` });
  const cp = await connectPeer(socket);
  assert.equal((await cp.take(RUNNER_OUTBOX_MAX + 1)).length, RUNNER_OUTBOX_MAX + 1);
});

test('a socket file left by a runner that was killed does not stop the next start', async (t) => {
  const dir = tempDir();
  const socket = join(dir, 'share', 'runner.sock');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(dirname(socket));
  spawnSync(process.execPath, ['-e', `require('node:net').createServer().listen(${JSON.stringify(socket)}, () => process.kill(process.pid, 'SIGKILL'))`]);
  assert.equal(existsSync(socket), true);
  const link = await serveLink({ socket, log: createLog(null), state: stateIn(dir), handle: async () => OK, status: () => ({ running: [], signedIn: null }) });
  t.after(() => link.close());
  const cp = await connectPeer(socket);
  cp.send(cleanup('c1'));
  assert.equal((await cp.next()).type, 'ack');
});

test('close ends the connection and removes the socket', async (t) => {
  const { socket, link } = await setup(t);
  const cp = await connectPeer(socket);
  await link.close();
  await cp.closed;
  assert.equal(existsSync(socket), false);
});

// ---- unpushed commits, sent again on every new connection (docs/design.md, "Durable commits")

const C1 = '1'.repeat(40), C2 = '2'.repeat(40), C3 = '3'.repeat(40);
const committed = (taskId: number, commit: string) => ({ type: 'committed', stepId: 9, taskId, commit,
  bundle: { file: `task-${taskId}-${commit}.bundle`, sha256: 'b'.repeat(64), size: 10 }, restarted: false }) as const;
const statusLine = (id: string) => encodeRunnerLine({ v: 1, type: 'status', id });
const pushed = (id: string, taskId: number, commit: string): FromControlPlane => ({ v: 1, type: 'pushed', id, taskId, commit });
const shown = (m: { type: string; taskId?: number; commit?: string }) => (m.type === 'committed' ? `${m.taskId}:${m.commit}` : m.type);
// A commit as the workspace and the sessions report it: recorded in its task's state, on disk, then sent.
const report = async (state: ReturnType<typeof stateIn>, link: Link, taskId: number, commit: string) => {
  const { type: _, ...reported } = committed(taskId, commit);
  await state.update(taskId, { reported });
  link.send(committed(taskId, commit));
};

test('on every new connection, the newest commit of each task with no pushed is sent again before the status answer', async (t) => {
  const { socket, link, state } = await setup(t);
  for (const [taskId, commit] of [[1, C1], [1, C2], [2, C3]] as const) await report(state, link, taskId, commit);
  const first = await connectPeer(socket);
  assert.deepEqual((await first.take(3)).map(shown), [`1:${C1}`, `1:${C2}`, `2:${C3}`], 'each goes out once, from the outbox');
  assert.equal(await first.nothingFor(200), true);
  const cp = await connectPeer(socket); // a new connection: nothing was pushed, so the newest commit of each task goes out again
  cp.write(statusLine('s1'));
  assert.deepEqual((await cp.take(3)).map(shown), [`1:${C2}`, `2:${C3}`, 'status']);
});

test('a commit a pushed has named is not sent again, and one still in the outbox goes out once', async (t) => {
  const { socket, link, state } = await setup(t);
  for (const [taskId, commit] of [[1, C1], [1, C2], [2, C3]] as const) await report(state, link, taskId, commit);
  const first = await connectPeer(socket);
  await first.take(3);
  first.send(pushed('p1', 1, C1)); // an older commit of task 1: its newest, C2, is still not pushed
  first.send(pushed('p2', 2, C3));
  await first.take(2);
  await state.settled(); // a connection sends again only what is on disk
  const cp = await connectPeer(socket);
  cp.write(statusLine('s1'));
  assert.deepEqual((await cp.take(2)).map(shown), [`1:${C2}`, 'status']);
  cp.send(pushed('p3', 1, C2));
  await cp.next();
  const last = await connectPeer(socket);
  last.write(statusLine('s2'));
  assert.deepEqual((await last.take(1)).map(shown), ['status']);
  assert.equal(await last.nothingFor(200), true);
});

// The workspace records a commit on disk before committed goes out. A write by the link would come after the send, the wrong order.
test('the link never writes a committed to the task\'s state: the copy flushed to disk stays in place, and one sent with no record is logged', async (t) => {
  const { dir, link, logText } = await setup(t);
  const reported = { stepId: 9, taskId: 1, commit: '2'.repeat(40), bundle: { file: 'b.bundle', sha256: 'b'.repeat(64), size: 10 }, restarted: false };
  await stateIn(dir).update(1, { reported }); // as newCommit writes it, before committed goes out
  const file = join(testConfig(dir).stateDir, 'task-1.json'); const before = statSync(file).ino;
  link.send({ type: 'committed', ...reported });
  assert.equal(statSync(file).ino, before);
  link.send({ type: 'committed', ...reported, commit: '3'.repeat(40) }); // one the workspace has not recorded
  await link.close(); // which waits for the state writes
  assert.equal(stateIn(dir).read(1).reported?.commit, '2'.repeat(40));
  assert.match(logText(), /a commit was sent with no record of it/);
});

// The commit a connection gets again comes only from state that is on disk: one a cut could still lose was never safe to report.
// `hold`: a flush of the state folder waits until release(); `failing`: every flush fails.
async function linkOnDisk(t: TestContext) {
  const dir = tempDir(); const socket = join(dir, 'share', 'runner.sock'); const logFile = join(dir, 'runner.log');
  const o = { failing: false, hold: null as Promise<void> | null, held: false, release: () => {} };
  const ws = createWorkspace(testConfig(dir), createLog(null), async () => [], undefined, async (p) => {
    if (o.failing) throw Object.assign(new Error('EIO: i/o error'), { code: 'EIO' });
    if (o.hold !== null && p === testConfig(dir).stateDir) { o.held = true; await o.hold; }
  });
  const link = await serveLink({ socket, log: createLog(logFile), state: ws.taskState, handle: async () => OK, status: () => ({ running: [], signedIn: true }) });
  t.after(async () => { o.release(); await link.close(); rmSync(dir, { recursive: true, force: true }); }); // released first: close waits for the writes
  let n = 0;
  const sentAgain = async () => {
    const cp = await connectPeer(socket); cp.write(statusLine(`s${++n}`));
    const lines: string[] = [];
    for (let m = await cp.next(); ; m = await cp.next()) { lines.push(shown(m)); if (m.type === 'status') break; }
    cp.end(); return lines;
  };
  return { o, ws, sentAgain, logText: () => (existsSync(logFile) ? readFileSync(logFile, 'utf8') : '') };
}
const record = (commit: string) => { const { type: _, ...r } = committed(1, commit); return r; }; // as the task's state holds it

test('a commit whose state write failed is not sent again to a control plane that connects, and a log line says why', async (t) => {
  const { o, ws, sentAgain, logText } = await linkOnDisk(t);
  await ws.taskState.update(1, { reported: record(C1) });
  o.failing = true;
  await assert.rejects(ws.taskState.update(1, { reported: record(C2) }), { code: 'EIO' });
  assert.equal(ws.taskState.read(1).reported?.commit, C2); // in memory only
  assert.deepEqual(await sentAgain(), [`1:${C1}`, 'status']); // the newest one on disk, never C2
  assert.match(logText(), new RegExp(`not on disk yet.*"taskId":1.*"commit":"${C2}"`));
});

test('a reconnect while a reported commit\'s state is flushed does not send it again until the flush has ended', async (t) => {
  const { o, ws, sentAgain } = await linkOnDisk(t);
  o.hold = new Promise<void>((r) => { o.release = r; });
  const writing = ws.taskState.update(1, { reported: record(C2) });
  await until(() => o.held); // renamed into place, its folder not flushed yet
  assert.deepEqual(await sentAgain(), ['status']);
  o.release(); await writing;
  assert.deepEqual(await sentAgain(), [`1:${C2}`, 'status']);
});

test('after a runner restart, its first connection sends the unpushed commit again, from the task\'s state', async (t) => {
  const dir = tempDir();
  const socket = join(dir, 'share', 'runner.sock');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const options = () => ({ socket, log: createLog(null), state: stateIn(dir), handle: async () => OK, status: () => ({ running: [9], signedIn: true }) });
  const o = options();
  const before = await serveLink(o);
  await report(o.state, before, 1, C2); // no control plane connected: it waits in the outbox, which the restart loses
  await before.close();
  const after = await serveLink(options());
  t.after(() => after.close());
  const cp = await connectPeer(socket);
  cp.write(statusLine('s1'));
  assert.deepEqual((await cp.take(2)).map(shown), [`1:${C2}`, 'status']);
});
