import { afterEach, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createAlerts, type Alerts } from '../src/alerts.ts';
import { createBus } from '../src/bus.ts';
import { parseCharter, type Charter } from '../src/charter.ts';
import { loadConfig, type Config } from '../src/config.ts';
import { ALERT_COMMENT_MIN_MS, ALERT_RETRY_MS, ALERT_STUCK_NOTICE_MS, ALERT_TITLE_MAX, SETTLE_SINCE_SLACK_MS } from '../src/constants.ts';
import type { Db } from '../src/db.ts';
import { createDecisions, type Decisions, type Shows } from '../src/decisions.ts';
import { createEffects, type EffectsModule } from '../src/effects.ts';
import { createGitHub, type GitHub } from '../src/github.ts';
import { createLedger, type Ledger, type ReceiptBody } from '../src/ledger.ts';
import { createLog } from '../src/log.ts';
import { createNotices, type Notices } from '../src/notices.ts';
import type { GuardAction } from '../src/ports.ts';
import { fakeClock, type FakeClock } from './helpers/clock.ts';
import { configFixture } from './helpers/config.ts';
import { approveFaceId, insertTask, tempDb } from './helpers/db.ts';
import { email } from './helpers/example.ts';
import { startFakeGitHub, type FakeCall, type FakeGitHub } from './helpers/fake-github.ts';

const SITE = 'alex/site', LEDGER = 'alex/otto-ledger', ORIGIN = 'https://otto.example.com', ZWSP = '​';
const EXAMPLE = join(import.meta.dirname, '../../../examples/charter');
const charter: Charter = parseCharter(new Map(readdirSync(EXAMPLE, { recursive: true, encoding: 'utf8' }).filter((p) => statSync(join(EXAMPLE, p)).isFile())
  .map((p) => [p, readFileSync(join(EXAMPLE, p), 'utf8')])), 'c'.repeat(40));

let fake: FakeGitHub, clock: FakeClock, db: Db, ledger: Ledger, decisions: Decisions, notices: Notices, gh: GitHub, config: Config, fx: EffectsModule, alerts: Alerts;
let guard: { paused: boolean; locked: boolean; allows(a: GuardAction): boolean };
let task: number;

// The kill paths table of control.ts: paused, only reads go on; locked down, only the ledger repo's deploy key.
const makeGuard = () => ({
  paused: false, locked: false,
  allows(a: GuardAction) { return this.locked ? a === 'ledger_repo' : this.paused ? a !== 'github_write' && a !== 'start_step' : true; },
});
const make = () => createAlerts({ db, effects: fx, decisions, notices, config, clock });

beforeEach(async () => {
  clock = fakeClock(); guard = makeGuard();
  fake = await startFakeGitHub({ clock });
  fake.addRepo(SITE, { installation: 7 }); fake.addRepo(LEDGER);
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
  notices = createNotices(db, () => {}, clock);
  fx = createEffects({ db, gh, ledger, decisions, guard, notices, clock, config, charter: () => charter, publisher: { async publish() { throw new Error('no push here'); } } });
  alerts = make();
  task = insertTask(db, { repo: SITE, issue: 7, state: 'working' });
});
afterEach(async () => { await fake.close(); });

// ---- what the tests open and read

const shows = (title: string): Shows => ({ title, why: 'It needs you.', options: [], evidence: [], risk: [], cost: null, undo: null, links: [],
  githubReviewNeeded: false, repo: SITE, pr: 9, passkeyChange: null });
let n = 0; // each card has its own action, so none is the same card as another
const card = (taskId: number | null, title = `Merge PR #${9 + n} into main`): number =>
  decisions.open({ kind: 'merge_approval', taskId, head: null, action: { merge: ++n }, shows: shows(title) });
