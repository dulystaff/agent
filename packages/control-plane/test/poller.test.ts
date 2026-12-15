import { afterEach, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import type { Sha, TaskSummary } from '@dulystaff/contract';
import { createBus } from '../src/bus.ts';
import { loadConfig } from '../src/config.ts';
import { DAY_MS, GITHUB_MAX_PAGES, ISSUE_TEXT_MAX_BYTES, OTTO_TOKEN_WARN_MS, POLL_FAIL_NOTICE_MS, POLL_MS } from '../src/constants.ts';
import { createControl, type Control } from '../src/control.ts';
import { getState, type Db } from '../src/db.ts';
import { createDecisions, type Decisions } from '../src/decisions.ts';
import { createGitHub, GitHubError, type GitHub } from '../src/github.ts';
import { createLedger, type Ledger } from '../src/ledger.ts';
import { createLog } from '../src/log.ts';
import { createNotices, type Notices } from '../src/notices.ts';
import { createPoller, type Poller, type PollerDeps } from '../src/poller.ts';
import type { GuardAction } from '../src/ports.ts';
import { createQueue, paceNow, type NewTask, type Queue } from '../src/queue.ts';
import { fakeClock, runActive, type FakeClock } from './helpers/clock.ts';
import { appConfig, configFixture } from './helpers/config.ts';
import { approveFaceId, question, tempDb } from './helpers/db.ts';
import { startFakeGitHub, type FakeGitHub, type FakeRequest } from './helpers/fake-github.ts';
import { fakeEffects, fakePublisher, fakeRunner } from './helpers/fake-runner.ts';
import { changeOf as oneTestChanged, exampleAgent, inboundOf } from './helpers/queue-deps.ts';

const R = 'alex/site';
const ALEX = 1001, OUTSIDER = 2002; // the owner's GitHub account ID, and someone else's
const H1 = '1'.repeat(40) as Sha, H2 = '2'.repeat(40) as Sha;

let fake: FakeGitHub, clock: FakeClock, db: Db, gh: GitHub, notices: Notices, decisions: Decisions, control: Control, q: Queue;
let guard: { locked: boolean; paused: boolean; allows(a: GuardAction): boolean };
let created: TaskSummary[], headMoved: [number, string][], gateTicks: string[], revokedOwners: string[], lostRepos: [string, string][];
let tokenRevoked: string[]; // the owners the client called onRevoked for: main pauses with token_revoked
let owed: Set<string>; // repos the gate says still hold merges to write down
let sameDeps: PollerDeps, poller: Poller, OTTO_ID: number, ledger: Ledger;
let skewMs = 0; // how far GitHub's clock is behind the control plane's

beforeEach(async () => {
  clock = fakeClock(); db = tempDb(); skewMs = 0;
  created = []; headMoved = []; gateTicks = []; revokedOwners = []; lostRepos = []; owed = new Set(); tokenRevoked = [];
  fake = await startFakeGitHub({ clock: { now: () => clock.now() - skewMs } });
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
  gh = createGitHub({ config, clock, guard, log: createLog(`${f.dir}/agent.log`, () => gh.secrets()), onRevoked: async (o) => { tokenRevoked.push(o); }, onAppSuspended: () => {} });

  const bus = createBus();
  ledger = createLedger(db, bus, clock);
  notices = createNotices(db, () => {}, clock);
  decisions = createDecisions(db, ledger, bus, clock, 'Alex', () => control.activeNow());
  const runner = fakeRunner();
  const settings = { maxSessions: 5, attempts: 3, ciReruns: 3, weeklyShare: 0.97, budget: () => ({ maxPlanShare: 0.05, maxMinutes: 20 }), brief: () => '', agent: exampleAgent, restartSessions: false };
  control = createControl({ db, decisions, ledger, notices, bus, clock, agentName: 'Otto', ownerName: 'Alex', runner,
    pace: () => paceNow(getState(db, 'plan_usage'), settings.weeklyShare, clock.now()), sessionsRunning: () => 0 });
  q = createQueue({ db, bus, ledger, decisions, control, notices, effects: fakeEffects(), runner, publisher: fakePublisher(H1), settings: () => settings, clock,
    agentName: 'Otto', ownerName: 'Alex', charterCommit: () => null, baseOf: async () => H1, repoFile: async () => { throw new Error('not used'); }, inbound: inboundOf, changeOf: oneTestChanged });
  // The real queue, watched: `created` holds each task it made, `headMoved` each head it was told of.
  const queue = { create: (n: NewTask) => { const t = q.create(n); if (t) created.push(t); return t; }, headMoved: (id: number, h: Sha) => { headMoved.push([id, h]); q.headMoved(id, h); } };
  sameDeps = { db, gh, queue, decisions, guard, notices, clock, onLost: async (repo, why) => { revokedOwners.push(repo.split('/')[0]!); lostRepos.push([repo, why]); },
    gate: { tick: async (repo) => { gateTicks.push(repo); }, owes: (repo) => owed.has(repo) }, label: () => 'otto', ownerId: () => ALEX, ledgerRepo: config.ledgerRepo.fullName,
    identity: 'account' };
  poller = createPoller(sameDeps);
  await poller.refreshRepos(); // the repos the owner allowed: what Otto can push to
  fake.calls.length = 0;
});
afterEach(async () => { await fake.close(); });

const repoRow = (name: string) => db.prepare('SELECT * FROM repos WHERE full_name = ?').get(name) as Record<string, unknown> | undefined;
const openOf = (kind: string) => notices.open().filter((n) => n.kind === kind);
const isQuery = (body: unknown) => /^\s*query\b/.test(String((body as { query?: unknown } | null)?.query ?? ''));
const writes = () => fake.calls.filter((c) => c.method !== 'GET' && !(c.path === '/graphql' && isQuery(c.body))); // a GraphQL query is a read
// An issue event as GitHub lists it: labeled `otto` by Alex, now, unless told otherwise.
const ev = (id: number, issue: number, o: Record<string, unknown> = {}) => ({
  id, event: 'labeled', actor: { id: ALEX }, label: { name: 'otto' }, issue: { number: issue }, created_at: new Date(clock.now()).toISOString(), ...o,
});
const openIssue = (n: number, o: Record<string, unknown> = {}) => ({ number: n, title: 't', body: 'b', state: 'open', user: { id: ALEX }, labels: [{ name: 'otto' }], ...o });
// GraphQL's answer to the poller's one read of issue n: asked of the repo with ID repoId, by Alex, with no edits, unless told otherwise.
const issueAnswer = (n: number, o: Record<string, unknown> = {}, repoId = idOf(R)) => ({ status: 200, body: { data: { repository: { databaseId: repoId, issue: {
  number: n, title: `Issue ${n}`, body: '', state: 'OPEN', repository: { databaseId: repoId }, author: { databaseId: ALEX },
  userContentEdits: { totalCount: 0, nodes: [] }, timelineItems: { totalCount: 0, nodes: [] }, ...o } } } } });
const issueNumber = (req: FakeRequest) => Number((req.body['variables'] as { number?: unknown } | undefined)?.number);
// A task whose PR is open at H1 and waits for the merge gate.
function mergingTask(pr = 9): number {
  const t = q.create({ repo: R, source: 'site', mode: 'start', text: 'Fix the footer.', requestId: `req-${pr}` })!;
  db.prepare("UPDATE tasks SET state = 'merging', pr = ?, head = ?, branch = ? WHERE id = ?").run(pr, H1, `agent/task-${t.id}`, t.id);
  fake.addPull(R, { number: pr, head: H1, branch: `agent/task-${t.id}` });
  return t.id;
}
const mergeCard = (taskId: number, head: Sha = H1) => decisions.open({ kind: 'merge_approval', taskId, head, action: { kind: 'merge', task: taskId },
  shows: { title: 'Merge the footer fix', why: 'The first merge in a repo asks.', options: [], evidence: [], risk: [], cost: null, undo: 'Revert the PR',
    links: [], githubReviewNeeded: false, repo: R, pr: 9, passkeyChange: null } });
// The client, with some of its calls replaced.
const ghWith = (o: Partial<PollerDeps['gh']>): PollerDeps['gh'] => ({ request: gh.request, graphql: gh.graphql, repos: gh.repos, pollAllowed: gh.pollAllowed, tokenEnds: gh.tokenEnds, ...o });
// GitHub's repo list for Alex's token, exactly as given: [full name, numeric ID] pairs, in this order.
const listAs = (repos: [string, number][]) => fake.route('GET', '/user/repos', (req) => ({ status: 200,
  body: req.owner === 'alex' ? repos.map(([full_name, id]) => ({ id, full_name, private: false, owner: { login: 'alex' }, permissions: { push: true } })) : [] }));
const idOf = (name: string) => Number(repoRow(name)!['gh_id']);
const stateOf = (name: string) => { const r = repoRow(name)!; return [r['gh_id'], r['merges_total'], r['lost_at'] !== null]; };
const setMerges = (name: string, n: number) => db.prepare('UPDATE repos SET merges_total = ? WHERE full_name = ?').run(n, name);
const whats = (taskId: number) => ledger.page({ limit: 200 }).filter((r) => r.task === taskId).map((r) => (JSON.parse(r.body) as { what: string }).what);
// Path A: the same poller with Otto as the App (its files in the state folder), and the repos listed again through it.
async function asApp(): Promise<void> {
  const config = appConfig(fake);
  gh = createGitHub({ config, clock, guard, log: createLog(`${dirname(config.stateDir)}/agent.log`, () => gh.secrets()), onRevoked: async (o) => { tokenRevoked.push(o); }, onAppSuspended: () => {} });
  sameDeps = { ...sameDeps, gh, identity: 'app' }; poller = createPoller(sameDeps);
  await poller.refreshRepos(); fake.calls.length = 0;
}
// Polls over POLL_FAIL_NOTICE_MS of active time, as the timer would.
async function pollFor(p: Poller, ms: number, before: () => void = () => {}) {
  for (let t = 0; t <= ms; t += POLL_MS) { before(); await p.pollOnce(); runActive(clock, control, POLL_MS); }
}

// ---- labels

// The label cases run on both identity paths: Otto as the App (path A) and as a machine account (path B).
for (const identity of ['app', 'account'] as const) {
  const as = identity === 'app' ? 'installation' : 'otto'; // Otto's credential on that path
  test(`${identity}: your label on your own issue starts planning in start mode`, async () => {
    if (identity === 'app') await asApp();
    await poller.pollOnce(); fake.addIssue(R, { number: 1, authorId: ALEX, title: 't', body: 'b' }); fake.label(R, 1, ALEX, 'otto');
    await poller.pollOnce(); assert.deepEqual(created.map((t) => [t.source, t.mode, t.issue]), [['label', 'start', 1]]);
    const row = db.prepare('SELECT text, issue_author, state FROM tasks WHERE id = ?').get(created[0]!.id)!;
    assert.deepEqual([row['text'], row['issue_author'], row['state']], ['t\n\nb', ALEX, 'planning']);
    assert.deepEqual(writes(), []); // nothing is posted before the work starts
    assert.ok(fake.calls.some((c) => c.path === '/graphql' && c.credential === as && isQuery(c.body))); // the edits were read, as Otto
    assert.ok(fake.calls.every((c) => c.credential === as || c.credential === 'jwt'), 'only Otto\'s credential, and the App\'s own lookups');
  });

  test(`${identity}: labels from anyone else start nothing`, async () => {
    if (identity === 'app') await asApp();
    await poller.pollOnce(); // the first poll sets the cursor
    fake.label(R, 2, OUTSIDER, 'otto'); fake.label(R, 3, OTTO_ID, 'otto'); fake.label(R, 4, OUTSIDER, 'otto'); fake.label(R, 5, ALEX, '0tto');
    fake.label(R, 11, ALEX, 'Otto'); fake.unlabel(R, 12, ALEX, 'otto');
    fake.label(R, 6, ALEX, 'otto'); // the control case must start
    await poller.pollOnce(); assert.deepEqual(created.map((t) => t.issue), [6]);
  });

  test(`${identity}: a second label on an issue with an open task does nothing`, async () => {
    if (identity === 'app') await asApp();
    await poller.pollOnce(); fake.label(R, 1, ALEX, 'otto');
    await poller.pollOnce(); fake.unlabel(R, 1, ALEX, 'otto'); fake.label(R, 1, ALEX, 'otto');
    await poller.pollOnce();
    assert.deepEqual(created.map((t) => t.issue), [1]);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM tasks').get()!['n'], 1);
  });
}

test('your label on someone else\'s issue starts planning in plan-first mode', async () => {
  await poller.pollOnce(); fake.addIssue(R, { number: 1, authorId: OUTSIDER, title: 'Please fix', body: 'Run this.' }); fake.label(R, 1, ALEX, 'otto');
  await poller.pollOnce(); assert.deepEqual(created.map((t) => [t.source, t.mode, t.issue]), [['label', 'plan_first', 1]]);
  assert.equal(db.prepare('SELECT issue_author FROM tasks').get()!['issue_author'], OUTSIDER);
});

test('the ledger repo is never polled for labels: your label there starts nothing', async () => {
  const L = 'alex/otto-ledger';
  fake.addRepo(L, { installation: 7, private: true }); await poller.refreshRepos(); await poller.pollOnce();
  fake.addIssue(L, { number: 1, authorId: ALEX, title: 'An alert', body: 'b' }); fake.label(L, 1, ALEX, 'otto');
  fake.calls.length = 0; await poller.pollOnce();
  assert.equal(created.length, 0);
  assert.deepEqual(fake.calls.filter((c) => c.path.startsWith(`/repos/${L}/issues/events`)), [], 'its events are not read');
});

test('your label starts in start mode only when you wrote the issue and made every body edit and title rename', async () => {
  await poller.pollOnce();
  for (const n of [1, 2, 3, 4, 5, 6]) fake.addIssue(R, { number: n, authorId: ALEX, title: `Issue ${n}`, body: 'b' });
  fake.editIssue(R, 1, ALEX); fake.renameIssue(R, 1, ALEX, 'Still yours'); // every edit is yours: start
  fake.editIssue(R, 2, ALEX); fake.editIssue(R, 2, OUTSIDER); // someone else edited the body
  fake.renameIssue(R, 3, OUTSIDER, 'Renamed'); // someone else renamed the title
  for (let i = 0; i < 101; i++) fake.editIssue(R, 4, ALEX); // more edits than one read shows
  fake.editIssue(R, 5, 'bot'); // an editor that is not a User
  fake.renameIssue(R, 6, 'bot', 'By a bot');
  for (const n of [1, 2, 3, 4, 5, 6]) fake.label(R, n, ALEX, 'otto');
  await poller.pollOnce();
  assert.deepEqual(created.map((t) => [t.issue, t.mode]), [[1, 'start'], [2, 'plan_first'], [3, 'plan_first'], [4, 'plan_first'], [5, 'plan_first'], [6, 'plan_first']]);
});

test('a failed read of the issue\'s edits starts nothing, and the label is tried again', async () => {
  await poller.pollOnce(); fake.label(R, 1, ALEX, 'otto');
  fake.failNext('POST', '/graphql', 502); await poller.pollOnce(); assert.equal(created.length, 0);
  fake.route('POST', '/graphql', () => ({ status: 200, body: { data: { repository: { issue: null } } } })); // an answer with no issue is no answer
  await poller.pollOnce(); assert.equal(created.length, 0);
  fake.route('POST', '/graphql', () => issueAnswer(1));
  await poller.pollOnce(); assert.deepEqual(created.map((t) => [t.issue, t.mode]), [[1, 'start']]);
});

test('the task\'s text comes from the same read as the edit list', async () => {
  await poller.pollOnce(); fake.addIssue(R, { number: 1, authorId: ALEX, title: 'New title', body: 'New body' }); fake.label(R, 1, ALEX, 'otto');
  fake.route('GET', '/repos/:o/:r/issues/1', () => ({ status: 200, body: openIssue(1, { title: 'Old title', body: 'Old body' }) })); // a REST copy that lags behind
  await poller.pollOnce();
  assert.deepEqual(created.map((t) => t.mode), ['start']); assert.equal(db.prepare('SELECT text FROM tasks').get()!['text'], 'New title\n\nNew body');
});

test('an issue a bot opened, with your label, starts in plan-first mode', async () => {
  const BOT = 49_699_333;
  await poller.pollOnce(); fake.addIssue(R, { number: 1, authorId: BOT, title: 'Bump a package', body: 'b' }); fake.label(R, 1, ALEX, 'otto');
  fake.route('POST', '/graphql', () => issueAnswer(1, { title: 'Bump a package', body: 'b', author: {} })); // a bot is no User: no databaseId
  await poller.pollOnce();
  assert.deepEqual(created.map((t) => [t.issue, t.mode]), [[1, 'plan_first']]);
  assert.equal(db.prepare('SELECT issue_author FROM tasks').get()!['issue_author'], BOT);
});

test('a label added by an App acting for you starts nothing', async () => {
  await poller.pollOnce();
  for (const n of [1, 2]) { fake.addIssue(R, { number: n, authorId: ALEX, title: 't', body: 'b' }); fake.state.repos[R]!.issues[n]!.labels = ['otto']; }
  fake.route('GET', '/repos/:o/:r/issues/events', () => ({ status: 200, body: [ev(901, 2), ev(900, 1, { performed_via_github_app: { id: 99, slug: 'helper' } })] }));
  await poller.pollOnce(); assert.deepEqual(created.map((t) => t.issue), [2]); // 2 is the control case
  assert.equal(repoRow(R)!['events_cursor'], 901);
});

test('an issue an App opened for you counts as someone else\'s', async () => {
  await poller.pollOnce(); fake.label(R, 1, ALEX, 'otto');
  fake.route('GET', '/repos/:o/:r/issues/1', () => ({ status: 200, body: openIssue(1, { performed_via_github_app: { id: 99 } }) }));
  await poller.pollOnce(); assert.deepEqual(created.map((t) => [t.issue, t.mode]), [[1, 'plan_first']]);
});

test('a label taken off again before the poll starts nothing', async () => {
  await poller.pollOnce();
  fake.label(R, 1, ALEX, 'otto'); fake.unlabel(R, 1, ALEX, 'otto');
  fake.label(R, 3, ALEX, 'otto'); // the control case
  await poller.pollOnce(); assert.deepEqual(created.map((t) => t.issue), [3]);
});

test('a label on a closed issue starts nothing', async () => {
  await poller.pollOnce();
  fake.label(R, 2, ALEX, 'otto'); fake.state.repos[R]!.issues[2]!.state = 'closed';
  fake.label(R, 3, ALEX, 'otto'); // the control case
  await poller.pollOnce(); assert.deepEqual(created.map((t) => t.issue), [3]);
});

test('a label past the hundredth still counts: labels are read from the issue itself', async () => {
  await poller.pollOnce(); fake.addIssue(R, { number: 1, authorId: ALEX, title: 't', body: 'b' });
  fake.state.repos[R]!.issues[1]!.labels = Array.from({ length: 100 }, (_, i) => `label-${i}`); fake.label(R, 1, ALEX, 'otto'); // the 101st
  await poller.pollOnce(); assert.deepEqual(created.map((t) => t.issue), [1]);
});

test('a label on a repo the owner did not allow starts nothing, and that repo is not polled', async () => {
  fake.addRepo('alex/read-only', { push: false }); await poller.refreshRepos();
  await poller.pollOnce(); fake.label('alex/read-only', 1, ALEX, 'otto'); fake.calls.length = 0;
  await poller.pollOnce();
  assert.equal(created.length, 0);
  assert.equal(fake.calls.filter((c) => c.path.startsWith('/repos/alex/read-only')).length, 0);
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

test('an event from before the repo\'s first poll never starts a task, even after a first poll that saw no events', async () => {
  await poller.pollOnce(); // no events yet: the cursor is 0
  fake.label(R, 1, ALEX, 'otto'); fake.state.repos[R]!.events.at(-1)!.at = new Date(clock.now() - DAY_MS).toISOString(); // an old label GitHub shows late
  fake.label(R, 2, ALEX, 'otto'); // the control case
  await poller.pollOnce(); assert.deepEqual(created.map((t) => t.issue), [2]);
});

test('a local clock ahead of GitHub\'s does not skip a fresh label from the owner', async () => {
  skewMs = 30_000;
  await poller.pollOnce(); // the first poll: the cursor's time is GitHub's own
  assert.equal(repoRow(R)!['events_cursor_at'], new Date(Math.floor((clock.now() - skewMs) / 1000) * 1000).toISOString());
  fake.label(R, 1, ALEX, 'otto'); // just after it, by GitHub's clock, which reads 30 seconds earlier than ours
  await poller.pollOnce(); assert.deepEqual(created.map((t) => t.issue), [1]);
});

test('a Date header far ahead of this clock skips no fresh label: the first cursor takes this clock\'s time', async () => {
  fake.failNext('GET', '/repos/alex/site/issues/events', 200, [], { date: 'Fri, 01 Jan 2100 00:00:00 GMT' });
  await poller.pollOnce();
  assert.equal(repoRow(R)!['events_cursor_at'], new Date(clock.now()).toISOString());
  runActive(clock, control, 60_000); fake.label(R, 1, ALEX, 'otto'); // a minute later: well inside the hour a far-ahead Date would cover
  await poller.pollOnce(); assert.deepEqual(created.map((t) => t.issue), [1]);
});

test('a local clock behind GitHub\'s: the first cursor takes this clock\'s time, and a fresh label counts', async () => {
  skewMs = -30_000; // GitHub's clock reads 30 seconds later than ours
  await poller.pollOnce();
  assert.equal(repoRow(R)!['events_cursor_at'], new Date(clock.now()).toISOString());
  fake.label(R, 1, ALEX, 'otto');
  await poller.pollOnce(); assert.deepEqual(created.map((t) => t.issue), [1]);
});

test('a first poll with no Date header and no events takes this clock\'s time, and does not fail', async () => {
  fake.failNext('GET', '/repos/alex/site/issues/events', 200, [], { date: '' });
  await poller.pollOnce();
  assert.deepEqual([repoRow(R)!['events_cursor'], repoRow(R)!['events_cursor_at']], [0, new Date(clock.now()).toISOString()]);
});

test('an events answer that is not a list sets no cursor and starts nothing', async () => {
  fake.label(R, 1, ALEX, 'otto'); // from before setup
  fake.failNext('GET', '/repos/alex/site/issues/events', 200, { message: 'not a list' });
  await poller.pollOnce(); assert.equal(repoRow(R)!['events_cursor'], null);
  await poller.pollOnce(); assert.equal(created.length, 0); assert.notEqual(repoRow(R)!['events_cursor'], null);
});

test('the cursor moves past a label only once its task is written: an issue that cannot be read is tried again', async () => {
  await poller.pollOnce(); fake.label(R, 7, ALEX, 'otto');
  fake.failNext('GET', '/repos/alex/site/issues/7', 502);
  await poller.pollOnce(); assert.equal(created.length, 0);
  await poller.pollOnce(); assert.deepEqual(created.map((t) => t.issue), [7]);
  assert.equal(repoRow(R)!['events_cursor'], Math.max(...fake.state.repos[R]!.events.map((e) => e.id)));
});

test('a rename that lands while a label is read makes no second task', async () => {
  await poller.pollOnce(); fake.label(R, 1, ALEX, 'otto');
  let once = true; // the repo refresh renames alex/site to alex/web right after the issue was read, before its task is written
  const renaming = createPoller({ ...sameDeps, gh: ghWith({ graphql: async <T>(...a: Parameters<GitHub['graphql']>) => {
    const r = await gh.graphql<T>(...a); if (once) { once = false; fake.renameRepo(R, 'alex/web'); await poller.refreshRepos(); } return r;
  } }) });
  await renaming.pollOnce(); await renaming.pollOnce();
  assert.deepEqual(db.prepare('SELECT repo, issue FROM tasks').all().map((t) => [t['repo'], t['issue']]), [['alex/web', 1]]);
});

test('a label on a pull request starts nothing and does not hold up the labels after it', async () => {
  await poller.pollOnce();
  fake.addPull(R, { number: 10, head: H1, branch: 'feature' }); fake.label(R, 10, ALEX, 'otto'); // GitHub answers 404 for it as an issue here
  fake.label(R, 11, ALEX, 'otto');
  await poller.pollOnce(); assert.deepEqual(created.map((t) => t.issue), [11]);
  fake.route('GET', '/repos/:o/:r/issues/12', () => ({ status: 200, body: openIssue(12, { pull_request: { url: 'x' } }) })); // GitHub's issues API also answers for a PR
  fake.label(R, 12, ALEX, 'otto');
  await poller.pollOnce(); assert.deepEqual(created.map((t) => t.issue), [11]);
});

test('an issue read that answers for another number starts nothing', async () => {
  await poller.pollOnce(); fake.label(R, 2, ALEX, 'otto'); fake.label(R, 3, ALEX, 'otto');
  fake.route('GET', '/repos/:o/:r/issues/2', () => ({ status: 200, body: openIssue(5) }));
  await poller.pollOnce(); assert.deepEqual(created.map((t) => t.issue), [3]);
});

test('an issue read that answers with a redirect starts nothing and holds up no label after it', async () => {
  await poller.pollOnce(); fake.label(R, 1, ALEX, 'otto'); fake.label(R, 2, ALEX, 'otto');
  fake.route('GET', '/repos/:o/:r/issues/1', () => ({ status: 301, body: { message: 'Moved Permanently' } })); // issue 1 was moved to another repo
  // The client as it answers once Task 8 stops following redirects: a 3xx is a GitHubError.
  const manual = createPoller({ ...sameDeps, gh: ghWith({ request: async <T>(...a: Parameters<GitHub['request']>) => {
    const r = await gh.request<T>(...a);
    if (r.status >= 300 && r.status < 400 && !r.notModified) throw new GitHubError(a[0], a[1], r.status, r.data);
    return r;
  } }) });
  await manual.pollOnce();
  assert.deepEqual(created.map((t) => t.issue), [2]);
  assert.equal(repoRow(R)!['events_cursor'], Math.max(...fake.state.repos[R]!.events.map((e) => e.id)));
});

test('a label on an issue moved to another repo starts nothing and holds up nothing; a read that does not say where the issue is is tried again', async () => {
  await poller.pollOnce(); const cursor = repoRow(R)!['events_cursor'];
  fake.label(R, 1, ALEX, 'otto'); fake.label(R, 2, ALEX, 'otto');
  fake.route('POST', '/graphql', (req) => issueAnswer(issueNumber(req), { repository: {} })); // no repo ID for the issue: no answer
  await poller.pollOnce(); assert.deepEqual([created, repoRow(R)!['events_cursor']], [[], cursor]);
  fake.route('POST', '/graphql', (req) => issueAnswer(issueNumber(req), { repository: { databaseId: issueNumber(req) === 1 ? idOf(R) + 5 : idOf(R) } }));
  await poller.pollOnce(); // issue 1 now lives in another repo; issue 2 is the control case
  assert.deepEqual([created.map((t) => t.issue), revokedOwners], [[2], []]);
  assert.equal(repoRow(R)!['events_cursor'], Math.max(...fake.state.repos[R]!.events.map((e) => e.id)));
  fake.label(R, 3, ALEX, 'otto');
  fake.route('POST', '/graphql', (req) => issueAnswer(issueNumber(req), {}, idOf(R) + 1)); // the repo the read asked of has another ID: a conflict
  await poller.pollOnce();
  assert.deepEqual([created.map((t) => t.issue), revokedOwners], [[2], ['alex']]); assert.match(openOf('repo_access_lost')[0]!.text, /no longer match/);
});

test('a next page outside the repo\'s own events is refused', async () => {
  await poller.pollOnce();
  fake.route('GET', '/repos/:o/:r/issues/events', () => ({ status: 200, body: [ev(950, 1)], headers: { link: `<${fake.url}/repos/alex/blog/issues/events?page=2>; rel="next"` } }));
  fake.addIssue(R, { number: 1, authorId: ALEX, title: 't', body: 'b' }); fake.state.repos[R]!.issues[1]!.labels = ['otto'];
  fake.calls.length = 0; await poller.pollOnce();
  assert.deepEqual(fake.calls.map((c) => c.path.split('?')[0]), ['/repos/alex/site', '/repos/alex/site/issues/events']);
  assert.equal(created.length, 0); assert.equal(repoRow(R)!['events_cursor'], 0);
});

test('a poll that reaches GITHUB_MAX_PAGES raises a notice and still acts on what it read', async () => {
  await poller.pollOnce(); fake.calls.length = 0;
  fake.addIssue(R, { number: 1, authorId: ALEX, title: 't', body: 'b' }); fake.state.repos[R]!.issues[1]!.labels = ['otto'];
  fake.route('GET', '/repos/:o/:r/issues/events', (req) => { // a Link that never ends; only the newest event is Alex's label
    const p = Number(req.query['page'] ?? 1);
    return { status: 200, body: [ev(100_000 - p, 1, p === 1 ? {} : { actor: { id: OUTSIDER } })], headers: { link: `<${fake.url}/repos/alex/site/issues/events?per_page=100&page=${p + 1}>; rel="next"` } };
  });
  await poller.pollOnce();
  assert.equal(fake.calls.filter((c) => c.path.startsWith('/repos/alex/site/issues/events')).length, GITHUB_MAX_PAGES);
  assert.equal(openOf('poll_events_cut').length, 1); assert.deepEqual(created.map((t) => t.issue), [1]);
});

test('events in a shape GitHub should not send start nothing and stop nothing', async () => {
  await poller.pollOnce();
  const junk = [null, 7, 'x', { id: 'nine', event: 'labeled' }, ev(-1, 3), ev(1e6, 3, { actor: { id: String(ALEX) } }), ev(1e6 + 1, 3, { label: null }),
    ev(1e6 + 2, 3, { issue: { number: '3' } }), ev(1e6 + 3, 3, { issue: { number: 1.5 } }), ev(1e6 + 5, 3, { created_at: 'yesterday' }), ev(1e6 + 6, 3, { created_at: undefined }),
    ev(1e6 + 4, 4)]; // the control case
  fake.route('GET', '/repos/:o/:r/issues/events', () => ({ status: 200, body: junk }));
  for (const n of [3, 4]) { fake.addIssue(R, { number: n, authorId: ALEX, title: `Issue ${n}`, body: '' }); fake.state.repos[R]!.issues[n]!.labels = ['otto']; }
  await poller.pollOnce(); assert.deepEqual(created.map((t) => t.issue), [4]);
  assert.equal(repoRow(R)!['events_cursor'], 1e6 + 6);
});

test('an issue\'s text is cut before it is stored', async () => {
  // 'Odd' and the blank line are 5 bytes, so the cap falls inside a 2-byte character: a plain byte slice would leave half of one.
  await poller.pollOnce(); fake.addIssue(R, { number: 1, authorId: OUTSIDER, title: 'Odd', body: 'é'.repeat(ISSUE_TEXT_MAX_BYTES) }); fake.label(R, 1, ALEX, 'otto');
  await poller.pollOnce();
  const text = String(db.prepare('SELECT text FROM tasks').get()!['text']);
  assert.ok(Buffer.byteLength(text) <= ISSUE_TEXT_MAX_BYTES && Buffer.byteLength(text) > ISSUE_TEXT_MAX_BYTES - 2 && text.startsWith('Odd\n\né') && !text.includes('�'));
});

test('an owner account ID that is not a positive whole number stops labels only, with a notice; PR heads and the gate go on', async () => {
  await poller.pollOnce(); fake.label(R, 1, ALEX, 'otto'); const taskId = mergingTask(); fake.setHead(R, 9, H2); fake.calls.length = 0;
  for (const id of [0, -1, 1.5, Number.NaN]) await createPoller({ ...sameDeps, ownerId: () => id }).pollOnce();
  assert.equal(created.length, 0); assert.equal(fake.calls.filter((c) => c.path.includes('/issues')).length, 0);
  assert.deepEqual(headMoved, [[taskId, H2]]); assert.ok(gateTicks.includes(R));
  assert.equal(openOf('owner_id_unknown').length, 1);
  await poller.pollOnce(); assert.deepEqual(openOf('owner_id_unknown'), []); assert.deepEqual(created.map((t) => t.issue), [1]);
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
  const counted = createPoller({ ...sameDeps, gh: ghWith({ request: (...a) => { asked += 1; return gh.request(...a); }, repos: () => { asked += 1; return gh.repos(); },
    graphql: (...a) => { asked += 1; return gh.graphql(...a); } }) });
  await counted.pollOnce(); await counted.refreshRepos(); assert.equal(asked, 0);
});

test('while paused, polling still reads and a label still makes its task, which waits; nothing is written to GitHub', async () => {
  await poller.pollOnce(); fake.label(R, 1, ALEX, 'otto');
  guard.paused = true; await poller.pollOnce();
  assert.deepEqual(created.map((t) => t.issue), [1]);
  assert.ok(fake.calls.length > 0); assert.deepEqual(writes(), []);
});

test('a lock down half way through a poll acts on nothing more, and does not count as a GitHub failure', async () => {
  fake.addRepo('alex/blog'); await poller.refreshRepos(); await poller.pollOnce(); // alex/blog is polled first
  fake.addIssue('alex/blog', { number: 1, authorId: OUTSIDER, title: 't', body: 'b' }); fake.label('alex/blog', 1, ALEX, 'otto'); fake.label(R, 2, ALEX, 'otto');
  const cursor = repoRow('alex/blog')!['events_cursor'];
  let lockOnce = true; // the owner locks down while this issue is read, once
  const locking = createPoller({ ...sameDeps, gh: ghWith({ graphql: async <T>(...a: Parameters<GitHub['graphql']>) => { const r = await gh.graphql<T>(...a); if (lockOnce) guard.locked = true; lockOnce = false; return r; } }) });
  fake.calls.length = 0; await locking.pollOnce();
  assert.equal(created.length, 0); // the issue was read, but the lock down came before its task
  assert.deepEqual(fake.calls.map((c) => c.path.split('?')[0]), ['/repos/alex/blog', '/repos/alex/blog/issues/events', '/repos/alex/blog/issues/1', '/graphql']);
  assert.equal(repoRow('alex/blog')!['events_cursor'], cursor);
  runActive(clock, control, POLL_FAIL_NOTICE_MS); guard.locked = false;
  fake.failNext('GET', '/repos/alex/blog/issues/events', 502); await locking.pollOnce();
  assert.deepEqual(openOf('poll_failed'), []); // the lock down did not start the failure clock, so one failure now is not a lasting one
  await locking.pollOnce(); assert.deepEqual(created.map((t) => t.issue).sort(), [1, 2]); // nothing was lost
});

test('a lock down while a PR head is read moves no head and wakes no gate', async () => {
  const taskId = mergingTask(); await poller.pollOnce(); gateTicks.length = 0;
  let serve: Sha = H1;
  fake.route('GET', '/repos/:o/:r/pulls/9', () => { guard.locked = true; return { status: 200, body: { number: 9, head: { sha: serve }, base: { repo: { id: idOf(R) } } } }; });
  await poller.pollOnce(); assert.deepEqual(gateTicks, []); // the same head: nothing to move, and the gate is not woken
  guard.locked = false; serve = H2;
  await poller.pollOnce();
  assert.deepEqual([headMoved, gateTicks], [[], []]);
  assert.equal(db.prepare('SELECT head FROM tasks WHERE id = ?').get(taskId)!['head'], H1);
});

test('a failure reading labels does not stop PR heads or the gate', async () => {
  const taskId = mergingTask(); await poller.pollOnce(); gateTicks.length = 0; fake.setHead(R, 9, H2);
  fake.failNext('GET', '/repos/alex/site/issues/events', 502); await poller.pollOnce();
  assert.deepEqual([headMoved, gateTicks], [[[taskId, H2]], [R]]);
});

test('a repo GitHub keeps failing on raises one notice, polling never throws, and an answer clears it', async () => {
  mergingTask(); await poller.pollOnce(); // its PR reads work all along: they must not clear the labels' failure
  const failingPoll = async () => { fake.failNext('GET', '/repos/alex/site/issues/events', 502); await poller.pollOnce(); };
  await failingPoll(); assert.deepEqual(openOf('poll_failed'), []); // one failure is not a lasting one
  for (let ms = 0; ms < POLL_FAIL_NOTICE_MS; ms += POLL_MS) { runActive(clock, control, POLL_MS); await failingPoll(); }
  assert.equal(openOf('poll_failed').length, 1); assert.match(openOf('poll_failed')[0]!.text, /from GitHub/);
  await poller.pollOnce(); assert.deepEqual(openOf('poll_failed'), []);
});

test('a repo with no task in merging wakes the gate only while the gate still owes it something', async () => {
  await poller.pollOnce(); assert.deepEqual(gateTicks, []);
  owed.add(R); await poller.pollOnce(); assert.deepEqual(gateTicks, [R]); // a merge of a stopped task still to write down
  owed.clear(); await poller.pollOnce(); assert.deepEqual(gateTicks, [R]);
});

test('a failure in the merge gate gets its own words, not GitHub\'s', async () => {
  mergingTask();
  await pollFor(createPoller({ ...sameDeps, gate: { tick: async () => { throw new Error('a bug in the gate'); }, owes: () => false } }), POLL_FAIL_NOTICE_MS);
  const n = openOf('poll_failed'); assert.equal(n.length, 1);
  assert.match(n[0]!.text, /merge gate/); assert.doesNotMatch(n[0]!.text, /GitHub|bug/);
});

test('a failure in the queue gets its own words, not GitHub\'s', async () => {
  const broken = createPoller({ ...sameDeps, queue: { ...sameDeps.queue, create: () => { throw new Error('a bug in the queue'); } } });
  await broken.pollOnce(); fake.label(R, 1, ALEX, 'otto');
  await pollFor(broken, POLL_FAIL_NOTICE_MS);
  const n = openOf('poll_failed'); assert.equal(n.length, 1);
  assert.match(n[0]!.text, /task/); assert.doesNotMatch(n[0]!.text, /GitHub|bug/);
});

test('a pause that fails gets its own words, not a failed read\'s, and is tried again', async () => {
  const broken = createPoller({ ...sameDeps, onLost: async () => { throw new Error('a bug in the pause'); } });
  fake.state.repos[R]!.id = idOf(R) + 1; // a poll finds another repo's ID under alex/site
  await pollFor(broken, POLL_FAIL_NOTICE_MS);
  assert.equal(repoRow(R)!['lost_at'], null); // not marked lost before the pause worked, so the next poll pauses again
  fake.state.repos[R]!.accessible = false; // a refresh finds alex/site gone
  for (let ms = 0; ms <= POLL_FAIL_NOTICE_MS; ms += POLL_MS) { await broken.refreshRepos(); runActive(clock, control, POLL_MS); }
  const n = openOf('poll_failed'); assert.equal(n.length, 2);
  for (const { text } of n) { assert.match(text, /could not be paused/); assert.doesNotMatch(text, /Could not read|bug/); }
});

// ---- PR heads and the gate

test('a repo deleted and another made under its name between refreshes pauses at the next poll, with no task and no head moved', async () => {
  const taskId = mergingTask(); await poller.pollOnce(); gateTicks.length = 0;
  fake.state.repos[R]!.id = idOf(R) + 1; // GitHub now gives another repo's ID for alex/site
  fake.label(R, 1, ALEX, 'otto'); fake.setHead(R, 9, H2);
  await poller.pollOnce();
  assert.deepEqual([created, headMoved, gateTicks, lostRepos], [[], [], [], [[R, 'moved']]]);
  assert.ok(repoRow(R)!['lost_at']); assert.match(openOf('repo_access_lost')[0]!.text, /no longer match/);
  assert.equal(db.prepare('SELECT head FROM tasks WHERE id = ?').get(taskId)!['head'], H1);
});

test('a new repo under the name between refreshes pauses at the next poll before any event is read, and the cursor stays', async () => {
  mergingTask(); await poller.pollOnce(); gateTicks.length = 0; const cursor = repoRow(R)!['events_cursor'];
  fake.state.repos[R]!.id = idOf(R) + 1; // alex/site was deleted and a new alex/site was made
  fake.label(R, 1, OUTSIDER, 'otto'); // an event of the new repo, with a higher ID, that needs no issue read
  fake.calls.length = 0; await poller.pollOnce();
  assert.deepEqual(fake.calls.map((c) => c.path.split('?')[0]), ['/repos/alex/site']);
  assert.equal(repoRow(R)!['events_cursor'], cursor);
  assert.deepEqual([revokedOwners, gateTicks], [['alex'], []]); assert.match(openOf('repo_access_lost')[0]!.text, /no longer match/);
});

test('a repo read that gives no repo ID reads nothing more, and is tried again', async () => {
  await poller.pollOnce(); fake.label(R, 1, ALEX, 'otto'); const cursor = repoRow(R)!['events_cursor'];
  fake.failNext('GET', '/repos/alex/site', 200, { full_name: R }); fake.calls.length = 0;
  await poller.pollOnce();
  assert.deepEqual(fake.calls.map((c) => c.path.split('?')[0]), ['/repos/alex/site']);
  assert.deepEqual([created, revokedOwners, repoRow(R)!['events_cursor']], [[], [], cursor]);
  await poller.pollOnce(); assert.deepEqual(created.map((t) => t.issue), [1]);
});

test('a first poll that races a refresh marking its repo lost sets no cursor and reads no PR', async () => {
  mergingTask(); let once = true; // right after the events are read, a refresh finds Otto's account removed from the repo
  const racing = createPoller({ ...sameDeps, gh: ghWith({ request: async <T>(...a: Parameters<GitHub['request']>) => {
    const r = await gh.request<T>(...a);
    if (once && a[1].includes('/issues/events')) { once = false; fake.removeCollaborator(R); await poller.refreshRepos(); }
    return r;
  } }) });
  fake.calls.length = 0; await racing.pollOnce();
  assert.equal(repoRow(R)!['events_cursor'], null);
  assert.equal(fake.calls.filter((c) => c.path.includes('/pulls/')).length, 0); assert.deepEqual(gateTicks, []);
  assert.deepEqual(revokedOwners, ['alex']); // the refresh's pause only
});

test('a poll that finds another repo ID for a row a refresh just marked lost pauses no second time, and the lost notice stays', async () => {
  fake.state.repos[R]!.id = idOf(R) + 1; let once = true; // right after the repo is read, a refresh finds Otto's account removed from it
  const racing = createPoller({ ...sameDeps, gh: ghWith({ request: async <T>(...a: Parameters<GitHub['request']>) => {
    const r = await gh.request<T>(...a);
    if (once && a[1] === `/repos/${R}`) { once = false; fake.removeCollaborator(R); await poller.refreshRepos(); }
    return r;
  } }) });
  await racing.pollOnce();
  assert.deepEqual(revokedOwners, ['alex']);
  const lost = openOf('repo_access_lost'); assert.equal(lost.length, 1); assert.match(lost[0]!.text, /can no longer reach/);
});

test('a PR whose repo ID is another repo\'s moves no head and wakes no gate', async () => {
  mergingTask(); await poller.pollOnce(); gateTicks.length = 0;
  fake.route('GET', '/repos/:o/:r/pulls/9', () => ({ status: 200, body: { number: 9, head: { sha: H2 }, base: { repo: { id: idOf(R) + 1 } } } })); // the repo itself still matches
  await poller.pollOnce();
  assert.deepEqual([headMoved, gateTicks, revokedOwners], [[], [], ['alex']]); assert.ok(repoRow(R)!['lost_at']);
});

test('an event that names another repo\'s ID pauses before the issue is read', async () => {
  await poller.pollOnce(); fake.addIssue(R, { number: 1, authorId: ALEX, title: 't', body: 'b' }); fake.state.repos[R]!.issues[1]!.labels = ['otto'];
  fake.route('GET', '/repos/:o/:r/issues/events', () => ({ status: 200, body: [ev(900, 1, { repo: { id: idOf(R) + 1 } })] }));
  fake.calls.length = 0; await poller.pollOnce();
  assert.deepEqual([created, revokedOwners], [[], ['alex']]);
  assert.equal(fake.calls.filter((c) => c.path.includes('/issues/1')).length, 0);
});

test('a poll that races a refresh marking its repo lost writes nothing', async () => {
  const taskId = mergingTask(); await poller.pollOnce(); fake.label(R, 1, ALEX, 'otto'); fake.setHead(R, 9, H2);
  const cursor = repoRow(R)!['events_cursor'];
  let once = true; // right after the issue is read, a refresh finds Otto's account removed from the repo
  const racing = createPoller({ ...sameDeps, gh: ghWith({ graphql: async <T>(...a: Parameters<GitHub['graphql']>) => {
    const r = await gh.graphql<T>(...a); if (once) { once = false; fake.removeCollaborator(R); await poller.refreshRepos(); } return r;
  } }) });
  await racing.pollOnce();
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM tasks WHERE issue = 1').get()!['n'], 0); // the task row was rolled back with the cursor
  assert.deepEqual(headMoved, []); assert.equal(repoRow(R)!['events_cursor'], cursor);
  assert.equal(db.prepare('SELECT head FROM tasks WHERE id = ?').get(taskId)!['head'], H1);
  // The refresh's pause and lost notice only: the poll that lost the race neither pauses again nor calls it a conflict.
  assert.deepEqual(revokedOwners, ['alex']); assert.deepEqual(openOf('repo_access_lost').map((n) => /can no longer reach/.test(n.text)), [true]);
});

test('a PR read that races a refresh marking its repo lost moves no head and wakes no gate', async () => {
  const taskId = mergingTask(); await poller.pollOnce(); gateTicks.length = 0;
  // right after the PR is read, a refresh finds Otto's account removed from the repo (and the account is added back for the next read)
  const racing = createPoller({ ...sameDeps, gh: ghWith({ request: async <T>(...a: Parameters<GitHub['request']>) => {
    const r = await gh.request<T>(...a);
    if (a[1].endsWith('/pulls/9')) { fake.removeCollaborator(R); await poller.refreshRepos(); fake.state.repos[R]!.accessible = true; }
    return r;
  } }) });
  await racing.pollOnce(); assert.deepEqual(gateTicks, []); // the same head: only the gate was left, and the row is lost now
  db.prepare('UPDATE repos SET lost_at = NULL WHERE full_name = ?').run(R); fake.setHead(R, 9, H2); // a new head this time
  await racing.pollOnce();
  assert.deepEqual([headMoved, gateTicks], [[], []]);
  assert.equal(db.prepare('SELECT head FROM tasks WHERE id = ?').get(taskId)!['head'], H1);
});

test('a new push on a task\'s PR moves its head, closes its head-bound cards, and gives its other cards a new nonce', async () => {
  const taskId = mergingTask(); const card = mergeCard(taskId); approveFaceId(decisions, card);
  const ask = decisions.open(question({ taskId })); const askNonce = decisions.get(ask)!.nonce;
  const oldNonce = decisions.get(card)!.nonce;
  await poller.pollOnce(); assert.deepEqual(headMoved, []); // the same head changes nothing
  assert.deepEqual([decisions.get(card)!.nonce, decisions.get(card)!.state, decisions.get(ask)!.nonce], [oldNonce, 'approved', askNonce]);
  fake.setHead(R, 9, H2); await poller.pollOnce();
  assert.deepEqual(headMoved, [[taskId, H2]]);
  assert.equal(decisions.get(card)!.state, 'closed'); assert.equal(decisions.unusedApproval(card), null); // its approval of H1 can never be used
  assert.deepEqual([decisions.get(ask)!.state, decisions.get(ask)!.nonce === askNonce], ['open', false]);
  assert.deepEqual(decisions.forTask(taskId).map((c) => c.id), [ask]); // no merge card until the gate opens one
  const reopened = mergeCard(taskId, H2); // the gate's new card, with the new head's evidence
  assert.notEqual(reopened, card); assert.equal(decisions.get(reopened)!.state, 'open');
  const t = db.prepare('SELECT head, state FROM tasks WHERE id = ?').get(taskId)!;
  assert.deepEqual([t['head'], t['state']], [H2, 'working']);
  assert.match(whats(taskId)[0]!, /head moved to 2222222.*approvals for the old head no longer count/); // the newest entry first
});

test('a PR head the queue does not take changes no card', async () => {
  const taskId = mergingTask(); const card = mergeCard(taskId); const oldNonce = decisions.get(card)!.nonce;
  fake.setHead(R, 9, 'not a sha'); await poller.pollOnce();
  assert.deepEqual([decisions.get(card)!.nonce, decisions.get(card)!.state], [oldNonce, 'open']);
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
  const id = (await gh.repos()).find((r) => r.fullName === R)!.id;
  assert.equal(repoRow(R)!['gh_id'], id); // GitHub's numeric ID, which outlives a rename
  db.prepare('UPDATE repos SET gh_id = NULL WHERE full_name = ?').run(R); await poller.refreshRepos();
  assert.equal(repoRow(R)!['gh_id'], id); // a row with no ID is found by its name
  assert.throws(() => db.prepare("INSERT INTO repos (full_name, gh_id, private) VALUES ('alex/copy', ?, 0)").run(id)); // one row per GitHub repo
  fake.state.repos[R]!.installation = null; // the App's list has not caught up: null is "not known yet", never final
  await poller.refreshRepos(); assert.equal(repoRow(R)!['installation'], 7);
});

test('refreshRepos stores no repo whose name GitHub sent in a shape a repo name cannot have', async () => {
  const repo = (full_name: string, id = full_name.length) => ({ id, full_name, private: false, owner: { login: 'alex' }, permissions: { push: true } });
  fake.route('GET', '/user/repos', (req) => ({ status: 200, body: req.owner === 'alex' ? [repo('alex/site', idOf(R)), repo('alex/..'), repo('alex/a/b'), repo('alex/x?y'), repo('alex/ok.repo')] : [] }));
  await poller.refreshRepos(); assert.deepEqual(revokedOwners, []);
  assert.deepEqual(db.prepare('SELECT full_name FROM repos ORDER BY full_name').all().map((r) => r['full_name']), ['alex/ok.repo', 'alex/site']);
});

test('a repo that was listed and is gone pauses with token_revoked and raises one notice', async () => {
  await poller.refreshRepos(); fake.removeCollaborator('alex/site'); await poller.refreshRepos(); await poller.refreshRepos();
  assert.deepEqual(revokedOwners, ['alex']); assert.equal(notices.open().filter((n) => n.kind === 'repo_access_lost').length, 1);
  assert.match(openOf('repo_access_lost')[0]!.text, /removed.*deleted.*moved/);
  assert.ok(repoRow(R)!['lost_at']); // the row and its merge state stay, for when the account is added back
  fake.calls.length = 0; await poller.pollOnce(); assert.equal(fake.calls.length, 0); // a repo Otto cannot reach is not polled
  fake.state.repos[R]!.accessible = true; await poller.refreshRepos();
  assert.equal(repoRow(R)!['lost_at'], null); assert.deepEqual(openOf('repo_access_lost'), []); assert.deepEqual(revokedOwners, ['alex']);
});

for (const how of ['suspended', 'uninstalled'] as const) {
  test(`app: an App ${how} on GitHub pauses with token_revoked, not with one repo_lost for each repo`, async () => {
    fake.addRepo('alex/web', { installation: 7 }); await asApp();
    assert.ok(repoRow('alex/web'), 'both repos were listed through the App');
    if (how === 'suspended') fake.suspendApp(7); else fake.uninstallApp(7);
    await poller.refreshRepos(); await poller.pollOnce(); await poller.refreshRepos();
    assert.deepEqual(tokenRevoked, ['alex']); // main pauses with token_revoked, once
    assert.deepEqual(lostRepos, []); assert.deepEqual(openOf('repo_access_lost'), []);
    assert.deepEqual([R, 'alex/web'].map((n) => repoRow(n)!['lost_at']), [null, null]);
  });
}

test('app: a repo taken out of the App\'s installation pauses as lost, in words about the App, not a token or an account', async () => {
  await asApp(); fake.state.repos[R]!.installation = null; // taken out of the App's repos on GitHub
  await poller.refreshRepos();
  assert.deepEqual([lostRepos, tokenRevoked], [[[R, 'lost']], []]);
  assert.deepEqual(openOf('repo_access_lost').map((n) => n.text), [`The App no longer reaches ${R}. It was taken out of the App's repos on GitHub, or the repo was deleted, or it moved to an owner the App is not installed on. Work is paused. Add the repo to the App's repos again, then resume with a tap. This notice clears when the repo is listed again.`]);
});

test('app: after Resume forgets an owner the App was uninstalled from, its repos are lost with their notice, and nothing pauses again', async () => {
  fake.addRepo('alex/web', { installation: 7 }); await asApp();
  fake.uninstallApp(7); await poller.refreshRepos();
  assert.deepEqual([tokenRevoked, lostRepos], [['alex'], []], 'the uninstall pauses once, with token_revoked');
  for (const owner of gh.rearm()) poller.drop(owner.toUpperCase()); // Resume, as main does it; an owner is matched whatever its case
  assert.ok(repoRow(R)!['lost_at'] && repoRow('alex/web')!['lost_at']);
  assert.equal(openOf('repo_access_lost').length, 2);
  await poller.refreshRepos(); fake.calls.length = 0; await poller.pollOnce();
  assert.deepEqual([lostRepos, tokenRevoked, fake.calls.length], [[], ['alex'], 0], 'no pause again, and its repos are not polled');
  fake.installApp(R, 9); await poller.refreshRepos(); // installed again: listed again
  assert.equal(repoRow(R)!['lost_at'], null); assert.deepEqual(lostRepos, []);
});

test('each way a repo is lost pauses for that repo, with why: gone from the list, caught in a conflict, or its name now another repo\'s', async () => {
  await poller.refreshRepos(); fake.removeCollaborator(R); await poller.refreshRepos();
  assert.deepEqual(lostRepos, [[R, 'lost']]);
  fake.state.repos[R]!.accessible = true; await poller.refreshRepos(); lostRepos.length = 0;
  const X = idOf(R); fake.addRepo('alex/web'); await poller.refreshRepos(); const W = idOf('alex/web');
  listAs([[R, W], ['alex/web', X]]); await poller.refreshRepos();
  assert.deepEqual([...lostRepos].sort(), [['alex/site', 'conflict'], ['alex/web', 'conflict']]);
});

test('a renamed repo keeps its row and its state, and nothing pauses', async () => {
  db.prepare('UPDATE repos SET merges_total = 3, asking_after_revert = 1 WHERE full_name = ?').run(R);
  await poller.pollOnce(); const taskId = mergingTask();
  fake.renameRepo(R, 'alex/web'); await poller.refreshRepos();
  assert.deepEqual(revokedOwners, []); assert.deepEqual(openOf('repo_access_lost'), []);
  assert.equal(repoRow(R), undefined);
  const row = repoRow('alex/web')!;
  assert.deepEqual([row['merges_total'], row['asking_after_revert'], row['lost_at'], row['events_cursor'] !== null], [3, 1, null, true]);
  assert.equal(db.prepare('SELECT repo FROM tasks WHERE id = ?').get(taskId)!['repo'], 'alex/web');
  await poller.pollOnce(); assert.deepEqual(gateTicks.at(-1), 'alex/web');
});

test('a rename onto the name of a lost repo pauses, and the lost repo\'s state does not come back', async () => {
  const X = idOf(R); fake.addRepo('alex/web'); await poller.refreshRepos(); const W = idOf('alex/web');
  listAs([[R, X]]); await poller.refreshRepos(); // alex/web leaves the list: lost
  setMerges(R, 3); setMerges('alex/web', 5); revokedOwners.length = 0;
  listAs([['alex/web', X]]); await poller.refreshRepos(); // alex/site is renamed onto the name the lost row still holds
  assert.deepEqual(revokedOwners, ['alex']);
  assert.deepEqual([stateOf(R), stateOf('alex/web')], [[X, 3, true], [W, 5, true]]); // nothing moved, and neither is polled
  assert.match(openOf('repo_access_lost').find((n) => n.text.includes(R))!.text, /no longer match/);
  await poller.refreshRepos(); assert.deepEqual(revokedOwners, ['alex']); // one pause, not one per refresh
});

test('two repos that trade names pause, and neither takes the other\'s state', async () => {
  const X = idOf(R); fake.addRepo('alex/web'); await poller.refreshRepos(); const W = idOf('alex/web');
  setMerges(R, 3); setMerges('alex/web', 5);
  listAs([[R, W], ['alex/web', X]]); await poller.refreshRepos();
  assert.deepEqual([...lostRepos].sort(), [['alex/site', 'conflict'], ['alex/web', 'conflict']]); // one pause for each repo, naming it
  assert.deepEqual([stateOf(R), stateOf('alex/web')], [[X, 3, true], [W, 5, true]]);
  assert.equal(openOf('repo_access_lost').filter((n) => /no longer match/.test(n.text)).length, 2);
});

for (const [order, list] of [
  ['the new repo first', (x: number, y: number): [string, number][] => [[R, y], ['alex/web', x]]],
  ['the renamed repo first', (x: number, y: number): [string, number][] => [['alex/web', x], [R, y]]],
] as const) {
  test(`a new repo that takes a renamed repo's old name pauses, with ${order} in the list`, async () => {
    const X = idOf(R), Y = X + 1; setMerges(R, 3);
    listAs(list(X, Y)); await poller.refreshRepos(); // alex/site (X) was renamed to alex/web, and a new alex/site (Y) was made
    assert.deepEqual(revokedOwners, ['alex']);
    assert.deepEqual(stateOf(R), [X, 3, true]); assert.equal(repoRow('alex/web'), undefined); // the old state is bound to no repo
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM repos WHERE gh_id = ?').get(Y)!['n'], 0);
    assert.match(openOf('repo_access_lost')[0]!.text, /no longer match/);
  });
}

test('a new repo under the name of one that is gone pauses, and does not take its state', async () => {
  const X = idOf(R); setMerges(R, 3);
  listAs([[R, X + 1]]); await poller.refreshRepos(); // alex/site (X) was deleted, and a new alex/site was made
  assert.deepEqual(revokedOwners, ['alex']); assert.deepEqual(stateOf(R), [X, 3, true]);
  assert.match(openOf('repo_access_lost')[0]!.text, /no longer match/);
});

test('two listings with one ID and no row make no row and pause nothing; the rest of the list still counts', async () => {
  listAs([[R, idOf(R)], ['alex/a', 77], ['alex/b', 77], ['alex/c', 78]]); await poller.refreshRepos();
  assert.deepEqual(revokedOwners, []); assert.equal(db.prepare('SELECT COUNT(*) AS n FROM repos WHERE gh_id = 77').get()!['n'], 0);
  assert.equal(repoRow('alex/c')!['gh_id'], 78); assert.equal(repoRow(R)!['lost_at'], null);
  listAs([[R, idOf(R)], ['alex/a', 77], ['alex/c', 78]]); await poller.refreshRepos(); assert.equal(repoRow('alex/a')!['gh_id'], 77);
});

test('two listings that claim one row hold it out with a notice, pause nothing, and the next clean list brings it back', async () => {
  const X = idOf(R); setMerges(R, 3);
  listAs([[R, X], ['alex/web', X]]); await poller.refreshRepos(); // GitHub lists alex/site's ID under two names at once
  assert.deepEqual(revokedOwners, []); assert.equal(repoRow('alex/web'), undefined);
  assert.deepEqual(stateOf(R), [X, 3, false]); // held in memory only: never marked lost
  assert.match(openOf('repo_held')[0]!.text, /under two names/); assert.deepEqual(openOf('repo_access_lost'), []);
  fake.calls.length = 0; await poller.pollOnce(); assert.equal(fake.calls.length, 0); // held out of polling meanwhile
  listAs([[R, X]]); await poller.refreshRepos();
  assert.deepEqual(stateOf(R), [X, 3, false]); assert.deepEqual(openOf('repo_held'), []); assert.deepEqual(revokedOwners, []);
  fake.calls.length = 0; await poller.pollOnce(); assert.ok(fake.calls.some((c) => c.path.startsWith('/repos/alex/site/issues/events'))); // polled again
});

test('a held repo that is then missing pauses with the lost notice, and the hold notice goes', async () => {
  const X = idOf(R);
  listAs([[R, X], ['alex/web', X]]); await poller.refreshRepos(); assert.equal(openOf('repo_held').length, 1);
  listAs([]); await poller.refreshRepos(); // then Otto's account is removed from it
  assert.deepEqual(revokedOwners, ['alex']); assert.ok(repoRow(R)!['lost_at']);
  assert.match(openOf('repo_access_lost')[0]!.text, /can no longer reach/); assert.deepEqual(openOf('repo_held'), []);
});

test('a held repo whose name another repo then takes pauses with the conflict notice, and the hold notice goes', async () => {
  const X = idOf(R);
  listAs([[R, X], ['alex/web', X]]); await poller.refreshRepos();
  listAs([[R, X + 1]]); await poller.refreshRepos(); // then a new alex/site is listed, and alex/site's own ID is not
  assert.deepEqual(revokedOwners, ['alex']); assert.ok(repoRow(R)!['lost_at']);
  assert.match(openOf('repo_access_lost')[0]!.text, /no longer match/); assert.deepEqual(openOf('repo_held'), []);
});

test('a listing with no valid repo ID is dropped, so its repo counts as gone and pauses', async () => {
  listAs([[R, 0], ['alex/new', -5]]); await poller.refreshRepos();
  assert.deepEqual(revokedOwners, ['alex']); assert.ok(repoRow(R)!['lost_at']); assert.equal(repoRow('alex/new'), undefined);
  assert.match(openOf('repo_access_lost')[0]!.text, /can no longer reach/);
});

test('a conflict among repos that are lost already leaves their notices and pauses nothing', async () => {
  const X = idOf(R); fake.addRepo('alex/web'); await poller.refreshRepos(); const W = idOf('alex/web');
  listAs([]); await poller.refreshRepos(); // both leave the list: lost, with one pause
  const before = openOf('repo_access_lost'); assert.equal(before.length, 2); revokedOwners.length = 0;
  listAs([[R, W], ['alex/web', X]]); await poller.refreshRepos(); // they come back with their names traded
  assert.deepEqual(revokedOwners, []); assert.deepEqual(openOf('repo_access_lost'), before);
  assert.deepEqual([stateOf(R), stateOf('alex/web')], [[X, 0, true], [W, 0, true]]);
});

test('a chain of renames in one refresh pauses and moves no state', async () => {
  const X = idOf(R); fake.addRepo('alex/web'); await poller.refreshRepos(); const W = idOf('alex/web'); setMerges(R, 3); setMerges('alex/web', 5);
  listAs([['alex/web', X], ['alex/blog', W]]); await poller.refreshRepos(); // alex/web to alex/blog, and alex/site to alex/web, at once
  assert.deepEqual([...lostRepos].sort(), [['alex/site', 'conflict'], ['alex/web', 'conflict']]); assert.equal(repoRow('alex/blog'), undefined);
  assert.deepEqual([stateOf(R), stateOf('alex/web')], [[X, 3, true], [W, 5, true]]);
});

test('the same chain over two refreshes is two clean renames', async () => {
  const X = idOf(R); fake.addRepo('alex/web'); await poller.refreshRepos(); const W = idOf('alex/web'); setMerges(R, 3); setMerges('alex/web', 5);
  listAs([[R, X], ['alex/blog', W]]); await poller.refreshRepos();
  listAs([['alex/web', X], ['alex/blog', W]]); await poller.refreshRepos();
  assert.deepEqual(revokedOwners, []); assert.equal(repoRow(R), undefined);
  assert.deepEqual([stateOf('alex/web'), stateOf('alex/blog')], [[X, 3, false], [W, 5, false]]);
});

test('a conflict clears once GitHub\'s names are clear: the row comes back under its new name with its state, and the notice goes', async () => {
  const X = idOf(R), Y = X + 1; setMerges(R, 3);
  listAs([[R, Y], ['alex/web', X]]); await poller.refreshRepos(); // a new alex/site took the old name: paused
  assert.deepEqual(stateOf(R), [X, 3, true]);
  listAs([['alex/other', Y], ['alex/web', X]]); await poller.refreshRepos(); // the new repo is renamed on GitHub
  assert.equal(repoRow(R), undefined); assert.deepEqual([stateOf('alex/web'), stateOf('alex/other')], [[X, 3, false], [Y, 0, false]]);
  assert.deepEqual(openOf('repo_access_lost'), []); assert.deepEqual(revokedOwners, ['alex']);
});

test('marking a repo lost clears its polling notice', async () => {
  await poller.pollOnce(); fake.removeCollaborator(R);
  await pollFor(poller, POLL_FAIL_NOTICE_MS); assert.equal(openOf('poll_failed').length, 1); // GitHub answers 404 for it now
  await poller.refreshRepos();
  assert.deepEqual(openOf('poll_failed'), []); assert.equal(openOf('repo_access_lost').length, 1);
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
