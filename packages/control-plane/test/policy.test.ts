import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { parseCharter, type Charter, type Rules } from '../src/charter.ts';
import { CLASSIFY_BUDGET_MS, DIFF_PATH_MAX_CHARS } from '../src/constants.ts';
import { PROOF } from '../src/decisions.ts';
import { decide, irreversibleFor, planView, stricter, type Level, type PolicyFacts } from '../src/policy.ts';
import type { Effect, MergeFacts } from '../src/ports.ts';
import { classify, parseRepoFile, type Classification, type DiffFile, type Irreversible } from '../src/repo-file.ts';

const EXAMPLE = join(import.meta.dirname, '../../../examples/charter');
const charter = parseCharter(new Map(readdirSync(EXAMPLE, { recursive: true, encoding: 'utf8' }).filter((p) => statSync(join(EXAMPLE, p)).isFile())
  .map((p) => [p, readFileSync(join(EXAMPLE, p), 'utf8')])), 'c'.repeat(40));
const rules = charter.rules;
const builtIn = rules.irreversibleSet; // the example lists the built-in kinds and no more
const baseFile = parseRepoFile(readFileSync(join(import.meta.dirname, 'fixtures/repo.yaml'), 'utf8'));
const f = (path: string, link = false): DiffFile => ({ path, status: 'modified', previousPath: null, link, chart: false });

const H = 'a'.repeat(40), OTHER = 'b'.repeat(40);
const facts: PolicyFacts = { charter, repoMode: 'do', task: { repo: 'alex/site', issue: 7, pr: 9, head: H }, ledgerRepo: 'alex/otto-ledger' };
const passing: MergeFacts = { evidencePass: true, failing: [], irreversible: [], testsWeakened: false, firstMerge: false, askingAfterRevert: false, mergeMode: 'do', cleanRevert: false };
const withMerge = (m: Partial<MergeFacts>): PolicyFacts => ({ ...facts, merge: { ...passing, ...m } });
const withCharterRules = (r: Rules): Charter => ({ ...charter, rules: r });
const withRules = (r: { autonomy: Partial<Rules['autonomy']> }, m?: Partial<MergeFacts>): PolicyFacts =>
  ({ ...(m ? withMerge(m) : facts), charter: withCharterRules({ ...rules, autonomy: { ...rules.autonomy, ...r.autonomy } }) });
const withTask = (t: Partial<NonNullable<PolicyFacts['task']>>): PolicyFacts => ({ ...facts, task: { ...facts.task!, ...t } });

const merge: Effect = { kind: 'merge', repo: 'alex/site', pr: 9, sha: H };
const push = (ref: string, force = false): Effect => ({ kind: 'push_branch', repo: 'alex/site', ref, force });
const comment = (issue: number, repo = 'alex/site'): Effect => ({ kind: 'comment', repo, issue, body: 'b' });
const ownPrComment = comment(9);
const openPr = (branch: string): Effect => ({ kind: 'open_pr', repo: 'alex/site', branch, base: 'main', title: 't', body: 'b' });
const checkRun = (head: string): Effect => ({ kind: 'check_run', repo: 'alex/site', head, name: 'Verifier 1', conclusion: 'success', summary: 's' });

// ---- the table, row by row (docs/design.md, "Autonomy and approvals")

