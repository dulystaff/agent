import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, promises, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { FromControlPlane, Inbound } from '@dulystaff/contract/runner';
import { git } from '@dulystaff/control-plane/src/git.ts';
import { policyTable } from '@dulystaff/control-plane/src/policy.ts';
import { identity } from '@dulystaff/control-plane/test/helpers/git-fixtures.ts';
import type { RunnerConfig } from '../src/config.ts';
import { start } from '../src/main.ts';
import { PUSH_WAIT_MS } from '../src/constants.ts';
import type { Clock } from '../src/clock.ts';
import { connectPeer, fakeAuth, installFakeClaude, me, tempDir, testClock, testConfig, until, writeConfig, type Peer, type TestClock } from './helpers.ts';

// A runner started from a config in a temp folder, with the fake claude signed in and every lock in place, since a test's config cannot have
// root's files: `o` can put the real lock check back. The test process's working folder is put back after. `before` runs after the fake is
// installed and before the runner starts.
async function started(t: TestContext, before: (cfg: RunnerConfig) => Promise<void> | void = () => {}, o: Parameters<typeof start>[1] = {}) {
  const root = tempDir();
  const cfg = testConfig(root);
  mkdirSync(cfg.logDir, { recursive: true });
  installFakeClaude(cfg);
  await before(cfg);
  const cwd = process.cwd();
  const runner = await start(writeConfig(root), { owner: me, locks: () => [], ...o });
  t.after(async () => { await runner.stop(); process.chdir(cwd); rmSync(root, { recursive: true, force: true }); });
  return { cfg, runner };
}

// Holds every recursive delete until release(). Then the delete runs, or with `fail` it fails, so a step whose clone is being made ends
// there without running git, which in the runner goes through the real sandbox.
function holdDeletes(t: TestContext, o: { fail?: boolean } = {}) {
  const real = promises.rm.bind(promises);
  const held: string[] = [];
  let release = () => {};
  const gate = new Promise<void>((r) => { release = r; });
  t.mock.method(promises, 'rm', async (path: string, opts?: { recursive?: boolean }) => {
    if (!opts?.recursive) return real(path, opts);
    held.push(path); await gate;
    if (o.fail) throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' });
    return real(path, opts);
  });
  return { held, release };
}
// An inbound file whose size and hash match, so the runner copies it and starts making the clone. It is not a real bundle.
function fakeInbound(cfg: RunnerConfig, taskId: number): Inbound {
  const bytes = Buffer.from('not a bundle\n');
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  mkdirSync(join(cfg.inboundDir, `task-${taskId}`), { recursive: true });
  writeFileSync(join(cfg.inboundDir, `task-${taskId}`, `${sha256}.bundle`), bytes);
  return { file: `${sha256}.bundle`, sha256, size: bytes.length, base: 'a'.repeat(40), branch: `agent/task-${taskId}`, tip: null };
}
const startStep = (inbound: Inbound): FromControlPlane => ({ v: 1, type: 'start_step', id: 'st1', stepId: 9, taskId: 1, step: 'coder', agent: 'coder', cli: 'claude',
  model: 'claude-opus-5-5', effort: null, tools: ['Read'], maxTurns: 200, reportKind: 'change', inbound, fromCommit: 'a'.repeat(40), prompt: 'Fix the footer link.',
  budget: { maxPlanShare: 0.1, maxMinutes: 60 }, policy: policyTable(['Read'], []), restartSessions: false });
async function statusOf(cp: Peer, id: string): Promise<number[]> {
  cp.send({ v: 1, type: 'status', id });
  const m = await cp.next();
  assert.ok(m.type === 'status');
  return m.running;
}
const settles = (p: Promise<unknown>) => Promise.race([p.then(() => true), new Promise<boolean>((r) => setTimeout(() => r(false), 100))]);

