import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { start } from '../src/main.ts';
import { connectPeer, installFakeClaude, tempDir, testConfig, writeConfig } from './helpers.ts';

// A runner started from a config in a temp folder, with the fake claude signed in. The test process's working folder is put back after.
async function started(t: TestContext) {
  const root = tempDir();
  const cfg = testConfig(root);
  mkdirSync(cfg.logDir, { recursive: true });
  installFakeClaude(cfg);
  const cwd = process.cwd();
  const runner = await start(writeConfig(root));
  t.after(async () => { await runner.stop(); process.chdir(cwd); rmSync(root, { recursive: true, force: true }); });
  return { cfg, runner };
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

test('a stop for a step that does not run, a pushed and a cleanup are acked done; until Task 17 adds the code checks, run_checks is acked not done', async (t) => {
  const { cfg } = await started(t);
  const cp = await connectPeer(cfg.socket);
  await cp.next(); // login
  const sha = 'a'.repeat(40);
  cp.send({ v: 1, type: 'stop_step', id: 'm1', stepId: 4, why: 'stop' });
  cp.send({ v: 1, type: 'stop_all', id: 'm2', why: 'pause' });
  cp.send({ v: 1, type: 'pushed', id: 'm3', taskId: 1, commit: sha });
  cp.send({ v: 1, type: 'cleanup', id: 'm4', taskId: 2 });
  cp.send({ v: 1, type: 'run_checks', id: 'm5', stepId: 5, taskId: 1, base: sha, head: sha, kind: 'behaviour', tests: [],
    inbound: { file: 'x.bundle', sha256: 'b'.repeat(64), size: 1, base: sha, branch: 'agent/task-1', tip: null }, repo: { install: null, test: 'npm test', newTests: null, docsBuild: null } });
  const acks = await cp.take(5);
  assert.deepEqual(acks.map((a) => a.type === 'ack' && [a.re, a.ok, a.reason]), [['m1', true, null], ['m2', true, null], ['m3', true, null], ['m4', true, null], ['m5', false, null]]);
  assert.equal(JSON.parse(readFileSync(join(cfg.stateDir, 'task-1.json'), 'utf8')).lastPushed, sha);
});