const TABLE: [string, Effect, PolicyFacts, Level][] = [
  ['a push to an agent/ branch of the task\'s repo follows commit_in_own_worktree', push('refs/heads/agent/task-7'), facts, 'do'],
  ['a push to main is never', push('refs/heads/main'), facts, 'never'],
  ['a force push to an agent/ branch is never', push('refs/heads/agent/task-7', true), facts, 'never'],
  ['a push whose force flag is missing counts as force', { ...push('refs/heads/agent/task-7'), force: undefined } as unknown as Effect, facts, 'never'],
  ['a ref that only starts like agent/ is never', push('refs/heads/agent/../main'), facts, 'never'],
  ['an empty agent/ name is never', push('refs/heads/agent/'), facts, 'never'],
  ['a + refspec is never', push('+refs/heads/agent/task-7'), facts, 'never'],
  ['a push to an agent/ branch of another repo asks', { ...push('refs/heads/agent/task-7'), repo: 'alex/other' } as Effect, facts, 'ask'],
  ['a push with no task asks', push('refs/heads/agent/task-7'), { ...facts, task: null }, 'ask'],
  ['the task\'s first PR, from its agent/ branch, follows commit_in_own_worktree', openPr('agent/task-7'), withTask({ pr: null }), 'do'],
  ['a PR from a branch outside agent/ asks', openPr('main'), withTask({ pr: null }), 'ask'],
  ['a second PR for a task that has one asks', openPr('agent/task-7'), facts, 'ask'],
  ['an update of the task\'s own PR follows commit_in_own_worktree', { kind: 'update_pr', repo: 'alex/site', pr: 9, body: 'b' }, facts, 'do'],
  ['an update of another PR asks', { kind: 'update_pr', repo: 'alex/site', pr: 10, body: 'b' }, facts, 'ask'],
  ['a comment on the task\'s own PR follows comment_on_own_prs', ownPrComment, facts, 'do'],
  ['a comment on the task\'s issue follows comment_on_issues_you_labelled', comment(7), facts, 'do'],
  ['a comment on another issue asks', comment(11), facts, 'ask'],
  ['a comment on the same number in another repo asks', comment(9, 'alex/other'), facts, 'ask'],
  ['the issue for a site task, when its work starts, is do', { kind: 'open_issue', repo: 'alex/site', title: 't', body: 'b' }, withTask({ issue: null }), 'do'],
  ['another issue, once the task has one, asks', { kind: 'open_issue', repo: 'alex/site', title: 't', body: 'b' }, facts, 'ask'],
  ['an issue in another repo asks', { kind: 'open_issue', repo: 'alex/other', title: 't', body: 'b' }, withTask({ issue: null }), 'ask'],
  ['an issue in the ledger repo is do', { kind: 'open_issue', repo: 'alex/otto-ledger', title: 't', body: 'b' }, { ...facts, task: null }, 'do'],
  ['a comment in the ledger repo is do', comment(3, 'alex/otto-ledger'), { ...facts, task: null }, 'do'],
  ['closing an issue in the ledger repo is do', { kind: 'close_issue', repo: 'alex/otto-ledger', issue: 3 }, { ...facts, task: null }, 'do'],
  ['closing an issue anywhere else asks', { kind: 'close_issue', repo: 'alex/site', issue: 7 }, facts, 'ask'],
  ['a check run on the task\'s own head is do', checkRun(H), facts, 'do'],
  ['a check run on another head asks', checkRun(OTHER), facts, 'ask'],
  ['updating the task\'s own PR from its base is do', { kind: 'update_branch', repo: 'alex/site', pr: 9, expectedHead: H }, facts, 'do'],
  ['updating another PR from its base asks', { kind: 'update_branch', repo: 'alex/site', pr: 10, expectedHead: H }, facts, 'ask'],
  ['a revert of a merge the agent made is do', { kind: 'revert', repo: 'alex/site', pr: 5 }, { ...facts, ownMerge: true }, 'do'],
  ['a revert of any other merge asks', { kind: 'revert', repo: 'alex/site', pr: 5 }, facts, 'ask'],
  ['a merge on passing evidence in a do repo is do', merge, withMerge({}), 'do'],
  ['a merge of another PR is never: the evidence is not for it', { ...merge, pr: 10 } as Effect, withMerge({}), 'never'],
  ['a merge of another head is never: the evidence is not for it', { ...merge, sha: OTHER } as Effect, withMerge({}), 'never'],
  ['a merge with no evidence is never', merge, facts, 'never'],
  ['an unknown action asks', { kind: 'label_issue' } as unknown as Effect, facts, 'ask'],
];
for (const [name, effect, f, level] of TABLE) test(name, () => assert.equal(decide(effect, f).level, level));

