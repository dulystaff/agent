import { afterEach, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { createBus } from '../src/bus.ts';
import { canonical, sha256hex } from '../src/canonical.ts';
import { parseCharter, type Charter } from '../src/charter.ts';
import { loadConfig, type Config } from '../src/config.ts';
import { SETTLE_MAX_PAGES, SETTLE_SINCE_SLACK_MS } from '../src/constants.ts';
import type { Db } from '../src/db.ts';
import { createDecisions, type ApprovalRow, type Decisions } from '../src/decisions.ts';
import { PushRefused } from '../src/bundles.ts';
import { createEffects, MARKER, neutralize, performApproved, type EffectsDeps, type EffectsModule } from '../src/effects.ts';
import { createGitHub, GitHubError, type GitHub } from '../src/github.ts';
import { createLedger, type Ledger, type ReceiptBody, type ReceiptRow } from '../src/ledger.ts';
import { createLog } from '../src/log.ts';
import { createNotices, type Notices } from '../src/notices.ts';
import type { Effect, EffectContext, EffectResult, GuardAction, MergeFacts } from '../src/ports.ts';
import { quote } from '../src/prompt.ts';
import { fakeClock, type FakeClock } from './helpers/clock.ts';
import { appConfig, configFixture } from './helpers/config.ts';
import { approveFaceId, insertSession, insertTask, question, tempDb } from './helpers/db.ts';
import { email } from './helpers/example.ts';
import { startFakeGitHub, type FakeGitHub } from './helpers/fake-github.ts';

const R = 'alex/site', LEDGER = 'alex/otto-ledger', NO_APP = 'alex/no-app';
const H = 'a'.repeat(40), H2 = 'b'.repeat(40);

const EXAMPLE = join(import.meta.dirname, '../../../examples/charter');
const example = parseCharter(new Map(readdirSync(EXAMPLE, { recursive: true, encoding: 'utf8' }).filter((p) => statSync(join(EXAMPLE, p)).isFile())
  .map((p) => [p, readFileSync(join(EXAMPLE, p), 'utf8')])), 'c'.repeat(40));
// alex/site and alex/no-app have a repo file in the Charter: merge do. Its rules.yaml says no merge after 12:00 on Fridays, in America/Toronto.
const charter: Charter = { ...example, repos: new Map([...example.repos, [R, { merge: 'do' }], [NO_APP, { merge: 'do' }]]) };

let fake: FakeGitHub, clock: FakeClock, db: Db, ledger: Ledger, decisions: Decisions, notices: Notices, gh: GitHub, config: Config, fx: EffectsModule;
let guard: { paused: boolean; locked: boolean; allows(a: GuardAction): boolean };
let publisher: { calls: [number, string][]; head: string; publish(taskId: number, branch: string): Promise<{ head: string }> };
let tasks: { pr: number; issue: number; prOf: number; update: number; noApp: number };

// The kill paths table of control.ts: paused, only reads go on; locked down, only the ledger repo's deploy key.
const makeGuard = () => ({
  paused: false, locked: false,
  allows(a: GuardAction) { return this.locked ? a === 'ledger_repo' : this.paused ? a !== 'github_write' && a !== 'start_step' : true; },
});
const task = (repo: string, f: { issue?: number | null; pr?: number | null; head?: string | null; branch?: string | null; type?: string; revertsMerge?: number }) => {
  const id = insertTask(db, { repo, issue: f.issue ?? null, state: 'working', type: f.type });
  db.prepare('UPDATE tasks SET pr = ?, head = ?, branch = ?, reverts_merge = ? WHERE id = ?').run(f.pr ?? null, f.head ?? null, f.branch ?? null, f.revertsMerge ?? null, id);
  return id;
};
const make = (o: Partial<EffectsDeps> = {}) => createEffects({ db, gh, ledger, decisions, guard, notices, clock, config, charter: () => charter, publisher, ...o });

beforeEach(async () => {
  clock = fakeClock(); guard = makeGuard();
  fake = await startFakeGitHub({ clock });
  fake.addRepo(R, { installation: 7 }); fake.addRepo(NO_APP); fake.addRepo(LEDGER);
  fake.addIssue(R, { number: 7, authorId: 1, title: 'Fix the footer', body: 'The footer link is wrong.' });
  fake.addPull(R, { number: 9, head: H, branch: 'agent/task-1' });
  fake.addPull(R, { number: 12, head: H2, branch: 'agent/task-4' });
  fake.addIssue(LEDGER, { number: 3, authorId: 4242, title: 'A card waits', body: '' });

  const f = configFixture();
  const raw = structuredClone(f.valid) as unknown as { github: Record<string, unknown> };
  raw.github['apiUrl'] = fake.url;
  raw.github['app'] = { appId: fake.appId, privateKeyFile: fake.appKeyFile };
  writeFileSync(f.alexTokenFile, `${fake.ottoToken('alex')}\n`);
  config = loadConfig(f.write(raw));
  gh = createGitHub({ config, clock, guard, log: createLog(join(f.dir, 'agent.log'), () => gh.secrets()), onRevoked: async () => {}, onAppSuspended: () => {} });

  db = tempDb();
  const bus = createBus();
  ledger = createLedger(db, bus, clock);
  decisions = createDecisions(db, ledger, bus, clock, 'Alex', () => clock.now());
  decisions.on('question', () => {});
  notices = createNotices(db, () => {}, clock);
  publisher = { calls: [], head: H, async publish(taskId, branch) { publisher.calls.push([taskId, branch]); return { head: publisher.head }; } };
  tasks = {
    pr: task(R, { issue: 7, pr: 9, head: H, branch: 'agent/task-1' }), // 1: its PR is 9, on H
    issue: task(R, {}), // 2: a site task before its issue
    prOf: task(R, { issue: 8, branch: 'agent/task-3' }), // 3: work started, no PR yet
    update: task(R, { pr: 12, head: H2, branch: 'agent/task-4' }), // 4
    noApp: task(NO_APP, { pr: 5, head: H, branch: 'agent/task-5' }), // 5
  };
  db.prepare("INSERT INTO repos (full_name, installation, private, merges_total) VALUES (?, 7, 0, 1)").run(R);
  fx = make();
});
afterEach(async () => { await fake.close(); });

// ---- effects and contexts

const ctx = (taskId: number | null = tasks.pr, o: Partial<EffectContext> = {}): EffectContext => ({ taskId, what: 'Write on GitHub', undo: 'Not undone by a revert', ...o });
const comment = (issue = 9, body = 'The plan, as the coder wrote it.'): Effect => ({ kind: 'comment', repo: R, issue, body });
const merge = (o: Partial<Extract<Effect, { kind: 'merge' }>> = {}): Effect => ({ kind: 'merge', repo: R, pr: 9, sha: H, ...o });
const passing: MergeFacts = { evidencePass: true, failing: [], irreversible: [], testsWeakened: false, weakened: [], firstMerge: false, askingAfterRevert: false, cleanRevert: false, restarted: false, head: H };
const mergeCtx = (o: Partial<EffectContext> = {}) => ctx(tasks.pr, { what: `Merge PR #9 into main at ${H.slice(0, 7)}`, undo: 'Revert: PR #9', merge: passing, ...o });
const checkRun = (o: Partial<Extract<Effect, { kind: 'check_run' }>> = {}): Effect =>
  ({ kind: 'check_run', repo: R, head: H, name: 'dulystaff/verifier_1', conclusion: 'success', summary: 'Verifier 1: pass', ...o });

// ---- reading what happened

const rows = (): ReceiptRow[] => ledger.rowsAfter(0);
const body = (seq: number) => JSON.parse(ledger.get(seq)!.body) as ReceiptBody & { data: Record<string, unknown> };
const settling = (seq: number) => db.prepare('SELECT * FROM receipts WHERE settles = ?').get(seq) as unknown as ReceiptRow | undefined;
const statusOf = (seq: number) => settling(seq)?.status ?? 'unsettled';
const receiptOf = (r: EffectResult) => { assert.ok('receipt' in r, `no receipt: ${JSON.stringify(r)}`); return r.receipt; };
const writes = () => fake.calls.filter((c) => c.method !== 'GET' && !c.path.startsWith('/app/'));
const approvalRow = (id: number) => db.prepare('SELECT * FROM approvals WHERE id = ?').get(id) as unknown as ApprovalRow;
const firstMerge = () => db.prepare('UPDATE repos SET merges_total = 0 WHERE full_name = ?').run(R);
const mergeCards = () => decisions.openCards().filter((c) => c.kind === 'merge_approval');
const slackPasses = () => clock.advance(SETTLE_SINCE_SLACK_MS); // a write GitHub still shows nothing of is failed from now on
const now = () => new Date(clock.now()).toISOString();
// A merge of ours in the merges table, so a revert of it is the agent's own. Its row needs a receipt to point to.
function ourMerge(pr: number): void {
  const seq = ledger.append({ task: tasks.pr, kind: 'system', status: 'done', settles: null, body: { what: `Merged PR #${pr}`, whoDecided: 'Rule: merge on evidence',
    decidedBy: 'rule', repo: R, agent: null, evidence: [], cost: null, undo: `Revert: PR #${pr}`, model: null, charter: null, base: null, head: null } });
  db.prepare('INSERT INTO merges (repo, task, pr, merge_commit, receipt, watch_ends_active_ms) VALUES (?, ?, ?, ?, ?, 0)').run(R, tasks.pr, pr, 'e'.repeat(40), seq);
}
// The first merge in the repo asks: perform opens the card, then Face ID approves it.
async function approvedMerge(): Promise<{ card: number; approval: number }> {
  firstMerge();
  assert.equal((await fx.perform(merge(), mergeCtx())).status, 'needs_approval');
  const card = mergeCards()[0]!.id;
  return { card, approval: approveFaceId(decisions, card) };
}

// ---- the brief's tests

test('every effect has an intended receipt before its GitHub call, and a done receipt after', async () => {
  let seen: number[] = [];
  fake.route('POST', '/repos/alex/site/issues/:n/comments', () => { seen = ledger.unsettled().map((r) => r.seq); return { status: 201, body: { id: 1, html_url: 'https://github.com/alex/site/issues/9#issuecomment-1' } }; });
  const r = await fx.perform(comment(), ctx());
  assert.deepEqual(seen, [1], 'the intended receipt was there while the call ran');
  assert.deepEqual(r, { status: 'done', receipt: 1, data: { url: 'https://github.com/alex/site/issues/9#issuecomment-1' } });
  assert.deepEqual(ledger.unsettled(), []);
  assert.deepEqual(rows().map((e) => [e.kind, e.status, e.settles]), [['effect', 'intended', null], ['effect', 'done', 1]]);
  const b = body(1);
  assert.deepEqual([b.what, b.whoDecided, b.decidedBy, b.repo, b.agent, b.charter, b.undo], ['Write on GitHub', 'Rule: comment_on_own_prs is do in rules.yaml', 'rule', R, null, charter.commit, 'Not undone by a revert']);
});

test('a 4xx settles failed; a read back that cannot be made settles unknown, or stays open while it may work later', async () => {
  fake.failNext('POST', '/repos/alex/site/issues/9/comments', 422, { message: 'Validation Failed' });
  const r = await fx.perform(comment(), ctx());
  assert.equal(r.status, 'failed'); assert.equal(statusOf(receiptOf(r)), 'failed');
  assert.deepEqual(fake.calls.filter((c) => c.method === 'GET'), [], 'GitHub\'s refusal is its answer: nothing is read back');
  fake.failNext('POST', '/repos/alex/site/issues/9/comments', 502); fake.failNext('GET', '/repos/alex/site/issues/9/comments', 404);
  const u = await fx.perform(comment(9, 'Again.'), ctx());
  assert.equal(u.status, 'failed'); assert.equal(statusOf(receiptOf(u)), 'unknown', 'a 404 on the read back will not change');
  await fake.close(); // no connection at all: the write and the read back both get no answer, and a later read may work
  assert.deepEqual(await fx.perform(comment(9, 'Third.'), ctx()), { status: 'held', reason: 'settling' });
  assert.equal(ledger.unsettled().length, 1);
});

test('never writes a refused receipt, names the nearest option, and makes no call', async () => {
  const r = await fx.perform({ kind: 'push_branch', repo: R, ref: 'refs/heads/main', force: false }, ctx());
  assert.equal(r.status, 'refused');
  assert.deepEqual([fake.calls.length, publisher.calls.length], [0, 0]);
  const row = ledger.get(receiptOf(r))!;
  assert.deepEqual([row.kind, row.status, row.settles], ['effect', 'failed', null]);
  assert.deepEqual([body(row.seq).whoDecided, body(row.seq).data['rule'], body(row.seq).data['nearest']],
    ['Rule: push only to the task\'s own agent/ branch', 'Rule: push only to the task\'s own agent/ branch', 'push to the task\'s own branch']);
  assert.deepEqual(ledger.unsettled(), []);
});

test('a merge of a task with a commit from a restarted session asks, whatever the caller\'s facts say', async () => {
  db.prepare('UPDATE tasks SET restarted = 1 WHERE id = ?').run(tasks.pr);
  const asked = await fx.perform(merge(), mergeCtx()); // mergeCtx says restarted: false
  assert.deepEqual([asked.status, (asked as { rule: string }).rule], ['needs_approval', 'Rule: a PR with a commit from a restarted session asks']);
});

test('an ask without an approval makes no call and no receipt, and opens a Face ID card: merge_approval for a merge, unknown_action for the rest', async () => {
  firstMerge();
  const asked = [await fx.perform(merge(), mergeCtx()), await fx.perform(comment(11), ctx())];
  assert.deepEqual([fake.calls.length, rows().length], [0, 0]);
  const cards = decisions.openCards();
  assert.deepEqual(asked, [{ status: 'needs_approval', rule: 'Rule: the first merge in a repo asks', decision: cards[0]!.id },
    { status: 'needs_approval', rule: 'The policy does not know this action', decision: cards[1]!.id }], 'each answer names the card it opened');
  assert.deepEqual(cards.map((c) => [c.kind, c.proof, c.head, c.repo, c.pr, c.taskId]),
    [['merge_approval', 'face_id', H, R, 9, tasks.pr], ['unknown_action', 'face_id', null, R, null, tasks.pr]]);
  assert.deepEqual([cards[0]!.title, cards[0]!.why], [`Merge PR #9 into main at ${H.slice(0, 7)}`, 'Rule: the first merge in a repo asks']);
  assert.equal(decisions.get(cards[0]!.id)!.action_hash, sha256hex(canonical(merge())), 'the card is bound to the exact action');
  await fx.perform(merge(), mergeCtx()); // asked again: the same card, not a second one
  assert.equal(decisions.openCards().length, 2);
});

test('an approval is marked used in the same transaction as the intended receipt, and works once', async () => {
  const { card, approval } = await approvedMerge();
  // The intended receipt cannot be written (its text is missing): the transaction rolls back, and the approval stays unused.
  await assert.rejects(fx.perform(merge(), mergeCtx({ approvalId: approval, what: undefined as unknown as string })));
  assert.equal(approvalRow(approval).used_at, null); assert.equal(rows().filter((e) => e.kind === 'effect').length, 0);

  fake.failNext('PUT', '/repos/alex/site/pulls/9/merge', 'network');
  const r = await fx.perform(merge(), mergeCtx({ approvalId: approval }));
  assert.ok(approvalRow(approval).used_at);
  const intended = ledger.unsettled()[0]!;
  assert.deepEqual([intended.kind, intended.status, body(intended.seq).data['approval'], body(intended.seq).decidedBy, body(intended.seq).whoDecided],
    ['effect', 'intended', approval, 'owner', 'Alex, with Face ID']);
  // No answer, so GitHub was read back: the PR is not merged yet. The receipt stays open, and the same merge waits for it.
  assert.deepEqual(r, { status: 'held', reason: 'settling' });
  assert.deepEqual(await fx.perform(merge(), mergeCtx({ approvalId: approval })), { status: 'held', reason: 'settling' });
  assert.deepEqual(mergeCards(), [], 'no card while the merge may still land');
  // Still not merged once the slack has passed: failed, and the card comes back with a new nonce.
  slackPasses();
  assert.deepEqual(await fx.settleUnfinished(), { settled: 1, pending: 0, waiting: 0 });
  assert.equal(statusOf(intended.seq), 'failed');
  const back = mergeCards();
  assert.equal(back.length, 1); assert.notEqual(back[0]!.id, card); assert.notEqual(back[0]!.nonce, decisions.get(card)!.nonce);
  assert.equal(back[0]!.head, H);
  assert.deepEqual(await fx.perform(merge(), mergeCtx({ approvalId: approval })), { status: 'needs_approval', rule: 'Rule: the first merge in a repo asks' });
  assert.equal(writes().length, 1, 'the used approval sent nothing more');
});

test('an approval for another action, or a tap, approves nothing', async () => {
  const { approval: forMerge } = await approvedMerge();
  await fx.perform(comment(11), ctx());
  const card11 = decisions.openCards().find((c) => c.kind === 'unknown_action')!.id;
  const for11 = approveFaceId(decisions, card11);
  const q = decisions.open(question({ taskId: tasks.pr }));
  decisions.answer(q, { nonce: decisions.get(q)!.nonce, head: null, choice: 'a' }, insertSession(db));
  const tap = Number(db.prepare('SELECT id FROM approvals WHERE decision = ?').get(q)!['id']);
  db.prepare('UPDATE approvals SET used_at = NULL WHERE id = ?').run(tap); // even an unused tap

  const cases: [string, Effect, EffectContext, number][] = [
    ['another action of the same kind', comment(12), ctx(), for11], ['a merge approval for a comment', comment(11), ctx(), forMerge],
    ['a tap for a comment', comment(11), ctx(), tap], ['a tap for a merge', merge(), mergeCtx(), tap], ['a comment approval for a merge', merge(), mergeCtx(), for11]];
  for (const [why, effect, c, id] of cases) assert.equal((await fx.perform(effect, { ...c, approvalId: id })).status, 'needs_approval', why);
  assert.equal((await fx.perform(merge({ sha: H2 }), mergeCtx({ approvalId: forMerge, merge: { ...passing, head: H2 } }))).status, 'refused', 'another head is never');
  assert.deepEqual([writes().length, rows().filter((e) => e.kind === 'effect' && e.status === 'intended').length], [0, 0]);
  assert.deepEqual([approvalRow(forMerge).used_at, approvalRow(for11).used_at], [null, null]);

  // Each check on its own: a Face ID card of another kind for this very action, and an approval of the right card that is not Face ID.
  const release = decisions.open({ kind: 'release', taskId: null, head: null, action: comment(11), shows: JSON.parse(decisions.get(card11)!.shows) });
  assert.equal((await fx.perform(comment(11), ctx(tasks.pr, { approvalId: approveFaceId(decisions, release) }))).status, 'needs_approval', 'a release card');
  db.prepare("UPDATE approvals SET method = 'tap' WHERE id = ?").run(for11);
  assert.equal((await fx.perform(comment(11), ctx(tasks.pr, { approvalId: for11 }))).status, 'needs_approval', 'not Face ID');
  db.prepare("UPDATE approvals SET method = 'face_id' WHERE id = ?").run(for11);
  fake.addIssue(R, { number: 11, authorId: 1, title: 'Another issue', body: '' });
  assert.equal((await fx.perform(comment(11), ctx(tasks.pr, { approvalId: for11 }))).status, 'done', 'the control: the same approval as given goes out');
});

test('a Lock down that lands during an effect\'s own calls holds it, and its receipt says nothing was sent', async () => {
  const seq = receiptOf(await fx.perform(comment(), ctx())); // any receipt, for the merges row's reference
  db.prepare("INSERT INTO merges (repo, task, pr, merge_commit, receipt, watch_ends_active_ms) VALUES (?, ?, 9, 'm', ?, 0)").run(R, tasks.pr, seq);
  fake.calls.length = 0;
  fake.state.repos[R]!.pulls[9]!.merged = true;
  fake.route('GET', '/repos/alex/site/pulls/:n', () => { guard.locked = true; return { status: 200, body: { node_id: 'PR_alex/site_9' } }; }); // the revert reads the PR first
  const r = await fx.perform({ kind: 'revert', repo: R, pr: 9 }, ctx(tasks.pr, { what: 'Revert PR #9' }));
  assert.deepEqual(r, { status: 'held', reason: 'locked_down' });
  assert.equal(statusOf(lastIntended()), 'failed');
  assert.deepEqual(writes(), []);
});

test('while paused or locked down nothing goes out', async () => {
  guard.paused = true;
  assert.deepEqual(await fx.perform(comment(), ctx()), { status: 'held', reason: 'paused' });
  guard.locked = true;
  assert.deepEqual(await fx.perform(comment(), ctx()), { status: 'held', reason: 'locked_down' });
  assert.deepEqual(await fx.settleUnfinished(), { settled: 0, pending: 0, waiting: 0 });
  assert.deepEqual([fake.calls.length, rows().length], [0, 0]);
});

test('a check run goes out with the App, and every other effect with Otto\'s token', async () => {
  const done: Effect['kind'][] = [];
  const run = async (e: Effect, c: EffectContext) => { const r = await fx.perform(e, c); assert.equal(r.status, 'done', `${e.kind}: ${JSON.stringify(r)}`); done.push(e.kind); return r; };
  await run({ kind: 'open_issue', repo: R, title: 'Fix the footer', body: 'Fix the footer link.' }, ctx(tasks.issue));
  await run(comment(), ctx());
  await run({ kind: 'close_issue', repo: LEDGER, issue: 3 }, ctx(null));
  await run({ kind: 'open_pr', repo: R, branch: 'agent/task-3', base: 'main', title: 'Fix the footer', body: 'Task #3.' }, ctx(tasks.prOf));
  await run({ kind: 'update_pr', repo: R, pr: 9, body: 'Task #1, updated.' }, ctx());
  await run(checkRun(), ctx());
  await run({ kind: 'update_branch', repo: R, pr: 12, expectedHead: H2 }, ctx(tasks.update));
  const m = await run(merge(), mergeCtx());
  db.prepare('INSERT INTO merges (repo, task, pr, merge_commit, receipt, watch_ends_active_ms) VALUES (?, ?, 9, ?, ?, 0)').run(R, tasks.pr, (m as { data: { sha: string } }).data.sha, receiptOf(m));
  const rv = await run({ kind: 'revert', repo: R, pr: 9 }, ctx(tasks.pr, { what: 'Revert PR #9: main failed after it' }));
  assert.equal(done.length, 9);
  assert.equal(fake.state.repos[R]!.pulls[(rv as { data: { number: number } }).data.number]!.title, 'Revert PR #9');
  for (const c of writes()) assert.equal(c.credential, /\/check-runs$/.test(c.path) ? 'installation' : 'otto', `${c.method} ${c.path}`);
  assert.deepEqual(writes().map((c) => `${c.method} ${c.path}`), ['POST /repos/alex/site/issues', 'POST /repos/alex/site/issues/9/comments', 'PATCH /repos/alex/otto-ledger/issues/3',
    'POST /repos/alex/site/pulls', 'PATCH /repos/alex/site/pulls/9', 'POST /repos/alex/site/check-runs', 'PUT /repos/alex/site/pulls/12/update-branch',
    'PUT /repos/alex/site/pulls/9/merge', 'POST /graphql']);
  const m9 = writes().find((c) => c.path.endsWith('/merge'))!.body as Record<string, unknown>;
  assert.deepEqual([m9['sha'], m9['merge_method']], [H, 'squash'], 'the merge passes the head as sha, with squash');
  assert.equal(fake.state.repos[LEDGER]!.issues[3]!.state, 'closed');
});

test('a revert\'s receipt records the head GitHub made the revert with', async () => {
  fake.state.repos[R]!.pulls[9]!.merged = true; ourMerge(9);
  const r = await fx.perform({ kind: 'revert', repo: R, pr: 9 }, ctx(tasks.pr, { what: 'Revert PR #9' }));
  assert.equal(r.status, 'done');
  const made = fake.state.repos[R]!.pulls[(r as { data: { number: number } }).data.number]!;
  assert.equal((r as { data: { sha?: string } }).data.sha, made.head);
  const done = JSON.parse(settling(receiptOf(r))!.body) as { data: { result?: { sha?: string } } };
  assert.equal(done.data.result?.sha, made.head, 'in the done receipt, for the revert task to be bound to');
});

test('a merge writes its own commit title and message, and titles are neutralized, so no model text closes an issue', async () => {
  fake.state.repos[R]!.pulls[9]!.title = 'Fixes #3, thanks @bob'; // what GitHub would put in the squash commit
  const m = await fx.perform(merge(), mergeCtx());
  assert.deepEqual(writes().at(-1)!.body, { sha: H, merge_method: 'squash', commit_title: 'Merge PR #9',
    commit_message: `Merged by the control plane on passing evidence. Receipt ${receiptOf(m)}.` });
  await fx.perform({ kind: 'open_pr', repo: R, branch: 'agent/task-3', base: 'main', title: 'Fixes #3, thanks @bob', body: 'B.' }, ctx(tasks.prOf));
  await fx.perform({ kind: 'open_issue', repo: R, title: 'Closes #3 for @bob', body: 'B.' }, ctx(tasks.issue));
  const pr = Object.values(fake.state.repos[R]!.pulls).find((p) => p.branch === 'agent/task-3')!;
  const issue = Object.values(fake.state.repos[R]!.issues).find((i) => i.title.startsWith('C'))!;
  assert.deepEqual([pr.title, issue.title], ['F\u200bixes #3, thanks @\u200bbob', 'C\u200bloses #3 for @\u200bbob']);
});

test('a repo without the check-run App settles its check run failed, with one notice for the repo', async () => {
  const r = await fx.perform(checkRun({ repo: NO_APP }), ctx(tasks.noApp));
  assert.deepEqual([r.status, (r as { why?: string }).why, statusOf(receiptOf(r))], ['failed', 'app_not_installed', 'failed'], 'the queue may go on after this one');
  await fx.perform(checkRun({ repo: NO_APP, name: 'dulystaff/verifier_2' }), ctx(tasks.noApp));
  assert.deepEqual(notices.open().map((n) => n.kind), ['app_not_installed']);
  assert.match(notices.open()[0]!.text, /alex\/no-app/);
  assert.equal(writes().length, 0, 'no check run reached GitHub');
});

test('a revoked token settles the receipt failed and sends nothing more', async () => {
  fake.revokeOtto('alex');
  const a = await fx.perform(comment(), ctx()); const b = await fx.perform(comment(9, 'Again.'), ctx());
  assert.deepEqual([a.status, b.status, statusOf(receiptOf(a)), statusOf(receiptOf(b))], ['failed', 'failed', 'failed', 'failed']);
  assert.equal(writes().length, 1, 'only the call that found the token revoked');
  assert.deepEqual(fake.state.repos[R]!.comments, []);
});

test('every body written carries its receipt marker, and a check run its receipt as external_id', async () => {
  const seqs: Record<string, number> = {}, made: Record<string, number> = {};
  const run = async (e: Effect, c: EffectContext) => {
    const r = await fx.perform(e, c); assert.equal(r.status, 'done', e.kind); seqs[e.kind] = receiptOf(r); made[e.kind] = (r as { data: { number?: number } }).data.number ?? 0;
  };
  await run({ kind: 'open_issue', repo: R, title: 'T', body: 'Fix the footer link.' }, ctx(tasks.issue));
  await run(comment(), ctx());
  await run({ kind: 'open_pr', repo: R, branch: 'agent/task-3', base: 'main', title: 'T', body: 'Task #3.' }, ctx(tasks.prOf));
  await run({ kind: 'update_pr', repo: R, pr: 9, body: 'Task #1.' }, ctx());
  await run(checkRun(), ctx());
  fake.state.repos[R]!.pulls[9]!.merged = true;
  db.prepare("INSERT INTO merges (repo, task, pr, merge_commit, receipt, watch_ends_active_ms) VALUES (?, ?, 9, 'm', 1, 0)").run(R, tasks.pr);
  await run({ kind: 'revert', repo: R, pr: 9 }, ctx(tasks.pr, { what: 'Revert PR #9' }));
  const site = fake.state.repos[R]!;
  const ends = (text: string, kind: string) => assert.ok(text.endsWith(`\n\n${MARKER(seqs[kind]!)}`), `${kind}: ${JSON.stringify(text)}`);
  ends(site.issues[made['open_issue']!]!.body, 'open_issue'); ends(site.comments[0]!.body, 'comment'); ends(site.pulls[made['open_pr']!]!.body, 'open_pr');
  ends(site.pulls[9]!.body, 'update_pr'); ends(site.pulls[made['revert']!]!.body, 'revert');
  assert.equal(site.checkRuns[0]!.externalId, String(seqs['check_run']));
  assert.equal(MARKER(12), '<!-- dulystaff:receipt:12 -->');
});

// ---- settling after a crash (ruling 5)

// An effects module whose process dies at one point of a write: before it is sent, while it is on its way (GitHub has it, the answer is
// lost), or after the answer, while the done receipt is written. Its perform never settles; `sent` resolves once GitHub has the write.
function crashing(at: 'before' | 'during' | 'after') {
  const dead = new Promise<never>(() => {});
  let sent!: () => void; const reached = new Promise<void>((r) => { sent = r; });
  const write = <T>(p: Promise<T>) => p.then((v) => { sent(); return at === 'during' ? dead : v; }, (e: unknown) => { sent(); throw e; }); // a failed write fails the test, never hangs it
  const wrapped: GitHub = {
    ...gh,
    request: (m, p, o) => (m === 'GET' ? gh.request(m, p, o) : at === 'before' ? dead : write(gh.request(m, p, o))),
    graphql: (q, v, r) => (q.trim().startsWith('mutation') ? (at === 'before' ? dead : write(gh.graphql(q, v, r))) : gh.graphql(q, v, r)),
  };
  const dying: Ledger = { ...ledger, append: (e) => { if (at === 'after' && e.settles !== null) throw new Error('the process stopped'); return ledger.append(e); } };
  return { fx: make({ gh: wrapped, ledger: dying }), reached };
}
const lastIntended = () => rows().filter((e) => e.status === 'intended').at(-1)!.seq;

test('after a crash, unfinished receipts are settled from GitHub; a merge that did not happen brings its card back', async () => {
  const { approval, card } = await approvedMerge();
  const c = crashing('during'); void c.fx.perform(comment(), ctx()); await c.reached; const cSeq = lastIntended();
  const m = crashing('before'); void m.fx.perform(merge(), mergeCtx({ approvalId: approval })); const mSeq = lastIntended();
  const k = crashing('during'); void k.fx.perform(checkRun(), ctx()); await k.reached; const kSeq = lastIntended();
  assert.equal(ledger.unsettled().length, 3); assert.ok(approvalRow(approval).used_at);

  assert.deepEqual(await fx.settleUnfinished(), { settled: 2, pending: 1, waiting: 1 }); // fx is the process after the restart
  assert.deepEqual([statusOf(cSeq), statusOf(mSeq), statusOf(kSeq)], ['done', 'unsettled', 'done'], 'GitHub shows no merge yet');
  assert.match(String((body(settling(cSeq)!.seq).data['result'] as { url: string }).url), /issuecomment/);
  assert.deepEqual(mergeCards(), []);
  slackPasses();
  assert.deepEqual(await fx.settleUnfinished(), { settled: 1, pending: 0, waiting: 0 });
  assert.equal(statusOf(mSeq), 'failed');
  const back = mergeCards();
  assert.equal(back.length, 1, 'the merge card is back for a new approval'); assert.notEqual(back[0]!.id, card);
  assert.deepEqual([back[0]!.head, decisions.get(back[0]!.id)!.action_hash], [H, sha256hex(canonical(merge()))]);
  assert.deepEqual(await fx.settleUnfinished(), { settled: 0, pending: 0, waiting: 0 });
  assert.equal(writes().filter((w) => w.path.endsWith('/merge')).length, 0);
});

test('a crash before, during or after the write is settled from what GitHub shows, and the retry posts nothing twice', async () => {
  for (const at of ['before', 'during', 'after'] as const) {
    const c = crashing(at); const text = `The plan, take ${at}.`;
    const p = c.fx.perform(comment(9, text), ctx()); p.catch(() => {});
    if (at !== 'before') await c.reached;
    if (at === 'after') await assert.rejects(p, /the process stopped/);
    const seq = lastIntended();
    if (at === 'before') { // GitHub shows nothing: the receipt stays open, a retry waits for it, and it fails once the slack has passed
      assert.deepEqual(await fx.settleUnfinished(), { settled: 0, pending: 1, waiting: 1 });
      assert.deepEqual(await fx.perform(comment(9, text), ctx()), { status: 'held', reason: 'settling' });
      slackPasses();
    }
    assert.deepEqual(await fx.settleUnfinished(), { settled: 1, pending: 0, waiting: 0 });
    assert.equal(statusOf(seq), at === 'before' ? 'failed' : 'done', at);
    const r = await fx.perform(comment(9, text), ctx()); // the caller does it again after the restart
    assert.equal(r.status, 'done');
    assert.equal(fake.state.repos[R]!.comments.filter((x) => x.body.startsWith(text)).length, 1, `${at}: one comment on GitHub`);
  }
});

test('a write that got no answer is read back from GitHub at once', async () => {
  let drop = true;
  const lossy: GitHub = { ...gh, request: (m, p, o) => (m === 'POST' && drop ? gh.request(m, p, o).then(() => { throw new GitHubError(m, p, 0, null, 'got no answer'); }) : gh.request(m, p, o)) };
  const fx2 = make({ gh: lossy });
  const r = await fx2.perform(comment(), ctx());
  assert.equal(r.status, 'done'); assert.match(String((r as { data: { url: string } }).data.url), /issuecomment/);
  assert.equal(fake.state.repos[R]!.comments.length, 1);
  drop = false; fake.failNext('POST', '/repos/alex/site/issues/9/comments', 502);
  assert.deepEqual(await fx2.perform(comment(9, 'Not posted.'), ctx()), { status: 'held', reason: 'settling' }, 'a 502 GitHub shows nothing of yet stays open');
  assert.equal(statusOf(lastIntended()), 'unsettled');
});

test('path A: an issue whose answer was lost is read back as made by the App\'s bot, which is Otto, and settles done', async () => {
  config = appConfig(fake);
  gh = createGitHub({ config, clock, guard, log: createLog(join(dirname(config.stateDir), 'agent.log'), () => gh.secrets()), onRevoked: async () => {}, onAppSuspended: () => {} });
  const lossy: GitHub = { ...gh, request: (m, p, o) => (m === 'POST' ? gh.request(m, p, o).then(() => { throw new GitHubError(m, p, 0, null, 'got no answer'); }) : gh.request(m, p, o)) };
  const r = await make({ gh: lossy }).perform({ kind: 'open_issue', repo: R, title: 'Fix the footer', body: 'Fix the footer link.' }, ctx(tasks.issue));
  assert.equal(r.status, 'done', JSON.stringify(r));
  assert.ok(fake.calls.some((c) => c.path.includes(`creator=${encodeURIComponent(`${fake.appSlug}[bot]`)}`)), 'looked for among the bot\'s issues');
  assert.ok(fake.calls.every((c) => c.credential !== 'otto'));
});

test('a write with no clear answer that GitHub does not show stays open, and fails only once the slack has passed: every kind', async () => {
  ourMerge(9);
  fake.state.repos[R]!.branches['agent/task-1'] = { sha: 'f'.repeat(40) }; // the push did not land
  const fx2 = make({ publisher: { async publish() { throw new Error('the connection dropped'); } } });
  const cases: [Effect, EffectContext, string, string][] = [
    [{ kind: 'open_issue', repo: R, title: 'T', body: 'B.' }, ctx(tasks.issue), 'POST', '/repos/alex/site/issues'],
    [comment(), ctx(), 'POST', '/repos/alex/site/issues/9/comments'],
    [{ kind: 'close_issue', repo: LEDGER, issue: 3 }, ctx(null), 'PATCH', '/repos/alex/otto-ledger/issues/3'],
    [{ kind: 'open_pr', repo: R, branch: 'agent/task-3', base: 'main', title: 'T', body: 'B.' }, ctx(tasks.prOf), 'POST', '/repos/alex/site/pulls'],
    [{ kind: 'update_pr', repo: R, pr: 9, body: 'B.' }, ctx(), 'PATCH', '/repos/alex/site/pulls/9'],
    [checkRun(), ctx(), 'POST', '/repos/alex/site/check-runs'],
    [{ kind: 'update_branch', repo: R, pr: 12, expectedHead: H2 }, ctx(tasks.update), 'PUT', '/repos/alex/site/pulls/12/update-branch'],
    [merge(), mergeCtx(), 'PUT', '/repos/alex/site/pulls/9/merge'],
    [{ kind: 'revert', repo: R, pr: 9 }, ctx(tasks.pr, { what: 'Revert PR #9' }), 'POST', '/graphql'],
    [{ kind: 'push_branch', repo: R, ref: 'refs/heads/agent/task-1', force: false }, ctx(tasks.pr, { head: H }), '', ''],
  ];
  const seqs: number[] = [];
  for (const [e, c, method, path] of cases) {
    if (method) fake.failNext(method, path, 502);
    assert.deepEqual(await fx2.perform(e, c), { status: 'held', reason: 'settling' }, e.kind);
    seqs.push(lastIntended());
  }
  assert.deepEqual(await fx.settleUnfinished(), { settled: 0, pending: 10, waiting: 10 });
  slackPasses();
  assert.deepEqual(await fx.settleUnfinished(), { settled: 10, pending: 0, waiting: 0 });
  assert.deepEqual(seqs.map(statusOf), Array(10).fill('failed'));
});

test('settling stops on a GitHub error and reports what is pending', async () => {
  for (const text of ['One.', 'Two.']) { const c = crashing('before'); void c.fx.perform(comment(9, text), ctx()); }
  fake.failNext('GET', '/repos/alex/site/issues/9/comments', 'network'); // no connection hits every read: it stops
  assert.deepEqual(await fx.settleUnfinished(), { settled: 0, pending: 2, waiting: 0 });
  assert.equal(ledger.unsettled().length, 2);
  guard.locked = true;
  assert.deepEqual(await fx.settleUnfinished(), { settled: 0, pending: 2, waiting: 0 }, 'locked down, it settles after the release');
  guard.locked = false;
  assert.deepEqual(await fx.settleUnfinished(), { settled: 0, pending: 2, waiting: 2 }, 'read, and nothing on GitHub yet');
  slackPasses();
  assert.deepEqual(await fx.settleUnfinished(), { settled: 2, pending: 0, waiting: 0 });
});

test('settling reads back each kind: a closed issue, an updated PR, a moved head, a merge and a revert', async () => {
  const intended: Record<string, number> = {};
  const crash = (e: Effect, c: EffectContext) => { void crashing('before').fx.perform(e, c); intended[e.kind] = lastIntended(); };
  crash({ kind: 'close_issue', repo: LEDGER, issue: 3 }, ctx(null));
  crash({ kind: 'update_pr', repo: R, pr: 9, body: 'B.' }, ctx());
  crash({ kind: 'update_branch', repo: R, pr: 12, expectedHead: H2 }, ctx(tasks.update));
  crash(merge(), mergeCtx());
  ourMerge(9);
  crash({ kind: 'revert', repo: R, pr: 9 }, ctx(tasks.pr, { what: 'Revert PR #9' }));
  crash({ kind: 'open_issue', repo: R, title: 'T', body: 'B.' }, ctx(tasks.issue));
  crash({ kind: 'open_pr', repo: R, branch: 'agent/task-3', base: 'main', title: 'T', body: 'B.' }, ctx(tasks.prOf));
  // What GitHub shows: the issue closed, the PR's head moved, PR 9 merged by Otto at H; nothing else happened.
  fake.state.repos[LEDGER]!.issues[3]!.state = 'closed';
  fake.setHead(R, 12, 'd'.repeat(40));
  Object.assign(fake.state.repos[R]!.pulls[9]!, { merged: true, state: 'closed', mergeCommit: 'e'.repeat(40) });
  assert.deepEqual(await fx.settleUnfinished(), { settled: 3, pending: 4, waiting: 4 });
  slackPasses();
  assert.deepEqual(await fx.settleUnfinished(), { settled: 4, pending: 0, waiting: 0 });
  assert.deepEqual(Object.fromEntries(Object.entries(intended).map(([k, s]) => [k, statusOf(s)])),
    { close_issue: 'done', update_pr: 'failed', update_branch: 'done', merge: 'done', revert: 'failed', open_issue: 'failed', open_pr: 'failed' });
  assert.deepEqual(body(settling(intended['merge']!)!.seq).data['result'], { sha: 'e'.repeat(40) });
  const since = new Date(Date.parse(ledger.get(intended['open_issue']!)!.at) - SETTLE_SINCE_SLACK_MS).toISOString();
  assert.ok(fake.calls.some((c) => c.path.startsWith(`/repos/alex/site/issues?state=all&creator=otto-agent&since=${encodeURIComponent(since)}`)),
    'issues are looked for among Otto\'s since a little before the receipt');
  // And where GitHub shows nothing changed: the issue still open, the head where it was.
  fake.addIssue(LEDGER, { number: 4, authorId: 4242, title: 'Another card', body: '' });
  crash({ kind: 'close_issue', repo: LEDGER, issue: 4 }, ctx(null));
  db.prepare('UPDATE tasks SET head = ? WHERE id = ?').run('d'.repeat(40), tasks.update);
  crash({ kind: 'update_branch', repo: R, pr: 12, expectedHead: 'd'.repeat(40) }, ctx(tasks.update));
  assert.deepEqual(await fx.settleUnfinished(), { settled: 0, pending: 2, waiting: 2 });
  slackPasses();
  assert.deepEqual(await fx.settleUnfinished(), { settled: 2, pending: 0, waiting: 0 });
  assert.deepEqual([statusOf(intended['close_issue']!), statusOf(intended['update_branch']!)], ['failed', 'failed']);
});

test('a merge read back counts only at its own head and by Otto: a hand merge after a crash is unknown', async () => {
  void crashing('before').fx.perform(merge(), mergeCtx()); const byHand = lastIntended();
  Object.assign(fake.state.repos[R]!.pulls[9]!, { merged: true, state: 'closed', mergeCommit: 'e'.repeat(40), mergedBy: 1 }); // the owner merged it
  void crashing('before').fx.perform(merge({ pr: 12, sha: H2 }), ctx(tasks.update, { what: 'Merge PR #12', undo: 'Revert: PR #12', merge: { ...passing, head: H2 } }));
  const moved = lastIntended();
  Object.assign(fake.state.repos[R]!.pulls[12]!, { merged: true, state: 'closed', mergeCommit: 'f'.repeat(40), head: 'd'.repeat(40) }); // by Otto, at another head
  assert.deepEqual(await fx.settleUnfinished(), { settled: 2, pending: 0, waiting: 0 });
  assert.deepEqual([statusOf(byHand), statusOf(moved)], ['unknown', 'unknown']);
});

test('path B with a fine-grained token: a check run whose answer was lost is read back with the check-run App\'s token, which GitHub lets read it', async () => {
  fake.fineGrained('alex');
  const k = crashing('during'); void k.fx.perform(checkRun(), ctx()); await k.reached; const seq = lastIntended();
  assert.deepEqual(await fx.settleUnfinished(), { settled: 1, pending: 0, waiting: 0 });
  assert.equal(statusOf(seq), 'done');
  assert.deepEqual([...new Set(fake.calls.filter((c) => c.method === 'GET' && c.path.includes('/check-runs')).map((c) => c.credential))], ['installation']);
});

test('a post someone else wrote with the marker in it, or a check run another App made with the external_id, does not count', async () => {
  void crashing('before').fx.perform(comment(), ctx()); const seq = lastIntended();
  void crashing('before').fx.perform(checkRun(), ctx()); const run = lastIntended();
  fake.state.repos[R]!.comments.push({ id: 99, issue: 9, body: `Me too\n\n${MARKER(seq)}`, userId: 1, at: now() });
  fake.state.repos[R]!.checkRuns.push({ id: 98, head: H, name: 'dulystaff/verifier_1', conclusion: 'success', appId: 999, at: now(), output: null, externalId: String(run) });
  slackPasses(); await fx.settleUnfinished();
  assert.deepEqual([statusOf(seq), statusOf(run)], ['failed', 'failed']);
});

test('a marker counts only at the end of a post: an Otto post that quotes another receipt\'s marker settles nothing', async () => {
  void crashing('before').fx.perform(comment(), ctx()); const seq = lastIntended();
  fake.state.repos[R]!.comments.push({ id: 97, issue: 9, body: `Receipt ${MARKER(seq)} said so.\n\n${MARKER(seq + 100)}`, userId: 4242, at: now() });
  void crashing('before').fx.perform({ kind: 'update_pr', repo: R, pr: 9, body: 'B.' }, ctx()); const upd = lastIntended();
  fake.state.repos[R]!.pulls[9]!.body = `Quoting ${MARKER(upd)} here.\n\n${MARKER(upd + 100)}`;
  slackPasses(); await fx.settleUnfinished();
  assert.deepEqual([statusOf(seq), statusOf(upd)], ['failed', 'failed']);
});

test('a marker at the very end counts even when GitHub trimmed the blank lines before it', async () => {
  void crashing('before').fx.perform(comment(9, ''), ctx()); const seq = lastIntended();
  fake.state.repos[R]!.comments.push({ id: 96, issue: 9, body: MARKER(seq), userId: 4242, at: now() });
  assert.deepEqual(await fx.settleUnfinished(), { settled: 1, pending: 0, waiting: 0 });
  assert.equal(statusOf(seq), 'done');
});

test('one receipt whose read keeps answering 502 does not starve the receipts after it', async () => {
  void crashing('before').fx.perform(comment(), ctx()); const stuck = lastIntended();
  void crashing('before').fx.perform(comment(7, 'On the issue.'), ctx()); const next = lastIntended();
  fake.route('GET', '/repos/alex/site/issues/9/comments', () => ({ status: 502, body: { message: 'Server Error' } }));
  fake.state.repos[R]!.comments.push({ id: 95, issue: 7, body: `On the issue.\n\n${MARKER(next)}`, userId: 4242, at: now() });
  assert.deepEqual(await fx.settleUnfinished(), { settled: 1, pending: 1, waiting: 0 });
  assert.deepEqual([statusOf(stuck), statusOf(next)], ['unsettled', 'done']);
});

test('settling reads at most SETTLE_MAX_PAGES pages of a list: a list with more left settles unknown', async () => {
  void crashing('before').fx.perform(comment(), ctx()); const seq = lastIntended();
  for (let i = 0; i <= SETTLE_MAX_PAGES * 100; i++) fake.state.repos[R]!.comments.push({ id: 10_000 + i, issue: 9, body: 'Noise.', userId: 4242, at: now() });
  fake.calls.length = 0;
  assert.deepEqual(await fx.settleUnfinished(), { settled: 1, pending: 0, waiting: 0 });
  assert.equal(statusOf(seq), 'unknown');
  assert.equal(fake.calls.filter((c) => c.path.startsWith('/repos/alex/site/issues/9/comments')).length, SETTLE_MAX_PAGES);
});

test('a revert is looked for only among the PRs opened since a little before its receipt', async () => {
  for (let n = 100; n < 350; n++) fake.addPull(R, { number: n, head: H2, branch: `old-${n}` });
  clock.advance(2 * SETTLE_SINCE_SLACK_MS);
  ourMerge(9);
  void crashing('before').fx.perform({ kind: 'revert', repo: R, pr: 9 }, ctx(tasks.pr, { what: 'Revert PR #9' }));
  fake.calls.length = 0;
  assert.deepEqual(await fx.settleUnfinished(), { settled: 0, pending: 1, waiting: 1 });
  assert.equal(fake.calls.filter((c) => c.path.startsWith('/repos/alex/site/pulls?')).length, 1, 'newest first, and it stops at the first older PR');
});

test('an action whose receipt is still open is held: a retry, and two performs at once', async () => {
  void crashing('before').fx.perform(comment(), ctx());
  assert.deepEqual(await fx.perform(comment(), ctx()), { status: 'held', reason: 'settling' });
  assert.equal(writes().length, 0);
  let release!: () => void; const later = new Promise<void>((r) => { release = r; });
  const slow: GitHub = { ...gh, request: ((m, p, o) => (m === 'POST' ? later.then(() => gh.request(m, p, o)) : gh.request(m, p, o))) as GitHub['request'] };
  const fx2 = make({ gh: slow });
  const first = fx2.perform(comment(9, 'Once.'), ctx());
  assert.deepEqual(await fx2.perform(comment(9, 'Once.'), ctx()), { status: 'held', reason: 'settling' });
  release(); assert.equal((await first).status, 'done');
  assert.equal(fake.state.repos[R]!.comments.filter((c) => c.body.startsWith('Once.')).length, 1);
});

test('settling leaves alone an effect this process is still sending, and two settles at once settle a receipt once', async () => {
  let release!: () => void; const later = new Promise<void>((r) => { release = r; });
  const slow: GitHub = { ...gh, request: ((m, p, o) => (m === 'POST' ? later.then(() => gh.request(m, p, o)) : gh.request(m, p, o))) as GitHub['request'] };
  const fx2 = make({ gh: slow });
  const p = fx2.perform(comment(), ctx());
  assert.deepEqual(await fx2.settleUnfinished(), { settled: 0, pending: 0, waiting: 0 });
  release(); assert.equal((await p).status, 'done');
  assert.deepEqual(rows().map((e) => e.status), ['intended', 'done']);
  void crashing('before').fx.perform(comment(9, 'Two.'), ctx()); const seq = lastIntended();
  slackPasses();
  await Promise.all([fx.settleUnfinished(), fx.settleUnfinished()]);
  assert.equal(db.prepare('SELECT count(*) n FROM receipts WHERE settles = ?').get(seq)!['n'], 1);
});

test('a card does not come back for a task that has ended', async () => {
  const { approval } = await approvedMerge();
  void crashing('before').fx.perform(merge(), mergeCtx({ approvalId: approval })); const seq = lastIntended();
  db.prepare("UPDATE tasks SET state = 'stopped' WHERE id = ?").run(tasks.pr);
  slackPasses(); await fx.settleUnfinished();
  assert.equal(statusOf(seq), 'failed'); assert.deepEqual(mergeCards(), []);
});

test('no card for a task that has ended, and no stray card for an approval already used', async () => {
  db.prepare("UPDATE tasks SET state = 'stopped' WHERE id = ?").run(tasks.update);
  assert.equal((await fx.perform(comment(11), ctx(tasks.update))).status, 'needs_approval');
  assert.deepEqual(decisions.openCards(), []);
  const close7: Effect = { kind: 'close_issue', repo: R, issue: 7 }; // outside the ledger repo: it asks, and it sets a state
  assert.equal((await fx.perform(close7, ctx())).status, 'needs_approval');
  const a = approveFaceId(decisions, decisions.openCards()[0]!.id);
  assert.equal((await fx.perform(close7, ctx(tasks.pr, { approvalId: a }))).status, 'done');
  assert.equal((await fx.perform(close7, ctx(tasks.pr, { approvalId: a }))).status, 'needs_approval');
  assert.deepEqual(decisions.openCards(), [], 'its own action is done: no card asks for it again');
  // The same used approval for another action: that action still gets its own card.
  const close11: Effect = { kind: 'close_issue', repo: R, issue: 11 };
  assert.equal((await fx.perform(close11, ctx(tasks.pr, { approvalId: a }))).status, 'needs_approval');
  assert.deepEqual(decisions.openCards().map((c) => decisions.get(c.id)!.action_hash), [sha256hex(canonical(close11))]);
});

test('a merge done before for the task is answered from its receipt, not merged again', async () => {
  const a = await fx.perform(merge(), mergeCtx()); const b = await fx.perform(merge(), mergeCtx()); // the gate's retry after a restart
  assert.equal(a.status, 'done'); assert.deepEqual(b, a);
  assert.equal(writes().filter((c) => c.path.endsWith('/merge')).length, 1);
});

test('an approval for a PR update, a PR or a push is bound to the task\'s head, so it covers the commits it was shown', async () => {
  const other: Effect = { kind: 'update_pr', repo: R, pr: 12, body: 'B.' }; // not the task's own PR: it asks
  assert.equal((await fx.perform(other, ctx())).status, 'needs_approval');
  const card = decisions.openCards()[0]!;
  assert.equal(card.head, H);
  const a = approveFaceId(decisions, card.id);
  db.prepare('UPDATE tasks SET head = ? WHERE id = ?').run(H2, tasks.pr); // new commits since the Face ID
  assert.equal((await fx.perform(other, ctx(tasks.pr, { approvalId: a }))).status, 'needs_approval');
  assert.equal(approvalRow(a).used_at, null);
  db.prepare('UPDATE tasks SET head = ? WHERE id = ?').run(H, tasks.pr);
  assert.equal((await fx.perform(other, ctx(tasks.pr, { approvalId: a }))).status, 'done', 'the control: at the head it was shown, it goes out');
  // The action itself names the head: a card whose shown head was moved on still approves only the commits of its action.
  const again: Effect = { kind: 'update_pr', repo: R, pr: 12, body: 'Again.' };
  await fx.perform(again, ctx());
  const card2 = decisions.openCards().find((c) => c.kind === 'unknown_action')!.id;
  db.prepare('UPDATE tasks SET head = ? WHERE id = ?').run(H2, tasks.pr);
  decisions.refresh(card2, { head: H2 });
  const a2 = approveFaceId(decisions, card2);
  assert.equal((await fx.perform(again, ctx(tasks.pr, { approvalId: a2 }))).status, 'needs_approval');
  assert.equal(approvalRow(a2).used_at, null);
});

test('the context is read from one plain copy: a getter is read once, and a function is refused', async () => {
  let reads = 0;
  const shifty = { ...ctx(), get taskId() { return reads++ === 0 ? tasks.pr : tasks.noApp; } } as EffectContext;
  const r = await fx.perform(comment(), shifty);
  assert.equal(r.status, 'done'); assert.equal(reads, 1);
  assert.equal(ledger.get(receiptOf(r))!.task, tasks.pr, 'the receipt is for the task the facts were read for');
  await assert.rejects(fx.perform(comment(9, 'B.'), { ...ctx(), what: (() => 'x') as unknown as string }));
});

test('a merge goes out only at the head its approval was given for', async () => {
  firstMerge(); await fx.perform(merge(), mergeCtx());
  const card = mergeCards()[0]!.id;
  decisions.refresh(card, { head: H2 }); // the card now shows another head; the action still names H
  const approval = approveFaceId(decisions, card);
  assert.equal((await fx.perform(merge(), mergeCtx({ approvalId: approval }))).status, 'needs_approval');
  assert.deepEqual([approvalRow(approval).used_at, writes().length], [null, 0]);
});

test('an effect that adds something, done before for the task word for word, is answered from its receipt; one that sets state goes again', async () => {
  const a = await fx.perform(comment(), ctx()); const b = await fx.perform(comment(), ctx());
  assert.deepEqual(b, a); assert.equal(writes().length, 1);
  assert.equal((await fx.perform(comment(), ctx(tasks.prOf))).status, 'needs_approval', 'another task is judged on its own: PR 9 is not its own');
  const update: Effect = { kind: 'update_pr', repo: R, pr: 9, body: 'The same body.' };
  assert.equal((await fx.perform(update, ctx())).status, 'done'); assert.equal((await fx.perform(update, ctx())).status, 'done');
  assert.equal(writes().filter((c) => c.method === 'PATCH').length, 2, 'someone may have edited the PR between the two');
});

// ---- rulings 1, 2, 4, 6 and 8 to 10

test('the facts come from one snapshot of the database, and the stricter of the gate and the database wins', async () => {
  firstMerge();
  assert.equal((await fx.perform(merge(), mergeCtx())).status, 'needs_approval', 'merges_total 0 is a first merge, whatever the context says');
  db.prepare('UPDATE repos SET merges_total = 3 WHERE full_name = ?').run(R);
  const asking = make({ charter: () => ({ ...charter, repos: new Map([...charter.repos, [R, { merge: 'ask' }]]) }) });
  assert.equal((await asking.perform(merge(), mergeCtx())).status, 'needs_approval', 'the repo\'s mode in the Charter');
  db.prepare('UPDATE repos SET asking_after_revert = 1 WHERE full_name = ?').run(R);
  assert.equal((await fx.perform(merge(), mergeCtx())).status, 'needs_approval', 'asking after a revert');
  db.prepare('UPDATE repos SET asking_after_revert = 0 WHERE full_name = ?').run(R);
  db.prepare('UPDATE tasks SET head = ? WHERE id = ?').run(H2, tasks.pr);
  assert.equal((await fx.perform(merge(), mergeCtx())).status, 'refused', 'the task\'s head in the database is not the one to merge');
  db.prepare('UPDATE tasks SET head = ? WHERE id = ?').run(H, tasks.pr);
  assert.equal((await fx.perform(merge(), ctx(tasks.pr, { what: 'Merge', undo: 'Revert: PR #9' }))).status, 'refused', 'no evidence is never');
  db.prepare('DELETE FROM repos').run();
  assert.equal((await fx.perform(merge(), mergeCtx())).status, 'needs_approval', 'a repo with no row asks');
  assert.equal((await fx.perform({ kind: 'revert', repo: R, pr: 9 }, ctx())).status, 'needs_approval', 'a revert of no merge of ours asks');
  db.prepare("INSERT INTO merges (repo, task, pr, merge_commit, receipt, watch_ends_active_ms, reverted_by) VALUES (?, ?, 9, 'm', 1, 0, NULL)").run(R, tasks.pr);
  db.prepare("INSERT INTO merges (repo, task, pr, merge_commit, receipt, watch_ends_active_ms) VALUES (?, ?, 8, 'm', 1, 0)").run(R, tasks.pr);
  db.prepare('UPDATE merges SET reverted_by = 1 WHERE pr = 8').run();
  assert.equal((await fx.perform({ kind: 'revert', repo: R, pr: 8 }, ctx())).status, 'needs_approval', 'a merge reverted already asks');
  assert.equal(writes().length, 0);
});

test('the call is built from one plain copy: other keys are refused, a getter is read once, and a proxy is refused', async () => {
  const extra = await fx.perform({ ...comment(), labels: ['x'] } as unknown as Effect, ctx());
  assert.equal(extra.status, 'refused');
  let reads = 0;
  const shifty = { kind: 'comment', repo: R, get issue() { return reads++ === 0 ? 9 : 11; }, body: 'B.' } as unknown as Effect;
  assert.equal((await fx.perform(shifty, ctx())).status, 'done');
  assert.equal(reads, 1);
  const proxy = new Proxy(comment(), { get: (t, k) => (k === 'issue' ? (reads++ < 3 ? 9 : 11) : Reflect.get(t, k)) });
  assert.equal((await fx.perform(proxy, ctx())).status, 'refused');
  assert.deepEqual(writes().map((c) => c.path), ['/repos/alex/site/issues/9/comments']);
  assert.deepEqual(rows().filter((e) => e.status === 'failed').map((e) => body(e.seq).data['rule']),
    ['Rule: an action holds only its own fields, as plain data', 'Rule: an action holds only its own fields, as plain data']);
});

test('no merge after the Charter\'s no_merge_after time, from that minute on, except a clean revert of a revert task', async () => {
  clock.set('2026-12-11T17:30:00Z'); // Friday 12:30 in America/Toronto
  assert.deepEqual(await fx.perform(merge(), mergeCtx()), { status: 'held', reason: 'no_merge_after' });
  assert.deepEqual([writes().length, rows().length], [0, 0]);
  assert.equal((await fx.perform(comment(), ctx())).status, 'done', 'only merges wait');
  clock.set('2026-12-11T17:00:00Z'); // 12:00, the minute itself
  assert.deepEqual(await fx.perform(merge(), mergeCtx()), { status: 'held', reason: 'no_merge_after' });
  clock.set('2026-12-11T16:59:00Z'); // 11:59
  assert.equal((await fx.perform(merge(), mergeCtx())).status, 'done');
  clock.set('2026-12-12T15:00:00Z'); // Saturday is not in the rule
  fake.addPull(R, { number: 14, head: H2, branch: 'agent/task-6' });
  const ordinary = task(R, { pr: 14, head: H2, branch: 'agent/task-6' });
  const claims = ctx(ordinary, { what: 'Merge PR #14', undo: 'Revert: PR #14', merge: { ...passing, head: H2, cleanRevert: true } }); // an ordinary PR that says it is a clean revert
  db.prepare('UPDATE repos SET asking_after_revert = 1 WHERE full_name = ?').run(R);
  assert.equal((await fx.perform(merge({ pr: 14, sha: H2 }), claims)).status, 'needs_approval', 'it asks like any merge after a revert');
  clock.set('2026-12-18T20:00:00Z'); // the next Friday, 15:00
  assert.deepEqual(await fx.perform(merge({ pr: 14, sha: H2 }), claims), { status: 'held', reason: 'no_merge_after' });
  const E = 'e'.repeat(40);
  fake.addPull(R, { number: 16, head: E, branch: 'revert-nothing' });
  const noTarget = task(R, { pr: 16, head: E, type: 'revert' }); // a revert task that names no merge it reverts
  assert.deepEqual(await fx.perform(merge({ pr: 16, sha: E }), ctx(noTarget, { what: 'Merge PR #16', undo: 'Nothing to undo', merge: { ...passing, head: E, cleanRevert: true } })),
    { status: 'held', reason: 'no_merge_after' });
  const F = 'f'.repeat(40);
  fake.addPull(R, { number: 17, head: F, branch: 'agent/task-x' });
  const notRevert = task(R, { pr: 17, head: F, revertsMerge: 1 }); // a change task that names a merge is still no revert
  assert.deepEqual(await fx.perform(merge({ pr: 17, sha: F }), ctx(notRevert, { what: 'Merge PR #17', undo: 'Revert: PR #17', merge: { ...passing, head: F, cleanRevert: true } })),
    { status: 'held', reason: 'no_merge_after' });
  const D = 'd'.repeat(40);
  fake.addPull(R, { number: 15, head: D, branch: 'revert-9' });
  const revertTask = task(R, { pr: 15, head: D, type: 'revert', revertsMerge: 1 });
  assert.equal((await fx.perform(merge({ pr: 15, sha: D }), ctx(revertTask, { what: 'Merge the revert', undo: 'Nothing to undo', merge: { ...passing, head: D, cleanRevert: true } }))).status,
    'done', 'a revert task\'s clean revert merges at once, in the window and while the repo asks');
});

test('during a rate-limit window writes are held', async () => {
  fake.setRateLimit(100, 5_000, Math.floor(clock.now() / 1000) + 600);
  await gh.request('GET', '/repos/alex/site', { repo: R });
  assert.equal(gh.pollAllowed(), false);
  assert.deepEqual(await fx.perform(comment(), ctx()), { status: 'held', reason: 'rate_limited' });
  assert.deepEqual([writes().length, rows().length], [0, 0]);
  assert.deepEqual(await fx.publisher.publish(tasks.pr, 'agent/task-1'), { head: H }, 'a git push is not an API call');
});

test('a check run carries only a verdict name the queue posts, and a known conclusion', async () => {
  for (const name of ['dulystaff/code_checks', 'dulystaff/verifier_1', 'dulystaff/verifier_2', 'dulystaff/designer_review'])
    assert.equal((await fx.perform(checkRun({ name }), ctx())).status, 'done', name);
  for (const e of [checkRun({ name: 'ci' }), checkRun({ name: 'dulystaff/merge' }), checkRun({ conclusion: 'action_required' as 'success' })])
    assert.equal((await fx.perform(e, ctx())).status, 'refused', JSON.stringify(e));
  assert.equal(fake.state.repos[R]!.checkRuns.length, 4);
});

test('the ledger repo is compared without case: its code is never changed', async () => {
  const sneaky = task('Alex/Otto-Ledger', { branch: 'agent/task-6' });
  const r = await fx.perform({ kind: 'open_pr', repo: 'Alex/Otto-Ledger', branch: 'agent/task-6', base: 'main', title: 'T', body: 'B.' }, ctx(sneaky));
  assert.equal(r.status, 'refused'); assert.equal((r as { rule: string }).rule, 'Rule: never change the ledger repo');
  assert.equal(fake.calls.length, 0);
});

test('the publisher\'s push goes through the policy as a push_branch effect', async () => {
  assert.deepEqual(await fx.publisher.publish(tasks.pr, 'agent/task-1'), { head: H });
  assert.deepEqual(publisher.calls, [[tasks.pr, 'agent/task-1']]);
  const [intended, done] = rows();
  assert.deepEqual(body(intended!.seq).data['effect'], { kind: 'push_branch', repo: R, ref: 'refs/heads/agent/task-1', force: false });
  assert.deepEqual([done!.status, done!.settles], ['done', intended!.seq]);
  publisher.head = H2;
  assert.deepEqual(await fx.publisher.publish(tasks.pr, 'agent/task-1'), { head: H2 }, 'the same branch again, with new commits, is pushed again');
  await assert.rejects(fx.publisher.publish(tasks.pr, 'main'), /refused/);
  await assert.rejects(fx.publisher.publish(tasks.pr, 'agent/task-4'), /refused/, 'another task\'s branch');
  guard.paused = true;
  assert.equal(await fx.publisher.publish(tasks.pr, 'agent/task-1'), null, 'held: the queue tries again later, and the task does not fail');
  assert.equal(publisher.calls.length, 2);
});

test('a push the Charter asks for is bound to the commit it pushes: an approval for one commit never pushes another', async () => {
  const X = 'e'.repeat(40), Y = 'f'.repeat(40);
  fx = make({ charter: () => ({ ...charter, rules: { ...charter.rules, autonomy: { ...charter.rules.autonomy, commit_in_own_worktree: 'ask' } } }) });
  const push: Effect = { kind: 'push_branch', repo: R, ref: 'refs/heads/agent/task-1', force: false };
  const x = await performApproved(fx, decisions, push, ctx(tasks.pr, { head: X }));
  assert.equal(x.status, 'needs_approval');
  const cardX = (x as { decision: number }).decision;
  assert.equal(decisions.get(cardX)!.head, X, 'the card shows the commit it pushes');
  approveFaceId(decisions, cardX);
  const y = await performApproved(fx, decisions, push, ctx(tasks.pr, { head: Y })); // a newer commit, from the same task head
  assert.equal(y.status, 'needs_approval');
  assert.notEqual((y as { decision: number }).decision, cardX, 'a card of its own');
  assert.deepEqual(publisher.calls, [], 'the approval of X pushed nothing else');
  assert.equal((await performApproved(fx, decisions, push, ctx(tasks.pr, { head: X }))).status, 'done');
  assert.equal(publisher.calls.length, 1);
});

// The scan of the commits a push carries (the owner's decision of 2026-12-16): the runner link scans them and passes what it found.
test('a push whose commits hold a finding waits on a Face ID card that shows each finding, and once you release it, it pushes that commit with the findings on the record', async () => {
  const X = 'e'.repeat(40);
  const push: Effect = { kind: 'push_branch', repo: R, ref: 'refs/heads/agent/task-1', force: false };
  const findings = [`Commit ${X.slice(0, 7)}: its message holds a token or a key`, `Commit ${X.slice(0, 7)}: src/config.ts, line 3, holds a token or a key`];
  const held = await performApproved(fx, decisions, push, ctx(tasks.pr, { head: X, findings }));
  assert.equal(held.status, 'needs_approval');
  assert.deepEqual(publisher.calls, [], 'nothing is pushed');
  const card = decisions.openCards().find((c) => c.id === (held as { decision: number }).decision)!;
  assert.deepEqual([card.kind, card.proof, card.head, card.risk], ['unknown_action', 'face_id', X, findings]);
  assert.equal(card.why, 'Rule: a commit bound for GitHub that holds a token or a key asks first');
  approveFaceId(decisions, card.id);
  publisher.head = X;
  assert.equal((await performApproved(fx, decisions, push, ctx(tasks.pr, { head: X, findings }))).status, 'done');
  assert.deepEqual(publisher.calls, [[tasks.pr, 'agent/task-1']]);
  const intended = body(rows().find((r) => r.status === 'intended')!.seq);
  assert.deepEqual([intended.head, intended.whoDecided, intended.evidence], [X, 'Alex, with Face ID', findings], 'the record says what you released');
});

test('a push whose commits hold no finding goes out with no card', async () => {
  const r = await fx.perform({ kind: 'push_branch', repo: R, ref: 'refs/heads/agent/task-1', force: false }, ctx(tasks.pr, { head: H, findings: [] }));
  assert.equal(r.status, 'done');
  assert.deepEqual([publisher.calls.length, decisions.openCards()], [1, []]);
});

test('a push GitHub refuses because its branch moved fails at once: nothing changed there, so nothing waits to settle', async () => {
  fx = make({ publisher: { async publish() { throw new PushRefused('agent/task-1'); } } });
  const r = await fx.perform({ kind: 'push_branch', repo: R, ref: 'refs/heads/agent/task-1', force: false }, ctx(tasks.pr, { head: H2 }));
  assert.equal(r.status, 'failed');
  assert.deepEqual(ledger.unsettled(), []);
  assert.equal(fake.calls.length, 0, 'GitHub was not read back');
});

test('a push that crashed is settled from the branch on GitHub', async () => {
  const hang = { calls: [] as [number, string][], head: H, publish: () => new Promise<{ head: string }>(() => {}) };
  void make({ publisher: hang }).publisher.publish(tasks.pr, 'agent/task-1'); const at = lastIntended();
  void make({ publisher: hang }).publisher.publish(tasks.update, 'agent/task-4'); const elsewhere = lastIntended();
  fake.state.repos[R]!.branches['agent/task-4'] = { sha: 'f'.repeat(40) };
  assert.deepEqual(await fx.settleUnfinished(), { settled: 1, pending: 1, waiting: 1 });
  slackPasses();
  assert.deepEqual(await fx.settleUnfinished(), { settled: 1, pending: 0, waiting: 0 });
  assert.equal(statusOf(at), 'done', 'agent/task-1 is at H on GitHub, the head the task had');
  assert.equal(statusOf(elsewhere), 'failed', 'agent/task-4 is somewhere else');
});

// ---- ruling 7: outgoing text

test('every line is neutralized, fenced or not: mentions, the character references that spell @, and closing keywords; addresses stay', () => {
  const Z = '\u200b';
  const cases: [string, string][] = [
    ['Thanks @alex and @larch-org/team', `Thanks @${Z}alex and @${Z}larch-org/team`],
    ['this fixes #12 and Closes alex/site#3.', `this f${Z}ixes #12 and C${Z}loses alex/site#3.`],
    ['Resolved: https://github.com/alex/site/issues/4', `R${Z}esolved: https://github.com/alex/site/issues/4`],
    [quote('@bob fixes #5'), quote(`@${Z}bob f${Z}ixes #5`)],
    ['```\n- @bob\n```\n@carol', `\`\`\`\n- @${Z}bob\n\`\`\`\n@${Z}carol`], // a list item does not end a fence; neither matters now
    ['<pre>\n@bob closes #1\n</pre>', `<pre>\n@${Z}bob c${Z}loses #1\n</pre>`],
    ['&#64;bob &#064;bob &#x40;bob &#X40;bob &commat;bob &#64bob', `@${Z}bob @${Z}bob @${Z}bob @${Z}bob @${Z}bob @${Z}bob`],
    ['&#640; stays a letter', '&#640; stays a letter'],
    ['_@bob_ and @&#98;ob', `_@${Z}bob_ and @${Z}bob`], // markup before the @, and a reference after it that spells a letter
    ['&#38@bob and &amp@bob', `&#38@${Z}bob and &amp@${Z}bob`], // a reference with no ; right before the @
    ['&#70;ixes #1, &#x46ixes #2 and F<!---->ixes #3', `F${Z}ixes #1, F${Z}ixes #2 and F${Z}ixes #3`], // a letter spelled as a reference, a comment inside
    ['<b>Fixes</b> #1, _Fixes_ #1 and **closed** #2', `<b>F${Z}ixes</b> #1, _F${Z}ixes_ #1 and **c${Z}losed** #2`],
    ['The fixture is fine; the fix is in.', `The fixture is fine; the f${Z}ix is in.`],
    [`Write to ${email('alex')}.`, `Write to ${email('alex')}.`],
  ];
  for (const [text, out] of cases) assert.equal(neutralize(text), out, text);
});

test('neutralize takes bounded time on long runs of letters and digits', () => {
  for (const text of ['fix'.repeat(21_000), `${'a'.repeat(64_000)}@x`, 'fix@'.repeat(16_000)]) {
    const start = performance.now(); neutralize(text); const ms = performance.now() - start;
    assert.ok(ms < 50, `${text.slice(0, 8)}... (${text.length} characters) took ${ms.toFixed(0)} ms`);
  }
});

test('a body goes to GitHub with every mention and closing keyword neutralized, its quoted part too', async () => {
  await fx.perform(comment(9, `@bob this fixes #7\n${quote('@carol fixes #7')}`), ctx());
  const posted = fake.state.repos[R]!.comments[0]!.body;
  assert.ok(posted.startsWith(`@\u200bbob this f\u200bixes #7\n${quote('@\u200bcarol f\u200bixes #7')}`), posted);
});

// Canaries from parts, so no token or home folder sits in the source.
const TOKEN = ['gh', 'p_', 'a'.repeat(36)].join('');
const MAC_HOME = ['', 'Users', 'alex', 'work', 'site', 'out.log'].join('/'), LINUX_HOME = ['', 'home', 'alex', 'site'].join('/');
const SCAN_RULE = /Rule: text bound for GitHub that holds (?:a token, a key or an email address|a local path)(?:, or (?:a token, a key or an email address|a local path))? asks first/;

test('a body, a title or a summary that holds a token, a key, an email address or a local path is held: no call, no receipt, one Face ID card', async () => {
  const held: [Effect, number][] = [
    [comment(9, `The plan. Pushed with ${TOKEN}.`), tasks.pr], [comment(9, `The log is at ${MAC_HOME}.`), tasks.pr], [comment(9, `Ask ${email('alex')}.`), tasks.pr],
    [{ kind: 'open_issue', repo: R, title: `Fix ${LINUX_HOME}`, body: 'The footer.' }, tasks.issue],
    [{ kind: 'open_pr', repo: R, branch: 'agent/task-3', base: 'main', title: 'Fix the footer', body: `Built in ${LINUX_HOME}/dist with ${TOKEN}` }, tasks.prOf],
    [{ kind: 'update_pr', repo: R, pr: 9, body: `export API_KEY=${'k'.repeat(12)}` }, tasks.pr], [checkRun({ summary: `Ran in ${MAC_HOME}` }), tasks.pr],
  ];
  for (const [e, taskId] of held) {
    const r = await fx.perform(e, ctx(taskId, { what: `Post ${e.kind}` }));
    assert.equal(r.status, 'needs_approval', JSON.stringify(e));
    assert.match((r as { rule: string }).rule, SCAN_RULE, JSON.stringify(e));
  }
  assert.deepEqual([writes().length, rows().length], [0, 0], 'nothing went out, and no receipt was written');
  const cards = decisions.openCards();
  assert.deepEqual(cards.map((c) => [c.kind, c.proof, c.title]), held.map(([e]) => ['unknown_action', 'face_id', `Post ${e.kind}`]));
  for (const c of cards) { assert.match(c.why, SCAN_RULE); assert.ok(!c.why.includes(TOKEN) && !c.why.includes('alex'), 'the card names what kind of text, never the text'); }
  await fx.perform(held[0]![0], ctx(tasks.pr, { what: 'Post comment' })); // asked again: the same card
  assert.equal(decisions.openCards().length, held.length);
});

test('a held write goes out once you approve it with Face ID, and its receipt names you', async () => {
  const e = comment(9, `The log is at ${MAC_HOME}.`);
  const r = await fx.perform(e, ctx());
  assert.equal(r.status, 'needs_approval');
  const approval = approveFaceId(decisions, (r as { decision: number }).decision);
  const done = await fx.perform(e, ctx(tasks.pr, { approvalId: approval }));
  assert.equal(done.status, 'done');
  assert.ok(fake.state.repos[R]!.comments.at(-1)!.body.includes(MAC_HOME));
  assert.deepEqual([body(receiptOf(done)).decidedBy, body(receiptOf(done)).whoDecided], ['owner', 'Alex, with Face ID']);
});

test('ordinary text is not held, nor an issue in your private ledger repo', async () => {
  for (const text of ['Changed the footer link. Run npm test.', `See ${['src', 'Users', 'list.ts'].join('/')} and docs/home/page.md.`, 'The users page at /users/alex shows it.'])
    assert.equal((await fx.perform(comment(9, text), ctx())).status, 'done', text);
  assert.equal((await fx.perform({ kind: 'open_issue', repo: LEDGER, title: 'A card waits', body: `See ${MAC_HOME}` }, ctx(null))).status, 'done');
  assert.deepEqual(decisions.openCards(), []);
});

test('a caller may ask for the number of the intended receipt: it comes once, inside the transaction that writes the receipt, and for no effect that is held, refused or needs approval', async () => {
  const seen: { seq: number; inTx: boolean; status: string | undefined }[] = [];
  const hook = (seq: number) => { seen.push({ seq, inTx: db.isTransaction, status: ledger.get(seq)?.status }); };
  const r = await fx.perform(comment(), ctx(), hook);
  assert.equal(r.status, 'done');
  assert.equal(seen.length, 1);
  assert.deepEqual([seen[0]!.inTx, seen[0]!.status], [true, 'intended']);
  assert.equal(receiptOf(r), seen[0]!.seq, 'the result names the receipt the caller was told of');
  assert.equal(statusOf(seen[0]!.seq), 'done', 'and a later receipt settles it');

  seen.length = 0;
  guard.paused = true;
  assert.equal((await fx.perform(comment(9, 'Another comment.'), ctx(), hook)).status, 'held');
  guard.paused = false;
  assert.equal((await fx.perform({ kind: 'push_branch', repo: R, ref: 'refs/heads/agent/task-1', force: true }, ctx(), hook)).status, 'refused');
  firstMerge();
  assert.equal((await fx.perform(merge(), mergeCtx(), hook)).status, 'needs_approval');
  assert.deepEqual(seen, [], 'no intended receipt, no call');

  // A hook that throws takes the receipt with it: nothing was written, and nothing was sent.
  const before = [rows().length, writes().length];
  await assert.rejects(fx.perform(comment(9, 'A third comment.'), ctx(), () => { throw new Error('no'); }), /no/);
  assert.deepEqual([rows().length, writes().length], before);
});

test('a write that GitHub refused is a failed result that names the HTTP status; a failure that is not an answer from GitHub names none', async () => {
  fake.failNext('POST', '/repos/alex/site/issues/9/comments', 422, { message: 'Validation Failed' });
  const refused = await fx.perform(comment(9, 'A comment GitHub refuses.'), ctx());
  assert.equal(refused.status, 'failed');
  assert.equal((refused as { httpStatus?: number }).httpStatus, 422);
  fake.failNext('POST', '/repos/alex/site/issues/9/comments', 404);
  const gone = await fx.perform(comment(9, 'A comment on a thing that is gone.'), ctx());
  assert.equal((gone as { httpStatus?: number }).httpStatus, 404);

  const noApp = await fx.perform(checkRun({ repo: NO_APP }), ctx(tasks.noApp)); // the App is not installed: no call was made
  assert.deepEqual([noApp.status, 'httpStatus' in noApp], ['failed', false]);
});
