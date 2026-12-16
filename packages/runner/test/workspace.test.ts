import { before, beforeEach, test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFileSync, chmodSync, cpSync, existsSync, mkdirSync, promises, readdirSync, readFileSync, realpathSync, rmSync, statSync, truncateSync, utimesSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { SandboxManager } from '@anthropic-ai/sandbox-runtime';
import type { Sha } from '@dulystaff/contract';
import type { Inbound, RunChecks, StartStep } from '@dulystaff/contract/runner';
import { git, GitError } from '@dulystaff/control-plane/src/git.ts';
import { identity } from '@dulystaff/control-plane/test/helpers/git-fixtures.ts';
import type { RunnerConfig } from '../src/config.ts';
import { GIT_FILE_MAX_BYTES } from '../src/constants.ts';
import type { Log } from '../src/log.ts';
import { createSandbox, type Sandbox } from '../src/sandbox.ts';
import { CloneChanged, createWorkspace, type Workspace } from '../src/workspace.ts';
import { tempDir, testConfig } from './helpers.ts';

// Every git call goes through a shim first on PATH, which records the folder it ran in and its arguments, then runs the real git.
// git.ts passes git only PATH from this process, so the shim sees every call. The tests' own sandbox runs git as it is.
const shimDir = tempDir(); const callsFile = join(tempDir(), 'calls');
const realGit = execFileSync('/bin/sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
writeFileSync(join(shimDir, 'git'), `#!/bin/sh\nprintf '%s\\0' "$(pwd -P)" "$@" >> '${callsFile}'\nprintf '\\0' >> '${callsFile}'\nexec '${realGit}' "$@"\n`);
chmodSync(join(shimDir, 'git'), 0o755);
process.env['PATH'] = `${shimDir}:${process.env['PATH'] ?? ''}`;
const calls = (): { dir: string; args: string[] }[] => (existsSync(callsFile) ? readFileSync(callsFile, 'utf8').split('\0\0').filter((r) => r !== '') : [])
  .map((r) => { const [dir, ...args] = r.split('\0'); return { dir: dir!, args }; });
const gitCallsIn = (dir: string) => calls().filter((c) => c.dir === realpathSync(dir));
const unsandboxed: Sandbox = async () => [];

const rev = async (dir: string, ref = 'HEAD') => (await git(['rev-parse', ref], { cwd: dir })).trim();
async function commit(dir: string, message: string): Promise<Sha> {
  writeFileSync(join(dir, `${message.replace(/\W/g, '')}.txt`), `${message}\n`);
  await git(['add', '-A'], { cwd: dir }); await git(['commit', '-q', '-m', message], { cwd: dir, env: identity });
  return rev(dir);
}
// A bundle's header: its prerequisites (lines that start with -) and its refs, up to the blank line.
const header = (path: string) => readFileSync(path, 'latin1').split('\n\n')[0]!.split('\n').slice(1);
const prerequisites = (path: string) => header(path).filter((l) => l.startsWith('-')).map((l) => l.slice(1, 41));
const heads = (path: string) => header(path).filter((l) => !l.startsWith('-'));

// The repo as GitHub has it: the base on main, and task 1's branch one commit on (pushed earlier).
let src: string, BASE: Sha, C1: Sha;
before(async () => {
  src = tempDir();
  await git(['init', '-q', '-b', 'main'], { cwd: src });
  mkdirSync(join(src, 'src'));
  writeFileSync(join(src, '.gitignore'), 'node_modules/\n'); writeFileSync(join(src, 'src/a.ts'), 'one\n');
  BASE = await commit(src, 'Base');
  await git(['checkout', '-q', '-b', 'agent/task-1'], { cwd: src });
  writeFileSync(join(src, 'src/a.ts'), 'two\n'); C1 = await commit(src, 'One');
  await git(['update-ref', 'refs/dulystaff/base', BASE], { cwd: src });
});

// The inbound bundle the control plane writes for a task: the base, and the task's branch once it is on GitHub.
async function inbound(c: RunnerConfig, taskId: number, refs: string[]): Promise<Inbound> {
  const made = join(tempDir(), 'in.bundle');
  await git(['bundle', 'create', '-q', made, ...refs], { cwd: src });
  const bytes = readFileSync(made); const sha256 = createHash('sha256').update(bytes).digest('hex');
  mkdirSync(join(c.inboundDir, `task-${taskId}`), { recursive: true });
  writeFileSync(join(c.inboundDir, `task-${taskId}`, `${sha256}.bundle`), bytes);
  return { file: `${sha256}.bundle`, sha256, size: bytes.length, base: BASE, branch: `agent/task-${taskId}`, tip: refs.length > 1 ? C1 : null };
}

let config: RunnerConfig, ws: Workspace, IN1: Inbound, IN2: Inbound, logged: { level: string; msg: string; fields: Record<string, unknown> }[];
const log: Log = {
  info: (msg, fields = {}) => { logged.push({ level: 'info', msg, fields }); },
  warn: (msg, fields = {}) => { logged.push({ level: 'warn', msg, fields }); },
  error: (msg, fields = {}) => { logged.push({ level: 'error', msg, fields }); },
};
beforeEach(async () => {
  config = testConfig(tempDir()); logged = [];
  IN1 = await inbound(config, 1, ['refs/dulystaff/base', 'refs/heads/agent/task-1']);
  IN2 = await inbound(config, 2, ['refs/dulystaff/base']);
  ws = createWorkspace(config, log, unsandboxed);
});
const coder = (o: Partial<StartStep> = {}): StartStep => ({
  stepId: 9, taskId: 1, step: 'coder', agent: 'coder', cli: 'claude', model: 'claude-opus-5-5', effort: null, tools: ['Read'], maxTurns: 200,
  reportKind: 'change', inbound: IN1, fromCommit: C1, prompt: '', budget: { maxPlanShare: 0.1, maxMinutes: 60 },
  policy: { tools: [], allowOnce: [], hash: '0'.repeat(64) }, restartSessions: true, ...o,
});
const checks = (o: Partial<RunChecks> = {}): RunChecks => ({
  stepId: 30, taskId: 1, base: BASE, head: C1, kind: 'behaviour', tests: [], inbound: IN1, repo: { install: null, test: 'npm test', newTests: null, docsBuild: null }, ...o,
});

test('a coder step runs in the task\'s clone, on agent/task-<id>, at fromCommit, with nothing left from the last session but ignored files', async () => {
  const dir = await ws.prepare(coder());
  assert.equal(dir, join(config.workDir, 'task-1', 'repo'));
  assert.equal(await rev(dir), C1); assert.equal((await git(['symbolic-ref', 'HEAD'], { cwd: dir })).trim(), 'refs/heads/agent/task-1');
  await commit(dir, 'Left by the session');
  writeFileSync(join(dir, 'stray.ts'), ''); writeFileSync(join(dir, 'src/a.ts'), 'changed');
  mkdirSync(join(dir, 'node_modules')); writeFileSync(join(dir, 'node_modules/kept'), '');
  writeFileSync(join(dir, '.git/index.lock'), ''); // a session stopped in the middle of a git command
  assert.equal(await ws.prepare(coder()), dir);
  assert.equal(await rev(dir), C1); assert.equal(await rev(dir, 'refs/heads/agent/task-1'), C1);
  assert.equal(existsSync(join(dir, 'stray.ts')), false); assert.equal(readFileSync(join(dir, 'src/a.ts'), 'utf8'), 'two\n');
  assert.equal(existsSync(join(dir, 'node_modules/kept')), true);
  await ws.prepare(coder({ fromCommit: BASE })); assert.equal(await rev(dir), BASE); // a plan step on the base, say
});

test('the inbound bundle is copied in and its hash checked before use; a wrong hash starts nothing', async () => {
  const before = calls().length;
  await assert.rejects(ws.prepare(coder({ inbound: { ...IN1, sha256: 'f'.repeat(64) } })), /hash/);
  assert.equal(calls().length, before); assert.equal(existsSync(join(config.workDir, 'task-1', 'repo')), false);
  await assert.rejects(ws.prepare(coder({ inbound: { ...IN1, size: IN1.size + 1 } })), /hash/);
  await ws.prepare(coder());
  assert.ok(calls().slice(before).every((c) => c.args.every((a) => !a.includes(config.inboundDir)))); // git read the copy, never the control plane's file
  assert.deepEqual(readdirSync(join(config.workDir, 'task-1')), ['repo']); // and the copy is gone
});

test('a verifier step gets a throwaway clone at the head, removed when its step ends, and its commits are never bundled', async () => {
  await ws.prepare(coder()); ws.pushed(1, C1);
  const dir = await ws.prepare(coder({ stepId: 20, step: 'verifier_1', agent: 'verifier', reportKind: 'verdict' }));
  assert.equal(dir, join(config.workDir, 'task-1', 'run-20')); assert.equal(await rev(dir), C1);
  assert.equal(existsSync(join(dir, '.git/objects/info/alternates')), false);
  await git(['checkout', '-q', '-B', 'agent/task-1'], { cwd: dir }); await commit(dir, 'By the verifier');
  assert.equal(await ws.newCommit(1, 20), null);
  await ws.drop(20);
  assert.equal(existsSync(dir), false); assert.deepEqual(readdirSync(config.outboundDir), []);
  assert.equal(existsSync(join(config.workDir, 'task-1', 'repo')), true);
});

test('the code checks get fresh clones of the base and the head, and one more of the base for a re-run, all removed when the step ends', async () => {
  const { base, head } = await ws.checkClones(checks());
  assert.equal(await rev(base), BASE); assert.equal(await rev(head), C1);
  const again = await ws.baseClone(checks());
  assert.ok(![base, head].includes(again)); assert.equal(await rev(again), BASE);
  assert.equal((await ws.gitIn(head, ['rev-parse', 'HEAD'])).trim(), C1); // their hashes are kept too
  await ws.drop(30);
  for (const d of [base, head, again]) assert.equal(existsSync(d), false);
  await assert.rejects(ws.gitIn(head, ['status']), CloneChanged); // a dropped clone's hashes are gone with it
});

test('a new commit makes a bundle of only the commits since the last pushed one, in the outbound folder, 0640', async () => {
  const dir = await ws.prepare(coder()); ws.pushed(1, C1);
  const C2 = await commit(dir, 'Two');
  const c = await ws.newCommit(1, 9);
  assert.equal(c!.commit, C2); assert.equal(c!.bundle.file, `task-1-${C2}.bundle`);
  const path = join(config.outboundDir, c!.bundle.file);
  assert.deepEqual(prerequisites(path), [C1]); assert.deepEqual(heads(path), [`${C2} refs/heads/agent/task-1`]);
  assert.equal(statSync(path).mode & 0o777, 0o640);
  assert.equal(c!.bundle.sha256, createHash('sha256').update(readFileSync(path)).digest('hex')); assert.equal(c!.bundle.size, statSync(path).size);
  assert.deepEqual(readdirSync(config.outboundDir), [c!.bundle.file]); // no temporary file is left
  assert.deepEqual(ws.taskState.read(1).reported, { stepId: 9, taskId: 1, commit: C2, bundle: c!.bundle, restarted: false });
  assert.equal(await ws.newCommit(1, 9), null); // the same commit is bundled once
  const C3 = await commit(dir, 'Three');
  assert.deepEqual(prerequisites(join(config.outboundDir, (await ws.newCommit(1, 9))!.bundle.file)), [C1]); // still since the last pushed one
  ws.pushed(1, C3); assert.equal(await ws.newCommit(1, 9), null);
});

// Durable commits: what a commit changed reaches the disk itself before newCommit gives it to the sessions, which send committed.
test('committed is sent only after the files the commit changed, their folders, .git, the bundle, the outbound folder and the task\'s state are flushed', async () => {
  const order: string[] = [];
  const w = createWorkspace(config, log, unsandboxed, undefined, async (p) => { order.push(p); });
  const dir = await w.prepare(coder()); w.pushed(1, C1);
  const C2 = await commit(dir, 'Two');
  order.length = 0;
  const c = await w.newCommit(1, 9);
  order.push('send committed');
  const gitDir = join(dir, '.git');
  const object = join(gitDir, 'objects', C2.slice(0, 2), C2.slice(2)); const ref = join(gitDir, 'refs/heads/agent/task-1');
  for (const [file, folder] of [[object, dirname(object)], [ref, dirname(ref)]] as const) {
    assert.ok(order.includes(file) && order.indexOf(file) < order.indexOf(folder), file);
  }
  const tail = order.slice(-6);
  assert.match(tail[3]!, /\/state\/task-1\.json\.[0-9a-f]+\.new$/); // the state's new copy, before it is renamed into place
  assert.deepEqual(tail, [gitDir, join(config.outboundDir, c!.bundle.file), config.outboundDir, tail[3], config.stateDir, 'send committed']);
  assert.ok(!order.some((p) => p.startsWith(join(gitDir, 'npm-cache'))));
});

// A task's state file is replaced whole, and on the disk itself, by every write: a cut can never leave a copy whose data is not there.
test('every state write goes to the disk: a new file, flushed, renamed into place, then the folder flushed, all off the event loop', async () => {
  const file = join(config.stateDir, 'task-1.json');
  const seen: [string, string][] = []; // each flush, and what the state file held then
  const w = createWorkspace(config, log, unsandboxed, undefined, async (p) => {
    seen.push([p === config.stateDir ? 'folder' : 'new copy', existsSync(file) ? readFileSync(file, 'utf8') : 'none']);
    await new Promise((r) => setTimeout(r, 5));
  });
  const writing = w.taskState.update(1, { denials: 1 });
  assert.equal(w.taskState.read(1).denials, 1); // read at once, before it is on disk
  const second = w.taskState.update(1, { restarted: true });
  assert.equal(await Promise.race([writing.then(() => 'written'), new Promise((r) => setImmediate(() => r('pending')))]), 'pending');
  await writing; await second;
  const both = readFileSync(file, 'utf8');
  assert.deepEqual(JSON.parse(both), { lastPushed: null, restarted: true, denials: 1, reported: null, hashes: null });
  assert.deepEqual(seen.slice(0, 2), [['new copy', 'none'], ['folder', both]]); // the first write already carried both updates
  assert.deepEqual(readdirSync(config.stateDir), ['task-1.json']);
  await w.pushed(1, C1);
  assert.equal(seen.at(-2)![0], 'new copy'); assert.equal(seen.at(-1)![0], 'folder');
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).lastPushed, C1);
});

