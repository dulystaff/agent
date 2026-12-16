import { test } from 'node:test';
import assert from 'node:assert/strict';
import { dependencyReport, ranNoTests, weakenedTests } from '../src/testdiff.ts';
import { linearity } from '../../../tests/linear.ts';

const files = (o: Record<string, string>) => new Map(Object.entries(o));
const lock = (packages: Record<string, object>, lockfileVersion = 3) => JSON.stringify({ lockfileVersion, packages: { '': { name: 'larch-site' }, ...packages } });

test('a test marked skipped is flagged', () => {
  for (const s of ['it.skip(', 'test.skip(', 'describe.skip(', 'xit(', '{ skip: true }', 't.skip(', '.todo('])
    assert.deepEqual(weakenedTests(files({ 'a.test.ts': 'it("a", () => {})' }), files({ 'a.test.ts': `${s}"a", () => {})` })), ['a.test.ts: marks a test skipped'], s);
});

test('the other frameworks\' skip marks are flagged too', () => {
  for (const s of ['xdescribe(', 'xtest(', 'it.todo(', '@pytest.mark.skip', '@unittest.skip("x")', "{ skip: 'later' }", 't.Skip('])
    assert.deepEqual(weakenedTests(files({ 'a.test.ts': 'a' }), files({ 'a.test.ts': `${s} a` })), ['a.test.ts: marks a test skipped'], s);
});

test('a skip that is already on the base, or that depends on the machine, flags nothing', () => {
  const was = 'it.skip("a", () => {});\ntest("b", () => {});';
  assert.deepEqual(weakenedTests(files({ 'a.test.ts': was }), files({ 'a.test.ts': was + '\ntest("c", () => {});' })), []);
  const mac = 'test("mac only", { skip: process.platform !== \'darwin\' }, () => {});';
  assert.deepEqual(weakenedTests(files({ 'a.test.ts': 'x' }), files({ 'a.test.ts': mac })), []);
  assert.deepEqual(weakenedTests(files({ 'a.test.ts': 'x' }), files({ 'a.test.ts': 'process.exit(1); exit(0); const skipped = 1; t.skipped' })), []);
});

test('a second skip in a file that already had one is flagged', () => {
  const was = 'it.skip("a", () => {});';
  assert.deepEqual(weakenedTests(files({ 'a.test.ts': was }), files({ 'a.test.ts': was + '\nit.skip("b", () => {});' })), ['a.test.ts: marks a test skipped']);
});

test('a new test file that skips is flagged, and one that does not is not', () => {
  assert.deepEqual(weakenedTests(files({}), files({ 'new.test.ts': 'it.skip("a", () => {});' })), ['new.test.ts: marks a test skipped']);
  assert.deepEqual(weakenedTests(files({}), files({ 'new.test.ts': 'it("a", () => { expect(1).toBe(1); });' })), []);
});

test('a test file with fewer assertions than on the base is flagged as emptied', () => {
  const base = 'it("a", () => { expect(1).toBe(1); expect(2).toBe(2); expect(3).toBe(3); });';
  const head = 'it("a", () => { expect(1).toBe(1); });';
  assert.deepEqual(weakenedTests(files({ 'a.test.ts': base }), files({ 'a.test.ts': head })), ['a.test.ts: has fewer assertions than on the base (3 before, 1 now)']);
  assert.deepEqual(weakenedTests(files({ 'a.test.ts': base }), files({ 'a.test.ts': '' })), ['a.test.ts: has fewer assertions than on the base (3 before, 0 now)']);
  const node = 'assert.equal(a, 1); assert.deepEqual(b, 2); t.assert.ok(c); assert_eq!(d, 3); assertEqual(e, 4); assert x == y';
  assert.deepEqual(weakenedTests(files({ 'a.test.ts': node }), files({ 'a.test.ts': 'assert.equal(a, 1);' })), ['a.test.ts: has fewer assertions than on the base (6 before, 1 now)']);
});

test('a file that is both emptied and skipped is one line', () => {
  assert.deepEqual(weakenedTests(files({ 'a.test.ts': 'expect(1); expect(2);' }), files({ 'a.test.ts': 'it.skip("a", () => { expect(1); });' })),
    ['a.test.ts: marks a test skipped; has fewer assertions than on the base (2 before, 1 now)']);
});

test('an ordinary change to a test file flags nothing', () => {
  const base = 'it("a", () => { expect(1).toBe(1); });';
  assert.deepEqual(weakenedTests(files({ 'a.test.ts': base }), files({ 'a.test.ts': base + '\nit("b", () => { expect(2).toBe(2); expect(3).toBe(3); });' })), []);
  assert.deepEqual(weakenedTests(files({ 'a.test.ts': base }), files({ 'a.test.ts': base })), []);
  assert.deepEqual(weakenedTests(files({}), files({})), []);
});