const alive = (pid: number): boolean => { try { process.kill(pid, 0); return true; } catch { return false; } };
// A process in a group of its own, left as a runner that crashed would leave a session, with its record in the state folder.
function leftRunning(t: TestContext, cfg: RunnerConfig, command: string, args: string[], stdin: string, sessionId: string): ChildProcess {
  const child = spawn(command, args, { env: { CLAUDE_CONFIG_DIR: cfg.claude.configDir, PATH: cfg.nodeBin }, detached: true, stdio: ['pipe', 'ignore', 'ignore'] });
  child.stdin!.end(stdin);
  t.after(() => { try { process.kill(-child.pid!, 'SIGKILL'); } catch { /* gone */ } });
  mkdirSync(join(cfg.stateDir, 'sessions'), { recursive: true });
  writeFileSync(join(cfg.stateDir, 'sessions', String(child.pid)), sessionId);
  return child;
}

test('start serves the socket from its config, writes its log in the log folder, and stop removes the socket', async (t) => {
  const { cfg, runner } = await started(t);
  const cp = await connectPeer(cfg.socket);
  const login = await cp.next(); // sent at start, kept until the control plane connected
  assert.deepEqual(login.type === 'login' && [login.signedIn, login.until], [true, '2027-01-01T00:00:00Z']);
  cp.send({ v: 1, type: 'status', id: 's1' });
  const reply = await cp.next();
  assert.deepEqual(reply.type === 'status' && [reply.re, reply.running, reply.signedIn], ['s1', [], true]);
  cp.write('not json\n');
  assert.equal(await cp.nothingFor(200), true);
  assert.match(readFileSync(join(cfg.logDir, 'runner.log'), 'utf8'), /dropped/);
  assert.equal(existsSync(cfg.policySocket), true);
  await runner.stop();
  assert.equal(existsSync(cfg.socket), false);
  assert.equal(existsSync(cfg.policySocket), false);
});

test('the runner works from its run/ folder, which holds no clone', async (t) => {
  const { cfg } = await started(t);
  assert.equal(process.cwd(), realpathSync(dirname(cfg.policySocket)));
  assert.ok(!realpathSync(cfg.workDir).startsWith(`${process.cwd()}/`));
});

test('a stop for a step that does not run, a pushed and a cleanup are acked done', async (t) => {
  const { cfg } = await started(t);
  const cp = await connectPeer(cfg.socket);
  await cp.next(); // login
  const sha = 'a'.repeat(40);
  cp.send({ v: 1, type: 'stop_step', id: 'm1', stepId: 4, why: 'stop' });
  cp.send({ v: 1, type: 'stop_all', id: 'm2', why: 'pause' });
  cp.send({ v: 1, type: 'pushed', id: 'm3', taskId: 1, commit: sha });
  cp.send({ v: 1, type: 'cleanup', id: 'm4', taskId: 2 });
  const acks = await cp.take(4);
  assert.deepEqual(acks.map((a) => a.type === 'ack' && [a.re, a.ok, a.reason]), [['m1', true, null], ['m2', true, null], ['m3', true, null], ['m4', true, null]]);
  assert.equal(JSON.parse(readFileSync(join(cfg.stateDir, 'task-1.json'), 'utf8')).lastPushed, sha);
});

test('at start-up, before it serves the link, the runner ends a session a crashed runner left running, children and all', async (t) => {
  let orphan: ChildProcess | undefined;
  let aliveWhenServed: boolean | undefined; // whether the orphan still ran when the link's socket appeared
  let watching: NodeJS.Timeout | undefined;
  const { cfg } = await started(t, async (c) => {
    const sessionId = randomUUID();
    orphan = leftRunning(t, c, c.claude.bin, ['-p', '--session-id', sessionId], '[busy]', sessionId);
    await until(() => existsSync(join(c.claude.configDir, 'fake', 'children')));
    watching = setInterval(() => { if (aliveWhenServed === undefined && existsSync(c.socket)) aliveWhenServed = alive(orphan!.pid!); }, 1);
  });
  clearInterval(watching);
  assert.equal(aliveWhenServed, false); // dead before the link served: no message could reach a runner with an orphan still running
  assert.equal(alive(orphan!.pid!), false);
  const busy = Number(readFileSync(join(cfg.claude.configDir, 'fake', 'children'), 'utf8').trim());
  await until(() => !alive(busy));
  assert.deepEqual(readdirSync(join(cfg.stateDir, 'sessions')), []);
});