test('every never names the nearest option, and only a never does', () => {
  for (const [name, effect, f, level] of TABLE) {
    const a = decide(effect, f);
    if (level === 'never') assert.ok(a.nearest, name); else assert.equal(a.nearest, null, name);
    assert.ok(a.rule.length > 0, name);
  }
});

test('an unknown action asks, and says the policy does not know it', () =>
  assert.deepEqual(decide({ kind: 'label_issue' } as unknown as Effect, facts), { level: 'ask', rule: 'The policy does not know this action', nearest: null }));

test('an error in the policy denies', () => {
  for (const effect of [merge, ownPrComment, { kind: 'open_issue', repo: 'alex/otto-ledger', title: 't', body: 'b' } as Effect]) {
    const a = decide(effect, { ...withMerge({}), charter: undefined as never });
    assert.equal(a.level, 'never'); assert.match(a.rule, /^Policy error: /); assert.ok(a.nearest);
  }
});

test('a merge without passing evidence is never, and names the nearest option', () => {
  const a = decide(merge, withMerge({ evidencePass: false, failing: ['ci'] }));
  assert.equal(a.level, 'never'); assert.equal(a.nearest, 'fix the failing signal; the gate looks again'); assert.match(a.rule, /ci/);
  assert.equal(decide(merge, withMerge({ evidencePass: 'yes' as unknown as boolean })).level, 'never'); // only true passes
});

test('each merge rule that asks, and its rule says why', () => {
  for (const [m, why] of [[{ firstMerge: true }, /first merge in a repo asks/], [{ mergeMode: 'ask' }, /merge mode is ask/], [{ askingAfterRevert: true }, /revert/],
    [{ irreversible: ['migration'] }, /irreversible set.*migration/], [{ testsWeakened: true }, /test/]] as [Partial<MergeFacts>, RegExp][]) {
    const a = decide(merge, withMerge({ ...passing, ...m }));
    assert.equal(a.level, 'ask', JSON.stringify(m)); assert.match(a.rule, why);
  }
  assert.equal(decide(merge, withMerge(passing)).rule, 'Rule: merge on evidence');
  assert.match(decide(merge, withMerge({ firstMerge: true, testsWeakened: true })).rule, /first merge.*; .*test/); // every rule that asked
});

test('a merge fact that is missing or not a boolean asks', () => {
  for (const k of ['firstMerge', 'askingAfterRevert', 'testsWeakened'] as const)
    assert.equal(decide(merge, withMerge({ [k]: undefined })).level, 'ask', k);
  assert.equal(decide(merge, withMerge({ mergeMode: 'sometimes' as 'do' })).level, 'ask');
});

test('a clean revert with passing CI merges at once', () => {
  assert.equal(decide(merge, withMerge({ ...passing, cleanRevert: true, firstMerge: true })).level, 'do');
  assert.equal(decide(merge, withMerge({ cleanRevert: true, mergeMode: 'ask', askingAfterRevert: true, testsWeakened: true })).level, 'do'); // a revert removes the tests its PR added
  assert.equal(decide(merge, withMerge({ cleanRevert: true, evidencePass: false, failing: ['ci'] })).level, 'never');
  assert.equal(decide(merge, withMerge({ cleanRevert: true, irreversible: ['migration'] })).level, 'ask'); // a revert cannot undo a migration that ran
});

test('the Charter tightens but cannot loosen', () => {
  assert.equal(decide(merge, withRules({ autonomy: { first_merge_in_a_repo: 'do' } }, { ...passing, firstMerge: true })).level, 'ask');
  assert.equal(decide(merge, withRules({ autonomy: { first_merge_in_a_repo: 'never' } }, { ...passing, firstMerge: true })).level, 'never');
  assert.equal(decide(ownPrComment, withRules({ autonomy: { comment_on_own_prs: 'ask' } })).level, 'ask');
  assert.equal(decide(comment(7), withRules({ autonomy: { comment_on_issues_you_labelled: 'never' } })).level, 'never');
  assert.equal(decide(push('refs/heads/agent/task-7'), withRules({ autonomy: { commit_in_own_worktree: 'ask' } })).level, 'ask');
  assert.equal(decide(push('refs/heads/main'), withRules({ autonomy: { commit_in_own_worktree: 'do' } })).level, 'never'); // built-in
});

