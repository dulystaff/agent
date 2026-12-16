import { before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { cut, type ChangeKind, type Sha } from '@dulystaff/contract';
import { encodeRunnerLine, parseRunnerLine, RUNNER_MESSAGE_MAX_BYTES, RUNNER_PROTOCOL, type CheckLine, type FromRunner, type Inbound, type RunChecks, type Unenveloped }
  from '@dulystaff/contract/runner';
import { RUNNER_TEXT_MAX, UI_CHECK_FILES_MAX } from '@dulystaff/control-plane/src/constants.ts';
import { git, GitError } from '@dulystaff/control-plane/src/git.ts';
import { identity } from '@dulystaff/control-plane/test/helpers/git-fixtures.ts';
import { checksRunner, runChecks, type ChecksEnded } from '../src/checks.ts';
import type { RunnerConfig } from '../src/config.ts';
import { CHECK_DETAIL_MAX_CHARS, CHECK_FILES_MAX, CHECK_TIMEOUT_MS } from '../src/constants.ts';
import type { Log } from '../src/log.ts';
import type { InSandbox, Sandbox } from '../src/sandbox.ts';
import { cleanEnv } from '../src/start.ts';
import { CloneChanged, createWorkspace, type Workspace } from '../src/workspace.ts';
import { tempDir, testConfig } from './helpers.ts';

// The repo as GitHub has it: the base on main, and one branch per kind of change, all in one inbound bundle.
const lock = (packages: Record<string, object>) => JSON.stringify({ lockfileVersion: 3, packages: { '': { name: 'larch-site' }, ...packages } });
const BASE_PACKAGES = { 'node_modules/a': { version: '1.0.0', license: 'MIT' }, 'node_modules/esbuild': { version: '0.1.0', license: 'MIT', hasInstallScript: true } };
const A_TEST = 'it("a", () => { expect(1).toBe(1); expect(2).toBe(2); });\n';
const A_TEST_HEAD = A_TEST + 'it("b", () => { expect(3).toBe(3); });\n';
const FOOTER_TEST = 'it("footer", () => { expect(footer()).toBe(2); });\n';
const TESTS = ['test/a.test.ts', 'test/footer.test.ts'];

let src: string; let BASE: Sha; let bundle: Buffer;
const H: Record<string, Sha> = {};
async function branch(name: string, files: Record<string, string | null>): Promise<Sha> {
  await git(['checkout', '-q', '-B', name, BASE], { cwd: src });
  for (const [p, text] of Object.entries(files)) {
    if (text === null) { rmSync(join(src, p)); continue; }
    mkdirSync(dirname(join(src, p)), { recursive: true }); writeFileSync(join(src, p), text);
  }
  await git(['add', '-A'], { cwd: src }); await git(['commit', '-q', '-m', name], { cwd: src, env: identity });
  return (await git(['rev-parse', 'HEAD'], { cwd: src })).trim();
}
before(async () => {
  src = tempDir();
  await git(['init', '-q', '-b', 'main'], { cwd: src });
  for (const [p, text] of Object.entries({ 'README.md': '# larch-site\n', 'package.json': '{"name":"larch-site"}\n', 'package-lock.json': lock(BASE_PACKAGES),
    'src/footer.ts': 'export const footer = () => 1;\n', 'test/a.test.ts': A_TEST })) {
    mkdirSync(dirname(join(src, p)), { recursive: true }); writeFileSync(join(src, p), text);
  }
  await git(['add', '-A'], { cwd: src }); await git(['commit', '-q', '-m', 'Base'], { cwd: src, env: identity });
  BASE = (await git(['rev-parse', 'HEAD'], { cwd: src })).trim();
  H['behaviour'] = await branch('behaviour', { 'src/footer.ts': 'export const footer = () => 2;\n', 'test/footer.test.ts': FOOTER_TEST, 'test/a.test.ts': A_TEST_HEAD });
  H['claimed'] = await branch('claimed', { 'src/footer.ts': 'export const footer = () => 3;\n', 'test/footer.test.ts': FOOTER_TEST, 'test-results.json': '{"failed":0,"passed":2}\n' });
  H['refactor'] = await branch('refactor', { 'src/footer.ts': 'export const footer = () => 0 + 1;\n' });
  H['skipped'] = await branch('skipped', { 'test/a.test.ts': 'it.skip("a", () => { expect(1).toBe(1); });\n' });
  H['dependency'] = await branch('dependency', { 'package-lock.json': lock({ ...BASE_PACKAGES, 'node_modules/b': { version: '2.0.0', license: 'ISC' } }) });
  H['script'] = await branch('script', { 'package-lock.json': lock({ ...BASE_PACKAGES, 'node_modules/left-pad': { version: '1.3.0', license: 'WTFPL', hasInstallScript: true } }) });
  H['bump'] = await branch('bump', { 'package-lock.json': lock({ ...BASE_PACKAGES, 'node_modules/esbuild': { version: '0.2.0', license: 'MIT', hasInstallScript: true } }) });
  H['broken'] = await branch('broken', { 'package-lock.json': 'not json' });
  H['docs'] = await branch('docs', { 'README.md': null, 'docs/README.md': '# larch-site\n', 'docs/guide.md': '# Guide\n' });
  H['odd'] = await branch('odd', { 'test/$(touch pwned) a.test.ts': FOOTER_TEST, '-x.test.ts': FOOTER_TEST, 'test/a*.test.ts': FOOTER_TEST, 'test/a.test.ts': A_TEST_HEAD });
  const made = join(tempDir(), 'in.bundle');
  await git(['bundle', 'create', '-q', made, '--all'], { cwd: src });
  bundle = readFileSync(made);
});

// The fake sandbox: every command the checks run is recorded, with what each was given, and answered by `outcome`. Every git call in a
// clone is recorded too, through the sandbox the workspace asks before each one: `events` holds both, in order.
interface Call { command: string; dir: string; args: string[]; env: Record<string, string>; timeoutMs: number; where: 'base' | 'head' | 'rerun' }
type Outcome = { code: number; out?: string; timedOut?: boolean };
const REPO = { install: 'npm ci', test: 'npm test', newTests: 'npm test -- {files}', docsBuild: 'npm run docs' };
const NEW_TESTS = 'npm test -- "$@"';
const PASS: Outcome = { code: 0, out: '# tests 1\n# pass 1\n' };
const FAIL: Outcome = { code: 1, out: 'not ok 1 - footer\n# tests 1\n# fail 1\n' };
// A repo that behaves: install works, the new tests fail on the base and pass on the head, the full suite and the docs build pass.
const behaving = (c: Call): Outcome => (c.command === 'npm ci' ? { code: 0, out: 'added 2 packages\n' } : c.command === NEW_TESTS && c.where === 'base' ? FAIL : PASS);

let config: RunnerConfig, ws: Workspace, inbound: Inbound;
let calls: Call[]; let events: { kind: 'git' | 'run'; dir: string }[]; let outcome: (c: Call, nth: number) => Outcome; let logged: string[];
const quiet: Log = { info: () => {}, warn: () => {}, error: (msg) => { logged.push(msg); } };
const recording: Sandbox = async (writable) => { events.push({ kind: 'git', dir: writable[0]! }); return []; };
const whereOf = (dir: string): Call['where'] => (/-head$/.test(dir) ? 'head' : /-base$/.test(dir) ? 'base' : 'rerun');
const run: InSandbox = async (command, dir, o) => {
  const c: Call = { command, dir, ...o, where: whereOf(dir) };
  const nth = calls.filter((x) => x.command === command && x.where === c.where).length + 1;
  calls.push(c); events.push({ kind: 'run', dir });
  const r = outcome(c, nth);
  return { code: r.code, out: r.out ?? '', timedOut: r.timedOut ?? false };
};

beforeEach(() => {
  config = testConfig(tempDir());
  const sha256 = createHash('sha256').update(bundle).digest('hex');
  mkdirSync(join(config.inboundDir, 'task-1'), { recursive: true });
  writeFileSync(join(config.inboundDir, 'task-1', `${sha256}.bundle`), bundle);
  inbound = { file: `${sha256}.bundle`, sha256, size: bundle.length, base: BASE, branch: 'agent/task-1', tip: null };
  calls = []; events = []; outcome = behaving; logged = [];
  ws = createWorkspace(config, quiet, recording);
});

const checks = (kind: ChangeKind, head: Sha, tests: string[], o: Partial<RunChecks> = {}): RunChecks =>
  ({ stepId: 30, taskId: 1, base: BASE, head, kind, tests, inbound, repo: REPO, ...o });
const behaviour = () => checks('behaviour', H['behaviour']!, TESTS);
let ended: ChecksEnded;
async function check(m: RunChecks): Promise<ChecksEnded> { ended = await runChecks(m, { workspace: ws, run, config }); return ended; }
const names = (r: ChecksEnded) => r.checks.map((c) => c.name);
const line = (name: string): CheckLine => { const l = ended.checks.find((c) => c.name === name); assert.ok(l, name); return l; };
const pick = (l: CheckLine) => ({ pass: l.pass, preExisting: l.preExisting });
const runs = (command: string) => calls.filter((c) => c.command === command);
const clone = (name: string) => join(config.workDir, 'task-1', `checks-30-${name}`);
const baseClones = () => readdirSync(join(config.workDir, 'task-1')).filter((n) => /^checks-30-base-/.test(n)).length;

test('a behaviour change: the new tests fail on the base twice and pass on the head twice', async () => {
  assert.deepEqual(names(await check(behaviour())), ['install', 'new_tests_fail_on_base', 'new_tests_pass_on_head', 'tests_weakened', 'ran_tests']);
  assert.deepEqual(runs(NEW_TESTS).map((c) => [c.where, c.args]), [['base', TESTS], ['base', TESTS], ['head', TESTS], ['head', TESTS]]);
  assert.deepEqual(calls.map((c) => [c.command, c.where]).slice(0, 2), [['npm ci', 'head'], ['npm ci', 'base']]); // install first, in each clone
  assert.ok(ended.checks.every((c) => c.pass && !c.preExisting));
  assert.deepEqual(line('new_tests_fail_on_base').detail, 'not ok 1 - footer\n# tests 1\n# fail 1');
  assert.equal(ended.testsWeakened, false);
});

test('a result that flips between two runs fails the check', async () => {
  outcome = (c, nth) => (c.command === NEW_TESTS && c.where === 'base' ? (nth === 1 ? FAIL : PASS) : behaving(c));
  await check(behaviour());
  assert.deepEqual(pick(line('new_tests_fail_on_base')), { pass: false, preExisting: false });
  assert.equal(line('new_tests_fail_on_base').detail, 'Run 2 passed, and run 1 did not: the result is not stable.\n# tests 1\n# pass 1');
  outcome = (c, nth) => (c.command === NEW_TESTS && c.where === 'head' && nth === 2 ? FAIL : behaving(c)); calls = [];
  await check(behaviour());
  assert.deepEqual(pick(line('new_tests_pass_on_head')), { pass: false, preExisting: false });
  assert.match(line('new_tests_pass_on_head').detail, /^Run 2 failed with exit code 1, and run 1 did not: the result is not stable\.\nnot ok 1/);
});

test('a new test that also passes on the base fails new_tests_fail_on_base, after one run', async () => {
  outcome = (c) => (c.command === 'npm ci' ? { code: 0 } : PASS);
  await check(behaviour());
  assert.deepEqual(line('new_tests_fail_on_base'), { name: 'new_tests_fail_on_base', pass: false, preExisting: false, detail: 'It passed.\n# tests 1\n# pass 1' });
  assert.equal(runs(NEW_TESTS).filter((c) => c.where === 'base').length, 1);
});

// The control plane keeps the first RUNNER_TEXT_MAX characters of a detail (queue.ts, with the contract's cut). The runner cuts first,
// keeping the end, so the end of a failing run's output is what is stored, after its opening sentence.
test('a detail is never longer than the control plane keeps, so a long failure\'s last line reaches the stored detail', async () => {
  assert.ok(CHECK_DETAIL_MAX_CHARS <= RUNNER_TEXT_MAX);
  const long = `${Array.from({ length: 60 }, (_, i) => `not ok ${i} - ${'a long assertion message '.repeat(8)}`).join('\n')}\nnot ok 99 - the last line\n`;
  outcome = (c) => (c.command === NEW_TESTS && c.where === 'head' ? { code: 1, out: long } : c.command === 'npm ci' && c.where === 'base' ? { code: 1, out: long } : behaving(c));
  await check(behaviour());
  const stored = cut(line('install').detail, RUNNER_TEXT_MAX);
  assert.ok(stored.startsWith('On the base commit:\n') && stored.endsWith('not ok 99 - the last line'), stored);
  outcome = (c) => (c.command === NEW_TESTS && c.where === 'head' ? { code: 1, out: long } : behaving(c));
  await check(behaviour());
  for (const l of ended.checks) assert.ok(l.detail.length <= CHECK_DETAIL_MAX_CHARS, l.name);
  const head = cut(line('new_tests_pass_on_head').detail, RUNNER_TEXT_MAX);
  assert.ok(head.startsWith('It failed with exit code 1.\n') && head.endsWith('not ok 99 - the last line'), head);
});

test('a run past the time limit fails its check, even where a failure was wanted', async () => {
  outcome = (c) => (c.command === NEW_TESTS && c.where === 'base' ? { code: -1, out: 'still running\n', timedOut: true } : behaving(c));
  await check(behaviour());
  assert.deepEqual(line('new_tests_fail_on_base'), { name: 'new_tests_fail_on_base', pass: false, preExisting: false, detail: 'Stopped after 20 minutes.\nstill running' });
});

test('a behaviour change with no changed test file fails new_tests_fail_on_base and runs nothing', async () => {
  await check(checks('behaviour', H['refactor']!, []));
  assert.deepEqual(names(ended), ['new_tests_fail_on_base', 'tests_weakened', 'ran_tests']);
  assert.deepEqual(line('new_tests_fail_on_base'), { name: 'new_tests_fail_on_base', pass: false, preExisting: false, detail: 'No test file changed, so no new test fails on the base commit.' });
  assert.deepEqual(calls, []);
});

test('the base gets the head\'s versions of the changed test files before they run', async () => {
  const seen: Record<string, string> = {};
  outcome = (c) => {
    if (c.command === NEW_TESTS && c.where === 'base') for (const p of [...TESTS, 'src/footer.ts']) seen[p] = readFileSync(join(c.dir, p), 'utf8');
    return behaving(c);
  };
  await check(behaviour());
  assert.deepEqual(seen, { 'test/a.test.ts': A_TEST_HEAD, 'test/footer.test.ts': FOOTER_TEST, 'src/footer.ts': 'export const footer = () => 1;\n' }); // the code stays the base's
});

test('the session\'s test paths reach the command as its own arguments, are checked out as literal paths, and none reads as an option', async () => {
  const odd = ['test/$(touch pwned) a.test.ts', '-x.test.ts', 'test/a*.test.ts'];
  let base = '';
  outcome = (c) => {
    if (c.command === NEW_TESTS && c.where === 'base') { base = readFileSync(join(c.dir, 'test/a.test.ts'), 'utf8'); for (const p of odd) assert.equal(readFileSync(join(c.dir, p), 'utf8'), FOOTER_TEST, p); }
    return behaving(c);
  };
  await check(checks('behaviour', H['odd']!, odd));
  assert.deepEqual(runs(NEW_TESTS).map((c) => [c.command, c.args]).slice(0, 1), [['npm test -- "$@"', ['test/$(touch pwned) a.test.ts', './-x.test.ts', 'test/a*.test.ts']]]);
  assert.equal(base, A_TEST); // test/a*.test.ts named one file: test/a.test.ts kept the base's version
});

test('with no new_tests command the test command runs the new tests', async () => {
  outcome = (c) => (c.command === 'npm test' && c.where === 'base' ? FAIL : behaving(c));
  await check(checks('behaviour', H['behaviour']!, TESTS, { repo: { ...REPO, newTests: null } }));
  assert.deepEqual(runs('npm test').map((c) => [c.where, c.args]), [['base', TESTS], ['base', TESTS], ['head', TESTS], ['head', TESTS]]);
});

test('a refactor with a changed test file fails no_test_file_changed; one with none runs the full suite', async () => {
  await check(checks('refactor', H['behaviour']!, TESTS));
  assert.deepEqual(line('no_test_file_changed'), { name: 'no_test_file_changed', pass: false, preExisting: false, detail: 'test/a.test.ts changed.\ntest/footer.test.ts changed.' });
  calls = [];
  assert.deepEqual(names(await check(checks('refactor', H['refactor']!, []))), ['install', 'no_test_file_changed', 'full_suite', 'tests_weakened', 'ran_tests']);
  assert.ok(ended.checks.every((c) => c.pass));
  assert.deepEqual(calls.map((c) => [c.command, c.where]), [['npm ci', 'head'], ['npm test', 'head'], ['npm test', 'head']]);
});

test('a dependency update runs the full suite and the report; a docs-only change runs only the docs build', async () => {
  assert.deepEqual(names(await check(checks('dependency', H['dependency']!, []))), ['install', 'dependency_report', 'full_suite', 'tests_weakened', 'ran_tests']);
  assert.deepEqual(line('dependency_report'), { name: 'dependency_report', pass: true, preExisting: false, detail: 'b@2.0.0, ISC' });
  calls = [];
  assert.deepEqual(names(await check(checks('docs', H['docs']!, []))), ['install', 'docs_build']);
  assert.deepEqual(calls.map((c) => [c.command, c.where]), [['npm ci', 'head'], ['npm run docs', 'head'], ['npm run docs', 'head']]);
  calls = [];
  assert.deepEqual(await check(checks('docs', H['docs']!, [], { repo: { ...REPO, docsBuild: null } })).then((r) => r.checks),
    [{ name: 'docs_build', pass: true, preExisting: false, detail: 'The repo file names no docs build.' }]);
  assert.deepEqual(calls, []);
});

test('a new install script fails the dependency report; a new version of a package that already ran one only asks', async () => {
  await check(checks('dependency', H['script']!, []));
  assert.deepEqual(line('dependency_report'), { name: 'dependency_report', pass: false, preExisting: false, detail: 'left-pad@1.3.0, WTFPL, runs an install script' });
  assert.equal(ended.testsWeakened, false);
  await check(checks('dependency', H['bump']!, []));
  assert.deepEqual(line('dependency_report'), { name: 'dependency_report', pass: true, preExisting: false, detail: 'esbuild@0.2.0, MIT, runs an install script, as its base version did' });
  assert.equal(ended.testsWeakened, true);
});

test('a lock that does not parse is no proof: a failing install fails the checks, and nothing else runs', async () => {
  outcome = (c) => (c.command === 'npm ci' ? { code: 1, out: 'npm error Invalid package-lock.json\n' } : behaving(c));
  assert.deepEqual((await check(checks('dependency', H['broken']!, []))).checks,
    [{ name: 'install', pass: false, preExisting: false, detail: 'npm error Invalid package-lock.json' }]);
  assert.deepEqual(calls.map((c) => c.command), ['npm ci']);
});

test('a failing full suite runs again on the base commit in a fresh clone; failing there too marks it pre-existing', async () => {
  outcome = (c) => (c.command === 'npm test' ? FAIL : behaving(c));
  await check(checks('refactor', H['refactor']!, []));
  assert.deepEqual(line('full_suite'), { name: 'full_suite', pass: false, preExisting: true, detail: 'Fails on the base commit too: older than this change.' });
  assert.equal(baseClones(), 1);
  const again = calls.filter((c) => c.where === 'rerun');
  assert.deepEqual(again.map((c) => c.command), ['npm ci', 'npm test', 'npm test']);
  assert.equal(readFileSync(join(again[0]!.dir, 'src/footer.ts'), 'utf8'), 'export const footer = () => 1;\n'); // the base
  assert.ok(events.findIndex((e) => e.dir === again[0]!.dir) > events.findIndex((e) => e.kind === 'run' && e.dir === clone('head'))); // made after the head's runs: fresh
});

test('a failing full suite or docs build that passes on the base is not pre-existing', async () => {
  outcome = (c) => (c.command === 'npm test' && c.where === 'head' ? FAIL : behaving(c));
  await check(checks('dependency', H['dependency']!, []));
  assert.deepEqual(line('full_suite'), { name: 'full_suite', pass: false, preExisting: false, detail: 'It failed with exit code 1.\nnot ok 1 - footer\n# tests 1\n# fail 1' });
  outcome = (c) => (c.command === 'npm run docs' && c.where === 'head' ? { code: 2, out: 'broken link\n' } : c.command === 'npm run docs' ? { code: 0 } : behaving(c));
  await check(checks('docs', H['docs']!, []));
  assert.deepEqual(line('docs_build'), { name: 'docs_build', pass: false, preExisting: false, detail: 'It failed with exit code 2.\nbroken link' });
  outcome = (c) => (c.command === 'npm run docs' ? { code: 2, out: 'broken link\n' } : behaving(c));
  await check(checks('docs', H['docs']!, []));
  assert.deepEqual(pick(line('docs_build')), { pass: false, preExisting: true });
});

test('a base that does not install proves nothing: the full suite is not pre-existing', async () => {
  outcome = (c) => (c.command === 'npm test' || (c.command === 'npm ci' && c.where === 'rerun') ? FAIL : behaving(c));
  await check(checks('refactor', H['refactor']!, []));
  assert.deepEqual(pick(line('full_suite')), { pass: false, preExisting: false });
  assert.deepEqual(calls.filter((c) => c.where === 'rerun').map((c) => c.command), ['npm ci']);
});

test('new tests that fail on the head are never pre-existing, and the code checks fail', async () => {
  outcome = (c) => (c.command === NEW_TESTS ? FAIL : behaving(c));
  await check(behaviour());
  assert.deepEqual(pick(line('new_tests_pass_on_head')), { pass: false, preExisting: false }); assert.equal(baseClones(), 0);
});

test('only full_suite and docs_build are run again on the base; a failing install never is', async () => {
  outcome = (c) => (c.command === 'npm ci' ? { code: 1, out: 'npm error code E404\n' } : behaving(c));
  for (const m of [behaviour(), checks('refactor', H['refactor']!, []), checks('dependency', H['dependency']!, []), checks('docs', H['docs']!, [])]) {
    calls = [];
    assert.deepEqual((await check(m)).checks, [{ name: 'install', pass: false, preExisting: false, detail: 'npm error code E404' }], m.kind);
    assert.deepEqual(calls.map((c) => c.command), ['npm ci']); assert.equal(baseClones(), 0);
  }
  outcome = (c) => (c.command === 'npm ci' && c.where === 'base' ? { code: 1, out: 'npm error code E404\n' } : behaving(c));
  calls = [];
  assert.deepEqual((await check(behaviour())).checks, [{ name: 'install', pass: false, preExisting: false, detail: 'On the base commit:\nnpm error code E404' }]);
  assert.deepEqual(calls.map((c) => [c.command, c.where]), [['npm ci', 'head'], ['npm ci', 'base']]); assert.equal(baseClones(), 0);
  outcome = (c) => (c.command === NEW_TESTS ? FAIL : behaving(c)); // new tests on the head: never run again on the base
  await check(behaviour()); assert.equal(baseClones(), 0);
});

test('tests_weakened and ran_tests never fail the code checks; what they find sets testsWeakened, so the gate asks', async () => {
  outcome = (c) => (c.command === NEW_TESTS && c.where === 'head' ? { code: 0, out: '# tests 0\n# pass 0\n' } : behaving(c));
  const r = await check(checks('behaviour', H['skipped']!, ['test/a.test.ts']));
  assert.deepEqual([line('tests_weakened'), line('ran_tests')], [
    { name: 'tests_weakened', pass: true, preExisting: false, detail: 'test/a.test.ts: marks a test skipped; has fewer assertions than on the base (2 before, 1 now)' },
    { name: 'ran_tests', pass: true, preExisting: false, detail: 'Ran no tests: new_tests_pass_on_head.' }]);
  assert.equal(r.testsWeakened, true);
  outcome = behaving;
  assert.equal((await check(checks('behaviour', H['skipped']!, ['test/a.test.ts']))).testsWeakened, true); // the skip alone
  assert.equal(line('ran_tests').detail, 'Every test run ran tests.');
  outcome = (c) => (c.command === 'npm test' ? { code: 0, out: 'No tests found\n' } : behaving(c));
  assert.equal((await check(checks('refactor', H['refactor']!, []))).testsWeakened, true); // a suite with no tests alone
  assert.deepEqual([line('tests_weakened').detail, line('ran_tests').detail], ['No test file emptied or skipped.', 'Ran no tests: full_suite.']);
  assert.ok(ended.checks.every((c) => c.pass));
});

test('no git runs in a check clone after a check command has run there', async () => {
  await check(behaviour());
  outcome = (c) => (c.command === 'npm test' ? FAIL : behaving(c));
  await check(checks('refactor', H['refactor']!, [], { stepId: 31 })); // and a re-run clone
  const ran = [...new Set(events.filter((e) => e.kind === 'run').map((e) => e.dir))];
  assert.equal(ran.length, 4);
  for (const dir of ran) {
    const first = events.findIndex((e) => e.kind === 'run' && e.dir === dir);
    assert.ok(events.some((e, i) => i < first && e.kind === 'git' && e.dir === dir), dir);
    assert.equal(events.findIndex((e, i) => i > first && e.kind === 'git' && e.dir === dir), -1, dir);
  }
});

test('a results file the session wrote is ignored: the checks run in fresh clones', async () => {
  // The session's clone holds a results file that says every test passed, its commit holds one too, and an old check clone holds a third.
  const task = join(config.workDir, 'task-1', 'repo');
  for (const d of [task, clone('head')]) { mkdirSync(d, { recursive: true }); writeFileSync(join(d, 'results.json'), '{"failed":0}\n'); }
  outcome = (c) => {
    assert.equal(existsSync(join(c.dir, 'results.json')), false, c.dir);
    return c.command === NEW_TESTS && c.where === 'head' ? FAIL : behaving(c);
  };
  await check(checks('behaviour', H['claimed']!, ['test/footer.test.ts']));
  assert.deepEqual(pick(line('new_tests_pass_on_head')), { pass: false, preExisting: false });
  assert.ok(calls.every((c) => c.dir !== task));
});

test('every command runs in the sandbox, in its clone, with the clean environment and the time limit', async () => {
  await check(behaviour());
  assert.deepEqual(new Set(calls.map((c) => c.dir)), new Set([clone('head'), clone('base')]));
  for (const c of calls) { assert.deepEqual(c.env, cleanEnv(config, c.dir)); assert.equal(c.timeoutMs, CHECK_TIMEOUT_MS); }
});

test('checks_ended carries the files changed and testsWeakened', async () => {
  const r = await check(behaviour());
  assert.deepEqual(r, { stepId: 30, taskId: 1, head: H['behaviour'], checks: r.checks, testsWeakened: false, files: ['src/footer.ts', 'test/a.test.ts', 'test/footer.test.ts'] });
  assert.deepEqual((await check(checks('docs', H['docs']!, []))).files, ['README.md', 'docs/README.md', 'docs/guide.md']); // a move is both its paths
});

test('run_checks is acked at once; its step is listed while the checks run; checks_ended goes out at the end, and the clones are removed', async () => {
  let release!: () => void; const gate = new Promise<void>((r) => { release = r; });
  const sent: Unenveloped<FromRunner>[] = [];
  const slow: InSandbox = async (...a) => { await gate; return run(...a); };
  const runner = checksRunner({ workspace: ws, run: slow, config, log: quiet, send: (msg) => { sent.push(msg); } });
  const first = runner.start(behaviour()); const again = runner.start(behaviour()); // sent again while it runs: starts nothing more
  assert.deepEqual(runner.running(), [30]);
  release(); await Promise.all([first, again]);
  assert.deepEqual(sent.map((s) => s.type === 'checks_ended' && [s.stepId, s.head, s.checks.length]), [[30, H['behaviour'], 5]]);
  assert.equal(runs(NEW_TESTS).length, 4);
  assert.deepEqual(runner.running(), []); assert.equal(existsSync(clone('head')), false); assert.equal(existsSync(clone('base')), false);
});

test('checks that throw still end the step: one checks_ended with one failing line in fixed words, logged, and nothing left running', async () => {
  const sent: Unenveloped<FromRunner>[] = [];
  const setup = (detail: string) => [{ name: 'setup', pass: false, preExisting: false, detail }];
  const throwing = (e: Error): Workspace => ({ ...ws, checkClones: async () => { throw e; } });
  const cases: [Workspace | null, string][] = [
    [null, 'The runner could not set up the checks, so they did not run.'], // the real workspace, with an inbound bundle that does not match
    [throwing(new CloneChanged('.git/config')), 'The check clone\'s .git/config changed outside the runner, so the checks did not run.'],
    [throwing(new GitError('fetch', 128, 'fatal: /secret/path $(touch x)')), 'Git failed in a check clone, so the checks did not run.'],
    [throwing(new Error('ENOENT: /secret/path')), 'The runner could not set up the checks, so they did not run.'],
  ];
  for (const [workspace, detail] of cases) {
    sent.length = 0; logged = [];
    const runner = checksRunner({ workspace: workspace ?? ws, run, config, log: quiet, send: (msg) => { sent.push(msg); } });
    await runner.start({ ...behaviour(), inbound: { ...inbound, sha256: 'f'.repeat(64) } });
    assert.deepEqual(sent, [{ type: 'checks_ended', stepId: 30, taskId: 1, head: H['behaviour'], checks: setup(detail), testsWeakened: false, files: [] }], detail);
    assert.deepEqual(logged, ['the code checks did not end']); assert.deepEqual(runner.running(), []);
  }
});

test('50,000 changed paths still give one valid checks_ended line under the limit, listing the first ones and counting the rest', async () => {
  // A stand-in workspace whose diff lists the paths, and a command that prints a megabyte of control characters, the costliest to encode.
  const stub = (paths: string[]): Workspace => ({ ...ws,
    checkClones: async () => ({ base: clone('base'), head: clone('head') }), baseClone: async () => clone('rerun'), drop: async () => {},
    gitIn: async (_dir, args) => { if (args[0] === 'diff') return paths.map((p) => `${p}\0`).join(''); throw new GitError(args[0]!, 128, 'none'); } });
  outcome = () => ({ code: 0, out: `${'\u0001'.repeat(25_000)}\n`.repeat(40) });
  for (const paths of [Array.from({ length: 50_000 }, (_, i) => `docs/page-${i}.md`), Array.from({ length: 50_000 }, (_, i) => `docs/${i}${'\u0001'.repeat(500)}`)]) {
    const lines: string[] = [];
    const runner = checksRunner({ workspace: stub(paths), run, config, log: quiet,
      send: (msg) => { lines.push(encodeRunnerLine({ v: RUNNER_PROTOCOL, id: randomUUID(), ...msg } as FromRunner)); } });
    await runner.start(checks('refactor', H['refactor']!, []));
    assert.equal(lines.length, 1);
    assert.ok(Buffer.byteLength(lines[0]!) <= RUNNER_MESSAGE_MAX_BYTES);
    const parsed = parseRunnerLine(lines[0]!.trimEnd(), 'runner');
    assert.ok(parsed.ok && parsed.msg.type === 'checks_ended');
    const m = parsed.msg as Extract<FromRunner, { type: 'checks_ended' }>;
    assert.deepEqual(m.files, paths.slice(0, m.files.length));
    // More than the control plane reads as a UI change, so a cut list is never taken for a docs-only change.
    assert.ok(m.files.length > UI_CHECK_FILES_MAX && m.files.length <= CHECK_FILES_MAX);
    assert.deepEqual(m.checks.at(-1), { name: 'changed_files', pass: true, preExisting: false,
      detail: `Lists the first ${m.files.length} of 50000 changed files; ${50_000 - m.files.length} more are not listed.` });
  }
  assert.equal(CHECK_FILES_MAX, 1_000);
});
