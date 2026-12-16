import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, promises, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { RunnerConfig } from '../src/config.ts';
import { start } from '../src/main.ts';
import { connectPeer, installFakeClaude, tempDir, testConfig, until, writeConfig } from './helpers.ts';

// A runner started from a config in a temp folder, with the fake claude signed in. The test process's working folder is put back after.
// `before` runs after the fake is installed and before the runner starts.
async function started(t: TestContext, before: (cfg: RunnerConfig) => Promise<void> | void = () => {}) {
  const root = tempDir();
  const cfg = testConfig(root);
  mkdirSync(cfg.logDir, { recursive: true });
  installFakeClaude(cfg);
  await before(cfg);
  const cwd = process.cwd();
  const runner = await start(writeConfig(root));
  t.after(async () => { await runner.stop(); process.chdir(cwd); rmSync(root, { recursive: true, force: true }); });
  return { cfg, runner };
}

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
  const { cfg } = await started(t, async (c) => {
    const sessionId = randomUUID();
    orphan = leftRunning(t, c, c.claude.bin, ['-p', '--session-id', sessionId], '[busy]', sessionId);
    await until(() => existsSync(join(c.claude.configDir, 'fake', 'children')));
  });
  assert.equal(alive(orphan!.pid!), false); // gone when start returns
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
  const real = promises.rm.bind(promises);
  const held: string[] = [];
  let release = () => {};
  const gate = new Promise<void>((r) => { release = r; });
  t.mock.method(promises, 'rm', async (path: string, o?: { recursive?: boolean }) => { if (o?.recursive) { held.push(path); await gate; } return real(path, o); });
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

test('run_checks is acked as done and its checks start; checks that cannot run end with a failing line, are logged, and their step is not listed', async (t) => {
  const { cfg } = await started(t);
  const cp = await connectPeer(cfg.socket);
  await cp.next(); // login
  const [base, head] = ['a'.repeat(40), 'b'.repeat(40)];
  cp.send({ v: 1, type: 'run_checks', id: 'r1', stepId: 30, taskId: 1, base, head, kind: 'behaviour', tests: [],
    inbound: { file: 'none.bundle', sha256: 'c'.repeat(64), size: 1, base, branch: 'agent/task-1', tip: null }, repo: { install: null, test: 'npm test', newTests: null, docsBuild: null } });
  const two = await cp.take(2); // the ack, and checks_ended, in either order
  const ack = two.find((x) => x.type === 'ack'); const ended = two.find((x) => x.type === 'checks_ended');
  assert.deepEqual(ack?.type === 'ack' && [ack.re, ack.ok, ack.reason], ['r1', true, null]);
  assert.deepEqual(ended?.type === 'checks_ended' && [ended.stepId, ended.checks.map((c) => [c.name, c.pass])], [30, [['setup', false]]]);
  // The step is listed until its clones are deleted, off the event loop, so a resent run_checks cannot start in folders being deleted.
  let running: number[] = [30];
  for (let i = 0; i < 100 && running.length > 0; i++) {
    cp.send({ v: 1, type: 'status', id: `s${i}` });
    const status = await cp.next();
    if (status.type === 'status') running = status.running;
    if (running.length > 0) await new Promise((r) => setTimeout(r, 20));
  }
  assert.deepEqual(running, []);
  assert.equal(existsSync(join(cfg.workDir, 'task-1', 'checks-30-base')), false);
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
