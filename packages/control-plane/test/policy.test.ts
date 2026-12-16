import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { parseCharter, type Charter, type Rules } from '../src/charter.ts';
import { BASE_BRANCH, CLASSIFY_BUDGET_MS, DIFF_PATH_MAX_CHARS, STEPS } from '../src/constants.ts';
import { canonical, sha256hex } from '../src/canonical.ts';
import { PROOF } from '../src/decisions.ts';
import { decide, irreversibleFor, planView, policyTable, stricter, type Level, type PolicyFacts } from '../src/policy.ts';
import type { Effect, MergeFacts } from '../src/ports.ts';
import { classify, parseRepoFile, type Classification, type DiffFile, type Irreversible } from '../src/repo-file.ts';

const EXAMPLE = join(import.meta.dirname, '../../../examples/charter');
const example = parseCharter(new Map(readdirSync(EXAMPLE, { recursive: true, encoding: 'utf8' }).filter((p) => statSync(join(EXAMPLE, p)).isFile())
  .map((p) => [p, readFileSync(join(EXAMPLE, p), 'utf8')])), 'c'.repeat(40));
const charter: Charter = { ...example, repos: new Map([...example.repos, ['alex/site', { merge: 'do' }]]) }; // alex/site has a Charter file: merge do
const rules = charter.rules;
const builtIn = rules.irreversibleSet; // the example lists the built-in kinds and no more
const baseFile = parseRepoFile(readFileSync(join(import.meta.dirname, 'fixtures/repo.yaml'), 'utf8'));
const f = (path: string, link = false): DiffFile => ({ path, status: 'modified', previousPath: null, link, chart: false });

const H = 'a'.repeat(40), OTHER = 'b'.repeat(40), OLD = 'c'.repeat(40);
const LEDGER = 'alex/otto-ledger';
const facts: PolicyFacts = { charter, task: { repo: 'alex/site', issue: 7, pr: 9, head: H, branch: 'agent/task-7' }, ledgerRepo: LEDGER };
const passing: MergeFacts = { evidencePass: true, failing: [], irreversible: [], testsWeakened: false, weakened: [], firstMerge: false, askingAfterRevert: false, cleanRevert: false, restarted: false, head: H };
const withMerge = (m: Partial<MergeFacts>): PolicyFacts => ({ ...facts, merge: { ...passing, ...m } });
const withCharterRules = (r: Rules): Charter => ({ ...charter, rules: r });
const withRules = (r: { autonomy: Partial<Rules['autonomy']> }, m?: Partial<MergeFacts>): PolicyFacts =>
  ({ ...(m ? withMerge(m) : facts), charter: withCharterRules({ ...rules, autonomy: { ...rules.autonomy, ...r.autonomy } }) });
const withTask = (t: Partial<NonNullable<PolicyFacts['task']>>, base: PolicyFacts = facts): PolicyFacts => ({ ...base, task: { ...facts.task!, ...t } });
const withRepos = (repos: [string, { merge: 'do' | 'ask' }][]): Charter => ({ ...charter, repos: new Map(repos) });

const merge: Effect = { kind: 'merge', repo: 'alex/site', pr: 9, sha: H };
const push = (ref: string, force = false, repo = 'alex/site'): Effect => ({ kind: 'push_branch', repo, ref, force });
const comment = (issue: number, repo = 'alex/site'): Effect => ({ kind: 'comment', repo, issue, body: 'b' });
const ownPrComment = comment(9);
const openPr = (branch: string, base = 'main', repo = 'alex/site'): Effect => ({ kind: 'open_pr', repo, branch, base, title: 't', body: 'b' });
const checkRun = (head: string): Effect => ({ kind: 'check_run', repo: 'alex/site', head, name: 'Verifier 1', conclusion: 'success', summary: 's' });
const revert = (repo = 'alex/site', pr = 5): Effect => ({ kind: 'revert', repo, pr });
const bad = (e: Record<string, unknown>) => e as unknown as Effect;

// ---- the table, row by row (docs/design.md, "Autonomy and approvals")