test('a recorded process that is not that session\'s claude is left alone, and its record goes', async (t) => {
  let other: ChildProcess | undefined;
  let sessionAgain: ChildProcess | undefined;
  const { cfg } = await started(t, (c) => {
    other = leftRunning(t, c, process.execPath, ['-e', 'setInterval(() => {}, 1e9)'], '', randomUUID()); // a reused process ID
    sessionAgain = leftRunning(t, c, c.claude.bin, ['-p', '--session-id', randomUUID()], '[stall]', randomUUID()); // a claude of another session
    writeFileSync(join(c.stateDir, 'sessions', '999999'), randomUUID()); // gone already
  });
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(alive(other!.pid!), true);
  assert.equal(alive(sessionAgain!.pid!), true);
  assert.deepEqual(readdirSync(join(cfg.stateDir, 'sessions')), []);
});

test('a cleanup is acked while its delete still runs, so later messages are not held behind it', async (t) => {
  const { cfg } = await started(t);
  mkdirSync(join(cfg.workDir, 'task-3', 'repo', 'node_modules'), { recursive: true });
  const { held, release } = holdDeletes(t);
  const cp = await connectPeer(cfg.socket);
  await cp.next(); // login
  cp.send({ v: 1, type: 'cleanup', id: 'c3', taskId: 3 });
  cp.send({ v: 1, type: 'status', id: 's3' });
  const [ack, status] = await cp.take(2);
  assert.ok(ack?.type === 'ack');
  assert.deepEqual([ack.re, ack.ok], ['c3', true]);
  assert.equal(status?.type, 'status');
  assert.deepEqual(held, [join(cfg.workDir, 'task-3')]); // still deleting
  release();
  await until(() => !existsSync(join(cfg.workDir, 'task-3')));
});

test('run_checks is acked as done and its checks start; checks that cannot run end with a failing line and are logged; the step is listed until its clones are deleted, then not', async (t) => {
  const { cfg } = await started(t);
  const { held, release } = holdDeletes(t);
  const cp = await connectPeer(cfg.socket);
  await cp.next(); // login
  const [base, head] = ['a'.repeat(40), 'b'.repeat(40)];
  cp.send({ v: 1, type: 'run_checks', id: 'r1', stepId: 30, taskId: 1, base, head, kind: 'behaviour', tests: [],
    inbound: { file: 'none.bundle', sha256: 'c'.repeat(64), size: 1, base, branch: 'agent/task-1', tip: null }, repo: { install: null, test: 'npm test', newTests: null, docsBuild: null } });
  const two = await cp.take(2); // the ack, and checks_ended, in either order
  const ack = two.find((x) => x.type === 'ack'); const ended = two.find((x) => x.type === 'checks_ended');
  assert.deepEqual(ack?.type === 'ack' && [ack.re, ack.ok, ack.reason], ['r1', true, null]);
  assert.deepEqual(ended?.type === 'checks_ended' && [ended.stepId, ended.checks.map((c) => [c.name, c.pass])], [30, [['setup', false]]]);
  // The step is listed while its clones are deleted, off the event loop, so a resent run_checks cannot start in folders being deleted.
  try {
    await until(() => held.includes(join(cfg.workDir, 'task-1', 'checks-30-base')));
    assert.deepEqual(await statusOf(cp, 's1'), [30]);
  } finally { release(); }
  let running = [30];
  for (let i = 2; i < 100 && running.length > 0; i++) { running = await statusOf(cp, `s${i}`); if (running.length > 0) await new Promise((r) => setTimeout(r, 20)); }
  assert.deepEqual(running, []);
  assert.match(readFileSync(join(cfg.logDir, 'runner.log'), 'utf8'), /the code checks did not end/);
});

