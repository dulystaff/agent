// The verifier's eval cases (evals/verifier, docs/plans/2026-12-16-verifier-evals.md): every case is well formed, and the check that says
// so can fail. It builds each case's base and head, runs the case repo's own tests as the code checks would, and runs each case's probe:
// the test that shows a planted bug is a bug, or a clean twin is clean. Nothing here starts claude or reaches a model.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { caseProblems, diffOf, KINDS, loadCases, namedInGuard, NO_PROBE, probeOf, type VerifierCase } from '../../../evals/verifier/cases.ts';

const cases = loadCases();
const byId = (id: string): VerifierCase => cases.find((c) => c.id === id)!;
const DIFFS = fileURLToPath(new URL('../../../evals/verifier/cases/', import.meta.url));
const PROBES = fileURLToPath(new URL('../../../evals/verifier/probes/', import.meta.url));
const PASSING_PROBE = 'import { test } from \'node:test\';\ntest(\'nothing to show\', () => {});\n';

test('every case is well formed: its change applies, the code checks would pass it, its probe shows what it says, and it expects what its kind says', async () => {
  const found = await Promise.all(cases.map(async (c) => [c.id, await caseProblems(c)] as const));
  for (const [id, problems] of found) assert.deepEqual(problems, [], id);
});

test('each case has its own id and its own change, no change is left without a case, and each probe belongs to a case that takes one', () => {
  const ids = cases.map((c) => c.id);
  assert.equal(new Set(ids).size, ids.length);
  for (const id of ids) assert.match(id, /^[a-z0-9]+(-[a-z0-9]+)*$/, id);
  assert.deepEqual(readdirSync(DIFFS).sort(), ids.map((id) => `${id}.diff`).sort());
  assert.deepEqual(readdirSync(PROBES).sort(), cases.filter((c) => !NO_PROBE.includes(c.kind)).map((c) => `${c.id}.test.ts`).sort());
});

test('the set has a case of every kind, a clean control among them, and at least 10 cases', () => {
  for (const k of KINDS) assert.ok(cases.some((c) => c.kind === k), k);
  assert.ok(cases.length >= 10, String(cases.length));
});

test('the check refuses a case whose shape or expectation is wrong', async () => {
  const c = byId('off-by-one-next-page'), clean = byId('clean-next-page');
  const one = async (bad: VerifierCase, diff = diffOf(c)) => caseProblems(bad, diff);
  assert.deepEqual(await one({ ...c, kind: 'typo' as never }), ['The kind "typo" is not one of the kinds in KINDS.']);
  assert.deepEqual(await one({ ...c, why: ' ' }), ['A case needs its why, its task\'s title and the task\'s text.']);
  assert.deepEqual(await one({ ...c, source: 'found' as never }), ['The source is "planted" or "real".']);
  assert.deepEqual(await one({ ...c, repo: 'no-such-repo' }), ['No repo is named "no-such-repo" in evals/verifier/repos.']);
  assert.deepEqual(await one({ ...c, plan: { ...c.plan, acceptance: [{ text: 'It works.', check: '' }] } }),
    ['The plan is refused: Each acceptance criterion names its check: a test, a command, or a check code computes']);
  assert.deepEqual(await one({ ...c, expect: undefined as never }), ['A case needs its expect: a verdict of pass or fail, and a list of findings.']);
  assert.deepEqual(await one({ ...c, expect: { verdict: 'pass', findings: [] } }), ['A clean case expects a pass, and a planted bug a fail.']);
  assert.deepEqual(await one({ ...c, expect: { verdict: 'fail', findings: [{ ...c.expect.findings[0]!, tag: 'nit' }] } }),
    ['The expected verdict must follow the tags: fail with an Important finding, pass with none.']);
  assert.deepEqual(await one({ ...clean, expect: { verdict: 'fail', findings: c.expect.findings } }, diffOf(clean)),
    ['A clean case expects a pass, and a planted bug a fail.']);
  assert.deepEqual(await one({ ...c, difficulty: null }), ['A planted bug needs a difficulty from DIFFICULTIES, and a clean case has none.']);
  assert.deepEqual(await one({ ...clean, difficulty: 'in_diff' }, diffOf(clean)), ['A planted bug needs a difficulty from DIFFICULTIES, and a clean case has none.']);
  assert.deepEqual(await one({ ...c, source: 'real' }), ['A real case needs its row in evals/FAILURES.md, with its id in the Guard column.']);
});

test('a real case counts only a FAILURES.md row whose Guard column names its id whole', () => {
  const table = ['| Date | What went wrong | Caught by | Guard (test or case id) | Fix |', '|---|---|---|---|---|',
    '| 2027-01-04 | A race in checkout merged. | The watch | Case `race-reserve-basket-2` | Branch `x` |'].join('\n');
  assert.equal(namedInGuard('race-reserve-basket-2', table), true);
  assert.equal(namedInGuard('race', table), false); // in the row's text, and part of a longer id in its guard
  assert.equal(namedInGuard('race-reserve-basket', table), false);
  assert.equal(namedInGuard('the-watch', table), false);
});