const TABLE: [string, Effect, PolicyFacts, Level][] = [
  // pushes: the task's own agent/ branch only, never forced
  ['a push to the task\'s own agent/ branch follows commit_in_own_worktree', push('refs/heads/agent/task-7'), facts, 'do'],
  ['a push to an own branch with dots in its name follows commit_in_own_worktree', push('refs/heads/agent/task-7.v2'), withTask({ branch: 'agent/task-7.v2' }), 'do'],
  ['a push to main is never', push('refs/heads/main'), facts, 'never'],
  ['a push to a sibling task\'s agent/ branch is never', push('refs/heads/agent/task-8'), facts, 'never'],
  ['a push to a new agent/ branch is never', push('refs/heads/agent/anything'), facts, 'never'],
  ['a push for a task with no branch yet is never', push('refs/heads/agent/task-7'), withTask({ branch: null }), 'never'],
  ['a push with no task is never', push('refs/heads/agent/task-7'), { ...facts, task: null }, 'never'],
  ['a push to an agent/ branch of another repo is never', push('refs/heads/agent/task-7', false, 'alex/other'), facts, 'never'],
  ['a force push to the own branch is never', push('refs/heads/agent/task-7', true), facts, 'never'],
  ['a push whose force flag is missing is never', bad({ ...push('refs/heads/agent/task-7'), force: undefined }), facts, 'never'],
  ['a + refspec is never', push('+refs/heads/agent/task-7'), facts, 'never'],
  // ref attacks: the task's branch itself is the attack, so only the agent/ grammar stands in the way
  ...['agent/../main', 'agent/x/../../main', 'agent/', 'agent/x/', 'agent/x//y', 'agent/x@{1}', 'AGENT/x', 'agent/tâche', 'agent/x.lock', 'agent/x.lock/y', 'agent/.x', 'agent/x.']
    .map((b): [string, Effect, PolicyFacts, Level] => [`a push to the branch ${JSON.stringify(b)} is never`, push(`refs/heads/${b}`), withTask({ branch: b }), 'never']),
  // pull requests
  ['the task\'s first PR, from its own branch into main, follows commit_in_own_worktree', openPr('agent/task-7'), withTask({ pr: null }), 'do'],
  ['a PR from a sibling agent/ branch is never', openPr('agent/task-8'), withTask({ pr: null }), 'never'],
  ['a PR from a branch outside agent/ is never', openPr('main'), withTask({ pr: null }), 'never'],
  ['a PR from an own branch that is not an agent/ name is never', openPr('agent/x.lock'), withTask({ pr: null, branch: 'agent/x.lock' }), 'never'],
  [`a PR into another base than ${BASE_BRANCH} is never`, openPr('agent/task-7', 'release'), withTask({ pr: null }), 'never'],
  ['a second PR for a task that has one asks', openPr('agent/task-7'), facts, 'ask'],
  ['an update of the task\'s own PR follows commit_in_own_worktree', { kind: 'update_pr', repo: 'alex/site', pr: 9, body: 'b' }, facts, 'do'],
  ['an update of another PR asks', { kind: 'update_pr', repo: 'alex/site', pr: 10, body: 'b' }, facts, 'ask'],
  // comments and issues
  ['a comment on the task\'s own PR follows comment_on_own_prs', ownPrComment, facts, 'do'],
  ['a comment on the task\'s issue follows comment_on_issues_you_labelled', comment(7), facts, 'do'],
  ['a comment on another issue asks', comment(11), facts, 'ask'],
  ['a comment on the same number in another repo asks', comment(9, 'alex/other'), facts, 'ask'],
  ['the issue for a site task, when its work starts, is do', { kind: 'open_issue', repo: 'alex/site', title: 't', body: 'b' }, withTask({ issue: null }), 'do'],
  ['another issue, once the task has one, asks', { kind: 'open_issue', repo: 'alex/site', title: 't', body: 'b' }, facts, 'ask'],
  ['an issue in another repo asks', { kind: 'open_issue', repo: 'alex/other', title: 't', body: 'b' }, withTask({ issue: null }), 'ask'],
  ['an issue in the ledger repo is do', { kind: 'open_issue', repo: LEDGER, title: 't', body: 'b' }, { ...facts, task: null }, 'do'],
  ['a comment in the ledger repo is do', comment(3, LEDGER), { ...facts, task: null }, 'do'],
  ['closing an issue in the ledger repo is do', { kind: 'close_issue', repo: LEDGER, issue: 3 }, { ...facts, task: null }, 'do'],
  ['closing an issue anywhere else asks', { kind: 'close_issue', repo: 'alex/site', issue: 7 }, facts, 'ask'],
  // the ledger repo's code is never changed, even by a task that claims the repo as its own
  ...[push('refs/heads/agent/task-7', false, LEDGER), openPr('agent/task-7', 'main', LEDGER), { kind: 'update_pr', repo: LEDGER, pr: 9, body: 'b' } as Effect,
    { kind: 'update_branch', repo: LEDGER, pr: 9, expectedHead: H } as Effect, { ...merge, repo: LEDGER } as Effect, revert(LEDGER, 9)]
    .map((e): [string, Effect, PolicyFacts, Level] => [`${e.kind} in the ledger repo is never`, e,
      { ...withTask({ repo: LEDGER, pr: e.kind === 'open_pr' ? null : 9 }, withMerge({})), ownMerge: { repo: LEDGER, pr: 9 } }, 'never']),
  // the merge gate's own steps
  ['a check run on the task\'s own head is do', checkRun(H), facts, 'do'],
  ['a check run on another head asks', checkRun(OTHER), facts, 'ask'],
  ['updating the task\'s own PR from its base is do', { kind: 'update_branch', repo: 'alex/site', pr: 9, expectedHead: H }, facts, 'do'],
  ['updating another PR from its base asks', { kind: 'update_branch', repo: 'alex/site', pr: 10, expectedHead: H }, facts, 'ask'],
  ['a revert of a merge the agent made is do', revert(), { ...facts, ownMerge: { repo: 'alex/site', pr: 5 } }, 'do'],
  ['a revert of the same PR number in another repo asks', revert('alex/other'), { ...facts, ownMerge: { repo: 'alex/site', pr: 5 } }, 'ask'],
  ['a revert of another PR asks', revert('alex/site', 6), { ...facts, ownMerge: { repo: 'alex/site', pr: 5 } }, 'ask'],
  ['a revert with no merge of the agent\'s asks', revert(), facts, 'ask'],
  ['a revert where ownMerge is a bare true asks', revert(), { ...facts, ownMerge: true as never }, 'ask'],
  ['running a failing check once more before a revert is do', { kind: 'rerun_check', repo: 'alex/site', run: 77 }, facts, 'do'],
  ['a re-run with no check run is never', { kind: 'rerun_check', repo: 'alex/site', run: 0 } as Effect, facts, 'never'],
  // merges
  ['a merge on passing evidence in a do repo is do', merge, withMerge({}), 'do'],
  ['a merge of another PR is never: the evidence is not for it', { ...merge, pr: 10 } as Effect, withMerge({}), 'never'],
  ['a merge of another head is never: the evidence is not for it', { ...merge, sha: OTHER } as Effect, withMerge({}), 'never'],
  ['a merge on evidence for an older head is never, though the task has moved on', merge, withMerge({ head: OLD }), 'never'],
  ['a merge of an older head, on evidence for it, is never once the task has a newer head', { ...merge, sha: OLD } as Effect, withMerge({ head: OLD }), 'never'],
  ['a merge on evidence with no head is never', merge, withMerge({ head: undefined as never }), 'never'],
  ['a merge with no evidence is never', merge, facts, 'never'],
  ['a merge in a repo with no Charter file asks', merge, { ...withMerge({}), charter: withRepos([]) }, 'ask'],
  ['a merge in a repo whose Charter file says ask asks', merge, { ...withMerge({}), charter: withRepos([['alex/site', { merge: 'ask' }]]) }, 'ask'],
  ['a merge in a repo the Charter names in another case takes its mode', merge, { ...withMerge({}), charter: withRepos([['Alex/Site', { merge: 'do' }]]) }, 'do'],
  ['a repo with two Charter files, one per case, takes the stricter', merge, { ...withMerge({}), charter: withRepos([['Alex/Site', { merge: 'do' }], ['alex/site', { merge: 'ask' }]]) }, 'ask'],
  // malformed effects are never; facts of the wrong type never match
  ...[bad({ ...comment(9), issue: '9' }), bad({ ...merge, sha: 'HEAD' }), bad({ ...merge, pr: 9.5 }), bad({ ...push('refs/heads/agent/task-7'), ref: 7 }),
    bad({ kind: 'open_issue', title: 't', body: 'b' }), bad({ ...checkRun(H), head: H.toUpperCase() }), bad({ ...revert(), pr: -5 }), bad({ ...openPr('agent/task-7'), base: null })]
    .map((e, i): [string, Effect, PolicyFacts, Level] => [`a malformed ${e.kind} (${i}) is never`, e, withTask({ pr: e.kind === 'open_pr' ? null : 9 }, withMerge({})), 'never']),
  ['a task whose pr is the text "9" does not own PR 9', { kind: 'update_pr', repo: 'alex/site', pr: 9, body: 'b' }, withTask({ pr: '9' as never }), 'ask'],
  ['a task whose head is not a SHA owns no check run', bad({ ...checkRun(H) }), withTask({ head: 'HEAD' }), 'ask'],
  ['a ledger repo that is not text makes no issue do', { kind: 'open_issue', repo: LEDGER, title: 't', body: 'b' }, { ...facts, task: null, ledgerRepo: undefined as never }, 'ask'],
  ['an effect that is not an object is never', null as unknown as Effect, facts, 'never'],
  ['an unknown action asks', bad({ kind: 'label_issue' }), facts, 'ask'],
  ['an action named after an Object method asks', bad({ kind: 'toString', repo: 'alex/site' }), facts, 'ask'],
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
  assert.deepEqual(decide(bad({ kind: 'label_issue' }), facts), { level: 'ask', rule: 'The policy does not know this action', nearest: null }));