const link = (id: number) => `${ORIGIN}/decisions/${id}`;
const writes = (): FakeCall[] => fake.calls.filter((c) => c.method !== 'GET' && !c.path.startsWith('/app/'));
const bodyOf = (c: FakeCall) => c.body as { title?: string; body?: string; state?: string };
const issuePosts = () => writes().filter((c) => c.method === 'POST' && /^\/repos\/[^/]+\/[^/]+\/issues$/.test(c.path))
  .map((c) => ({ repo: c.path.split('/').slice(2, 4).join('/'), title: String(bodyOf(c).title), body: String(bodyOf(c).body) }));
const commentPosts = () => writes().filter((c) => c.method === 'POST' && /\/issues\/\d+\/comments$/.test(c.path))
  .map((c) => ({ issue: Number(/issues\/(\d+)\//.exec(c.path)![1]), body: String(bodyOf(c).body) }));
const closes = () => writes().filter((c) => c.method === 'PATCH' && bodyOf(c).state === 'closed').map((c) => Number(/issues\/(\d+)$/.exec(c.path)![1]));
const alertRow = (key: string) => db.prepare('SELECT * FROM alerts WHERE key = ?').get(key) as { issue: number; open: number; announced: number; commented_at: string | null } | undefined;
const issueState = (n: number) => fake.state.repos[LEDGER]!.issues[n]!.state;
const created = () => Object.keys(fake.state.repos[LEDGER]!.issues).length; // issues that exist; issuePosts counts every try, failed ones too
const failingNotices = () => notices.open().filter((x) => x.kind === 'alerts_failing');

// ---- the brief's tests

test('a new card opens one issue in the ledger repo, with its title and a link to the card', async () => {
  const id = card(task, 'Merge PR #9 into main');
  await alerts.reconcile(); await alerts.reconcile();
  const posts = issuePosts();
  assert.equal(posts.length, 1);
  assert.equal(posts[0]!.repo, LEDGER);
  assert.equal(posts[0]!.title, 'Otto needs you: Merge PR #9 into main');
  assert.match(posts[0]!.body, new RegExp(`${link(id).replaceAll('.', '\\.')}(?!\\d)`));
  const row = alertRow(`task:${task}`)!;
  assert.deepEqual([row.open, row.announced, row.commented_at], [1, id, null]);
  assert.equal(fake.state.repos[LEDGER]!.issues[row.issue]!.title, 'Otto needs you: Merge PR #9 into main');
});

test('a card with no task has an alert of its own, and so does each such card', async () => {
  const a = card(null), b = card(null);
  await alerts.reconcile(); await alerts.reconcile();
  assert.equal(issuePosts().length, 2);
  assert.ok(alertRow(`decision:${a}`) && alertRow(`decision:${b}`));
  assert.match(issuePosts()[0]!.body, new RegExp(link(a).replaceAll('.', '\\.')));
  decisions.close(a);
  await alerts.reconcile();
  assert.deepEqual(closes(), [alertRow(`decision:${a}`)!.issue]);
  assert.equal(alertRow(`decision:${a}`)!.open, 0);
  assert.equal(alertRow(`decision:${b}`)!.open, 1);
});

test('a second card for the same task comments on the open issue, and later ones wait for the rate limit', async () => {
  const a = card(task);
  await alerts.reconcile();
  const issue = alertRow(`task:${task}`)!.issue;
  const b = card(task, 'Merge PR #10 into main');
  await alerts.reconcile();
  assert.equal(issuePosts().length, 1, 'no second issue');
  assert.equal(commentPosts().length, 1);
  assert.equal(commentPosts()[0]!.issue, issue);
  assert.match(commentPosts()[0]!.body, new RegExp(`${link(b).replaceAll('.', '\\.')}(?!\\d)`));
  assert.doesNotMatch(commentPosts()[0]!.body, new RegExp(`${link(a).replaceAll('.', '\\.')}(?!\\d)`), 'the first card is not named again');
  assert.equal(alertRow(`task:${task}`)!.announced, b);

  const c = card(task, 'Merge PR #11 into main');
  await alerts.reconcile();
  assert.equal(commentPosts().length, 1, 'inside the rate limit it waits');
  clock.advance(ALERT_COMMENT_MIN_MS - 1); await alerts.reconcile();
  assert.equal(commentPosts().length, 1, 'one millisecond short of the limit it still waits');
  clock.advance(1); await alerts.reconcile(); await alerts.reconcile();
  assert.equal(commentPosts().length, 2);
  assert.match(commentPosts()[1]!.body, new RegExp(`${link(c).replaceAll('.', '\\.')}(?!\\d)`));
  assert.equal(issuePosts().length, 1);
});

test('the issue closes when the task\'s last card closes, and not before', async () => {
  const a = card(task), b = card(task, 'Merge PR #10 into main');
  await alerts.reconcile();
  const issue = alertRow(`task:${task}`)!.issue;
  decisions.close(a);
  await alerts.reconcile();
  assert.deepEqual(closes(), [], 'one card is still open');
  assert.equal(issueState(issue), 'open');
  decisions.close(b);
  await alerts.reconcile(); await alerts.reconcile();
  assert.deepEqual(closes(), [issue]);
  assert.equal(issueState(issue), 'closed');
  assert.equal(alertRow(`task:${task}`)!.open, 0);
});

test('a notice opens an issue, and dismissing it closes the issue', async () => {
  const text = 'Claude is signed out, so no session starts.';
  const id = notices.raise('claude_signed_out', 'claude', text, 'https://claude.example.net/elsewhere')!;
  await alerts.reconcile(); await alerts.reconcile();
  const posts = issuePosts();
  assert.equal(posts.length, 1);
  assert.equal(posts[0]!.title, text);
  assert.match(posts[0]!.body, /https:\/\/otto\.example\.com\/(?![\w])/);
  assert.doesNotMatch(posts[0]!.body, /claude\.example\.net/, 'a link from the notice is never passed on');
  const issue = alertRow(`notice:${id}`)!.issue;
  notices.dismiss(id);
  await alerts.reconcile(); await alerts.reconcile();
  assert.deepEqual(closes(), [issue]);
  assert.equal(issueState(issue), 'closed');
});

test('nothing goes to a code repo', async () => {
  const a = card(task), b = card(task, 'Merge PR #10 into main');
  card(null);
  const id = notices.raise('claude_signed_out', 'claude', 'Claude is signed out.')!;
  await alerts.reconcile();
  clock.advance(ALERT_COMMENT_MIN_MS);
  card(task, 'Merge PR #12 into main');
  await alerts.reconcile();
  decisions.close(a); decisions.close(b); notices.dismiss(id);
  await alerts.reconcile();
  assert.ok(writes().length >= 5, `an issue each for the task, the loose card and the notice, one comment, closes: ${writes().length}`);
  for (const c of writes()) assert.ok(c.path.startsWith(`/repos/${LEDGER}/`), `${c.method} ${c.path}`);
  assert.deepEqual(Object.keys(fake.state.repos[SITE]!.issues), []);
  assert.deepEqual(fake.state.repos[SITE]!.comments, []);
  const effects = ledger.rowsAfter(0).filter((r) => r.kind === 'effect').map((r) => (JSON.parse(r.body) as ReceiptBody).repo);
  assert.ok(effects.length >= 10 && effects.every((r) => r === LEDGER), String(effects));
});

test('while paused or locked down nothing is sent; after resume it catches up once', async () => {
  guard.paused = true;
  const a = card(task);
  const id = notices.raise('claude_signed_out', 'claude', 'Claude is signed out.')!;
  const before = ledger.rowsAfter(0).length;
  await alerts.reconcile();
  guard.locked = true; // Lock down: the deploy key only, and an issue needs Otto's token
  clock.advance(2 * ALERT_STUCK_NOTICE_MS);
  await alerts.reconcile();
  assert.equal(failingNotices().length, 0, 'a pause or a lock down is not a failure, however long it lasts');
  assert.deepEqual([fake.calls.length, ledger.rowsAfter(0).length], [0, before], 'no call to GitHub, no receipt');
  assert.deepEqual([alertRow(`task:${task}`), alertRow(`notice:${id}`)], [undefined, undefined]);
  guard.locked = false; guard.paused = false;
  await alerts.reconcile(); await alerts.reconcile();
  assert.equal(issuePosts().length, 2, 'one for the card, one for the notice');
  assert.match(issuePosts().map((p) => p.body).join('\n'), new RegExp(link(a).replaceAll('.', '\\.')));
  assert.equal(failingNotices().length, 0, 'a pause is not a failure');
});

test('the time spent paused does not count toward an alert that is stuck', async () => {
  card(task);
  fake.state.repos[LEDGER]!.accessible = false;
  for (let t = 0; t < ALERT_STUCK_NOTICE_MS / 2; t += ALERT_RETRY_MS) { await alerts.reconcile(); clock.advance(ALERT_RETRY_MS); }
  guard.paused = true;
  clock.advance(60 * 60_000);
  await alerts.reconcile();
  guard.paused = false;
  await alerts.reconcile();
  assert.equal(failingNotices().length, 0, 'it has failed for five minutes, not for an hour');
  for (let t = 0; t < ALERT_STUCK_NOTICE_MS; t += ALERT_RETRY_MS) { clock.advance(ALERT_RETRY_MS); await alerts.reconcile(); }
  assert.equal(failingNotices().length, 1, 'ten minutes after the resume it does');
});

test('a cause that ends while paused is never sent, and a close waits for the resume', async () => {
  const gone = card(task);
  guard.paused = true;
  await alerts.reconcile();
  decisions.close(gone);
  guard.paused = false;
  await alerts.reconcile();
  assert.equal(writes().length, 0, 'the card closed before anything was sent');

  const kept = card(task, 'Merge PR #10 into main');
  await alerts.reconcile();
  assert.equal(issuePosts().length, 1);
  guard.paused = true;
  decisions.close(kept);
  await alerts.reconcile();
  assert.deepEqual(closes(), [], 'held');
  assert.equal(alertRow(`task:${task}`)!.open, 1, 'the row stays for the next call');
  guard.paused = false;
  await alerts.reconcile();
  assert.deepEqual(closes(), [alertRow(`task:${task}`)!.issue]);
});

// ---- the rulings

test('one reconcile at a time: calls that overlap send one issue, and one comment', async () => {
  card(task);
  // Each write takes a millisecond more on the clock, so two comments for one card would not be word for word the same.
  alerts = createAlerts({ db, effects: { perform: (e, c) => { clock.advance(1); return fx.perform(e, c); } }, decisions, notices, config, clock });
  await Promise.all([alerts.reconcile(), alerts.reconcile(), alerts.reconcile()]);
  assert.equal(issuePosts().length, 1);
  card(task, 'Merge PR #10 into main');
  await Promise.all([alerts.reconcile(), alerts.reconcile(), alerts.reconcile()]);
  assert.equal(commentPosts().length, 1);
  assert.equal(issuePosts().length, 1);
});

test('a new instance over the same database sends nothing again, and does not comment on cards it has named', async () => {
  card(task);
  await alerts.reconcile();
  const b = card(task, 'Merge PR #10 into main');
  await alerts.reconcile();
  const calls = fake.calls.length;
  alerts = make();
  await alerts.reconcile();
  assert.equal(fake.calls.length, calls, 'a restart repeats nothing');
  clock.advance(ALERT_COMMENT_MIN_MS);
  card(task, 'Merge PR #11 into main');
  await alerts.reconcile();
  assert.equal(commentPosts().length, 2);
  assert.doesNotMatch(commentPosts()[1]!.body, new RegExp(`${link(b).replaceAll('.', '\\.')}(?!\\d)`));
});

test('a card that comes back after its issue closed gets a new issue, not the old one', async () => {
  const id = card(task);
  await alerts.reconcile();
  const first = alertRow(`task:${task}`)!.issue;
  approveFaceId(decisions, id); // approved: it leaves Waiting on you, and the issue closes
  await alerts.reconcile();
  assert.equal(issueState(first), 'closed');
  decisions.refresh(id, { head: 'a'.repeat(40) }); // a new push: the same card needs a new approval
  await alerts.reconcile();
  const second = alertRow(`task:${task}`)!;
  assert.equal(issuePosts().length, 2, 'the same words went out twice');
  assert.notEqual(second.issue, first);
  assert.equal(second.open, 1);
  assert.equal(issueState(second.issue), 'open');
});

test('outside text is cut, kept to one line in the title, quoted in the body, redacted and neutralized', async () => {
  const secret = `ghp_${'a1B2c3D4e5'.repeat(4)}`;
  const long = `@bob this fixes #7 and mails ${email('alex')} with ${secret}\nline two\n\`\`\`\n${'x'.repeat(5_000)}`;
  const id = card(task, long);
  notices.raise('terms_changed', 'https://terms.example.net/', `The terms changed.\nAnthropic adds: @carol closes #3 ${secret}`, 'https://terms.example.net/');
  await alerts.reconcile();
  const posts = issuePosts();
  assert.equal(posts.length, 2);
  for (const p of posts) {
    const title = p.title.replaceAll(ZWSP, ''); // effects adds a zero-width space after a mention and inside a keyword
    assert.ok(!title.includes('\n') && [...title].length <= ALERT_TITLE_MAX + 'Otto needs you: '.length, p.title);
    assert.ok(![p.title, p.body].some((s) => s.includes(secret) || s.includes(email('alex')) || /terms\.example\.net/.test(s)), 'no token, no address, no outside link');
    assert.ok(p.body.length < 6_000, `a body is cut: ${p.body.length}`);
  }
  assert.ok(posts[0]!.title.startsWith(`Otto needs you: @${ZWSP}bob this f${ZWSP}ixes #7`), posts[0]!.title);
  assert.match(posts[0]!.body, /(`{3,})text\n@​bob this f​ixes #7[^]*line two[^]*\n\1\n/, 'the text is in a fence');
  assert.match(posts[0]!.body, new RegExp(link(id).replaceAll('.', '\\.')));
  assert.match(posts[1]!.body, /(`{3,})text\nThe terms changed\.\nAnthropic adds: @​carol c​loses #3 \[redacted\]\n\1/);
});

// ---- failures

test('a failed alert is retried on a later tick, with a wait that doubles, and the others go out meanwhile', async () => {
  const a = card(task);
  const id = notices.raise('claude_signed_out', 'claude', 'Claude is signed out.')!;
  fake.failNext('POST', `/repos/${LEDGER}/issues`, 422, { message: 'Validation Failed' }); // the card's issue is tried first
  await alerts.reconcile();
  assert.equal(alertRow(`task:${task}`), undefined, 'no issue yet');
  assert.ok(alertRow(`notice:${id}`), 'the notice went out in the same pass');
  assert.equal(created(), 1);
  const failed = ledger.rowsAfter(0).filter((r) => r.kind === 'effect' && r.status === 'failed').length;
  assert.equal(failed, 1);

  await alerts.reconcile(); // right away: it waits, and writes no second failure
  assert.equal(fake.calls.filter((c) => c.method === 'POST').length, 2);
  clock.advance(ALERT_RETRY_MS - 1); await alerts.reconcile();
  assert.equal(fake.calls.filter((c) => c.method === 'POST').length, 2, 'still inside the wait');
  clock.advance(1); await alerts.reconcile();
  assert.ok(alertRow(`task:${task}`), 'sent at the next try');
  assert.match(issuePosts().map((p) => p.body).join('\n'), new RegExp(`${link(a).replaceAll('.', '\\.')}`));
  assert.equal(failingNotices().length, 0);

  // the wait doubles: one failure waits ALERT_RETRY_MS, a second 2x
  const b = card(null);
  fake.state.repos[LEDGER]!.accessible = false;
  await alerts.reconcile(); // fails once: waits ALERT_RETRY_MS
  const posts = () => fake.calls.filter((c) => c.method === 'POST').length;
  const p0 = posts();
  clock.advance(ALERT_RETRY_MS); await alerts.reconcile(); // fails twice: waits twice as long
  assert.equal(posts(), p0 + 1);
  clock.advance(ALERT_RETRY_MS); await alerts.reconcile();
  assert.equal(posts(), p0 + 1, 'the second wait is longer');
  fake.state.repos[LEDGER]!.accessible = true;
  clock.advance(ALERT_RETRY_MS); await alerts.reconcile();
  assert.ok(alertRow(`decision:${b}`));
});

test('an alert that does not go out for ALERT_STUCK_NOTICE_MS raises a notice on the site, which is not itself alerted, and clears when it goes out', async () => {
  card(task);
  fake.state.repos[LEDGER]!.accessible = false; // every call to the ledger repo fails
  const step = ALERT_RETRY_MS;
  for (let t = 0; t < ALERT_STUCK_NOTICE_MS; t += step) {
    await alerts.reconcile();
    assert.equal(failingNotices().length, 0, `no notice yet at ${t} ms`);
    clock.advance(step);
  }
  await alerts.reconcile();
  const [notice] = failingNotices();
  assert.ok(notice, 'a notice at the limit');
  assert.match(notice!.text, /ledger repo/);
  assert.doesNotMatch(notice!.text, /Merge PR/, 'no card text in it');
  for (let i = 0; i < 4; i++) { clock.advance(ALERT_RETRY_MS * 4); await alerts.reconcile(); }
  assert.equal(failingNotices().length, 1, 'one notice, however long it fails');
  assert.equal(alertRow(`notice:${notice!.id}`), undefined, 'the notice about alerts is not an alert');
  assert.equal(created(), 0);

  fake.state.repos[LEDGER]!.accessible = true;
  clock.advance(60 * 60_000); await alerts.reconcile();
  assert.equal(created(), 1, 'it goes out once the repo answers');
  assert.equal(failingNotices().length, 0, 'and the notice clears');
  await alerts.reconcile();
  assert.equal(created(), 1);
});

test('a write with no clear answer is not sent again while GitHub may have it, is a stuck alert, and goes out once it settles failed', async () => {
  card(task);
  fake.failNext('POST', `/repos/${LEDGER}/issues`, 500);
  await alerts.reconcile();
  assert.equal(issuePosts().length, 1);
  clock.advance(ALERT_RETRY_MS); await alerts.reconcile(); await alerts.reconcile();
  assert.equal(issuePosts().length, 1, 'held: the first post may have gone through');
  assert.equal(alertRow(`task:${task}`), undefined);
  clock.advance(ALERT_STUCK_NOTICE_MS); await alerts.reconcile();
  assert.equal(failingNotices().length, 1);
  clock.advance(SETTLE_SINCE_SLACK_MS); // GitHub still shows nothing: it did not happen
  assert.equal((await fx.settleUnfinished()).settled, 1);
  await alerts.reconcile();
  assert.equal(issuePosts().length, 2, 'the second try');
  assert.equal(created(), 1);
  assert.ok(alertRow(`task:${task}`));
  assert.equal(failingNotices().length, 0);
});

test('a reconcile that throws for one alert still sends the others', async () => {
  card(task);
  const id = notices.raise('claude_signed_out', 'claude', 'Claude is signed out.')!;
  const real = fx.perform;
  let first = true;
  const flaky = { perform: async (...a: Parameters<typeof real>) => { if (first) { first = false; throw new Error('the ledger is busy'); } return real(...a); } };
  alerts = createAlerts({ db, effects: flaky, decisions, notices, config, clock });
  await alerts.reconcile();
  assert.equal(alertRow(`task:${task}`), undefined);
  assert.ok(alertRow(`notice:${id}`));
});
