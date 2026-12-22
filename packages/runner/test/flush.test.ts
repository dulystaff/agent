import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { flushCommit, fullSync, gitRunning, staleLocks } from '../src/flush.ts';
import type { Log } from '../src/log.ts';
import { tempDir, until } from './helpers.ts';

const LONG_AGO = new Date('2026-01-01T00:00:00Z');
// Files and folders under `root`, each set to LONG_AGO, deepest first, so making a child does not move its folder's time again.
function made(root: string, files: string[]): void {
  for (const f of files) { mkdirSync(dirname(join(root, f)), { recursive: true }); writeFileSync(join(root, f), ''); }
  const all = new Set<string>([root]);
  for (const f of files) for (let p = join(root, f); p.startsWith(root); p = dirname(p)) all.add(p);
  for (const p of [...all].sort((a, b) => b.length - a.length)) utimesSync(p, LONG_AGO, LONG_AGO);
}
const recorder = (root: string) => {
  const order: string[] = [];
  return { order, sync: async (p: string) => { order.push(relative(root, p) || '.'); } };
};

test('only what changed since the last flush is flushed: each file before the folder that holds it, then .git, then the rest in order', async () => {
  const root = tempDir(); const gitDir = join(root, '.git');
  made(root, ['.git/HEAD', '.git/objects/ab/0123', '.git/refs/heads/main', '.git/npm-cache/old', 'outbound/task-1-c.bundle']);
  const since = Date.now() - 5_000;
  writeFileSync(join(gitDir, 'objects/ab/cdef'), 'the new commit'); // moves objects/ab too
  mkdirSync(join(gitDir, 'refs/heads/agent')); writeFileSync(join(gitDir, 'refs/heads/agent/task-1'), 'cdef'); // moves heads too
  writeFileSync(join(gitDir, 'npm-cache/new'), ''); // the sessions' npm cache, inside .git: never flushed
  const { order, sync } = recorder(root);
  const ms = await flushCommit(gitDir, since, [join(root, 'outbound/task-1-c.bundle'), join(root, 'outbound')], sync);
  assert.deepEqual(order, ['.git/objects/ab/cdef', '.git/objects/ab', '.git/refs/heads/agent/task-1', '.git/refs/heads/agent', '.git/refs/heads', '.git',
    'outbound/task-1-c.bundle', 'outbound']);
  assert.ok(Number.isInteger(ms) && ms >= 0);
});

test('a file changed just before the last flush began is flushed again, since a file\'s time can lag the clock', async () => {
  const root = tempDir(); const gitDir = join(root, '.git');
  made(root, ['.git/index']);
  const at = new Date(Date.now() - 500); utimesSync(join(gitDir, 'index'), at, at);
  const { order, sync } = recorder(root);
  await flushCommit(gitDir, Date.now(), [join(root, 'b'), root], sync);
  assert.deepEqual(order, ['.git/index', '.git', 'b', '.']);
});

test('a file that goes during the flush, as a lock file does, is skipped; any other failure fails the flush', async () => {
  const root = tempDir(); const gitDir = join(root, '.git');
  writeFileSync(join(root, 'b'), '');
  mkdirSync(gitDir); writeFileSync(join(gitDir, 'index.lock'), ''); writeFileSync(join(gitDir, 'index'), '');
  const gone = async (p: string) => { if (p.endsWith('.lock')) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' }); };
  await flushCommit(gitDir, 0, [join(root, 'b'), root], gone);
  const broken = async (p: string) => { if (p.endsWith('index')) throw Object.assign(new Error('EIO'), { code: 'EIO' }); };
  await assert.rejects(flushCommit(gitDir, 0, [join(root, 'b'), root], broken), { code: 'EIO' });
  await assert.rejects(flushCommit(gitDir, 0, [join(root, 'missing.bundle'), root], fullSync), { code: 'ENOENT' }); // the bundle itself must be there
});

test('a pipe or a link planted in .git is never opened, so the flush cannot hang on it', { timeout: 10_000 }, async () => {
  const root = tempDir(); const gitDir = join(root, '.git');
  mkdirSync(gitDir); writeFileSync(join(root, 'outside'), ''); writeFileSync(join(root, 'b'), '');
  execFileSync('mkfifo', [join(gitDir, 'packed-refs')]);
  symlinkSync(join(root, 'outside'), join(gitDir, 'HEAD'));
  const { order, sync } = recorder(root);
  await flushCommit(gitDir, 0, [join(root, 'b'), root], sync);
  assert.deepEqual(order, ['.git', 'b', '.']);
  await flushCommit(gitDir, 0, [join(root, 'b'), root]); // the real flush, past the pipe
});

test('the real flush takes a file and a folder, and refuses a link', async () => {
  const root = tempDir();
  writeFileSync(join(root, 'f'), 'x'); symlinkSync(join(root, 'f'), join(root, 'l'));
  await fullSync(join(root, 'f'));
  await fullSync(root);
  await assert.rejects(fullSync(join(root, 'l')), { code: 'ELOOP' });
});

const quiet: Log = { info: () => {}, warn: () => {}, error: () => {} };
test('on start, lock files under each task\'s .git are removed when no git process runs, and kept when one does', () => {
  const work = tempDir();
  const locks = ['task-1/repo/.git/index.lock', 'task-1/repo/.git/refs/heads/agent/task-1.lock', 'task-2/repo/.git/HEAD.lock'];
  const kept = ['task-1/repo/.git/index', 'task-1/repo/.git/npm-cache/_cacache/x.lock', 'task-1/run-20/.git/index.lock', 'other/repo/.git/index.lock'];
  for (const f of [...locks, ...kept]) { mkdirSync(dirname(join(work, f)), { recursive: true }); writeFileSync(join(work, f), ''); }
  assert.deepEqual(staleLocks(work, () => true, quiet), []);
  for (const f of locks) assert.equal(existsSync(join(work, f)), true);
  assert.deepEqual(staleLocks(work, () => false, quiet).map((p) => relative(work, p)).sort(), [...locks].sort());
  for (const f of locks) assert.equal(existsSync(join(work, f)), false);
  for (const f of kept) assert.equal(existsSync(join(work, f)), true);
  let asked = false;
  assert.deepEqual(staleLocks(work, () => { asked = true; return false; }, quiet), []);
  assert.equal(asked, false); // with no lock left, nothing to ask about
  assert.deepEqual(staleLocks(join(work, 'none'), () => false, quiet), []); // no work folder yet
});

test('a git process of this user counts as running', async (t: TestContext) => {
  const bin = tempDir(); symlinkSync('/bin/sleep', join(bin, 'git'));
  const child = spawn(join(bin, 'git'), ['30'], { stdio: 'ignore' });
  t.after(() => { child.kill('SIGKILL'); });
  await until(() => gitRunning());
});

test('with no process of this user by that name, pgrep exits 1, and none counts as running', () => {
  assert.equal(gitRunning(`no-such-process-${process.pid}`), false);
});
