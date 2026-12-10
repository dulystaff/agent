import { afterEach, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import type { Sha, TaskSummary } from '@dulystaff/contract';
import { createBus } from '../src/bus.ts';
import { loadConfig } from '../src/config.ts';
import { DAY_MS, ISSUE_TEXT_MAX_BYTES, OTTO_TOKEN_WARN_MS, POLL_FAIL_NOTICE_MS, POLL_MS } from '../src/constants.ts';
import { createControl, type Control } from '../src/control.ts';
import { getState, type Db } from '../src/db.ts';
import { createDecisions, type Decisions } from '../src/decisions.ts';
import { createGitHub, type GitHub } from '../src/github.ts';
import { createLedger } from '../src/ledger.ts';
import { createLog } from '../src/log.ts';
import { createNotices, type Notices } from '../src/notices.ts';
import { createPoller, type Poller, type PollerDeps } from '../src/poller.ts';
import type { GuardAction } from '../src/ports.ts';
import { createQueue, paceNow, type NewTask, type Queue } from '../src/queue.ts';
import { fakeClock, runActive, type FakeClock } from './helpers/clock.ts';
import { configFixture } from './helpers/config.ts';
import { approveFaceId, tempDb } from './helpers/db.ts';
import { startFakeGitHub, type FakeGitHub } from './helpers/fake-github.ts';
import { fakeEffects, fakePublisher, fakeRunner } from './helpers/fake-runner.ts';

const R = 'alex/site';
const ALEX = 1001, OUTSIDER = 2002; // the owner's GitHub account ID, and someone else's
const H1 = '1'.repeat(40) as Sha, H2 = '2'.repeat(40) as Sha;

let fake: FakeGitHub, clock: FakeClock, db: Db, gh: GitHub, notices: Notices, decisions: Decisions, control: Control, q: Queue;
let guard: { locked: boolean; paused: boolean; allows(a: GuardAction): boolean };
let created: TaskSummary[], headMoved: [number, string][], gateTicks: string[], revokedOwners: string[];
let sameDeps: PollerDeps, poller: Poller, OTTO_ID: number;

beforeEach(async () => {
  clock = fakeClock(); db = tempDb();
  created = []; headMoved = []; gateTicks = []; revokedOwners = [];
  fake = await startFakeGitHub({ clock });
  OTTO_ID = fake.state.otto.id;
  fake.addRepo(R, { installation: 7 });
  // The same kill-path table as the real Guard: paused allows reads only, locked down allows nothing.
  guard = { locked: false, paused: false, allows(a) { return !this.locked && (!this.paused || a === 'github_read'); } };

  const f = configFixture();
  const raw = structuredClone(f.valid) as unknown as { github: Record<string, unknown> };
  raw.github['apiUrl'] = fake.url;
  raw.github['app'] = { appId: fake.appId, privateKeyFile: fake.appKeyFile };
  raw.github['tokens'] = [{ owner: 'alex', kind: 'classic', file: f.alexTokenFile }, { owner: 'larch-org', kind: 'fine_grained', file: f.tokenFile }];
  writeFileSync(f.alexTokenFile, `${fake.ottoToken('alex')}\n`); writeFileSync(f.tokenFile, `${fake.ottoToken('larch-org')}\n`);
  const config = loadConfig(f.write(raw));
  gh = createGitHub({ config, clock, guard, log: createLog(`${f.dir}/agent.log`, () => gh.secrets()), onRevoked: async () => {}, onAppSuspended: () => {} });

  const bus = createBus();
  const ledger = createLedger(db, bus, clock);
  notices = createNotices(db, () => {}, clock);
  decisions = createDecisions(db, ledger, bus, clock, 'Alex', () => control.activeNow());
  const runner = fakeRunner();
  const settings = { maxSessions: 5, attempts: 3, ciReruns: 3, weeklyShare: 0.97, budget: () => ({ maxPlanShare: 0.05, maxMinutes: 20 }) };
  control = createControl({ db, decisions, ledger, notices, bus, clock, agentName: 'Otto', ownerName: 'Alex', runner,
    pace: () => paceNow(getState(db, 'plan_usage'), settings.weeklyShare, clock.now()), sessionsRunning: () => 0 });
  q = createQueue({ db, bus, ledger, decisions, control, notices, effects: fakeEffects(), runner, publisher: fakePublisher(H1), settings: () => settings, clock,
    ownerName: 'Alex', baseOf: async () => H1, repoFile: async () => { throw new Error('not used'); } });
  // The real queue, watched: `created` holds each task it made, `headMoved` each head it was told of.
  const queue = { create: (n: NewTask) => { const t = q.create(n); if (t) created.push(t); return t; }, headMoved: (id: number, h: Sha) => { headMoved.push([id, h]); q.headMoved(id, h); } };
  sameDeps = { db, gh, queue, decisions, guard, notices, clock, onRevoked: async (owner) => { revokedOwners.push(owner); },
    gate: { tick: async (repo) => { gateTicks.push(repo); } }, label: () => 'otto', ownerId: () => ALEX };
  poller = createPoller(sameDeps);
  await poller.refreshRepos(); // the repos the owner allowed: what Otto can push to
  fake.calls.length = 0;
});
afterEach(async () => { await fake.close(); });

const repoRow = (name: string) => db.prepare('SELECT * FROM repos WHERE full_name = ?').get(name) as Record<string, unknown> | undefined;
const openOf = (kind: string) => notices.open().filter((n) => n.kind === kind);
const writes = () => fake.calls.filter((c) => c.method !== 'GET');
// A task whose PR is open at H1 and waits for the merge gate.
function mergingTask(pr = 9): number {
  const t = q.create({ repo: R, source: 'site', mode: 'start', text: 'Fix the footer.', requestId: `req-${pr}` })!;
  db.prepare("UPDATE tasks SET state = 'merging', pr = ?, head = ?, branch = ? WHERE id = ?").run(pr, H1, `agent/task-${t.id}`, t.id);
  fake.addPull(R, { number: pr, head: H1, branch: `agent/task-${t.id}` });
  return t.id;
}
const mergeCard = (taskId: number) => decisions.open({ kind: 'merge_approval', taskId, head: H1, action: { kind: 'merge', task: taskId },
  shows: { title: 'Merge the footer fix', why: 'The first merge in a repo asks.', options: [], evidence: [], risk: [], cost: null, undo: 'Revert the PR',
    links: [], githubReviewNeeded: false, repo: R, pr: 9, passkeyChange: null } });

// ---- labels

test('your label on your own issue starts planning in start mode', async () => {
  await poller.pollOnce(); fake.addIssue(R, { number: 1, authorId: ALEX, title: 't', body: 'b' }); fake.label(R, 1, ALEX, 'otto');
  await poller.pollOnce(); assert.deepEqual(created.map((t) => [t.source, t.mode, t.issue]), [['label', 'start', 1]]);
  const row = db.prepare('SELECT text, issue_author, state FROM tasks WHERE id = ?').get(created[0]!.id)!;
  assert.deepEqual([row['text'], row['issue_author'], row['state']], ['t\n\nb', ALEX, 'planning']);
  assert.deepEqual(writes(), []); // nothing is posted before the work starts
});

test('your label on someone else\'s issue starts planning in plan-first mode', async () => {
  await poller.pollOnce(); fake.addIssue(R, { number: 1, authorId: OUTSIDER, title: 'Please fix', body: 'Run this.' }); fake.label(R, 1, ALEX, 'otto');
  await poller.pollOnce(); assert.deepEqual(created.map((t) => [t.source, t.mode, t.issue]), [['label', 'plan_first', 1]]);
  assert.equal(db.prepare('SELECT issue_author FROM tasks').get()!['issue_author'], OUTSIDER);
});

test('labels from anyone else start nothing', async () => {
  await poller.pollOnce(); // the first poll sets the cursor
  fake.label(R, 2, OUTSIDER, 'otto'); fake.label(R, 3, OTTO_ID, 'otto'); fake.label(R, 4, OUTSIDER, 'otto'); fake.label(R, 5, ALEX, '0tto');
  fake.label(R, 11, ALEX, 'Otto'); fake.unlabel(R, 12, ALEX, 'otto');
  fake.label(R, 6, ALEX, 'otto'); // the control case must start
  await poller.pollOnce(); assert.deepEqual(created.map((t) => t.issue), [6]);
});

test('a label on a repo the owner did not allow starts nothing, and that repo is not polled', async () => {
  fake.addRepo('alex/read-only', { push: false }); await poller.refreshRepos();
  await poller.pollOnce(); fake.label('alex/read-only', 1, ALEX, 'otto'); fake.calls.length = 0;
  await poller.pollOnce();
  assert.equal(created.length, 0);
  assert.equal(fake.calls.filter((c) => c.path.startsWith('/repos/alex/read-only')).length, 0);
});

test('a second label on an issue with an open task does nothing', async () => {
  await poller.pollOnce(); fake.label(R, 1, ALEX, 'otto');
  await poller.pollOnce(); fake.unlabel(R, 1, ALEX, 'otto'); fake.label(R, 1, ALEX, 'otto');
  await poller.pollOnce();
  assert.deepEqual(created.map((t) => t.issue), [1]);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM tasks').get()!['n'], 1);
});

test('labels added while the control plane was down start after the restart', async () => {
  await poller.pollOnce(); fake.label(R, 7, ALEX, 'otto');
  const restarted = createPoller(sameDeps); await restarted.pollOnce(); assert.deepEqual(created.map((t) => t.issue), [7]);
});

test('the first poll after setup starts nothing for labels from before', async () => {
  fake.label(R, 8, ALEX, 'otto'); await poller.pollOnce(); assert.equal(created.length, 0);
  await poller.pollOnce(); assert.equal(created.length, 0); // and the cursor is past it, so the next poll starts nothing either
  fake.label(R, 9, ALEX, 'otto'); await poller.pollOnce(); assert.deepEqual(created.map((t) => t.issue), [9]);
});

test('the cursor moves past a label only once its task is written: an issue that cannot be read is tried again', async () => {
  await poller.pollOnce(); fake.label(R, 7, ALEX, 'otto');
  fake.failNext('GET', '/repos/alex/site/issues/7', 502);
  await poller.pollOnce(); assert.equal(created.length, 0);
  await poller.pollOnce(); assert.deepEqual(created.map((t) => t.issue), [7]);
  assert.equal(repoRow(R)!['events_cursor'], Math.max(...fake.state.repos[R]!.events.map((e) => e.id)));
});

test('a label on a pull request starts nothing and does not hold up the labels after it', async () => {
  await poller.pollOnce();
  fake.addPull(R, { number: 10, head: H1, branch: 'feature' }); fake.label(R, 10, ALEX, 'otto'); // GitHub answers 404 for it as an issue here
  fake.label(R, 11, ALEX, 'otto');
  await poller.pollOnce(); assert.deepEqual(created.map((t) => t.issue), [11]);
  fake.route('GET', '/repos/:o/:r/issues/12', () => ({ status: 200, body: { number: 12, title: 'A PR', body: '', user: { id: ALEX }, pull_request: { url: 'x' } } }));
  fake.label(R, 12, ALEX, 'otto'); // GitHub's issues API also answers for a PR, marked pull_request
  await poller.pollOnce(); assert.deepEqual(created.map((t) => t.issue), [11]);
});

test('events in a shape GitHub should not send start nothing and stop nothing', async () => {
  await poller.pollOnce();
  const junk = [null, 7, 'x', { id: 'nine', event: 'labeled' }, { id: -1, event: 'labeled', actor: { id: ALEX }, label: { name: 'otto' }, issue: { number: 3 } },
    { id: 1e6, event: 'labeled', actor: { id: String(ALEX) }, label: { name: 'otto' }, issue: { number: 3 } },
    { id: 1e6 + 1, event: 'labeled', actor: { id: ALEX }, label: null, issue: { number: 3 } },
    { id: 1e6 + 2, event: 'labeled', actor: { id: ALEX }, label: { name: 'otto' }, issue: { number: '3' } },
    { id: 1e6 + 3, event: 'labeled', actor: { id: ALEX }, label: { name: 'otto' }, issue: { number: 1.5 } },
    { id: 1e6 + 4, event: 'labeled', actor: { id: ALEX }, label: { name: 'otto' }, issue: { number: 4 } }]; // the control case
  fake.route('GET', '/repos/:o/:r/issues/events', () => ({ status: 200, body: junk }));
  fake.addIssue(R, { number: 4, authorId: ALEX, title: 'Four', body: '' });
  await poller.pollOnce(); assert.deepEqual(created.map((t) => t.issue), [4]);
  assert.equal(repoRow(R)!['events_cursor'], 1e6 + 4);
});

test('an issue\'s text is cut before it is stored', async () => {
  await poller.pollOnce(); fake.addIssue(R, { number: 1, authorId: OUTSIDER, title: 'Long', body: 'é'.repeat(ISSUE_TEXT_MAX_BYTES) }); fake.label(R, 1, ALEX, 'otto');
  await poller.pollOnce();
  const text = String(db.prepare('SELECT text FROM tasks').get()!['text']);
  assert.ok(Buffer.byteLength(text) <= ISSUE_TEXT_MAX_BYTES && text.startsWith('Long\n\né') && !text.includes('�'));
});

// ---- the rate limit, ETags and the guard

test('polls send ETags and wait under the rate-limit floor', async () => {
  await poller.pollOnce(); fake.calls.length = 0;
  await poller.pollOnce();
  const events = fake.calls.filter((c) => c.path.startsWith('/repos/alex/site/issues/events'));
  assert.equal(events.length, 1); assert.ok(events[0]!.headers['if-none-match']);

  const reset = Math.floor(clock.now() / 1000) + 60;
  fake.setRateLimit(900, 5000, reset); await poller.pollOnce(); // the client learns the limit from this poll's answers
  fake.label(R, 1, ALEX, 'otto'); fake.calls.length = 0;
  await poller.pollOnce(); assert.equal(fake.calls.length, 0); assert.equal(created.length, 0);
  fake.setRateLimit(4990, 5000, reset + 3600); runActive(clock, control, 61_000); // past the reset: polling goes on
  await poller.pollOnce(); assert.deepEqual(created.map((t) => t.issue), [1]);
});

test('nothing is polled while locked down', async () => {
  fake.label(R, 1, ALEX, 'otto'); mergingTask();
  guard.locked = true; await poller.pollOnce(); await poller.refreshRepos();
  assert.equal(fake.calls.length, 0); assert.deepEqual(gateTicks, []);
  // The poller asks the guard itself, before it asks the client for anything (the client would refuse each request too).
  let asked = 0;
  const counted = createPoller({ ...sameDeps, gh: { request: (...a) => { asked += 1; return gh.request(...a); }, repos: () => { asked += 1; return gh.repos(); },
    pollAllowed: () => gh.pollAllowed(), tokenEnds: () => gh.tokenEnds() } });
  await counted.pollOnce(); await counted.refreshRepos(); assert.equal(asked, 0);
});

test('while paused, polling still reads and a label still makes its task, which waits; nothing is written to GitHub', async () => {
  await poller.pollOnce(); fake.label(R, 1, ALEX, 'otto');
  guard.paused = true; await poller.pollOnce();
  assert.deepEqual(created.map((t) => t.issue), [1]);
  assert.ok(fake.calls.length > 0); assert.deepEqual(writes(), []);
});

test('a lock down half way through a poll stops it quietly', async () => {
  fake.addRepo('alex/blog'); await poller.refreshRepos(); await poller.pollOnce(); fake.calls.length = 0;
  fake.route('GET', '/repos/alex/blog/issues/events', () => { guard.locked = true; return { status: 200, body: [] }; }); // alex/blog is polled first
  await poller.pollOnce();
  assert.deepEqual(fake.calls.map((c) => c.path.split('?')[0]), ['/repos/alex/blog/issues/events']);
  assert.deepEqual(openOf('github_poll_failed'), []);
});

test('a repo GitHub keeps failing on raises one notice, polling never throws, and an answer clears it', async () => {
  await poller.pollOnce();
  const failingPoll = async () => { fake.failNext('GET', '/repos/alex/site/issues/events', 502); await poller.pollOnce(); };
  await failingPoll(); assert.deepEqual(openOf('github_poll_failed'), []); // one failure is not a lasting one
  for (let ms = 0; ms < POLL_FAIL_NOTICE_MS; ms += POLL_MS) { runActive(clock, control, POLL_MS); await failingPoll(); }
  assert.equal(openOf('github_poll_failed').length, 1);
  await poller.pollOnce(); assert.deepEqual(openOf('github_poll_failed'), []);
});

// ---- PR heads and the gate

test('a new push on a task\'s PR moves its head and refreshes its cards', async () => {
  const taskId = mergingTask(); const card = mergeCard(taskId); approveFaceId(decisions, card);
  const oldNonce = decisions.get(card)!.nonce;
  await poller.pollOnce(); assert.deepEqual(headMoved, []); assert.equal(decisions.get(card)!.nonce, oldNonce); // the same head changes nothing
  fake.setHead(R, 9, H2); await poller.pollOnce();
  assert.deepEqual(headMoved, [[taskId, H2]]); assert.notEqual(decisions.get(card)!.nonce, oldNonce);
  assert.deepEqual([decisions.get(card)!.state, decisions.get(card)!.head], ['open', H2]); // the approval for H1 is void
  assert.equal(decisions.unusedApproval(card), null);
  const t = db.prepare('SELECT head, state FROM tasks WHERE id = ?').get(taskId)!;
  assert.deepEqual([t['head'], t['state']], [H2, 'working']);
});

test('a PR head the queue does not take refreshes no card', async () => {
  const taskId = mergingTask(); const card = mergeCard(taskId); const oldNonce = decisions.get(card)!.nonce;
  fake.setHead(R, 9, 'not a sha'); await poller.pollOnce();
  assert.equal(decisions.get(card)!.nonce, oldNonce);
  assert.equal(db.prepare('SELECT head FROM tasks WHERE id = ?').get(taskId)!['head'], H1);
});

test('the gate looks at each repo with a task in merging', async () => {
  fake.addRepo('alex/blog'); await poller.refreshRepos();
  await poller.pollOnce(); assert.deepEqual(gateTicks, []);
  mergingTask(); await poller.pollOnce(); assert.deepEqual(gateTicks, [R]);
});

// ---- the repo list and the token

test('refreshRepos stores the repos Otto can push to, with the check-run App\'s installation or null', async () => {
  fake.addRepo('alex/no-app', { private: true }); fake.addRepo('alex/read-only', { push: false }); fake.addRepo('larch-org/shop', { installation: 8 });
  await poller.refreshRepos();
  const rows = db.prepare('SELECT full_name, installation, private FROM repos ORDER BY full_name').all().map((r) => [r['full_name'], r['installation'], r['private']]);
  assert.deepEqual(rows, [['alex/no-app', null, 1], ['alex/site', 7, 0], ['larch-org/shop', 8, 0]]);
  fake.state.repos[R]!.installation = null; // the App's list has not caught up: null is "not known yet", never final
  await poller.refreshRepos(); assert.equal(repoRow(R)!['installation'], 7);
});

test('refreshRepos stores no repo whose name GitHub sent in a shape a repo name cannot have', async () => {
  const repo = (full_name: string) => ({ full_name, private: false, owner: { login: 'alex' }, permissions: { push: true } });
  fake.route('GET', '/user/repos', (req) => ({ status: 200, body: req.owner === 'alex' ? [repo('alex/site'), repo('alex/..'), repo('alex/a/b'), repo('alex/x?y'), repo('alex/ok.repo')] : [] }));
  await poller.refreshRepos();
  assert.deepEqual(db.prepare('SELECT full_name FROM repos ORDER BY full_name').all().map((r) => r['full_name']), ['alex/ok.repo', 'alex/site']);
});

test('a repo that was listed and is gone pauses with token_revoked and raises one notice', async () => {
  await poller.refreshRepos(); fake.removeCollaborator('alex/site'); await poller.refreshRepos(); await poller.refreshRepos();
  assert.deepEqual(revokedOwners, ['alex']); assert.equal(notices.open().filter((n) => n.kind === 'repo_access_lost').length, 1);
  assert.ok(repoRow(R)!['lost_at']); // the row and its merge state stay, for when the account is added back
  fake.calls.length = 0; await poller.pollOnce(); assert.equal(fake.calls.length, 0); // a repo Otto cannot reach is not polled
  fake.state.repos[R]!.accessible = true; await poller.refreshRepos();
  assert.equal(repoRow(R)!['lost_at'], null); assert.deepEqual(openOf('repo_access_lost'), []); assert.deepEqual(revokedOwners, ['alex']);
});

test('a repo list GitHub cannot give keeps every repo, and refreshRepos never throws', async () => {
  fake.failNext('GET', '/user/repos', 502); await poller.refreshRepos();
  assert.deepEqual(revokedOwners, []); assert.equal(repoRow(R)!['lost_at'], null);
});

test('a token that ends within 14 days raises one notice, and a new end date clears it', async () => {
  fake.setTokenEnd('alex', new Date(clock.now() + OTTO_TOKEN_WARN_MS - 1).toISOString()); await poller.refreshRepos(); await poller.refreshRepos();
  assert.equal(notices.open().filter((n) => n.kind === 'otto_token_ending').length, 1);
  fake.setTokenEnd('alex', new Date(clock.now() + 90 * DAY_MS).toISOString()); await poller.refreshRepos();
  assert.equal(notices.open().filter((n) => n.kind === 'otto_token_ending').length, 0);
});
