import { afterEach, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createAlerts, type Alerts } from '../src/alerts.ts';
import { createBus } from '../src/bus.ts';
import { parseCharter, type Charter } from '../src/charter.ts';
import { loadConfig, type Config } from '../src/config.ts';
import { ALERT_BODY_MAX, ALERT_CLOSE_GRACE_MS, ALERT_COMMENT_MIN_MS, ALERT_NOTICE_OPENS_PER_HOUR, ALERT_OPENS_PER_HOUR, ALERT_OPENS_WINDOW_MS, ALERT_RETRY_MAX_MS, ALERT_RETRY_MS,
  ALERT_STUCK_NOTICE_MS, ALERT_TITLE_MAX, SETTLE_SINCE_SLACK_MS } from '../src/constants.ts';
import type { Db } from '../src/db.ts';
import { createDecisions, type Decisions, type Shows } from '../src/decisions.ts';
import { createEffects, type EffectsModule } from '../src/effects.ts';
import { createGitHub, type GitHub } from '../src/github.ts';
import { createLedger, type Ledger, type ReceiptBody } from '../src/ledger.ts';
import { createLog } from '../src/log.ts';
import { createNotices, type Notices } from '../src/notices.ts';
import type { Effects, EffectResult, GuardAction } from '../src/ports.ts';
import { fakeClock, type FakeClock } from './helpers/clock.ts';
import { configFixture } from './helpers/config.ts';
import { approveFaceId, insertTask, tempDb } from './helpers/db.ts';
import { email } from './helpers/example.ts';
import { startFakeGitHub, type FakeCall, type FakeGitHub } from './helpers/fake-github.ts';

const SITE = 'alex/site', LEDGER = 'alex/otto-ledger', ORIGIN = 'https://otto.example.com', ZWSP = '​';
const SIGNED_OUT = 'notice:claude_signed_out:claude'; // a notice's alert is keyed by its kind and key
const EXAMPLE = join(import.meta.dirname, '../../../examples/charter');
const charter: Charter = parseCharter(new Map(readdirSync(EXAMPLE, { recursive: true, encoding: 'utf8' }).filter((p) => statSync(join(EXAMPLE, p)).isFile())
  .map((p) => [p, readFileSync(join(EXAMPLE, p), 'utf8')])), 'c'.repeat(40));

let fake: FakeGitHub, clock: FakeClock, db: Db, ledger: Ledger, decisions: Decisions, notices: Notices, gh: GitHub, config: Config, fx: EffectsModule, alerts: Alerts;
let guard: { paused: boolean; locked: boolean; allows(a: GuardAction): boolean };
let task: number;
let secrets: string[];

// The kill paths table of control.ts: paused, only reads go on; locked down, only the ledger repo's deploy key.
const makeGuard = () => ({
  paused: false, locked: false,
  allows(a: GuardAction) { return this.locked ? a === 'ledger_repo' : this.paused ? a !== 'github_write' && a !== 'start_step' : true; },
});
const make = (effects: Effects = fx) => createAlerts({ db, effects, decisions, notices, config, clock, secrets: () => secrets });