test('a start sends every commit the control plane has not confirmed, from the tasks\' state on disk, before its first status answer', async (t) => {
  const reported = { stepId: 9, taskId: 1, commit: '2'.repeat(40), bundle: { file: 'b.bundle', sha256: 'b'.repeat(64), size: 10 }, restarted: false };
  const { cfg } = await started(t, (c) => {
    mkdirSync(c.stateDir, { recursive: true });
    writeFileSync(join(c.stateDir, 'task-1.json'), JSON.stringify({ reported })); // what the runner left when it stopped
  });
  const cp = await connectPeer(cfg.socket);
  cp.send({ v: 1, type: 'status', id: 's1' });
  const lines = await cp.take(3); // the commit again, then the outbox (the login at start), then the answer
  assert.deepEqual(lines.map((m) => m.type), ['committed', 'login', 'status']);
  const [first] = lines;
  assert.ok(first?.type === 'committed');
  assert.equal(first.commit, '2'.repeat(40));
});

test('at start-up, before it serves the link, the runner removes the lock files git left in the tasks\' clones when no git process runs', async (t) => {
  const lock = (c: RunnerConfig) => join(c.workDir, 'task-1', 'repo', '.git', 'index.lock');
  let servedWithLock: boolean | undefined;
  let watching: NodeJS.Timeout | undefined;
  const { cfg } = await started(t, (c) => {
    mkdirSync(dirname(lock(c)), { recursive: true }); writeFileSync(lock(c), '');
    watching = setInterval(() => { if (servedWithLock === undefined && existsSync(c.socket)) servedWithLock = existsSync(lock(c)); }, 1);
  }, { gitRunning: () => false });
  clearInterval(watching);
  assert.equal(servedWithLock ?? false, false);
  assert.equal(existsSync(lock(cfg)), false);
  assert.match(readFileSync(join(cfg.logDir, 'runner.log'), 'utf8'), /removed a stale git lock.*task-1\/repo\/\.git\/index\.lock/);
});

test('a task\'s state file a cut left empty does not stop the start: one log line, and that task\'s state starts afresh', async (t) => {
  const { cfg } = await started(t, (c) => { mkdirSync(c.stateDir, { recursive: true }); writeFileSync(join(c.stateDir, 'task-1.json'), ''); });
  const cp = await connectPeer(cfg.socket);
  cp.send({ v: 1, type: 'status', id: 's1' });
  assert.deepEqual((await cp.take(2)).map((m) => m.type), ['login', 'status']); // the link read every task's state, and nothing was sent again
  const lines = readFileSync(join(cfg.logDir, 'runner.log'), 'utf8').split('\n').filter((l) => l.includes('state file could not be read'));
  assert.equal(lines.length, 1);
});

test('at start, before it serves the link, the runner flushes the state folder once, after the recovery has put the last whole copy in place', async (t) => {
  const whole = JSON.stringify({ lastPushed: '1'.repeat(40) });
  const synced: { path: string; served: boolean; state: string }[] = [];
  let at: RunnerConfig | undefined;
  const sync = async (path: string) => { synced.push({ path, served: existsSync(at!.socket), state: readFileSync(join(at!.stateDir, 'task-1.json'), 'utf8') }); };
  const { cfg } = await started(t, (c) => {
    at = c;
    mkdirSync(c.stateDir, { recursive: true });
    writeFileSync(join(c.stateDir, 'task-1.json'), ''); // what a cut left: the rename on disk, the new copy's data not
    writeFileSync(join(c.stateDir, 'task-1.json.0123456789ab.new'), whole);
  }, { sync });
  assert.deepEqual(synced, [{ path: cfg.stateDir, served: false, state: whole }]);
  assert.deepEqual(readdirSync(cfg.stateDir).filter((f) => f.startsWith('task-')), ['task-1.json']);
});

test('with nothing to recover, the state folder is flushed at start all the same: a rename a crash left unflushed is on disk before the link resends', async (t) => {
  const synced: string[] = [];
  const { cfg } = await started(t, () => {}, { sync: async (path) => { synced.push(path); } });
  assert.deepEqual(synced, [cfg.stateDir]);
});