test('each flagged file is a line, in the order of the head, and a file only on the base is not this check\'s', () => {
  const base = files({ 'a.test.ts': 'expect(1); expect(2);', 'b.test.ts': 'x', 'gone.test.ts': 'expect(1);' });
  const head = files({ 'b.test.ts': 'xit("b")', 'a.test.ts': 'expect(1);' });
  assert.deepEqual(weakenedTests(base, head), ['b.test.ts: marks a test skipped', 'a.test.ts: has fewer assertions than on the base (2 before, 1 now)']);
});

test('a run that ran no tests is seen in node:test, Vitest and Jest output', () => {
  for (const o of ['# tests 0', 'No test files found', 'No tests found']) assert.equal(ranNoTests(o), true, o);
  assert.equal(ranNoTests('# tests 12\n# pass 12'), false);
});

test('a run that ran no tests is seen in the other reporters and phrasings, and a run that ran some is not taken for one', () => {
  for (const o of ['TAP version 13\n# tests 0\n# pass 0\n', 'ℹ tests 0\nℹ pass 0', 'No test files found, exiting with code 1', 'No tests found, exiting with code 1',
    'collected 0 items', '=== no tests ran in 0.01s ===', '# tests 0\r\n# pass 0\r\n', '  # tests 0 \t'])
    assert.equal(ranNoTests(o), true, o);
  for (const o of ['ℹ tests 10\nℹ pass 10', '# tests 05', '# tests 100', 'ok 1 - tests 0 of them pass', 'collected 3 items', '', 'a note that says tests 0 mid-line # tests 0 x'])
    assert.equal(ranNoTests(o), false, o);
});

test('the dependency report lists new packages with their licences, and a new install script fails it', () => {
  const r = dependencyReport(lock({}), lock({ 'node_modules/left-pad': { version: '1.3.0', license: 'WTFPL', hasInstallScript: true } }));
  assert.deepEqual(r, { added: [{ name: 'left-pad', version: '1.3.0', license: 'WTFPL', installScript: true }], pass: false, bumped: [] });
});

test('a new package with no install script passes, and an unchanged lock reports nothing', () => {
  const a = { 'node_modules/a': { version: '1.0.0', license: 'MIT' } };
  assert.deepEqual(dependencyReport(lock(a), lock(a)), { added: [], pass: true, bumped: [] });
  assert.deepEqual(dependencyReport(lock(a), lock({ ...a, 'node_modules/b': { version: '2.0.0', license: 'ISC' } })),
    { added: [{ name: 'b', version: '2.0.0', license: 'ISC', installScript: false }], pass: true, bumped: [] });
});

test('a new version of a package whose base version ran an install script only asks; one that gains a script fails', () => {
  const base = lock({ 'node_modules/esbuild': { version: '0.1.0', license: 'MIT', hasInstallScript: true }, 'node_modules/a': { version: '1.0.0', license: 'MIT' } });
  const esbuild = { name: 'esbuild', version: '0.2.0', license: 'MIT', installScript: true };
  assert.deepEqual(dependencyReport(base, lock({ 'node_modules/esbuild': { version: '0.2.0', license: 'MIT', hasInstallScript: true } })),
    { added: [esbuild], pass: true, bumped: [esbuild] });
  const a = { name: 'a', version: '1.1.0', license: 'MIT', installScript: true };
  assert.deepEqual(dependencyReport(base, lock({ 'node_modules/a': { version: '1.1.0', license: 'MIT', hasInstallScript: true } })),
    { added: [a], pass: false, bumped: [] });
});

test('a new version of a package is listed, a removed package is not, and a package at two paths is listed once', () => {
  const base = lock({ 'node_modules/a': { version: '1.0.0', license: 'MIT' }, 'node_modules/gone': { version: '1.0.0' } });
  const head = lock({
    'node_modules/a': { version: '1.1.0', license: 'MIT' },
    'node_modules/x/node_modules/c': { version: '3.0.0', license: 'MIT' },
    'node_modules/y/node_modules/c': { version: '3.0.0', license: 'MIT' },
  });
  assert.deepEqual(dependencyReport(base, head).added.map((p) => `${p.name}@${p.version}`), ['a@1.1.0', 'c@3.0.0']);
});