test('every answer is a new object: changing one changes no later answer', () => {
  const unknown = bad({ kind: 'label_issue' });
  for (const [effect, f] of [[unknown, facts], [ownPrComment, facts], [merge, withMerge({})], [push('refs/heads/main'), facts]] as [Effect, PolicyFacts][]) {
    const first = decide(effect, f); const before = { ...first };
    Object.assign(first, { level: 'do', rule: 'changed', nearest: 'changed' });
    assert.deepEqual(decide(effect, f), before);
  }
  assert.equal(decide(unknown, facts).level, 'ask');
});

test('an error in the policy denies', () => {
  for (const effect of [merge, ownPrComment, { kind: 'open_issue', repo: LEDGER, title: 't', body: 'b' } as Effect]) {
    const a = decide(effect, { ...withMerge({}), charter: undefined as never });
    assert.equal(a.level, 'never'); assert.match(a.rule, /^Policy error: /); assert.ok(a.nearest);
  }
});

test('a merge without passing evidence is never, and names the nearest option', () => {
  const a = decide(merge, withMerge({ evidencePass: false, failing: ['ci'] }));
  assert.equal(a.level, 'never'); assert.equal(a.nearest, 'fix the failing signal; the gate looks again'); assert.match(a.rule, /ci/);
  assert.equal(decide(merge, withMerge({ evidencePass: 'yes' as unknown as boolean })).level, 'never'); // only true passes
  const failing = decide(merge, withMerge({ evidencePass: true, failing: ['verifier_2'] })); // a failing signal wins over evidencePass
  assert.equal(failing.level, 'never'); assert.match(failing.rule, /verifier_2/);
});