// Durable commits: a commit the runner sent again at its start gets up to PUSH_WAIT_MS to be pushed, so its task's next step starts from it.
// The clone's reset to the commit a start_step names is prepare's (workspace.test.ts). Its clone is never made here: each delete fails.
const [C1, C2] = ['1'.repeat(40), '2'.repeat(40)];
// `wall`: the clock the runner gets, made from the test's clock, so a test can set the wall clock apart from the timers.
async function unpushedAtStart(t: TestContext, wall = (c: TestClock): Clock => c) {
  const reported = { stepId: 8, taskId: 1, commit: C2, bundle: { file: `task-1-${C2}.bundle`, sha256: 'b'.repeat(64), size: 10 }, restarted: false };
  const clock = testClock();
  const { cfg } = await started(t, (c) => { mkdirSync(c.stateDir, { recursive: true }); writeFileSync(join(c.stateDir, 'task-1.json'), JSON.stringify({ lastPushed: C1, reported })); },
    { clock: wall(clock) });
  holdDeletes(t, { fail: true }).release();
  const cp = await connectPeer(cfg.socket);
  assert.deepEqual((await cp.take(2)).map((m) => m.type), ['committed', 'login']); // the commit sent again, at the start
  const ack = async (m: FromControlPlane) => { cp.send(m); const a = await cp.next(); assert.ok(a.type === 'ack' && a.re === m.id); return [a.ok, a.reason]; };
  return { cfg, clock, cp, ack, step: (id: string, fromCommit: string) => ({ ...startStep(fakeInbound(cfg, 1)), id, fromCommit }) };
}

test('the runner waits for pushed before a step of a task whose commit it sent again starts, and the next start_step starts from that commit', async (t) => {
  const { cfg, cp, ack, step } = await unpushedAtStart(t);
  assert.deepEqual(await ack(step('st1', C1)), [false, null]); // not done: the queue tries again
  assert.deepEqual(await ack({ v: 1, type: 'pushed', id: 'p1', taskId: 1, commit: C2 }), [true, null]);
  const state = JSON.parse(readFileSync(join(cfg.stateDir, 'task-1.json'), 'utf8'));
  assert.deepEqual([state.lastPushed, state.reported], [C2, null]);
  assert.deepEqual(await ack(step('st2', C2)), [true, null]);
  const ended = await cp.next(); // its clone cannot be made here, so it ends before any git
  assert.ok(ended.type === 'step_ended' && ended.stepId === 9);
});

test('with no pushed, the runner waits 60 seconds, then the next start_step starts from the commit it names', async (t) => {
  const { clock, ack, step } = await unpushedAtStart(t);
  assert.deepEqual(await ack(step('st1', C1)), [false, null]);
  await clock.advance(PUSH_WAIT_MS - 1);
  assert.deepEqual(await ack(step('st2', C1)), [false, null]);
  await clock.advance(1);
  assert.deepEqual(await ack(step('st3', C1)), [true, null]);
});

// A machine's wall clock is often set back just after it starts, when it first reads the time from the network.
test('the 60 seconds are timed on a clock that never goes back: a wall clock set back an hour after the start does not make them longer', async (t) => {
  let back = 0;
  const { clock, ack, step } = await unpushedAtStart(t, (c) => ({ ...c, now: () => c.now() - back }));
  back = 3_600_000;
  assert.deepEqual(await ack(step('st1', C1)), [false, null]);
  await clock.advance(PUSH_WAIT_MS);
  assert.deepEqual(await ack(step('st2', C1)), [true, null]);
});

test('stop waits for a cleanup whose delete still runs, so the delete is not cut short and nothing of it is logged after the stop', async (t) => {
  const { cfg, runner } = await started(t);
  mkdirSync(join(cfg.workDir, 'task-3', 'repo'), { recursive: true });
  const { held, release } = holdDeletes(t);
  const cp = await connectPeer(cfg.socket);
  await cp.next(); // login
  cp.send({ v: 1, type: 'cleanup', id: 'c3', taskId: 3 });
  assert.equal((await cp.next()).type, 'ack');
  let stopping: Promise<void> | undefined;
  try { // released whatever fails here: a held delete would hold runner.stop() for ever
    await until(() => held.includes(join(cfg.workDir, 'task-3')));
    stopping = runner.stop();
    assert.equal(await settles(stopping), false); // waiting on the delete
  } finally { release(); }
  await stopping;
  assert.equal(existsSync(join(cfg.workDir, 'task-3')), false);
});