beforeEach(async () => {
  clock = fakeClock(); guard = makeGuard(); secrets = [];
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
const regex = (s: string) => new RegExp(`${s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?!\\d)`);
const link = (id: number) => `${ORIGIN}/decisions/${id}`;
const writes = (): FakeCall[] => fake.calls.filter((c) => c.method !== 'GET' && !c.path.startsWith('/app/'));
const bodyOf = (c: FakeCall) => c.body as { title?: string; body?: string; state?: string };
const issuePosts = () => writes().filter((c) => c.method === 'POST' && /^\/repos\/[^/]+\/[^/]+\/issues$/.test(c.path))
  .map((c) => ({ repo: c.path.split('/').slice(2, 4).join('/'), title: String(bodyOf(c).title), body: String(bodyOf(c).body) }));
const commentPosts = () => writes().filter((c) => c.method === 'POST' && /\/issues\/\d+\/comments$/.test(c.path))
  .map((c) => ({ issue: Number(/issues\/(\d+)\//.exec(c.path)![1]), body: String(bodyOf(c).body) }));
const closes = () => writes().filter((c) => c.method === 'PATCH' && bodyOf(c).state === 'closed').map((c) => Number(/issues\/(\d+)$/.exec(c.path)![1]));
interface Row { key: string; issue: number | null; open: number; announced: number; commented_at: string | null; gone_at: string | null; failing_since: string | null; pending: number | null;
  pending_kind: string | null }
const alertRow = (key: string) => db.prepare('SELECT * FROM alerts WHERE key = ?').get(key) as Row | undefined;
const issueOf = (key: string): number | null => alertRow(key)?.issue ?? null;
const issueState = (n: number) => fake.state.repos[LEDGER]!.issues[n]!.state;
const created = () => Object.keys(fake.state.repos[LEDGER]!.issues).length; // issues that exist; issuePosts counts every try, failed ones too
const failingNotices = () => notices.open().filter((x) => x.kind === 'alerts_failing');
const waitingNotices = () => notices.open().filter((x) => x.kind === 'alerts_waiting');
const posts = () => fake.calls.filter((c) => c.method === 'POST').length;
const down = () => { fake.state.repos[LEDGER]!.accessible = false; }; // every call to the ledger repo answers 404
const up = () => { fake.state.repos[LEDGER]!.accessible = true; };
const signedOut = () => notices.raise('claude_signed_out', 'claude', 'Claude is signed out, so no session starts.')!;
// What a write that landed on GitHub after its 5xx looks like: the issue or comment is there, with the receipt's marker, written by Otto.
const landIssue = (c: { title: string; body: string }): number => {
  const number = fake.state.repos[LEDGER]!.next;
  fake.addIssue(LEDGER, { number, authorId: fake.state.otto.id, title: c.title, body: c.body });
  return number;
};

// ---- the brief's tests

test('a new card opens one issue in the ledger repo, with its title and a link to the card', async () => {
  const id = card(task, 'Merge PR #9 into main');
  await alerts.reconcile(); await alerts.reconcile();
  const p = issuePosts();
  assert.equal(p.length, 1);
  assert.equal(p[0]!.repo, LEDGER);
  assert.equal(p[0]!.title, 'Otto needs you: Merge PR #9 into main');
  assert.match(p[0]!.body, regex(link(id)));
  const row = alertRow(`task:${task}`)!;
  assert.deepEqual([row.open, row.announced, row.commented_at, row.pending], [1, id, null, null]);
  assert.equal(fake.state.repos[LEDGER]!.issues[row.issue!]!.title, 'Otto needs you: Merge PR #9 into main');
});

test('a card with no task has an alert of its own, and so does each such card', async () => {
  const a = card(null), b = card(null);
  await alerts.reconcile(); await alerts.reconcile();
  assert.equal(issuePosts().length, 2);
  assert.ok(issueOf(`decision:${a}`) !== null && issueOf(`decision:${b}`) !== null);
  assert.match(issuePosts()[0]!.body, regex(link(a)));
  decisions.close(a);
  await alerts.reconcile(); // main calls it when a card changes: the grace counts from here
  clock.advance(ALERT_CLOSE_GRACE_MS);
  await alerts.reconcile();
  assert.deepEqual(closes(), [issueOf(`decision:${a}`)]);
  assert.equal(alertRow(`decision:${a}`)!.open, 0);
  assert.equal(alertRow(`decision:${b}`)!.open, 1);
});

test('a second card for the same task comments on the open issue, and later ones wait for the rate limit', async () => {
  const a = card(task);
  await alerts.reconcile();
  const issue = issueOf(`task:${task}`);
  const b = card(task, 'Merge PR #10 into main');
  await alerts.reconcile();
  assert.equal(issuePosts().length, 1, 'no second issue');
  assert.equal(commentPosts().length, 1);
  assert.equal(commentPosts()[0]!.issue, issue);
  assert.match(commentPosts()[0]!.body, regex(link(b)));
  assert.doesNotMatch(commentPosts()[0]!.body, regex(link(a)), 'the first card is not named again');
  assert.equal(alertRow(`task:${task}`)!.announced, b);

  const c = card(task, 'Merge PR #11 into main');
  await alerts.reconcile();
  assert.equal(commentPosts().length, 1, 'inside the rate limit it waits');
  clock.advance(ALERT_COMMENT_MIN_MS - 1); await alerts.reconcile();
  assert.equal(commentPosts().length, 1, 'one millisecond short of the limit it still waits');
  clock.advance(1); await alerts.reconcile(); await alerts.reconcile();
  assert.equal(commentPosts().length, 2);
  assert.match(commentPosts()[1]!.body, regex(link(c)));
  assert.equal(issuePosts().length, 1);
});

test('the issue closes once the task\'s last card has been closed for ALERT_CLOSE_GRACE_MS, and not before', async () => {
  const a = card(task), b = card(task, 'Merge PR #10 into main');
  await alerts.reconcile();
  const issue = issueOf(`task:${task}`)!;
  decisions.close(a);
  clock.advance(ALERT_CLOSE_GRACE_MS); await alerts.reconcile();
  assert.deepEqual(closes(), [], 'one card is still open');
  decisions.close(b);
  await alerts.reconcile();
  assert.ok(alertRow(`task:${task}`)!.gone_at, 'the time its cause went is kept');
  clock.advance(ALERT_CLOSE_GRACE_MS - 1); await alerts.reconcile();
  assert.deepEqual(closes(), [], 'one millisecond inside the grace');
  assert.equal(issueState(issue), 'open');
  clock.advance(1); await alerts.reconcile(); await alerts.reconcile();
  assert.deepEqual(closes(), [issue]);
  assert.equal(issueState(issue), 'closed');
  assert.deepEqual([alertRow(`task:${task}`)!.open, alertRow(`task:${task}`)!.gone_at], [0, null]);
});

test('a cause that comes back within the grace keeps its issue: no second issue, and no close', async () => {
  const a = card(task);
  await alerts.reconcile();
  const issue = issueOf(`task:${task}`)!;
  decisions.close(a);
  await alerts.reconcile();
  clock.advance(ALERT_CLOSE_GRACE_MS - 1);
  const b = card(task, 'Merge PR #10 into main');
  await alerts.reconcile();
  assert.equal(alertRow(`task:${task}`)!.gone_at, null, 'it is wanted again');
  assert.deepEqual([issuePosts().length, closes().length], [1, 0]);
  assert.equal(commentPosts().length, 1, 'one comment for the new card');
  assert.match(commentPosts()[0]!.body, regex(link(b)));
  clock.advance(ALERT_CLOSE_GRACE_MS); await alerts.reconcile();
  assert.deepEqual(closes(), [], 'the grace starts again from the next time it goes, not from the first');
  assert.equal(issueState(issue), 'open');
});

test('a notice has one issue per kind and key, and dismissing it closes the issue after the grace', async () => {
  const text = 'Claude is signed out, so no session starts.';
  const id = notices.raise('claude_signed_out', 'claude', text, 'https://claude.example.net/elsewhere')!;
  await alerts.reconcile(); await alerts.reconcile();
  const p = issuePosts();
  assert.equal(p.length, 1);
  assert.equal(p[0]!.title, text);
  assert.match(p[0]!.body, /https:\/\/otto\.example\.com\/(?![\w])/);
  assert.doesNotMatch(p[0]!.body, /claude\.example\.net/, 'a link from the notice is never passed on');
  const issue = issueOf(SIGNED_OUT)!;
  assert.ok(issue > 0);
  notices.dismiss(id);
  await alerts.reconcile();
  assert.deepEqual(closes(), []);
  clock.advance(ALERT_CLOSE_GRACE_MS); await alerts.reconcile(); await alerts.reconcile();
  assert.deepEqual(closes(), [issue]);
  assert.equal(issueState(issue), 'closed');
});

test('a notice that flaps 20 times in an hour gives one issue, and a comment each time it comes back only as the rate limit allows', async () => {
  for (let i = 0; i < 20; i++) {
    const id = signedOut();
    await alerts.reconcile();
    clock.advance(60_000);
    notices.dismiss(id);
    await alerts.reconcile();
    clock.advance(120_000);
  }
  assert.equal(created(), 1);
  assert.equal(issuePosts().length, 1);
  assert.deepEqual(closes(), [], 'it was never gone for the grace');
  const comments = commentPosts().length;
  assert.ok(comments >= 1 && comments <= 1 + Math.floor((60 * 60_000) / ALERT_COMMENT_MIN_MS), `${comments} comments`);
  assert.equal(alertRow(SIGNED_OUT)!.open, 1);
  assert.equal(failingNotices().length, 0);
  clock.advance(ALERT_CLOSE_GRACE_MS); await alerts.reconcile();
  assert.equal(closes().length, 1, 'and it closes once it stays away');
});

test('nothing goes to a code repo', async () => {
  const a = card(task), b = card(task, 'Merge PR #10 into main');
  card(null);
  const id = signedOut();
  await alerts.reconcile();
  clock.advance(ALERT_COMMENT_MIN_MS);
  card(task, 'Merge PR #12 into main');
  await alerts.reconcile();
  decisions.close(a); decisions.close(b); notices.dismiss(id);
  await alerts.reconcile();
  clock.advance(ALERT_CLOSE_GRACE_MS);
  await alerts.reconcile();
  assert.ok(writes().length >= 5, `an issue each for the task, the loose card and the notice, one comment, a close: ${writes().length}`);
  for (const c of writes()) assert.ok(c.path.startsWith(`/repos/${LEDGER}/`), `${c.method} ${c.path}`);
  assert.deepEqual(Object.keys(fake.state.repos[SITE]!.issues), []);
  assert.deepEqual(fake.state.repos[SITE]!.comments, []);
  const effects = ledger.rowsAfter(0).filter((r) => r.kind === 'effect').map((r) => (JSON.parse(r.body) as ReceiptBody).repo);
  assert.ok(effects.length >= 8 && effects.every((r) => r === LEDGER), String(effects));
});

test('while paused or locked down nothing is sent; after resume it catches up once', async () => {
  guard.paused = true;
  const a = card(task);
  signedOut();
  const before = ledger.rowsAfter(0).length;
  await alerts.reconcile();
  guard.locked = true; // Lock down: the deploy key only, and an issue needs Otto's token
  clock.advance(2 * ALERT_STUCK_NOTICE_MS);
  await alerts.reconcile();
  assert.equal(failingNotices().length, 0, 'a pause or a lock down is not a failure, however long it lasts');
  assert.deepEqual([fake.calls.length, ledger.rowsAfter(0).length], [0, before], 'no call to GitHub, no receipt');
  assert.deepEqual([issueOf(`task:${task}`), issueOf(SIGNED_OUT)], [null, null]);
  guard.locked = false; guard.paused = false;
  await alerts.reconcile(); await alerts.reconcile();
  assert.equal(issuePosts().length, 2, 'one for the card, one for the notice');
  assert.match(issuePosts().map((p) => p.body).join('\n'), regex(link(a)));
  assert.equal(failingNotices().length, 0, 'a pause is not a failure');
});

test('the time spent paused does not count toward an alert that is stuck', async () => {
  card(task);
  down();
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
  assert.equal(alertRow(`task:${task}`), undefined, 'and nothing of it is kept');

  const kept = card(task, 'Merge PR #10 into main');
  await alerts.reconcile();
  assert.equal(issuePosts().length, 1);
  decisions.close(kept);
  await alerts.reconcile();
  guard.paused = true;
  clock.advance(ALERT_CLOSE_GRACE_MS);
  await alerts.reconcile();
  assert.deepEqual(closes(), [], 'held');
  assert.equal(alertRow(`task:${task}`)!.open, 1, 'the row stays for the next call');
  guard.paused = false;
  await alerts.reconcile();
  assert.deepEqual(closes(), [issueOf(`task:${task}`)]);
});

// ---- the rulings

test('one reconcile at a time: calls that overlap send one issue, and one comment', async () => {
  card(task);
  // Each write takes a millisecond more on the clock, so two comments for one card would not be word for word the same.
  alerts = make({ perform: (e, c, h) => { clock.advance(1); return fx.perform(e, c, h); } });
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
  assert.doesNotMatch(commentPosts()[1]!.body, regex(link(b)));
});

test('a card that comes back after its issue closed gets a new issue, not the old one', async () => {
  const id = card(task);
  await alerts.reconcile();
  const first = issueOf(`task:${task}`)!;
  approveFaceId(decisions, id); // approved: it leaves Waiting on you
  await alerts.reconcile();
  clock.advance(ALERT_CLOSE_GRACE_MS);
  await alerts.reconcile();
  assert.equal(issueState(first), 'closed');
  decisions.refresh(id, { head: 'a'.repeat(40) }); // a new push: the same card needs a new approval
  await alerts.reconcile();
  const second = alertRow(`task:${task}`)!;
  assert.equal(issuePosts().length, 2, 'the same words went out twice');
  assert.notEqual(second.issue, first);
  assert.equal(second.open, 1);
  assert.equal(issueState(second.issue!), 'open');
});

test('alerts over the cap wait, the site says how many, and nothing is dropped: 50 failing repos open at most half the cap an hour', async () => {
  const per = ALERT_NOTICE_OPENS_PER_HOUR;
  assert.equal(per, Math.floor(ALERT_OPENS_PER_HOUR / 2), 'notices may use half the opens of an hour, rounded down');
  for (let i = 0; i < 50; i++) notices.raise('poll_failed', `alex/repo-${i}`, `Polling alex/repo-${i} has failed for a while.`);
  await alerts.reconcile(); await alerts.reconcile();
  assert.equal(issuePosts().length, per);
  assert.equal(created(), per);
  const wait = waitingNotices();
  assert.equal(wait.length, 1);
  assert.match(wait[0]!.text, new RegExp(`\\b${50 - per} alerts are waiting to go out\\b`));
  assert.equal(failingNotices().length, 0, 'waiting for the cap is not a failure');

  clock.advance(ALERT_OPENS_WINDOW_MS - 1); await alerts.reconcile();
  assert.equal(created(), per, 'the window is a whole hour');
  const hours = Math.ceil(50 / per);
  for (let hour = 2; hour <= hours; hour++) {
    clock.advance(hour === 2 ? 1 : ALERT_OPENS_WINDOW_MS); await alerts.reconcile(); await alerts.reconcile();
    assert.equal(created(), hour * per, `hour ${hour}`);
    if (hour < hours) assert.match(waitingNotices()[0]!.text, new RegExp(`\\b${50 - hour * per} alerts are waiting`));
  }
  assert.equal(created(), 50, 'every notice has its issue');
  assert.equal(waitingNotices().length, 0, 'and the notice is gone');
  assert.ok(!issuePosts().some((p) => /waiting to go out|could not send/.test(p.title)), 'the site\'s own notices are not alerts');
});

test('a card never waits behind a burst of notices: notices use half the opens of an hour, and cards the rest', async () => {
  for (let i = 0; i < 10; i++) notices.raise('poll_failed', `alex/repo-${i}`, `Polling alex/repo-${i} has failed for a while.`);
  await alerts.reconcile();
  assert.equal(created(), ALERT_NOTICE_OPENS_PER_HOUR, 'ten notices in an hour: half the cap goes out');
  const id = card(task, 'Merge PR #9 into main'); // an approval card, a moment later
  await alerts.reconcile();
  assert.equal(created(), ALERT_NOTICE_OPENS_PER_HOUR + 1, 'it opens at once');
  assert.match(issuePosts().at(-1)!.body, regex(link(id)));
  for (let i = 0; i < ALERT_OPENS_PER_HOUR; i++) card(null);
  await alerts.reconcile();
  assert.equal(created(), ALERT_OPENS_PER_HOUR, 'cards fill the hour up to the whole cap');
  const fit = ALERT_OPENS_PER_HOUR - ALERT_NOTICE_OPENS_PER_HOUR - 1; // loose cards that found a free open
  const waiting = (10 - ALERT_NOTICE_OPENS_PER_HOUR) + (ALERT_OPENS_PER_HOUR - fit);
  assert.match(waitingNotices()[0]!.text, new RegExp(`\\b${waiting} alerts are waiting to go out\\b`));
});

test('a card that waits for the cap is counted too, and one waiting alert reads as one', async () => {
  for (let i = 0; i < ALERT_OPENS_PER_HOUR; i++) card(null);
  card(null);
  await alerts.reconcile();
  assert.equal(created(), ALERT_OPENS_PER_HOUR);
  assert.match(waitingNotices()[0]!.text, /\b1 alert is waiting to go out\b/);
});

// ---- text from outside

test('outside text is cut, kept to one line in the title, quoted in the body, redacted and neutralized', async () => {
  const secret = `ghp_${'a1B2c3D4e5'.repeat(4)}`;
  const long = `@bob this fixes #7 and mails ${email('alex')} with ${secret}\nline two\n\`\`\`\n${'x'.repeat(5_000)}`;
  const id = card(task, long);
  notices.raise('terms_changed', 'https://terms.example.net/', `The terms changed.\nAnthropic adds: @carol closes #3 ${secret}`, 'https://terms.example.net/');
  await alerts.reconcile();
  const p = issuePosts();
  assert.equal(p.length, 2);
  for (const x of p) {
    const title = x.title.replaceAll(ZWSP, ''); // effects adds a zero-width space after a mention and inside a keyword
    assert.ok(!title.includes('\n') && [...title].length <= ALERT_TITLE_MAX, x.title);
    assert.ok(![x.title, x.body].some((s) => s.includes(secret) || s.includes(email('alex')) || /terms\.example\.net/.test(s)), 'no token, no address, no outside link');
    assert.ok(x.body.length < 6_000, `a body is cut: ${x.body.length}`);
  }
  assert.ok(p[0]!.title.startsWith(`Otto needs you: @${ZWSP}bob this f${ZWSP}ixes #7`), p[0]!.title);
  assert.match(p[0]!.body, /(`{3,})text\n@​bob this f​ixes #7[^]*line two[^]*\n\1\n/, 'the text is in a fence');
  assert.match(p[0]!.body, regex(link(id)));
  assert.match(p[1]!.body, /(`{3,})text\nThe terms changed\.\nAnthropic adds: @​carol c​loses #3 \[redacted\]\n\1/);
});

test('a secret the control plane knows is redacted, whatever its shape', async () => {
  secrets = ['plain-words-that-are-a-secret'];
  card(task, 'Merge PR #9 with plain-words-that-are-a-secret in it');
  signedOut();
  notices.raise('terms_fetch_failed', 'u', 'Could not read plain-words-that-are-a-secret.');
  await alerts.reconcile();
  assert.equal(issuePosts().length, 3);
  for (const x of issuePosts()) assert.ok(!`${x.title}\n${x.body}`.includes('plain-words-that-are-a-secret'));
  assert.equal(issuePosts()[0]!.title, 'Otto needs you: Merge PR #9 with [redacted] in it');
});

test('a title cut to fit stays within 256 characters even when effects puts a zero-width space after every character', async () => {
  card(task, '@'.repeat(500));
  notices.raise('poll_failed', 'a', '@'.repeat(500));
  notices.raise('poll_failed', 'b', 'fixes '.repeat(100));
  await alerts.reconcile();
  assert.equal(issuePosts().length, 3);
  for (const x of issuePosts()) {
    assert.ok(x.title.length <= 256, `${x.title.length} characters`);
    assert.ok(x.title.length > 100, 'and it is cut, not dropped');
  }
  assert.ok(issuePosts()[0]!.title.includes(`@${ZWSP}@${ZWSP}`), 'effects did double it');
});

test('control, format and bidirectional characters are stripped from a title', async () => {
  card(task, 'Merge‮ PR\u0007 #9​﻿ done⁦');
  await alerts.reconcile();
  assert.equal(issuePosts()[0]!.title, 'Otto needs you: Merge PR #9 done');
});

test('a body is cut to ALERT_BODY_MAX after effects has neutralized it, newest cards first, with a count of the rest', async () => {
  const ids: number[] = [];
  for (let i = 0; i < 80; i++) ids.push(card(task, `${'@'.repeat(1_000)}${i}`));
  await alerts.reconcile();
  const post = fake.calls.find((c) => c.method === 'POST' && /\/issues$/.test(c.path))!;
  const body = String(bodyOf(post).body);
  assert.ok(body.length <= ALERT_BODY_MAX && body.length < 65_536, `${body.length} characters`);
  const listed = [...body.matchAll(/\/decisions\/(\d+)/g)].map((m) => Number(m[1]));
  assert.ok(listed.length > 10 && listed.length < 80, `${listed.length} cards listed`);
  assert.deepEqual(listed, ids.toReversed().slice(0, listed.length), 'the newest first');
  assert.match(body, new RegExp(`and ${80 - listed.length} more`));

  clock.advance(ALERT_COMMENT_MIN_MS);
  for (let i = 0; i < 80; i++) card(task, `${'@'.repeat(1_000)}more ${i}`);
  await alerts.reconcile();
  assert.equal(commentPosts().length, 1);
  const text = commentPosts()[0]!.body;
  assert.ok(text.length <= ALERT_BODY_MAX && text.length < 65_536, `${text.length} characters`);
  assert.match(text, /and \d+ more/);
});

// ---- failures

test('a failed alert is retried on a later tick, with a wait that doubles, and the others go out meanwhile', async () => {
  const a = card(task);
  signedOut();
  fake.failNext('POST', `/repos/${LEDGER}/issues`, 422, { message: 'Validation Failed' }); // the card's issue is tried first
  await alerts.reconcile();
  assert.equal(issueOf(`task:${task}`), null, 'no issue yet');
  assert.ok(issueOf(SIGNED_OUT), 'the notice went out in the same pass');
  assert.equal(created(), 1);
  const failed = ledger.rowsAfter(0).filter((r) => r.kind === 'effect' && r.status === 'failed').length;
  assert.equal(failed, 1);
  assert.equal(alertRow(`task:${task}`)!.pending, null, 'a failed write is not waited for');

  await alerts.reconcile(); // right away: it waits, and writes no second failure
  assert.equal(posts(), 2);
  clock.advance(ALERT_RETRY_MS - 1); await alerts.reconcile();
  assert.equal(posts(), 2, 'still inside the wait');
  clock.advance(1); await alerts.reconcile();
  assert.ok(issueOf(`task:${task}`), 'sent at the next try');
  assert.match(issuePosts().map((p) => p.body).join('\n'), regex(link(a)));
  assert.equal(failingNotices().length, 0);

  const b = card(null);
  down();
  await alerts.reconcile(); // fails once: waits ALERT_RETRY_MS
  const p0 = posts();
  clock.advance(ALERT_RETRY_MS); await alerts.reconcile(); // fails twice: waits twice as long
  assert.equal(posts(), p0 + 1);
  clock.advance(ALERT_RETRY_MS); await alerts.reconcile();
  assert.equal(posts(), p0 + 1, 'the second wait is longer');
  up();
  clock.advance(ALERT_RETRY_MS); await alerts.reconcile();
  assert.ok(issueOf(`decision:${b}`));
});

test('the wait doubles up to ALERT_RETRY_MAX_MS and no longer, however long it fails', async () => {
  card(task);
  down();
  const at: number[] = [];
  let seen = 0;
  for (let t = 0; t < 14 * 60 * 60_000; t += ALERT_RETRY_MS) {
    await alerts.reconcile();
    if (posts() > seen) { seen = posts(); at.push(clock.now()); }
    clock.advance(ALERT_RETRY_MS);
  }
  const gaps = at.slice(1).map((t, i) => t - at[i]!);
  const want = gaps.map((_, i) => Math.min(ALERT_RETRY_MS * 2 ** i, ALERT_RETRY_MAX_MS));
  assert.deepEqual(gaps, want);
  assert.ok(gaps.filter((g) => g === ALERT_RETRY_MAX_MS).length >= 3, 'it reached the longest wait and stayed there');
  assert.ok(gaps.every((g) => g <= ALERT_RETRY_MAX_MS));
  up();
  clock.advance(ALERT_RETRY_MAX_MS); await alerts.reconcile();
  assert.equal(created(), 1);
});

test('effects that refuse, or ask for approval, are failures: tried again with a wait, never dropped', async () => {
  card(task);
  let mode: 'refused' | 'asks' | 'real' = 'refused', calls = 0;
  const refused: EffectResult = { status: 'refused', receipt: 1, rule: 'Rule: a test refuses', nearest: 'try again' };
  const asks: EffectResult = { status: 'needs_approval', rule: 'Rule: a test asks' };
  alerts = make({ perform: async (e, c, h) => { calls++; return mode === 'real' ? fx.perform(e, c, h) : mode === 'refused' ? refused : asks; } });
  await alerts.reconcile(); await alerts.reconcile();
  assert.equal(calls, 1, 'the wait applies');
  assert.equal(issueOf(`task:${task}`), null);
  clock.advance(ALERT_RETRY_MS); mode = 'asks'; await alerts.reconcile();
  assert.equal(calls, 2);
  for (let t = 0; t < ALERT_STUCK_NOTICE_MS; t += ALERT_RETRY_MS) { clock.advance(ALERT_RETRY_MS); await alerts.reconcile(); }
  assert.equal(failingNotices().length, 1, 'they count as stuck');
  mode = 'real';
  clock.advance(ALERT_RETRY_MAX_MS); await alerts.reconcile();
  assert.equal(created(), 1);
  assert.equal(failingNotices().length, 0);
});

test('a comment that fails is tried again later, and the rate limit counts the attempt', async () => {
  card(task);
  await alerts.reconcile();
  const issue = issueOf(`task:${task}`)!;
  const b = card(task, 'Merge PR #10 into main');
  fake.failNext('POST', `/repos/${LEDGER}/issues/${issue}/comments`, 422, { message: 'Validation Failed' });
  await alerts.reconcile();
  assert.equal(commentPosts().length, 1);
  const row = alertRow(`task:${task}`)!;
  assert.ok(row.commented_at, 'the attempt is kept');
  assert.notEqual(row.announced, b, 'the card is not named yet');
  assert.equal(row.pending, null);
  clock.advance(ALERT_RETRY_MS); await alerts.reconcile();
  assert.equal(commentPosts().length, 1, 'the wait after a failure is not the only limit: the rate limit counted the attempt');
  clock.advance(ALERT_COMMENT_MIN_MS - ALERT_RETRY_MS - 1); await alerts.reconcile();
  assert.equal(commentPosts().length, 1);
  clock.advance(1); await alerts.reconcile(); await alerts.reconcile();
  assert.equal(commentPosts().length, 2);
  assert.match(commentPosts()[1]!.body, regex(link(b)));
  assert.equal(alertRow(`task:${task}`)!.announced, b);
});

test('a close that fails is tried again later, and one that answers 404 or 410 counts as closed', async () => {
  const a = card(task);
  await alerts.reconcile();
  const issue = issueOf(`task:${task}`)!;
  decisions.close(a);
  await alerts.reconcile();
  clock.advance(ALERT_CLOSE_GRACE_MS);
  fake.failNext('PATCH', `/repos/${LEDGER}/issues/${issue}`, 422, { message: 'Validation Failed' });
  await alerts.reconcile();
  assert.equal(closes().length, 1);
  assert.equal(alertRow(`task:${task}`)!.open, 1, 'not closed');
  await alerts.reconcile();
  assert.equal(closes().length, 1, 'it waits');
  clock.advance(ALERT_RETRY_MS); await alerts.reconcile();
  assert.equal(closes().length, 2);
  assert.equal(alertRow(`task:${task}`)!.open, 0);
  assert.equal(issueState(issue), 'closed');

  for (const status of [404, 410]) {
    const id = notices.raise('poll_failed', `gone-${status}`, `Polling gone-${status} has failed.`)!;
    await alerts.reconcile();
    const key = `notice:poll_failed:gone-${status}`;
    notices.dismiss(id);
    await alerts.reconcile();
    clock.advance(ALERT_CLOSE_GRACE_MS);
    fake.failNext('PATCH', `/repos/${LEDGER}/issues/${issueOf(key)}`, status, { message: 'Gone' });
    const before = closes().length;
    await alerts.reconcile(); await alerts.reconcile(); await alerts.reconcile();
    assert.equal(closes().length, before + 1, `${status}: one try`);
    assert.equal(alertRow(key)!.open, 0, `${status}: the issue is as good as closed`);
    assert.equal(alertRow(key)!.failing_since, null);
  }
});

test('a reconcile that throws for one alert still sends the others', async () => {
  card(task);
  signedOut();
  let first = true;
  alerts = make({ perform: async (e, c, h) => { if (first) { first = false; throw new Error('the ledger is busy'); } return fx.perform(e, c, h); } });
  await alerts.reconcile();
  assert.equal(issueOf(`task:${task}`), null);
  assert.ok(issueOf(SIGNED_OUT));
});

// ---- stuck alerts and the notice on the site

test('an alert that does not go out for ALERT_STUCK_NOTICE_MS raises a notice on the site, which is not itself alerted, and clears when it goes out', async () => {
  card(task);
  down();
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
  assert.equal(alertRow(`notice:alerts_failing:ledger`), undefined, 'the notice about alerts is not an alert');
  assert.equal(created(), 0);

  up();
  clock.advance(60 * 60_000); await alerts.reconcile();
  assert.equal(created(), 1, 'it goes out once the repo answers');
  assert.equal(failingNotices().length, 0, 'and the notice clears');
  await alerts.reconcile();
  assert.equal(created(), 1);
});

test('what is stuck is kept in the database: a restart, or a crash loop, does not start the count again', async () => {
  card(task);
  down();
  await alerts.reconcile();
  clock.advance(6 * 60_000);
  alerts = make(); await alerts.reconcile();
  assert.equal(failingNotices().length, 0);
  assert.ok(alertRow(`task:${task}`)!.failing_since);
  clock.advance(5 * 60_000);
  alerts = make(); await alerts.reconcile();
  assert.equal(failingNotices().length, 1, 'eleven minutes in all, over two starts');

  // A crash loop that starts again every minute is the same.
  notices.dismiss(failingNotices()[0]!.id);
  up(); clock.advance(ALERT_RETRY_MAX_MS); await alerts.reconcile();
  assert.equal(created(), 1);
  const other = card(null);
  down();
  for (let i = 0; i < 10; i++) { alerts = make(); await alerts.reconcile(); clock.advance(60_000); assert.equal(failingNotices().length, 0, `minute ${i}`); }
  alerts = make(); await alerts.reconcile();
  assert.equal(failingNotices().length, 1);
  assert.equal(issueOf(`decision:${other}`), null);
});

test('a hold for the rate limit counts toward stuck; a pause and a lock down do not', async () => {
  card(task);
  let reason: 'rate_limited' | 'paused' | 'locked_down' = 'rate_limited';
  alerts = make({ perform: async () => ({ status: 'held', reason }) });
  for (let t = 0; t <= ALERT_STUCK_NOTICE_MS; t += ALERT_RETRY_MS) { await alerts.reconcile(); clock.advance(ALERT_RETRY_MS); }
  assert.equal(failingNotices().length, 1, 'ten minutes of rate limit');
  notices.dismiss(failingNotices()[0]!.id);
  for (const r of ['paused', 'locked_down'] as const) {
    reason = r;
    for (let t = 0; t <= 2 * ALERT_STUCK_NOTICE_MS; t += ALERT_RETRY_MS) { await alerts.reconcile(); clock.advance(ALERT_RETRY_MS); }
    assert.equal(failingNotices().length, 0, r);
  }
});

test('an alert whose cause ended is not stuck any more: no false alarm for what no one needs', async () => {
  const id = card(task);
  down();
  for (let t = 0; t < 9 * 60_000; t += ALERT_RETRY_MS) { await alerts.reconcile(); clock.advance(ALERT_RETRY_MS); }
  assert.ok(alertRow(`task:${task}`)!.failing_since);
  decisions.close(id);
  await alerts.reconcile();
  assert.equal(alertRow(`task:${task}`), undefined, 'it was never sent, so nothing of it is kept');
  clock.advance(5 * 60_000); await alerts.reconcile();
  assert.equal(failingNotices().length, 0);

  // The same for one that is open: while its close waits for the grace, nothing is owed.
  up();
  const second = card(task, 'Merge PR #10 into main');
  await alerts.reconcile();
  const issue = issueOf(`task:${task}`)!;
  down();
  const third = card(task, 'Merge PR #11 into main');
  clock.advance(ALERT_COMMENT_MIN_MS);
  for (let t = 0; t < 9 * 60_000; t += ALERT_RETRY_MS) { await alerts.reconcile(); clock.advance(ALERT_RETRY_MS); }
  assert.ok(alertRow(`task:${task}`)!.failing_since, 'the comment is stuck');
  decisions.close(second); decisions.close(third);
  await alerts.reconcile();
  assert.equal(alertRow(`task:${task}`)!.failing_since, null, 'its cause is gone');
  clock.advance(5 * 60_000); await alerts.reconcile();
  assert.equal(failingNotices().length, 0);
  assert.equal(issueState(issue), 'open');
});

// ---- a write that may have landed

test('a write that got a 502, landed on GitHub, and settles done is adopted: one issue, and the row holds its number', async () => {
  card(task);
  fake.failNext('POST', `/repos/${LEDGER}/issues`, 502);
  await alerts.reconcile();
  const pending = alertRow(`task:${task}`)!;
  assert.equal(pending.issue, null);
  assert.ok(pending.pending, 'the intended receipt is kept in the row');
  assert.equal(ledger.get(pending.pending!)!.status, 'intended');
  await alerts.reconcile(); await alerts.reconcile();
  assert.equal(posts(), 1, 'nothing is sent while GitHub may have it');

  const sent = issuePosts()[0]!;
  const number = landIssue(sent); // it did land, and GitHub's list did not show it yet
  assert.equal((await fx.settleUnfinished()).settled, 1);
  await alerts.reconcile();
  const row = alertRow(`task:${task}`)!;
  assert.deepEqual([row.issue, row.open, row.pending, row.failing_since], [number, 1, null, null]);
  assert.equal(created(), 1);
  assert.equal(posts(), 1, 'no second issue');
  await alerts.reconcile();
  assert.equal(posts(), 1);
  const b = card(task, 'Merge PR #10 into main');
  await alerts.reconcile();
  assert.equal(commentPosts()[0]!.issue, number, 'and it is the issue later cards comment on');
  assert.match(commentPosts()[0]!.body, regex(link(b)));
});

test('a crash after GitHub took the issue, before the row learned its number, does not open a second issue', async () => {
  card(task);
  alerts = make({ perform: async (e, c, h) => { await fx.perform(e, c, h); throw new Error('the process died'); } });
  await alerts.reconcile();
  assert.equal(created(), 1);
  assert.equal(issueOf(`task:${task}`), null);
  alerts = make(); // the next start
  await alerts.reconcile();
  assert.equal(created(), 1);
  assert.equal(posts(), 1);
  assert.equal(issueOf(`task:${task}`), Number(Object.keys(fake.state.repos[LEDGER]!.issues)[0]));
  assert.equal(alertRow(`task:${task}`)!.open, 1);
});

test('a write that settles failed is sent again, once', async () => {
  card(task);
  fake.failNext('POST', `/repos/${LEDGER}/issues`, 'network');
  await alerts.reconcile();
  assert.ok(alertRow(`task:${task}`)!.pending);
  clock.advance(SETTLE_SINCE_SLACK_MS); // GitHub still shows nothing: it did not happen
  assert.equal((await fx.settleUnfinished()).settled, 1);
  await alerts.reconcile(); await alerts.reconcile();
  assert.equal(posts(), 2);
  assert.equal(created(), 1);
  assert.equal(alertRow(`task:${task}`)!.pending, null);
});

test('a write with no clear answer is not sent again while GitHub may have it, is a stuck alert, and goes out once it settles failed', async () => {
  card(task);
  fake.failNext('POST', `/repos/${LEDGER}/issues`, 500);
  await alerts.reconcile();
  assert.equal(issuePosts().length, 1);
  clock.advance(ALERT_RETRY_MS); await alerts.reconcile(); await alerts.reconcile();
  assert.equal(issuePosts().length, 1, 'held: the first post may have gone through');
  assert.equal(issueOf(`task:${task}`), null);
  clock.advance(ALERT_STUCK_NOTICE_MS); await alerts.reconcile();
  assert.equal(failingNotices().length, 1, 'ten minutes with no answer is the signal');
  clock.advance(SETTLE_SINCE_SLACK_MS); // GitHub still shows nothing: it did not happen
  assert.equal((await fx.settleUnfinished()).settled, 1);
  await alerts.reconcile();
  assert.equal(issuePosts().length, 2, 'the second try');
  assert.equal(created(), 1);
  assert.ok(issueOf(`task:${task}`));
  assert.equal(failingNotices().length, 0);
});

test('a comment with no clear answer backs off, is not sent again while GitHub may have it, counts as an attempt, and is adopted when it landed', async () => {
  card(task);
  await alerts.reconcile();
  const issue = issueOf(`task:${task}`)!;
  const b = card(task, 'Merge PR #10 into main');
  fake.failNext('POST', `/repos/${LEDGER}/issues/${issue}/comments`, 502);
  await alerts.reconcile();
  assert.equal(commentPosts().length, 1);
  const row = alertRow(`task:${task}`)!;
  assert.ok(row.pending && row.commented_at, 'the receipt, and the attempt, are kept');
  assert.notEqual(row.announced, b);
  assert.ok(row.failing_since, 'with no answer it is stuck');

  for (let i = 0; i < 5; i++) { clock.advance(ALERT_COMMENT_MIN_MS); await alerts.reconcile(); }
  assert.equal(commentPosts().length, 1, 'no resend on any call, however long it takes: its words carry the time, so only the row knows');

  const sent = commentPosts()[0]!;
  fake.state.repos[LEDGER]!.comments.push({ id: 900, issue, body: sent.body, userId: fake.state.otto.id, at: new Date(clock.now()).toISOString() }); // it landed
  assert.equal((await fx.settleUnfinished()).settled, 1);
  await alerts.reconcile();
  const after = alertRow(`task:${task}`)!;
  assert.deepEqual([after.announced, after.pending, after.failing_since], [b, null, null]);
  await alerts.reconcile();
  assert.equal(commentPosts().length, 1, 'a landed comment is not repeated');
});

test('an issue that came back after a close, with no clear answer, is adopted as the new issue, not as a comment on the old one', async () => {
  const id = card(task);
  await alerts.reconcile();
  const first = issueOf(`task:${task}`)!;
  approveFaceId(decisions, id);
  await alerts.reconcile();
  clock.advance(ALERT_CLOSE_GRACE_MS); await alerts.reconcile();
  assert.equal(issueState(first), 'closed');
  decisions.refresh(id, { head: 'a'.repeat(40) });
  fake.failNext('POST', `/repos/${LEDGER}/issues`, 502);
  await alerts.reconcile();
  assert.equal(alertRow(`task:${task}`)!.issue, first, 'the old number is still there');
  const number = landIssue(issuePosts()[1]!);
  assert.equal((await fx.settleUnfinished()).settled, 1);
  await alerts.reconcile();
  const row = alertRow(`task:${task}`)!;
  assert.deepEqual([row.issue, row.open, row.pending], [number, 1, null]);
  assert.equal(commentPosts().length, 0);
  assert.equal(posts(), 2);
});

test('an open that may have gone out counts against the cap until it settles', async () => {
  for (let i = 0; i < ALERT_OPENS_PER_HOUR + 2; i++) card(null);
  fake.failNext('POST', `/repos/${LEDGER}/issues`, 502); // the first one: no answer
  await alerts.reconcile();
  assert.equal(posts(), ALERT_OPENS_PER_HOUR);
  assert.equal(created(), ALERT_OPENS_PER_HOUR - 1);
  await alerts.reconcile(); await alerts.reconcile();
  assert.equal(posts(), ALERT_OPENS_PER_HOUR, 'the one with no answer may be an issue: no eleventh');
  assert.match(waitingNotices()[0]!.text, /\b2 alerts are waiting to go out\b/);
});

test('a notice open that may have gone out counts against the notices\' share until it settles', async () => {
  for (let i = 0; i <= ALERT_NOTICE_OPENS_PER_HOUR; i++) notices.raise('poll_failed', `alex/repo-${i}`, `Polling alex/repo-${i} has failed for a while.`);
  fake.failNext('POST', `/repos/${LEDGER}/issues`, 502); // the first one: no answer
  await alerts.reconcile(); await alerts.reconcile(); await alerts.reconcile();
  assert.equal(posts(), ALERT_NOTICE_OPENS_PER_HOUR, 'the one with no answer may be an issue: no more for notices');
  assert.equal(created(), ALERT_NOTICE_OPENS_PER_HOUR - 1);
  assert.match(waitingNotices()[0]!.text, /\b1 alert is waiting to go out\b/);
});

test('an alert held because the same words are already on their way waits like a failure', async () => {
  notices.raise('poll_failed', 'a', 'Polling has failed.');
  notices.raise('poll_failed', 'b', 'Polling has failed.'); // the same title and body: the same action to effects
  let calls = 0;
  alerts = make({ perform: (e, c, h) => { calls++; return fx.perform(e, c, h); } });
  fake.failNext('POST', `/repos/${LEDGER}/issues`, 502);
  await alerts.reconcile();
  assert.equal(calls, 2, 'one with no answer, one held behind it');
  await alerts.reconcile(); await alerts.reconcile();
  assert.equal(calls, 2, 'the held one waits');
  clock.advance(ALERT_RETRY_MS); await alerts.reconcile();
  assert.equal(calls, 3);
});

test('what waits for an answer from GitHub stays stuck after a pause that sent nothing of it', async () => {
  const other = insertTask(db, { repo: SITE, issue: 8, state: 'working' });
  card(task);
  fake.failNext('POST', `/repos/${LEDGER}/issues`, 502);
  await alerts.reconcile();
  assert.ok(alertRow(`task:${task}`)!.pending);
  guard.paused = true;
  card(other, 'Merge PR #20 into main'); // something to send, so the pass runs into the pause and the count starts again
  await alerts.reconcile();
  assert.equal(alertRow(`task:${task}`)!.failing_since, null, 'the pause is not counted');
  guard.paused = false;
  clock.advance(60_000); await alerts.reconcile();
  assert.ok(alertRow(`task:${task}`)!.failing_since, 'but it is still waiting');
  clock.advance(ALERT_STUCK_NOTICE_MS); await alerts.reconcile();
  assert.equal(failingNotices().length, 1);
});

test('calls that overlap leave one set of notices and no more issues than the cap', async () => {
  for (let i = 0; i < 25; i++) notices.raise('poll_failed', `alex/repo-${i}`, `Polling alex/repo-${i} has failed for a while.`);
  await Promise.all([1, 2, 3, 4, 5].map(() => alerts.reconcile()));
  assert.equal(created(), ALERT_NOTICE_OPENS_PER_HOUR);
  assert.equal(posts(), ALERT_NOTICE_OPENS_PER_HOUR);
  const raised = (db.prepare("SELECT count(*) AS n FROM notices WHERE kind = 'alerts_waiting'").get() as { n: number }).n;
  assert.equal(raised, 1, 'the notice was raised once, not again for each call');
  assert.match(waitingNotices()[0]!.text, new RegExp(`\\b${25 - ALERT_NOTICE_OPENS_PER_HOUR} alerts are waiting to go out\\b`));
});

// ---- the kind of what is pending, and the status of a failure

test('a comment with no clear answer on an issue that closed meanwhile is adopted as a comment, and does not hold up a new issue', async () => {
  const a = card(task);
  await alerts.reconcile();
  const issue = issueOf(`task:${task}`)!;
  const b = card(task, 'Merge PR #10 into main');
  fake.failNext('POST', `/repos/${LEDGER}/issues/${issue}/comments`, 502);
  await alerts.reconcile();
  assert.equal(alertRow(`task:${task}`)!.pending_kind, 'comment');
  decisions.close(a); decisions.close(b);
  await alerts.reconcile();
  clock.advance(ALERT_CLOSE_GRACE_MS); await alerts.reconcile();
  assert.equal(alertRow(`task:${task}`)!.open, 0, 'the issue closed while the comment had no answer');
  assert.ok(alertRow(`task:${task}`)!.pending, 'and the comment is still unsettled');

  // It did land, on the closed issue. Settled done, it is a comment: `announced` moves, and the row is not made an open one.
  const sent = commentPosts()[0]!;
  fake.state.repos[LEDGER]!.comments.push({ id: 901, issue, body: sent.body, userId: fake.state.otto.id, at: new Date(clock.now()).toISOString() });
  assert.equal((await fx.settleUnfinished()).settled, 1);
  await alerts.reconcile();
  const row = alertRow(`task:${task}`)!;
  assert.deepEqual([row.open, row.issue, row.pending, row.pending_kind, row.announced], [0, issue, null, null, b]);
  assert.equal(posts(), 2, 'one issue and one comment, no more');
});

test('a card that comes back opens a new issue at once, though a comment on its old closed issue has no answer yet', async () => {
  card(task);
  await alerts.reconcile();
  const issue = issueOf(`task:${task}`)!;
  card(task, 'Merge PR #10 into main');
  fake.failNext('POST', `/repos/${LEDGER}/issues/${issue}/comments`, 502);
  await alerts.reconcile();
  for (const c of decisions.openCards()) decisions.close(c.id);
  await alerts.reconcile();
  clock.advance(ALERT_CLOSE_GRACE_MS); await alerts.reconcile();
  assert.equal(alertRow(`task:${task}`)!.open, 0);
  assert.ok(alertRow(`task:${task}`)!.pending);
  const again = card(task, 'Merge PR #11 into main');
  await alerts.reconcile();
  const row = alertRow(`task:${task}`)!;
  assert.deepEqual([row.open, row.pending, row.pending_kind, row.announced], [1, null, null, again]);
  assert.notEqual(row.issue, issue);
  assert.equal(created(), 2, 'the first issue, and a new one');
});

test('createAlerts needs secrets: a call that leaves them out throws when it is made, so a start cannot run without them', () => {
  // @ts-expect-error secrets is required
  assert.throws(() => createAlerts({ db, effects: fx, decisions, notices, config, clock }), /secrets/);
  assert.doesNotThrow(() => createAlerts({ db, effects: fx, decisions, notices, config, clock, secrets: () => [] }));
});

test('a close that failed reads the HTTP status effects names, and the words of the error only when there is none', async () => {
  const a = card(task);
  await alerts.reconcile();
  const issue = issueOf(`task:${task}`)!;
  decisions.close(a);
  await alerts.reconcile();
  clock.advance(ALERT_CLOSE_GRACE_MS);
  const answers: EffectResult[] = [
    { status: 'failed', receipt: 1, error: 'GitHub PATCH /x answered 404: the words say gone', httpStatus: 500 }, // the status wins: a 500 is not gone
    { status: 'failed', receipt: 1, error: 'GitHub PATCH /x answered 500', httpStatus: 410 }, // and a 410 is, whatever the words
    { status: 'failed', receipt: 1, error: 'GitHub PATCH /x answered 404: Not Found' }, // no status: the words
  ];
  alerts = make({ perform: async (e, c, h) => (e.kind === 'close_issue' ? answers.shift()! : fx.perform(e, c, h)) }); // only the closes are answered by the stub
  await alerts.reconcile();
  assert.equal(alertRow(`task:${task}`)!.open, 1, '500 with words that say 404: tried again later');
  clock.advance(ALERT_RETRY_MS); await alerts.reconcile();
  assert.equal(alertRow(`task:${task}`)!.open, 0, '410: as good as closed');
  assert.equal(answers.length, 1);
  assert.equal(issueState(issue), 'open', 'nothing was sent to GitHub: the stub answered');

  const b = card(task, 'Merge PR #10 into main');
  await alerts.reconcile();
  const second = issueOf(`task:${task}`)!;
  assert.notEqual(second, issue);
  decisions.close(b);
  await alerts.reconcile();
  clock.advance(ALERT_CLOSE_GRACE_MS); await alerts.reconcile();
  assert.equal(alertRow(`task:${task}`)!.open, 0, 'the words are the fallback when no status is named');
  assert.equal(answers.length, 0);
});