test('at start, a state write a cut left unfinished goes with one log line each, the last good copy is kept, and a file no copy replaces is set aside', async () => {
  const good = (o: object) => JSON.stringify({ lastPushed: C1, restarted: false, denials: 0, reported: null, hashes: null, ...o });
  mkdirSync(config.stateDir, { recursive: true });
  const put = (name: string, text: string) => writeFileSync(join(config.stateDir, name), text);
  put('task-1.json', good({ denials: 1 })); put('task-1.json.aaaaaaaaaaaa.new', '{"lastPus'); // a new copy cut short: the old one stands
  put('task-2.json', ''); put('task-2.json.bbbbbbbbbbbb.new', good({ denials: 2 })); // an empty file, from a write before this fix: the whole new copy takes its place
  put('task-3.json', ''); // empty, and nothing better: the task's state starts afresh, and the file is kept aside, as a read can fail on a whole file too
  put('task-4.json', good({ denials: 4 })); // untouched
  const w = createWorkspace(config, log, unsandboxed);
  assert.deepEqual([1, 2, 3, 4].map((id) => w.taskState.read(id).denials), [1, 2, 0, 4]);
  assert.deepEqual(readdirSync(config.stateDir).sort(), ['task-1.json', 'task-2.json', 'task-3.json.unreadable', 'task-4.json']);
  assert.deepEqual(logged.map((l) => [l.level, l.msg, l.fields['taskId']]), [
    ['warn', 'removed a write of a task\'s state that a cut left unfinished; the last good copy stays', 1],
    ['warn', 'a task\'s state file could not be read; its last whole copy, left by a cut, takes its place', 2],
    ['warn', 'a task\'s state file could not be read, and no whole copy is left; it is set aside as .unreadable, and its state starts afresh', 3],
  ]);
  await w.cleanup(3);
  assert.equal(existsSync(join(config.stateDir, 'task-3.json.unreadable')), false, 'and it goes with its task');
});