// The leftovers review (Minor 1): stop() ends the code checks' commands before it waits for a long delete, so a delete never keeps them alive.
test('stop kills a running code check command at once, while it still waits for a cleanup\'s delete', async (t) => {
  const { cfg, runner } = await started(t, () => {}, { sandbox: async () => [] }); // the stand-in sandbox: the command runs as it is
  const src = tempDir();
  await git(['init', '-q', '-b', 'main'], { cwd: src });
  writeFileSync(join(src, 'a.txt'), 'a\n'); await git(['add', '-A'], { cwd: src }); await git(['commit', '-q', '-m', 'Base'], { cwd: src, env: identity });
  const base = (await git(['rev-parse', 'HEAD'], { cwd: src })).trim();
  writeFileSync(join(src, 'a.txt'), 'b\n'); await git(['commit', '-q', '-am', 'Head'], { cwd: src, env: identity });
  const head = (await git(['rev-parse', 'HEAD'], { cwd: src })).trim();
  const made = join(tempDir(), 'in.bundle'); await git(['bundle', 'create', '-q', made, 'refs/heads/main'], { cwd: src });
  const bytes = readFileSync(made); const sha256 = createHash('sha256').update(bytes).digest('hex');
  mkdirSync(join(cfg.inboundDir, 'task-1'), { recursive: true }); writeFileSync(join(cfg.inboundDir, 'task-1', `${sha256}.bundle`), bytes);
  mkdirSync(join(cfg.workDir, 'task-3', 'repo'), { recursive: true });
  const cp = await connectPeer(cfg.socket);
  await cp.next(); // login
  cp.send({ v: 1, type: 'run_checks', id: 'r1', stepId: 30, taskId: 1, base, head, kind: 'refactor', tests: [],
    inbound: { file: `${sha256}.bundle`, sha256, size: bytes.length, base, branch: 'agent/task-1', tip: null }, repo: { install: null, test: 'sleep 60', newTests: null, docsBuild: null } });
  const records = join(cfg.stateDir, 'sessions');
  const pid = await until(() => (existsSync(records) ? readdirSync(records).map(Number).find((n) => n > 0) : undefined));
  assert.equal(alive(pid), true, 'the check command runs');
  const { held, release } = holdDeletes(t);
  cp.send({ v: 1, type: 'cleanup', id: 'c3', taskId: 3 });
  let stopping: Promise<void> | undefined;
  try { // released whatever fails here: a held delete would hold runner.stop() for ever
    await until(() => held.includes(join(cfg.workDir, 'task-3')));
    stopping = runner.stop();
    await until(() => !alive(pid), 3_000);
    assert.equal(await settles(stopping), false, 'the command is gone while the delete still runs');
  } finally { release(); }
  await stopping;
  // The killed checks end on their own after the stop and delete their clones: wait for that, or the test's own cleanup races them.
  await until(() => !readdirSync(join(cfg.workDir, 'task-1')).some((n) => n.startsWith('checks-30-')));
});

test('a start_step reaches the sessions: signed out at start, it is acked with that reason and starts nothing', async (t) => {
  const { cfg } = await started(t, (c) => { fakeAuth(c, 1, JSON.stringify({ loggedIn: false, authMethod: 'none' })); });
  const cp = await connectPeer(cfg.socket);
  const login = await cp.next();
  assert.ok(login.type === 'login' && login.signedIn === false);
  cp.send(startStep(fakeInbound(cfg, 1)));
  const ack = await cp.next();
  assert.ok(ack.type === 'ack');
  assert.deepEqual([ack.re, ack.ok, ack.reason], ['st1', false, 'signed_out']); // only the sessions' login check gives this reason
  assert.deepEqual(await statusOf(cp, 's1'), []);
});