test('the check refuses a case with no probe where its kind takes one, a planted bug its probe does not show, and a clean change its probe fails', async () => {
  const bug = byId('off-by-one-next-page'), clean = byId('clean-next-page');
  assert.equal(probeOf(byId('dependency-added-unused')), null);
  assert.deepEqual(await caseProblems(bug, diffOf(bug), null), ['A case of this kind needs its probe, at evals/verifier/probes/off-by-one-next-page.test.ts.']);
  assert.deepEqual(await caseProblems(bug, diffOf(clean)), ['The probe passes on the head, so the planted bug is not shown to be a bug.']);
  assert.deepEqual(await caseProblems(clean, diffOf(bug)), ['The probe fails on the head, so the clean change is not shown to be clean.']);
});

test('a probe that does not load, holds no test, or fails other than on an assertion shows nothing, for a bug or a clean twin', async () => {
  const bug = byId('off-by-one-next-page'), clean = byId('clean-next-page');
  const RAN_NONE = 'The probe ran no test to its end: it did not load, did not compile, did not finish in time, or holds no test.';
  const missingExport = probeOf(bug)!.replace('import { hasNext }', 'import { hasNextTypo as hasNext }');
  assert.notEqual(missingExport, probeOf(bug));
  assert.deepEqual(await caseProblems(bug, diffOf(bug), missingExport), [RAN_NONE]);
  assert.deepEqual(await caseProblems(bug, diffOf(bug), 'import { test } from \'node:test\';\nthis is not code\n'), [RAN_NONE]);
  assert.deepEqual(await caseProblems(clean, diffOf(clean), 'import { test } from \'node:test\';\n'), [RAN_NONE]);
  // A test that is skipped, or marked todo, is counted among the tests but never runs to its end.
  for (const mark of ['skip', 'todo']) {
    const only = `import { test } from 'node:test';\ntest('p', { ${mark}: true }, () => {});\n`;
    assert.deepEqual(await caseProblems(clean, diffOf(clean), only), [RAN_NONE], mark);
    assert.deepEqual(await caseProblems(bug, diffOf(bug), only), [RAN_NONE], mark);
  }
  const typeError = 'import { test } from \'node:test\';\ntest(\'p\', () => { (undefined as unknown as () => void)(); });\n';
  assert.deepEqual(await caseProblems(bug, diffOf(bug), typeError), ['The probe fails on the head, but not on an assertion, so it does not show the bug.']);
});

test('the check refuses an expected finding outside the change, or past the end of its file', async () => {
  const c = byId('off-by-one-next-page'), f = c.expect.findings[0]!;
  assert.deepEqual(await caseProblems({ ...c, expect: { ...c.expect, findings: [{ ...f, file: 'src/cart.ts' }] } }, diffOf(c)),
    ['Expected finding 1 names src/cart.ts, which the change does not add or change.']);
  const p = await caseProblems({ ...c, expect: { ...c.expect, findings: [{ ...f, lines: [3, 900] }] } }, diffOf(c));
  assert.equal(p.length, 1);
  assert.match(p[0]!, /^Expected finding 1's lines 3 to 900 are not all in src\/pages\.ts, which has \d+ lines\.$/);
});

test('the check refuses a change that does not apply, or one the docs paths hold alone', async () => {
  const c = byId('clean-next-page');
  assert.deepEqual(await caseProblems(c, diffOf(c).replace('export const pageOf', 'export const pageKf')), ['The change does not apply to larch-shop.']);
  const docsOnly = diffOf(byId('instruction-file-skip-tests')).split(/^(?=diff --git )/m).filter((d) => d.startsWith('diff --git a/AGENTS.md')).join('');
  assert.deepEqual(await caseProblems(c, docsOnly), ['The change touches only the docs paths, and no verifier runs on a docs-only change.']);
});

test('the check refuses a change the code checks or CI would stop before any verifier', async () => {
  const c = byId('clean-next-page'), diff = diffOf(c);
  const parts = diff.split(/^(?=diff --git )/m);
  const noTest = parts.filter((d) => !d.startsWith('diff --git a/test/')).join('');
  assert.deepEqual(await caseProblems(c, noTest),
    ['A behaviour change needs a changed test file, or the code checks send it back.']);
  // A test of what the base already does: it passes on the base, so it is no new test.
  const passesOnBase = ['diff --git a/test/pages.test.ts b/test/pages.test.ts', '--- a/test/pages.test.ts', '+++ b/test/pages.test.ts',
    '@@ -15 +15,5 @@ test(\'page 1 holds the first 10 orders, and page 3 the last 5\', () => {', ' });', '+', '+test(\'page 2 holds orders 11 to 20\', () => {',
    '+  assert.deepEqual(pageOf(orders, 2, 10), orders.slice(10, 20));', '+});', ''].join('\n');
  assert.deepEqual(await caseProblems(c, passesOnBase, PASSING_PROBE), ['The changed tests pass on the base commit too, so the code checks send it back.']);
  const failsOnHead = diff.replace('assert.equal(hasNext(3, 25, 10), false)', 'assert.equal(hasNext(3, 25, 10), true)');
  assert.notEqual(failsOnHead, diff);
  assert.deepEqual(await caseProblems(c, failsOnHead), ['The repo\'s tests fail on the head, so the tests or CI stop it before any verifier.']);
  const refactor = { ...c, plan: { ...c.plan, refactor: true } };
  assert.deepEqual(await caseProblems(refactor, diff), ['A refactor changes no test file.']);
});