test('a repo with no Charter file merges only with Face ID', () => {
  assert.equal(decide(merge, { ...withMerge(passing), repoMode: 'ask' }).level, 'ask');
  assert.equal(PROOF.merge_approval, 'face_id'); // a merge that asks opens a merge approval
});

// ---- the irreversible set

test('a PR that changes .dulystaff/repo.yaml asks: the base file judges it', () => {
  const c = classify([f('.dulystaff/repo.yaml')], baseFile, false);
  assert.equal(decide(merge, withMerge({ ...passing, irreversible: irreversibleFor(c, rules) })).level, 'ask');
});

test('the Charter adds irreversible kinds', () => {
  assert.ok(irreversibleFor(classify([f('package.json')], baseFile, false), { ...rules, irreversibleSet: [...builtIn, 'dependency'] }).includes('dependency'));
  assert.deepEqual(irreversibleFor(classify([f('package.json')], baseFile, false), rules), []); // not listed, not added
  assert.deepEqual(irreversibleFor(classify([f('web/app.css'), f('test/a.test.ts')], baseFile, false), { ...rules, irreversibleSet: [...builtIn, 'ui', 'tests_changed'] }), ['ui', 'tests_changed']);
  const authRisk: Classification = { kind: 'behaviour', risk: ['auth'], irreversible: [], ui: false, testsRemoved: [], why: [] };
  assert.deepEqual(irreversibleFor(authRisk, rules), ['permissions_and_auth_settings']); // the risk field auth is the Charter's permissions_and_auth_settings
});

// Ruling 1: whatever the Charter lists, every kind classify returns stays, and needs Face ID. Each of the eight, alone, from classify itself.
test('every irreversible kind from classify needs Face ID, with a Charter that lists none of them', () => {
  let t = 0; const spent = { now: () => (t += CLASSIFY_BUDGET_MS + 1) }; // the budget is spent before the first file
  const cases: [Irreversible, () => Classification][] = [
    ['migration', () => classify([f('migrations/0042_drop_legacy_token.sql')], baseFile, false)],
    ['repo_file', () => classify([f('.dulystaff/repo.yaml')], baseFile, false)],
    ['permissions_and_auth_settings', () => classify([f('src/auth/session.ts')], baseFile, false)],
    ['ci_and_deploy', () => classify([f('.github/workflows/ci.yml')], baseFile, false)],
    ['secrets', () => classify([f('.env.production')], baseFile, false)],
    ['links_and_submodules', () => classify([f('vendor/lib', true)], baseFile, false)],
    ['path_unreadable', () => classify([f(`src/${'p'.repeat(DIFF_PATH_MAX_CHARS)}.ts`)], baseFile, false)],
    ['unchecked', () => classify([f('docs/a.md')], baseFile, false, spent)],
  ];
  const none: Rules = { ...rules, irreversibleSet: [], autonomy: { commit_in_own_worktree: 'do', comment_on_own_prs: 'do', comment_on_issues_you_labelled: 'do', first_merge_in_a_repo: 'do' } };
  for (const [kind, run] of cases) {
    const c = run();
    assert.deepEqual(c.irreversible, [kind], `classify finds ${kind} alone`);
    const irreversible = irreversibleFor(c, none);
    assert.deepEqual(irreversible, [kind], kind);
    assert.equal(decide(merge, { ...withMerge({ irreversible }), charter: withCharterRules(none) }).level, 'ask', kind);
  }
});