// A runner started again flushes all of a task clone's .git with its first commit: prepare sets no flush time, so what changed before it,
// a change a crash left unflushed say, goes to the disk too.
test('the first commit after the runner starts again flushes all of .git, what changed before its prepare too', async () => {
  const dir = await ws.prepare(coder()); // the clone, as the runner before left it
  const before = new Date(Date.now() - 10_000); utimesSync(join(dir, '.git/config'), before, before);
  const order: string[] = [];
  const w = createWorkspace(config, log, unsandboxed, undefined, async (p) => { order.push(p); }); // the runner, started again
  await w.prepare(coder()); await w.pushed(1, C1);
  await commit(dir, 'Two');
  order.length = 0;
  assert.ok(await w.newCommit(1, 9));
  assert.ok(order.includes(join(dir, '.git/config')));
});

test('a flush that fails reports nothing, and the next look tries again', async () => {
  let failing = true;
  const w = createWorkspace(config, log, unsandboxed, undefined, async (p) => {
    if (failing && p === config.outboundDir) throw Object.assign(new Error('EIO: i/o error'), { code: 'EIO' });
  });
  const dir = await w.prepare(coder()); w.pushed(1, C1);
  const C2 = await commit(dir, 'Two');
  assert.equal(await w.newCommit(1, 9), null);
  assert.equal(w.taskState.read(1).reported, null);
  assert.deepEqual(logged.filter((l) => l.level === 'error').map((l) => [l.msg, l.fields]),
    [['a commit could not be flushed to disk, so it is not reported yet', { taskId: 1, stepId: 9, commit: C2, code: 'EIO' }]]);
  failing = false;
  assert.equal((await w.newCommit(1, 9))?.commit, C2);
  assert.equal(w.taskState.read(1).reported?.commit, C2);
});