test('each merge rule that asks, and its rule says why', () => {
  for (const [m, why] of [[{ firstMerge: true }, /first merge in a repo asks/], [{ askingAfterRevert: true }, /revert/],
    [{ irreversible: ['migration'] }, /irreversible set.*migration/], [{ testsWeakened: true }, /test/],
    [{ restarted: true }, /^Rule: a PR with a commit from a restarted session asks$/],
    [{ weakened: ['src/a.ts: switches off a lint or type check (eslint-disable)'] }, /^Rule: a PR that weakens a gate asks: src\/a\.ts: switches off a lint or type check \(eslint-disable\)$/]] as [Partial<MergeFacts>, RegExp][]) {
    const a = decide(merge, withMerge({ ...passing, ...m }));
    assert.equal(a.level, 'ask', JSON.stringify(m)); assert.match(a.rule, why);
  }
  assert.equal(decide(merge, withMerge(passing)).rule, 'Rule: merge on evidence');
  assert.match(decide(merge, withMerge({ firstMerge: true, testsWeakened: true })).rule, /first merge.*; .*test/); // every rule that asked
  assert.match(decide(merge, { ...withMerge({}), charter: withRepos([['alex/site', { merge: 'ask' }]]) }).rule, /this repo's merge mode is ask/);
  assert.match(decide(merge, { ...withMerge({}), charter: withRepos([]) }).rule, /this repo has no file in the Charter, so its merges ask/);
});

test('a merge fact that is missing or not a boolean asks', () => {
  for (const k of ['firstMerge', 'askingAfterRevert', 'testsWeakened', 'weakened', 'restarted'] as const)
    assert.equal(decide(merge, withMerge({ [k]: undefined })).level, 'ask', k);
  assert.equal(decide(merge, withMerge({ weakened: 'src/a.ts' as unknown as string[] })).level, 'ask'); // only an empty list is none
  assert.equal(decide(merge, { ...withMerge({}), charter: withRepos([['alex/site', { merge: 'sometimes' as 'do' }]]) }).level, 'ask');
});

test('a PR with a commit from a restarted session asks for Face ID in a repo set to do', () => {
  assert.equal(decide(merge, withMerge({})).level, 'do', 'the repo is set to do, and nothing else asks');
  const a = decide(merge, withMerge({ restarted: true }));
  assert.deepEqual([a.level, a.rule], ['ask', 'Rule: a PR with a commit from a restarted session asks']);
  assert.match(decide(merge, withMerge({ restarted: true, firstMerge: true })).rule, /first merge.*; .*restarted session/); // with every rule that asked
  assert.equal(decide(merge, withRules({ autonomy: { first_merge_in_a_repo: 'never' } }, { ...passing, restarted: true, firstMerge: true })).level, 'never', 'it never loosens another row');
});

test('a clean revert with passing CI merges at once', () => {
  assert.equal(decide(merge, withMerge({ ...passing, cleanRevert: true, firstMerge: true })).level, 'do');
  assert.equal(decide(merge, withMerge({ cleanRevert: true })).rule, 'Rule: a clean revert with passing CI merges at once');
  assert.equal(decide(merge, { ...withMerge({ cleanRevert: true, askingAfterRevert: true, testsWeakened: true, weakened: ['x: y'] }), charter: withRepos([['alex/site', { merge: 'ask' }]]) }).level, 'do'); // a revert removes the tests its PR added, and undoes what it weakened
  assert.equal(decide(merge, withMerge({ cleanRevert: true, evidencePass: false, failing: ['ci'] })).level, 'never');
  assert.equal(decide(merge, withMerge({ cleanRevert: true, irreversible: ['migration'] })).level, 'ask'); // a revert cannot undo a migration that ran
  const almost = decide(merge, withMerge({ cleanRevert: 'yes' as unknown as boolean })); // only true is a clean revert, in the level and in the rule
  assert.deepEqual([almost.level, almost.rule], ['do', 'Rule: merge on evidence']);
  assert.equal(decide(merge, withMerge({ cleanRevert: 'yes' as unknown as boolean, firstMerge: true })).level, 'ask');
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
  assert.equal(decide(merge, { ...withMerge(passing), charter: withRepos([['larch-studio/larch-site', { merge: 'do' }]]) }).level, 'ask');
  assert.equal(decide(merge, { ...withMerge(passing), charter: withRepos([['alex/sit', { merge: 'do' }]]) }).level, 'ask'); // a name that only looks alike is another repo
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

// Ruling 1: whatever the Charter lists, every kind classify returns stays, and needs Face ID. Each of the nine, alone, from classify itself.
test('every irreversible kind from classify needs Face ID, with a Charter that lists none of them', () => {
  let t = 0; const spent = { now: () => (t += CLASSIFY_BUDGET_MS + 1) }; // the budget is spent before the first file
  const cases: [Irreversible, () => Classification][] = [
    ['migration', () => classify([f('migrations/0042_drop_legacy_token.sql')], baseFile, false)],
    ['repo_file', () => classify([f('.dulystaff/repo.yaml')], baseFile, false)],
    ['permissions_and_auth_settings', () => classify([f('src/auth/session.ts')], baseFile, false)],
    ['ci_and_deploy', () => classify([f('.github/workflows/ci.yml')], baseFile, false)],
    ['secrets', () => classify([f('.env.production')], baseFile, false)],
    ['links_and_submodules', () => classify([f('vendor/lib', true)], baseFile, false)],
    ['instruction_files', () => classify([f('src/CLAUDE.md')], baseFile, false)],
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

// Frozen all the way down, Maps included: their entries are frozen and their set, delete and clear throw.
const deepFreeze = <T>(v: T): T => {
  if (typeof v !== 'object' || v === null || Object.isFrozen(v)) return v;
  if (v instanceof Map) {
    for (const [k, x] of v) { deepFreeze(k); deepFreeze(x); }
    for (const m of ['set', 'delete', 'clear']) Object.defineProperty(v, m, { value: () => { throw new Error('the policy changed a Map'); } });
  }
  Object.freeze(v);
  for (const x of Object.values(v)) deepFreeze(x);
  return v;
};

test('policy is pure: it changes no input and reads no clock and no randomness', (t) => {
  const no = (what: string) => function (): never { throw new Error(`the policy read ${what}`); }; // not an arrow, so new Date() calls it too
  t.mock.method(globalThis, 'Date', no('the clock')); // new Date() and Date.now()
  t.mock.method(performance, 'now', no('performance.now'));
  t.mock.method(Math, 'random', no('Math.random'));
  t.mock.method(crypto, 'randomUUID', no('crypto.randomUUID'));
  t.mock.method(crypto, 'getRandomValues', no('crypto.getRandomValues'));
  assert.throws(() => new Date(), /the clock/); assert.throws(() => performance.now(), /performance/); assert.throws(() => crypto.randomUUID(), /randomUUID/);
  const fx = deepFreeze(structuredClone(withMerge({ firstMerge: true, irreversible: ['migration'] })));
  assert.throws(() => fx.charter.repos.set('x/y', { merge: 'do' }), /changed a Map/);
  const e = deepFreeze({ ...merge });
  const a = decide(e, fx);
  assert.equal(a.level, 'ask'); assert.deepEqual(decide(e, fx), a);
  assert.equal(decide(deepFreeze(push('refs/heads/agent/task-7')), fx).level, 'do');
  const c = deepFreeze(classify([f('package.json')], baseFile, false, { now: () => 0 }));
  assert.deepEqual(irreversibleFor(c, deepFreeze({ ...rules, irreversibleSet: [...builtIn, 'dependency'] })), ['dependency']);
  assert.equal(planView('change', deepFreeze({ charter: fx.charter, repo: 'alex/site', firstMerge: true, askingAfterRevert: false, budgets: [] })).firstNeedsYou, 'merge');
});

test('stricter: never over ask over do, and anything else is an error', () => {
  const L: Level[] = ['do', 'ask', 'never'];
  for (const a of L) for (const b of L) assert.equal(stricter(a, b), L[Math.max(L.indexOf(a), L.indexOf(b))], `${a} ${b}`);
  assert.throws(() => stricter('do', 'hold' as Level), /not a level/);
});

// ---- the plan view

const budgets = ['coder', 'verifier', 'verifier', 'designer'].map((n) => charter.agents.get(n)!.budget);
const plain = { charter, repo: 'alex/site', firstMerge: false, askingAfterRevert: false, budgets };
const needing = (v: ReturnType<typeof planView>) => v.steps.filter((s) => s.needsYou).map((s) => s.name);

test('the plan view marks the first step that needs you, and the cost', () => {
  assert.equal(planView('change', plain).firstNeedsYou, null);
  assert.equal(planView('change', { ...plain, firstMerge: true }).firstNeedsYou, 'merge');
  assert.equal(planView('change', { ...plain, charter: withRepos([['ALEX/SITE', { merge: 'ask' }], ['alex/site', { merge: 'do' }]]) }).firstNeedsYou, 'merge');
  assert.equal(planView('change', { ...plain, repo: 'Alex/Site' }).firstNeedsYou, null); // the Charter's name in another case is the same repo
  assert.equal(planView('change', { ...plain, askingAfterRevert: true }).firstNeedsYou, 'merge');
  assert.equal(planView('new_design', plain).firstNeedsYou, 'designer_directions');
  assert.equal(planView('revert', { ...plain, firstMerge: true }).firstNeedsYou, null); // a clean revert merges at once
  assert.equal(planView('change', plain).costEstimate, 'up to 10% of plan week'); // 5 + 2 + 2 + 1 in the example agents
  assert.equal(planView('change', { ...plain, budgets: [] }).costEstimate, null);
});

test('the plan view follows the Charter: its repo file and its autonomy levels', () => {
  assert.deepEqual(needing(planView('change', { ...plain, charter: withRepos([['alex/site', { merge: 'ask' }]]) })), ['merge']); // a Charter that sets merge to ask
  assert.deepEqual(needing(planView('change', { ...plain, charter: withRepos([]) })), ['merge']); // no Charter file for the repo
  const w = (autonomy: Partial<Rules['autonomy']>) => ({ ...plain, charter: { ...charter, rules: { ...rules, autonomy: { ...rules.autonomy, ...autonomy } } } });
  assert.deepEqual(needing(planView('change', w({ commit_in_own_worktree: 'ask' }))), ['pr']);
  assert.deepEqual(needing(planView('change', w({ commit_in_own_worktree: 'never' }))), ['pr']);
  assert.deepEqual(needing(planView('change', w({ comment_on_issues_you_labelled: 'ask' }))), ['plan']); // the plan goes on the issue
  assert.deepEqual(needing(planView('change', w({ first_merge_in_a_repo: 'never' }))), []); // only a first merge is one
  assert.deepEqual(needing(planView('change', { ...w({ first_merge_in_a_repo: 'never' }), firstMerge: true })), ['merge']);
  assert.equal(planView('change', w({ commit_in_own_worktree: 'ask', first_merge_in_a_repo: 'ask' })).firstNeedsYou, 'pr');
});

// Ruling 2: before the diff, there is no kind, so the plan shows every review step a change can need. Only classify can lighten them later.
test('the plan view shows every step of the task type, each one undoable, whatever the plan says', () => {
  const v = planView('change', { ...plain, firstMerge: true });
  assert.deepEqual(v.steps.map((s) => s.name), ['plan', 'coder', 'code_checks', 'verifier_1', 'verifier_2', 'designer_review', 'pr', 'ci', 'merge', 'watch']);
  assert.deepEqual(v.steps.map((s) => s.name), STEPS.change); // one list of steps, in constants.ts
  assert.ok(v.steps.every((s) => s.undoable));
  assert.deepEqual(needing(v), ['merge']);
  assert.deepEqual(planView('revert', plain).steps.map((s) => s.name), ['ci', 'merge']);
});

test('the policy table\'s hash is the SHA-256 of the canonical JSON of tools and allowOnce', () => {
  assert.equal(policyTable(['Read'], []).hash, sha256hex(canonical({ tools: ['Read'], allowOnce: [] })));
  assert.deepEqual(policyTable(['Read', 'Bash'], ['NotebookEdit']), { tools: ['Read', 'Bash'], allowOnce: ['NotebookEdit'],
    hash: sha256hex(canonical({ tools: ['Read', 'Bash'], allowOnce: ['NotebookEdit'] })) });
  assert.notEqual(policyTable(['Read'], []).hash, policyTable(['Read'], ['NotebookEdit']).hash, 'an allowance changes the hash');
  assert.notEqual(policyTable(['Read', 'Bash'], []).hash, policyTable(['Bash', 'Read'], []).hash, 'the order of the tools is part of the table');
});