test('a kind no one knows yet is kept and asks: there is no list of safe kinds', () => {
  const c: Classification = { kind: 'docs', risk: [], irreversible: ['a_kind_added_later' as Irreversible], ui: false, testsRemoved: [], why: [] };
  const irreversible = irreversibleFor(c, { ...rules, irreversibleSet: [] });
  assert.deepEqual(irreversible, ['a_kind_added_later']);
  assert.equal(decide(merge, withMerge({ irreversible })).level, 'ask');
  assert.equal(decide(merge, withMerge({ irreversible: ['anything'] })).level, 'ask');
});

// ---- purity and stricter

const deepFreeze = <T>(v: T): T => {
  if (typeof v === 'object' && v !== null && !Object.isFrozen(v)) { Object.freeze(v); for (const x of Object.values(v)) deepFreeze(x); }
  return v;
};

test('policy is pure: it changes no input and reads no clock and no randomness', (t) => {
  t.mock.method(Date, 'now', () => { throw new Error('the policy read the clock'); });
  t.mock.method(Math, 'random', () => { throw new Error('the policy read randomness'); });
  const fx = deepFreeze(structuredClone(withMerge({ firstMerge: true, irreversible: ['migration'] })));
  const e = deepFreeze({ ...merge });
  const a = decide(e, fx);
  assert.equal(a.level, 'ask'); assert.deepEqual(decide(e, fx), a);
  const c = deepFreeze(classify([f('package.json')], baseFile, false, { now: () => 0 }));
  assert.deepEqual(irreversibleFor(c, deepFreeze({ ...rules, irreversibleSet: [...builtIn, 'dependency'] })), ['dependency']);
  assert.equal(planView('change', deepFreeze({ mergeMode: 'do', firstMerge: true, askingAfterRevert: false, budgets: [] })).firstNeedsYou, 'merge');
});

test('stricter: never over ask over do, and anything else is an error', () => {
  const L: Level[] = ['do', 'ask', 'never'];
  for (const a of L) for (const b of L) assert.equal(stricter(a, b), L[Math.max(L.indexOf(a), L.indexOf(b))], `${a} ${b}`);
  assert.throws(() => stricter('do', 'hold' as Level), /not a level/);
});

// ---- the plan view

const budgets = ['coder', 'verifier', 'verifier', 'designer'].map((n) => charter.agents.get(n)!.budget);
const plain = { mergeMode: 'do' as const, firstMerge: false, askingAfterRevert: false, budgets };

test('the plan view marks the first step that needs you, and the cost', () => {
  assert.equal(planView('change', plain).firstNeedsYou, null);
  assert.equal(planView('change', { ...plain, firstMerge: true }).firstNeedsYou, 'merge');
  assert.equal(planView('change', { ...plain, mergeMode: 'ask' }).firstNeedsYou, 'merge');
  assert.equal(planView('change', { ...plain, askingAfterRevert: true }).firstNeedsYou, 'merge');
  assert.equal(planView('new_design', plain).firstNeedsYou, 'designer_directions');
  assert.equal(planView('revert', { ...plain, firstMerge: true }).firstNeedsYou, null); // a clean revert merges at once
  assert.equal(planView('change', plain).costEstimate, 'up to 10% of plan week'); // 5 + 2 + 2 + 1 in the example agents
  assert.equal(planView('change', { ...plain, budgets: [] }).costEstimate, null);
});

// Ruling 2: before the diff, there is no kind, so the plan shows every review step a change can need. Only classify can lighten them later.
test('the plan view shows every step of the task type, each one undoable, whatever the plan says', () => {
  const v = planView('change', { ...plain, firstMerge: true });
  assert.deepEqual(v.steps.map((s) => s.name), ['plan', 'coder', 'code_checks', 'verifier_1', 'verifier_2', 'designer_review', 'pr', 'ci', 'merge', 'watch']);
  assert.ok(v.steps.every((s) => s.undoable));
  assert.deepEqual(v.steps.filter((s) => s.needsYou).map((s) => s.name), ['merge']);
  assert.deepEqual(planView('revert', plain).steps.map((s) => s.name), ['ci', 'merge']);
});