test('the flush time is logged in milliseconds', async () => {
  const dir = await ws.prepare(coder()); ws.pushed(1, C1);
  const C2 = await commit(dir, 'Two');
  await ws.newCommit(1, 9); // the real flush
  const line = logged.find((l) => l.msg === 'commit flushed to disk');
  assert.deepEqual(line && { ...line.fields, ms: typeof line.fields['ms'] }, { taskId: 1, stepId: 9, commit: C2, ms: 'number' });
});

test('before anything is pushed, a bundle holds the commits since the step\'s fromCommit', async () => {
  const dir = await ws.prepare(coder({ taskId: 2, inbound: IN2, fromCommit: BASE }));
  const C2 = await commit(dir, 'Two');
  const c = await ws.newCommit(2, 9);
  assert.equal(c!.commit, C2); assert.deepEqual(prerequisites(join(config.outboundDir, c!.bundle.file)), [BASE]);
});

test('a commit that does not descend from the last pushed one is not bundled, and is logged', async () => {
  const dir = await ws.prepare(coder()); ws.pushed(1, C1);
  await git(['commit', '-q', '--amend', '-m', 'One, amended'], { cwd: dir, env: identity });
  const amended = await rev(dir);
  assert.equal(await ws.newCommit(1, 9), null);
  assert.equal(await ws.newCommit(1, 9), null);
  assert.deepEqual(readdirSync(config.outboundDir), []);
  const lines = logged.filter((l) => l.level === 'warn' && /does not descend/.test(l.msg));
  assert.equal(lines.length, 1); // once, not on every look
  assert.deepEqual(lines[0]!.fields, { taskId: 1, stepId: 9, commit: amended, since: C1 });
  await git(['reset', '-q', '--hard', C1], { cwd: dir }); assert.equal(await ws.newCommit(1, 9), null); // back on the pushed one: nothing new
});

