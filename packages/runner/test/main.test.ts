import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { start } from '../src/main.ts';
import { connectPeer, tempDir, testConfig, writeConfig } from './helpers.ts';

test('start serves the socket from its config, writes its log in the log folder, and stop removes the socket', async () => {
  const root = tempDir();
  try {
    const cfg = testConfig(root);
    mkdirSync(cfg.logDir, { recursive: true });
    const runner = await start(writeConfig(root));
    const cp = await connectPeer(cfg.socket);
    cp.send({ v: 1, type: 'status', id: 's1' });
    const reply = await cp.next();
    assert.deepEqual(reply.type === 'status' && [reply.re, reply.running, reply.signedIn], ['s1', [], null]);
    cp.write('not json\n');
    assert.equal(await cp.nothingFor(200), true);
    assert.match(readFileSync(join(cfg.logDir, 'runner.log'), 'utf8'), /dropped/);
    await runner.stop();
    assert.equal(existsSync(cfg.socket), false);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('run_checks is acked as done and its checks start; checks that cannot run end with a failing line, are logged, and their step is not listed', async () => {
  const root = tempDir();
  try {
    const cfg = testConfig(root);
    mkdirSync(cfg.logDir, { recursive: true });
    const runner = await start(writeConfig(root));
    const cp = await connectPeer(cfg.socket);
    const [base, head] = ['a'.repeat(40), 'b'.repeat(40)];
    cp.send({ v: 1, type: 'run_checks', id: 'r1', stepId: 30, taskId: 1, base, head, kind: 'behaviour', tests: [],
      inbound: { file: 'none.bundle', sha256: 'c'.repeat(64), size: 1, base, branch: 'agent/task-1', tip: null }, repo: { install: null, test: 'npm test', newTests: null, docsBuild: null } });
    const two = await cp.take(2); // the ack, and checks_ended, in either order
    const ack = two.find((x) => x.type === 'ack'); const ended = two.find((x) => x.type === 'checks_ended');
    assert.deepEqual(ack?.type === 'ack' && [ack.re, ack.ok, ack.reason], ['r1', true, null]);
    assert.deepEqual(ended?.type === 'checks_ended' && [ended.stepId, ended.checks.map((c) => [c.name, c.pass])], [30, [['setup', false]]]);
    cp.send({ v: 1, type: 'status', id: 's1' });
    const status = await cp.next();
    assert.deepEqual(status.type === 'status' && status.running, []);
    assert.match(readFileSync(join(cfg.logDir, 'runner.log'), 'utf8'), /the code checks did not end/);
    await runner.stop();
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('until later tasks add sessions, every other control-plane message is acked as not done, so the queue retries it', async () => {
  const root = tempDir();
  try {
    const cfg = testConfig(root);
    mkdirSync(cfg.logDir, { recursive: true });
    const runner = await start(writeConfig(root));
    const cp = await connectPeer(cfg.socket);
    cp.send({ v: 1, type: 'cleanup', id: 'c1', taskId: 1 });
    const ack = await cp.next();
    assert.deepEqual(ack.type === 'ack' && [ack.re, ack.ok, ack.reason], ['c1', false, null]);
    await runner.stop();
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('a start sends every commit the control plane has not confirmed, from the tasks\' state on disk, before its first status answer', async () => {
  const root = tempDir();
  try {
    const cfg = testConfig(root);
    mkdirSync(cfg.logDir, { recursive: true }); mkdirSync(cfg.stateDir, { recursive: true });
    const reported = { stepId: 9, taskId: 1, commit: '2'.repeat(40), bundle: { file: 'b.bundle', sha256: 'b'.repeat(64), size: 10 }, restarted: false };
    writeFileSync(join(cfg.stateDir, 'task-1.json'), JSON.stringify({ reported })); // what the runner left when it stopped
    const runner = await start(writeConfig(root));
    const cp = await connectPeer(cfg.socket);
    cp.send({ v: 1, type: 'status', id: 's1' });
    const [first, second] = await cp.take(2);
    assert.deepEqual([first?.type === 'committed' && first.commit, second?.type], ['2'.repeat(40), 'status']);
    await runner.stop();
  } finally { rmSync(root, { recursive: true, force: true }); }
});