test('scoped and nested packages are named by their own folder, and a missing licence is null', () => {
  const head = lock({ 'node_modules/@scope/pkg': { version: '1.0.0' }, 'node_modules/a/node_modules/@s/inner': { version: '2.0.0', license: { type: 'MIT' } } });
  assert.deepEqual(dependencyReport(lock({}), head).added, [
    { name: '@scope/pkg', version: '1.0.0', license: null, installScript: false },
    { name: '@s/inner', version: '2.0.0', license: null, installScript: false },
  ]);
});

test('a workspace package and its link are this repo\'s own code, not added dependencies', () => {
  const head = lock({ 'node_modules/@dulystaff/runner': { resolved: 'packages/runner', link: true }, 'packages/runner': { name: '@dulystaff/runner', version: '0.0.0' } });
  assert.deepEqual(dependencyReport(lock({}), head), { added: [], pass: true, bumped: [] });
});

test('with no lock on the base every package is new, and with no lock on the head none is', () => {
  const head = lock({ 'node_modules/a': { version: '1.0.0', license: 'MIT' } });
  assert.deepEqual(dependencyReport(null, head).added.map((p) => p.name), ['a']);
  assert.deepEqual(dependencyReport(head, null), { added: [], pass: true, bumped: [] });
  assert.deepEqual(dependencyReport(null, null), { added: [], pass: true, bumped: [] });
});

test('lockfile version 2 reads as version 3, and a lock with no packages table or not JSON reads as empty', () => {
  const pkg = { 'node_modules/a': { version: '1.0.0', license: 'MIT' } };
  assert.equal(dependencyReport(lock({}, 2), lock(pkg, 2)).added.length, 1);
  assert.deepEqual(dependencyReport(lock({}), JSON.stringify({ lockfileVersion: 1, dependencies: { a: { version: '1.0.0' } } })), { added: [], pass: true, bumped: [] });
  assert.deepEqual(dependencyReport(lock({}), 'not json'), { added: [], pass: true, bumped: [] });
  assert.deepEqual(dependencyReport(lock({}), '[1]'), { added: [], pass: true, bumped: [] });
});

// The checks' output and the test files are what a session wrote, and the regexes run on the runner's one event loop. Each shape is timed at
// a quarter of its size and at its size (about 1 MB), as tests/linear.ts says. Reading blank lines with \s* at each line start, under the m
// flag, took 0.2 s at 20,000 lines and 3 s at 80,000.
const shapes: ((k: number) => string)[] = [
  (k) => '\n'.repeat(1_000_000 * k) + 'x', (k) => ' \n'.repeat(500_000 * k) + 'x', (k) => '\r\n'.repeat(500_000 * k) + 'x', (k) => '\t\n'.repeat(500_000 * k) + 'x',
  (k) => '#\n'.repeat(500_000 * k) + 'x', (k) => '# tests 0'.repeat(110_000 * k) + 'x', (k) => '# tests 0' + ' '.repeat(1_000_000 * k) + 'x', (k) => ' '.repeat(1_000_000 * k) + 'x',
];
test('ranNoTests reads 1 MB of blank lines and runs of spaces in linear time', (t) => {
  for (const make of shapes) {
    const r = linearity(make, (o) => assert.equal(ranNoTests(o), false), 0.25, 1);
    t.diagnostic(`${(make(1).length / 1e6).toFixed(2)} MB: quarter ${r.small.toFixed(1)} ms, whole ${r.large.toFixed(1)} ms, ratio ${r.ratio.toFixed(2)}`);
    assert.equal(r.problem, null, JSON.stringify(make(0.0001).slice(0, 12)));
  }
});

test('weakenedTests reads 1 MB of hostile test files in linear time', (t) => {
  const bad: ((k: number) => string)[] = [...shapes, (k) => 'skip:'.repeat(200_000 * k), (k) => 'skip:' + ' '.repeat(1_000_000 * k) + 'x', (k) => 'assert '.repeat(140_000 * k),
    (k) => 'assert' + 'a'.repeat(1_000_000 * k), (k) => 'assert'.repeat(160_000 * k), (k) => 'xit'.repeat(300_000 * k), (k) => '.skip'.repeat(200_000 * k)];
  for (const make of bad) {
    const r = linearity(make, (o) => { weakenedTests(files({ 'a.test.ts': 'expect(1)' }), files({ 'a.test.ts': o })); }, 0.25, 1);
    t.diagnostic(`${(make(1).length / 1e6).toFixed(2)} MB: quarter ${r.small.toFixed(1)} ms, whole ${r.large.toFixed(1)} ms, ratio ${r.ratio.toFixed(2)}`);
    assert.equal(r.problem, null, JSON.stringify(make(0.0001).slice(0, 12)));
  }
});