test('after the task\'s branch is rewritten on GitHub, a step from the new head bundles its commits since that head', async (t) => {
  await ws.prepare(coder()); ws.pushed(1, C1); // C1 was pushed; then Alex rebases the PR, and GitHub's branch no longer holds it
  const R1 = (await git(['commit-tree', `${BASE}^{tree}`, '-p', BASE, '-m', 'One, rebased'], { cwd: src, env: identity })).trim();
  await git(['update-ref', 'refs/heads/rewritten', R1], { cwd: src });
  t.after(() => git(['update-ref', '-d', 'refs/heads/rewritten'], { cwd: src }));
  const dir = await ws.prepare(coder({ stepId: 11, fromCommit: R1, inbound: await inbound(config, 1, ['refs/dulystaff/base', 'refs/heads/rewritten']) }));
  const C2 = await commit(dir, 'Two');
  const c = await ws.newCommit(1, 11);
  assert.equal(c?.commit, C2);
  assert.deepEqual(prerequisites(join(config.outboundDir, c!.bundle.file)), [R1]);
});

test('no new commit, no bundle', async () => {
  await ws.prepare(coder()); ws.pushed(1, C1);
  assert.equal(await ws.newCommit(1, 9), null);
  assert.equal(await ws.newCommit(3, 9), null); // a task with no clone
  assert.deepEqual(readdirSync(config.outboundDir), []);
});