test('a start_step reaches the real lock check: a config that names a folder of its own is acked with locks and one notice, and starts nothing', async (t) => {
  const { cfg } = await started(t, () => {}, { locks: undefined });
  const cp = await connectPeer(cfg.socket);
  assert.equal((await cp.next()).type, 'login');
  cp.send(startStep(fakeInbound(cfg, 1)));
  const [notice, ack] = await cp.take(2);
  assert.ok(notice?.type === 'notice' && notice.kind === 'locks_broken' && notice.text.includes(cfg.claude.configDir));
  assert.ok(ack?.type === 'ack');
  assert.deepEqual([ack.re, ack.ok, ack.reason], ['st1', false, 'locks']);
  assert.deepEqual(await statusOf(cp, 's1'), []);
  assert.match(readFileSync(join(cfg.logDir, 'runner.log'), 'utf8'), /not locked/);
});

test('at start-up the runner reads plan usage from the log in its config, and sends the newest reading after the login', async (t) => {
  const { cfg } = await started(t, (c) => {
    mkdirSync(dirname(c.usageLog), { recursive: true });
    const line = (p: number) => `${JSON.stringify({ ts: '2026-12-16T10:00:00.000Z', session_id: 's', rate_limits: { seven_day: { used_percentage: p, resets_at: 1738857600 } } })}\n`;
    writeFileSync(c.usageLog, line(31) + line(32.5));
  });
  const cp = await connectPeer(cfg.socket);
  const [login, usage] = await cp.take(2);
  assert.equal(login?.type, 'login');
  assert.ok(usage?.type === 'usage');
  assert.deepEqual([usage.weekly, usage.fiveHour], [{ used: 0.325, resetsAt: '2025-02-06T16:00:00.000Z' }, null]);
});

test('a start_step while usage cannot be read is acked as not done, with no reason, and starts nothing', async (t) => {
  const { cfg } = await started(t, (c) => { mkdirSync(c.usageLog, { recursive: true }); }); // a folder where the log should be
  const cp = await connectPeer(cfg.socket);
  const [login, notice] = await cp.take(2);
  assert.equal(login?.type, 'login');
  assert.ok(notice?.type === 'notice' && notice.kind === 'usage_unreadable'); // sent at start-up, so Alex sees why nothing starts
  cp.send(startStep(fakeInbound(cfg, 1)));
  const ack = await cp.next();
  assert.ok(ack.type === 'ack');
  assert.deepEqual([ack.re, ack.ok, ack.reason], ['st1', false, null]); // the queue tries again
  assert.deepEqual(await statusOf(cp, 's1'), []);
  assert.match(readFileSync(join(cfg.logDir, 'runner.log'), 'utf8'), /plan usage cannot be read/);
});

// Changed by the Task 20 ruling: this test once expected a step_ended at stop. A clean stop must look like a crash to the control plane,
// which then recovers the step as interrupted with no attempt used; a step_ended `stopped` would count as a failed run.
test('status lists a running session, and stop() waits for it to end, then closes the link with no step_ended for it', async (t) => {
  const { cfg, runner } = await started(t);
  const { held, release } = holdDeletes(t, { fail: true });
  const cp = await connectPeer(cfg.socket);
  await cp.next(); // login
  cp.send(startStep(fakeInbound(cfg, 1)));
  const ack = await cp.next();
  assert.deepEqual(ack.type === 'ack' && [ack.re, ack.ok], ['st1', true]);
  let stopping: Promise<void> | undefined;
  try { // released whatever fails here: a held session would hold runner.stop() for ever
    await until(() => held.includes(join(cfg.workDir, 'task-1', 'repo'))); // its clone is being made
    assert.deepEqual(await statusOf(cp, 's1'), [9]);
    stopping = runner.stop();
    assert.equal(await settles(stopping), false); // waiting on the session
  } finally { release(); }
  await stopping;
  await cp.closed;
  assert.equal(await cp.nothingFor(0), true); // no step_ended, nor any other line
});