test('two tasks share no objects and no refs', async () => {
  const one = await ws.prepare(coder()); const two = await ws.prepare(coder({ taskId: 2, stepId: 10, inbound: IN2, fromCommit: BASE }));
  assert.notEqual(one, two);
  for (const d of [one, two]) assert.equal(existsSync(join(d, '.git/objects/info/alternates')), false);
  await commit(one, 'Only in task 1');
  await assert.rejects(git(['cat-file', '-e', `${C1}^{commit}`], { cwd: two }), GitError);
  assert.equal(await git(['for-each-ref', '--format=%(refname)', 'refs/heads/agent/task-1'], { cwd: two }), '');
});

// Holds every recursive delete until the test lets it go, so a test can show the event loop runs meanwhile. A synchronous delete of a
// clone with its node_modules and npm cache would stop the runner's one loop, its policy answers included, for seconds.
function heldDeletes(t: TestContext) {
  const real = promises.rm.bind(promises);
  const held: string[] = [];
  let release = () => {};
  const gate = new Promise<void>((r) => { release = r; });
  t.mock.method(promises, 'rm', async (path: string, o?: { recursive?: boolean }) => { if (o?.recursive) { held.push(path); await gate; } return real(path, o); });
  return { held, release };
}
const settles = (p: Promise<unknown>) => Promise.race([p.then(() => true), new Promise<boolean>((r) => setTimeout(() => r(false), 50))]);
const timerFires = () => new Promise<boolean>((r) => setTimeout(() => r(true), 10));

test('a clone is deleted off the event loop: timers run while drop, cleanup and a fresh clone wait on the delete', async (t) => {
  const { base } = await ws.checkClones(checks()); // two clones of task 1's step 30
  const other = await ws.prepare(coder({ stepId: 40, taskId: 2, inbound: IN2, fromCommit: BASE }));
  const { held, release } = heldDeletes(t);
  const dropping = ws.drop(30); const cleaning = ws.cleanup(2); const making = ws.prepare(coder({ stepId: 31, step: 'verifier_1' }));
  assert.equal(await timerFires(), true);
  assert.deepEqual(await Promise.all([settles(dropping), settles(cleaning), settles(making)]), [false, false, false]);
  assert.deepEqual(held.sort(), [base, join(config.workDir, 'task-1', 'run-31'), join(config.workDir, 'task-2')].sort()); // drop deletes one folder at a time
  release();
  await dropping; await cleaning; await making;
  assert.equal(existsSync(base), false); assert.equal(existsSync(join(config.workDir, 'task-1', 'checks-30-head')), false); assert.equal(existsSync(other), false);
  assert.equal(existsSync(join(config.workDir, 'task-1', 'run-31', '.git')), true);
});

test('cleanup removes the task\'s folder, its outbound files and its state, and runs no git', async () => {
  const dir = await ws.prepare(coder()); ws.pushed(1, C1);
  await commit(dir, 'Two'); await ws.newCommit(1, 9);
  await ws.prepare(coder({ taskId: 2, stepId: 10, inbound: IN2, fromCommit: BASE })); ws.pushed(2, BASE);
  const before = calls().length;
  await ws.cleanup(1);
  assert.equal(calls().length, before);
  assert.equal(existsSync(join(config.workDir, 'task-1')), false);
  assert.deepEqual(readdirSync(config.outboundDir), []);
  assert.deepEqual(ws.taskState.all(), [2]); assert.equal(existsSync(join(config.workDir, 'task-2', 'repo')), true);
});

test('a smudge filter planted in .git/config is caught before any git call runs it, and no git runs in that clone', async () => {
  const marker = join(tempDir(), 'marker');
  const dir = await ws.prepare(coder()); const before = gitCallsIn(dir).length;
  appendFileSync(join(dir, '.git/config'), `[filter "x"]\n\tsmudge = touch ${marker}\n`); writeFileSync(join(dir, '.gitattributes'), '* filter=x\n');
  rmSync(join(dir, 'src/a.ts')); // so a reset that ran would write a file, through the filter
  await assert.rejects(ws.prepare(coder()), (e: CloneChanged) => e instanceof CloneChanged && e.file === '.git/config');
  await assert.rejects(ws.newCommit(1, 9), CloneChanged);
  await assert.rejects(ws.gitIn(dir, ['status']), CloneChanged);
  assert.equal(existsSync(marker), false); assert.equal(gitCallsIn(dir).length, before);
  assert.ok(logged.some((l) => l.level === 'error' && l.fields['file'] === '.git/config'));
});

// git opens .git/packed-refs, HEAD and index with a blocking open(), so a pipe planted there would hold the runner's git for ever.
test('git that hangs on a pipe planted in .git is killed at the time limit, and the clone counts as changed', { timeout: 60_000 }, async () => {
  const quick = createWorkspace(config, log, unsandboxed, 1_000);
  const dir = await quick.prepare(coder()); quick.pushed(1, C1);
  rmSync(join(dir, '.git/packed-refs'), { force: true }); execFileSync('mkfifo', [join(dir, '.git/packed-refs')]);
  const started = Date.now();
  await assert.rejects(quick.prepare(coder()), (e: CloneChanged) => e instanceof CloneChanged && e.file === '.git');
  await assert.rejects(quick.newCommit(1, 9), (e: CloneChanged) => e instanceof CloneChanged && e.file === '.git');
  assert.ok(Date.now() - started < 10_000);
  assert.ok(logged.some((l) => l.level === 'error' && l.fields['file'] === '.git'));
});

test('a .git/config or .git/info/attributes over GIT_FILE_MAX_BYTES counts as changed and is not read, even one the runner recorded', async () => {
  const dir = await ws.prepare(coder());
  truncateSync(join(dir, '.git/config'), 3 * 1024 ** 3); // 3 GiB, sparse: a read of it would fail, or hold the runner for long
  const before = gitCallsIn(dir).length;
  await assert.rejects(ws.gitIn(dir, ['status']), (e: CloneChanged) => e instanceof CloneChanged && e.file === '.git/config');
  ws.taskState.update(1, { hashes: { config: 'too big', attributes: ws.taskState.read(1).hashes!.attributes } }); // as if recorded so
  await assert.rejects(ws.gitIn(dir, ['status']), (e: CloneChanged) => e instanceof CloneChanged && e.file === '.git/config');
  assert.equal(gitCallsIn(dir).length, before);
  rmSync(dir, { recursive: true }); // and the same for attributes, in a fresh clone
  const again = await ws.prepare(coder());
  const attributes = join(again, '.git/info/attributes');
  mkdirSync(dirname(attributes), { recursive: true }); writeFileSync(attributes, ''); truncateSync(attributes, GIT_FILE_MAX_BYTES + 1);
  await assert.rejects(ws.gitIn(again, ['status']), (e: CloneChanged) => e instanceof CloneChanged && e.file === '.git/info/attributes');
});

test('a .git/info/attributes the session made or changed is caught the same way', async () => {
  const dir = await ws.prepare(coder()); const before = gitCallsIn(dir).length;
  mkdirSync(join(dir, '.git/info'), { recursive: true }); writeFileSync(join(dir, '.git/info/attributes'), '* filter=x\n');
  await assert.rejects(ws.prepare(coder()), (e: CloneChanged) => e instanceof CloneChanged && e.file === '.git/info/attributes');
  await assert.rejects(ws.gitIn(dir, ['status']), (e: CloneChanged) => e.file === '.git/info/attributes');
  assert.equal(gitCallsIn(dir).length, before);
});

test('a task clone with no recorded hashes counts as changed', async () => {
  const dir = await ws.prepare(coder()); const before = gitCallsIn(dir).length;
  ws.taskState.update(1, { hashes: null });
  await assert.rejects(ws.gitIn(dir, ['status']), CloneChanged);
  await assert.rejects(ws.prepare(coder()), CloneChanged);
  await assert.rejects(ws.gitIn(tempDir(), ['status']), CloneChanged); // a folder the workspace never made
  assert.equal(gitCallsIn(dir).length, before);
});

// A commondir file points git at another repository's config, which the hashes above never see: git runs pinned to the clone's own .git.
test('a commondir file planted in .git does not lead git to another config', async () => {
  const marker = join(tempDir(), 'marker');
  const dir = await ws.prepare(coder()); const other = join(tempDir(), 'other');
  cpSync(join(dir, '.git'), other, { recursive: true });
  appendFileSync(join(other, 'config'), `[filter "x"]\n\tsmudge = touch ${marker}\n`);
  writeFileSync(join(dir, '.git/commondir'), `${other}\n`); writeFileSync(join(dir, '.gitattributes'), '* filter=x\n');
  rmSync(join(dir, 'src/a.ts')); // so the reset must write a file, through the filter if git read that config
  await ws.prepare(coder());
  assert.equal(readFileSync(join(dir, 'src/a.ts'), 'utf8'), 'two\n');
  assert.equal(existsSync(marker), false);
});

test('two updates of different fields of a task\'s state both survive', async () => {
  assert.deepEqual(ws.taskState.read(1), { lastPushed: null, restarted: false, denials: 0, reported: null, hashes: null });
  const writes = [ws.taskState.update(1, { denials: 2 }), ws.taskState.update(1, { restarted: true })];
  const { denials, restarted } = ws.taskState.read(1);
  assert.deepEqual({ denials, restarted }, { denials: 2, restarted: true });
  await Promise.all(writes);
  assert.deepEqual(createWorkspace(config, log, unsandboxed).taskState.read(1).denials, 2); // it is on disk
  const twelve = ws.taskState.update(12, {}); assert.deepEqual(ws.taskState.all(), [1, 12]); // listed before it is on disk
  await twelve;
  assert.deepEqual(readdirSync(config.stateDir).sort(), ['task-1.json', 'task-12.json']); // no temporary file is left
});

// Seatbelt is macOS's. The same steps as above, with every git call in the sandbox.
test('in the sandbox, a clone is made, reset, and its new commit bundled', { skip: process.platform !== 'darwin' }, async (t) => {
  const sandboxed = createWorkspace(config, log, createSandbox(config));
  t.after(() => SandboxManager.reset());
  const dir = await sandboxed.prepare(coder()); sandboxed.pushed(1, C1);
  writeFileSync(join(dir, 'stray.ts'), '');
  assert.equal(await sandboxed.prepare(coder()), dir); assert.equal(existsSync(join(dir, 'stray.ts')), false);
  const C2 = await commit(dir, 'Two');
  const c = await sandboxed.newCommit(1, 9);
  assert.equal(c!.commit, C2); assert.equal(statSync(join(config.outboundDir, c!.bundle.file)).mode & 0o777, 0o640);
  const { base } = await sandboxed.checkClones(checks()); assert.equal(await rev(base), BASE);
});
