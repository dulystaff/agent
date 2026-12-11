// The fake GitHub is what Tasks 8, 13, 16 and 18 test against, so its answers are tested here: where it differs from GitHub, they would pass wrongly.
import { afterEach, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { createPrivateKey, generateKeyPairSync, sign } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fakeClock, type FakeClock } from './helpers/clock.ts';
import { startFakeGitHub, type FakeGitHub } from './helpers/fake-github.ts';

const H1 = '1'.repeat(40);
const H2 = '2'.repeat(40);
const R = 'alex/site';
let fake: FakeGitHub, clock: FakeClock;

beforeEach(async () => {
  clock = fakeClock(); fake = await startFakeGitHub({ clock });
  fake.addRepo(R, { installation: 7 }); fake.addRepo('larch-org/shop', { installation: 8 });
});
afterEach(async () => { await fake.close(); });

interface Answer { status: number; body: any; headers: Headers }
async function call(method: string, path: string, o: { token?: string; body?: unknown; headers?: Record<string, string> } = {}): Promise<Answer> {
  const headers: Record<string, string> = { ...o.headers };
  if (o.token) headers['authorization'] = `Bearer ${o.token}`;
  const res = await fetch(fake.url + path, { method, headers, body: o.body === undefined ? undefined : JSON.stringify(o.body) });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null, headers: res.headers };
}
const otto = (path: string, token = fake.ottoToken('alex')) => call('GET', path, { token });

const b64 = (v: unknown) => Buffer.from(JSON.stringify(v)).toString('base64url');
function jwt(claims: Record<string, unknown>, pem = readFileSync(fake.appKeyFile)): string {
  const t = Math.floor(clock.now() / 1000);
  const head = `${b64({ alg: 'RS256', typ: 'JWT' })}.${b64({ iat: t - 60, exp: t + 540, iss: fake.appId, ...claims })}`;
  return `${head}.${sign('sha256', Buffer.from(head), createPrivateKey(pem)).toString('base64url')}`;
}
const t0 = () => Math.floor(clock.now() / 1000);
const installationToken = async (id = 7) => (await call('POST', `/app/installations/${id}/access_tokens`, { token: jwt({}) })).body.token as string;

test('a call without a credential, or with one the fake never made, is 401', async () => {
  assert.equal((await call('GET', `/repos/${R}`)).status, 401);
  assert.equal((await call('GET', `/repos/${R}`, { token: 'a-made-up-token' })).status, 401);
  assert.equal((await call('GET', '/app/installations', { token: 'eyJhbGciOiJSUzI1NiJ9.e30.c2ln' })).status, 401);
});

test('a JWT must be signed by the App\'s key, name the App, and end within 10 minutes of now', async () => {
  assert.equal((await call('GET', '/app/installations', { token: jwt({}) })).status, 200);
  const other = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' });
  assert.equal((await call('GET', '/app/installations', { token: jwt({}, Buffer.from(other)) })).status, 401); // another key
  assert.equal((await call('GET', '/app/installations', { token: jwt({ iss: fake.appId + 1 }) })).status, 401); // another App
  assert.equal((await call('GET', '/app/installations', { token: jwt({ exp: t0() + 601 }) })).status, 401); // too long
  assert.equal((await call('GET', '/app/installations', { token: jwt({ exp: t0() - 1 }) })).status, 401); // over
  assert.equal((await call('GET', '/app/installations', { token: jwt({ iat: t0() + 30 }) })).status, 401); // from the future
  const bad = jwt({}).split('.'); bad[0] = b64({ alg: 'HS256', typ: 'JWT' });
  assert.equal((await call('GET', '/app/installations', { token: bad.join('.') })).status, 401); // not RS256
});

test('an installation token lasts one hour on the fake\'s clock, and not while the installation is suspended', async () => {
  const token = await installationToken();
  assert.equal((await call('GET', '/installation/repositories', { token })).status, 200);
  clock.advance(59 * 60_000); assert.equal((await call('GET', '/installation/repositories', { token })).status, 200);
  clock.advance(2 * 60_000); assert.equal((await call('GET', '/installation/repositories', { token })).status, 401);
  const fresh = await installationToken(); fake.suspendApp();
  assert.equal((await call('GET', '/installation/repositories', { token: fresh })).status, 403);
  assert.equal((await call('POST', '/app/installations/7/access_tokens', { token: jwt({}) })).status, 403);
  assert.equal((await call('GET', '/app/installations/7', { token: jwt({}) })).body.suspended_at !== null, true); // the JWT still reads it
  fake.unsuspendApp(); assert.equal((await call('GET', '/installation/repositories', { token: fresh })).status, 200);
});

test('each credential works on its own routes only', async () => {
  const inst = await installationToken(); const j = jwt({});
  assert.equal((await call('GET', `/repos/${R}`, { token: j })).status, 403);
  assert.equal((await call('GET', `/repos/${R}`, { token: inst })).status, 403);
  assert.equal((await call('PUT', `/repos/${R}/pulls/1/merge`, { token: inst, body: {} })).status, 403);
  assert.equal((await call('GET', '/app/installations', { token: fake.ottoToken('alex') })).status, 403);
  assert.equal((await call('GET', '/installation/repositories', { token: fake.ottoToken('alex') })).status, 403);
});

test('with one App for both jobs (path A), its installation token does Otto\'s work on its own installation\'s repos only', async () => {
  fake.oneApp = true;
  const inst = await installationToken(7);
  assert.equal((await call('GET', `/repos/${R}`, { token: inst })).status, 200);
  assert.equal((await call('POST', `/repos/${R}/issues`, { token: inst, body: { title: 't' } })).status, 201);
  assert.equal((await call('GET', '/repos/larch-org/shop', { token: inst })).status, 404); // another installation's repo
  assert.equal((await call('GET', '/user/repos', { token: inst })).status, 403); // no user behind an App
  assert.deepEqual(fake.calls.filter((c) => c.path.startsWith('/repos/')).map((c) => c.installation), [7, 7, 7]);
});

test('with one App for both jobs, what Otto makes shows as the App\'s bot, as GitHub shows a write made with an installation token', async () => {
  fake.oneApp = true;
  const inst = await installationToken(7);
  const made = await call('POST', `/repos/${R}/issues`, { token: inst, body: { title: 't' } });
  assert.deepEqual([made.body.user.login, made.body.user.type], [`${fake.appSlug}[bot]`, 'Bot']);
  fake.addPull(R, { number: 9, head: H1, branch: 'agent/task-1' });
  assert.equal((await call('PUT', `/repos/${R}/pulls/9/merge`, { token: inst, body: { sha: H1 } })).status, 200);
  const pr = (await call('GET', `/repos/${R}/pulls/9`, { token: inst })).body;
  assert.deepEqual([pr.user.login, pr.merged_by.login], [`${fake.appSlug}[bot]`, `${fake.appSlug}[bot]`]);
});

test('GET /app names the App and its owner\'s account; a deleted App\'s JWT and installation tokens get 401', async () => {
  const inst = await installationToken(7);
  const app = (await call('GET', '/app', { token: jwt({}) })).body;
  assert.deepEqual([app.id, app.slug, app.owner.login], [fake.appId, fake.appSlug, 'alex']);
  const listed = (await call('GET', '/app/installations', { token: jwt({}) })).body as { account: { login: string; id: number } }[];
  assert.equal(listed.find((i) => i.account.login === 'alex')!.account.id, app.owner.id, 'the same account ID');
  fake.deleteApp();
  assert.equal((await call('GET', '/app', { token: jwt({}) })).status, 401);
  assert.equal((await call('GET', '/installation/repositories', { token: inst })).status, 401);
});

test('an uninstalled App\'s tokens get 401 and it makes no more; installing it again makes a new installation', async () => {
  fake.oneApp = true;
  const inst = await installationToken(7);
  fake.uninstallApp(7);
  assert.equal((await call('GET', `/repos/${R}`, { token: inst })).status, 401);
  assert.equal((await call('POST', '/app/installations/7/access_tokens', { token: jwt({}) })).status, 404);
  assert.equal(fake.state.repos[R]!.installation, null);
  fake.installApp(R, 9);
  assert.deepEqual([fake.state.installations[9]!.account, fake.state.repos[R]!.installation], ['alex', 9]);
  assert.equal((await call('GET', `/repos/${R}`, { token: await installationToken(9) })).status, 200);
});

test('a check run needs an installation token of the repo\'s installation: a user token gets 403, as on GitHub', async () => {
  const body = { name: 'dulystaff', head_sha: H1, conclusion: 'success' };
  const user = await call('POST', `/repos/${R}/check-runs`, { token: fake.ottoToken('alex'), body });
  assert.equal(user.status, 403); assert.match(user.body.message, /GitHub App/);
  assert.equal((await call('POST', `/repos/${R}/check-runs`, { token: await installationToken(8), body })).status, 404); // another installation
  const ok = await call('POST', `/repos/${R}/check-runs`, { token: await installationToken(7), body });
  assert.equal(ok.status, 201); assert.deepEqual([ok.body.name, ok.body.head_sha, ok.body.app.id], ['dulystaff', H1, fake.appId]);
  assert.equal((await call('POST', `/repos/${R}/check-runs`, { token: await installationToken(7), body: {} })).status, 422);
});

test('Otto\'s token reaches the repos of its owner only, and not after the account is removed', async () => {
  assert.equal((await otto(`/repos/${R}`)).status, 200);
  assert.equal((await otto('/repos/larch-org/shop')).status, 404);
  assert.deepEqual((await otto('/user/repos')).body.map((r: { full_name: string }) => r.full_name), [R]);
  fake.removeCollaborator(R);
  assert.equal((await otto(`/repos/${R}`)).status, 404); assert.deepEqual((await otto('/user/repos')).body, []);
});

test('a new token for an owner stops the old one, and a revoked one answers 401', async () => {
  const old = fake.ottoToken('alex'); assert.equal(fake.ottoToken('alex'), old);
  const next = fake.issueOttoToken('alex'); assert.notEqual(next, old);
  assert.equal((await otto(`/repos/${R}`, old)).status, 401); assert.equal((await otto(`/repos/${R}`, next)).status, 200);
  fake.revokeOtto('alex'); assert.equal((await otto(`/repos/${R}`, next)).status, 401);
  assert.deepEqual(fake.calls.map((c) => c.credential), ['otto', 'otto', 'otto']); // still recorded as Otto's
});

test('every answer has ETag and rate-limit headers; a matching If-None-Match gets 304 with no body', async () => {
  const a = await otto(`/repos/${R}`);
  assert.equal(a.headers.get('x-ratelimit-limit'), '5000'); assert.ok(a.headers.get('x-ratelimit-reset'));
  const etag = a.headers.get('etag')!; assert.ok(etag);
  const b = await call('GET', `/repos/${R}`, { token: fake.ottoToken('alex'), headers: { 'if-none-match': etag } });
  assert.equal(b.status, 304); assert.equal(b.body, null); assert.equal(b.headers.get('x-ratelimit-remaining'), a.headers.get('x-ratelimit-remaining'));
  fake.setRateLimit(7, 5000, 1_900_000_000);
  const c = await otto(`/repos/${R}`); assert.deepEqual(['x-ratelimit-remaining', 'x-ratelimit-reset'].map((h) => c.headers.get(h)), ['7', '1900000000']);
  fake.state.repos[R]!.private = true; assert.equal((await call('GET', `/repos/${R}`, { token: fake.ottoToken('alex'), headers: { 'if-none-match': etag } })).status, 200); // changed
});

test('the token end date is sent in GitHub\'s format, for Otto\'s token only', async () => {
  assert.equal((await otto(`/repos/${R}`)).headers.get('github-authentication-token-expiration'), null);
  fake.setTokenEnd('alex', '2027-03-01T00:00:00Z');
  assert.equal((await otto(`/repos/${R}`)).headers.get('github-authentication-token-expiration'), '2027-03-01 00:00:00 UTC');
  assert.equal((await call('GET', '/app/installations', { token: jwt({}) })).headers.get('github-authentication-token-expiration'), null);
});

test('failNext fails one call, then the route answers again; a network failure drops the connection', async () => {
  fake.failNext('GET', '/repos', 503, { message: 'down' }, { 'retry-after': '5' });
  const a = await otto(`/repos/${R}`); assert.deepEqual([a.status, a.body.message, a.headers.get('retry-after')], [503, 'down', '5']);
  assert.equal((await otto(`/repos/${R}`)).status, 200);
  fake.failNext('GET', '/repos', 'network'); await assert.rejects(otto(`/repos/${R}`));
  assert.equal((await otto(`/repos/${R}`)).status, 200);
  fake.failNext('POST', '/repos', 500); assert.equal((await otto(`/repos/${R}`)).status, 200); // another method: not used up
});

test('route() adds a route that beats the stock one; :name and *name give params, decoded; an unknown route is 404 with a hint', async () => {
  fake.route('GET', `/repos/${R}`, () => ({ status: 200, body: { mine: true } }));
  assert.deepEqual((await otto(`/repos/${R}`)).body, { mine: true });
  let seen: unknown;
  fake.route('POST', '/repos/:o/:r/x/*rest', (req) => { seen = [req.params, req.query, req.body, req.credential, req.owner]; return { status: 201, body: {}, headers: { 'x-mine': '1' } }; });
  const r = await call('POST', '/repos/alex/site/x/a%2Fb/c?k=v', { token: fake.ottoToken('alex'), body: { n: 1 } });
  assert.equal(r.status, 201); assert.equal(r.headers.get('x-mine'), '1');
  assert.deepEqual(seen, [{ o: 'alex', r: 'site', rest: 'a/b/c' }, { k: 'v' }, { n: 1 }, 'otto', 'alex']);
  const none = await otto('/nothing/here'); assert.equal(none.status, 404); assert.match(none.body.hint, /fake\.route/);
});

test('R7: paged routes send a Link header as GitHub does: next and last on the first page, all four in the middle, prev and first on the last', async () => {
  for (let n = 1; n <= 5; n++) fake.label(R, n, 11, 'otto');
  const at = (page: number) => otto(`/repos/${R}/issues/events?per_page=2&page=${page}`).then((r) => r.headers.get('link'));
  const id = fake.state.repos[R]!.id; // a repo's own pages are named by its id, as GitHub does
  assert.equal((await otto(`/repos/${R}`)).body.id, id); assert.notEqual(fake.state.repos['larch-org/shop']!.id, id);
  const to = (page: number) => `<${fake.url}/repositories/${id}/issues/events?per_page=2&page=${page}>`;
  assert.equal(await at(1), `${to(2)}; rel="next", ${to(3)}; rel="last"`);
  assert.equal(await at(2), `${to(1)}; rel="prev", ${to(3)}; rel="next", ${to(3)}; rel="last", ${to(1)}; rel="first"`);
  assert.equal(await at(3), `${to(2)}; rel="prev", ${to(1)}; rel="first"`);
  assert.equal((await otto(`/repos/${R}/issues/events?per_page=10`)).headers.get('link'), null); // one page: no Link at all
  assert.match((await otto('/user/repos?per_page=1')).headers.get('link') ?? '', /^$/); // one repo for alex: no Link
  const repos = await call('GET', '/installation/repositories?per_page=1', { token: await installationToken(7) }); assert.equal(repos.headers.get('link'), null);
  fake.addRepo('alex/more', { installation: 7 });
  assert.match((await call('GET', '/installation/repositories?per_page=1', { token: await installationToken(7) })).headers.get('link') ?? '', /page=2>; rel="next"/);
  assert.match((await call('GET', '/app/installations?per_page=1', { token: jwt({}) })).headers.get('link') ?? '', /page=2>; rel="next"/);
});

test('R6: suspendApp(id) and unsuspendApp(id) act on one installation; without an id they act on all', async () => {
  const state = async (id: number) => (await call('GET', `/app/installations/${id}`, { token: jwt({}) })).body.suspended_at !== null;
  fake.suspendApp(7); assert.deepEqual([await state(7), await state(8)], [true, false]);
  assert.equal((await call('POST', '/app/installations/8/access_tokens', { token: jwt({}) })).status, 201);
  assert.equal((await call('POST', '/app/installations/7/access_tokens', { token: jwt({}) })).status, 403);
  fake.suspendApp(); assert.deepEqual([await state(7), await state(8)], [true, true]);
  fake.unsuspendApp(8); assert.deepEqual([await state(7), await state(8)], [true, false]);
  fake.unsuspendApp(); assert.deepEqual([await state(7), await state(8)], [false, false]);
});

test('two fakes can run at once, each on its own port', async () => {
  const other = await startFakeGitHub();
  try { assert.notEqual(other.url, fake.url); assert.notEqual(other.appKeyFile, fake.appKeyFile); } finally { await other.close(); }
});

test('label events: newest first, with the actor, the label and the issue with its author; a label makes a missing issue', async () => {
  fake.addIssue(R, { number: 1, authorId: 11, title: 'Fix the footer', body: 'b' });
  fake.label(R, 1, 11, 'otto'); fake.label(R, 5, 22, 'otto'); fake.unlabel(R, 1, 11, 'otto');
  const events = (await otto(`/repos/${R}/issues/events`)).body;
  assert.deepEqual(events.map((e: any) => [e.event, e.actor.id, e.label.name, e.issue.number, e.issue.user.id]), [['unlabeled', 11, 'otto', 1, 11], ['labeled', 22, 'otto', 5, 22], ['labeled', 11, 'otto', 1, 11]]);
  assert.ok(events[0].id > events[1].id && events[0].created_at);
  assert.deepEqual(fake.state.repos[R]!.issues[1]!.labels, []);
  assert.equal((await otto(`/repos/${R}/issues/events?per_page=2&page=2`)).body.length, 1); // paged
});

test('issues and comments: made by Otto, on an issue or a pull request, listed for the repo and for one issue', async () => {
  const made = await call('POST', `/repos/${R}/issues`, { token: fake.ottoToken('alex'), body: { title: 'Plan', body: 'text' } });
  assert.deepEqual([made.status, made.body.number, made.body.state, made.body.user.login], [201, 1, 'open', 'otto-agent']);
  fake.addPull(R, { number: 9, head: H1, branch: 'otto/fix' });
  assert.equal((await call('POST', `/repos/${R}/issues/9/comments`, { token: fake.ottoToken('alex'), body: { body: 'on the PR' } })).status, 201);
  assert.equal((await call('POST', `/repos/${R}/issues/1/comments`, { token: fake.ottoToken('alex'), body: { body: 'on the issue' } })).status, 201);
  assert.equal((await call('POST', `/repos/${R}/issues/77/comments`, { token: fake.ottoToken('alex'), body: { body: 'nowhere' } })).status, 404);
  assert.deepEqual((await otto(`/repos/${R}/issues/comments`)).body.map((c: { body: string }) => c.body), ['on the PR', 'on the issue']);
  assert.deepEqual((await otto(`/repos/${R}/issues/1/comments`)).body.map((c: { body: string }) => c.body), ['on the issue']);
  assert.equal((await otto(`/repos/${R}/issues/comments?since=2999-01-01T00:00:00Z`)).body.length, 0);
  const closed = await call('PATCH', `/repos/${R}/issues/1`, { token: fake.ottoToken('alex'), body: { state: 'closed' } });
  assert.equal(closed.body.state, 'closed'); assert.equal((await otto(`/repos/${R}/issues`)).body.length, 0);
});

test('a pull request: opened by Otto, merged only at its head, and the merge closes it and moves main', async () => {
  const opened = await call('POST', `/repos/${R}/pulls`, { token: fake.ottoToken('alex'), body: { title: 'Fix', head: 'otto/fix', base: 'main', body: 'b' } });
  assert.deepEqual([opened.status, opened.body.number, opened.body.head.ref, opened.body.base.ref], [201, 1, 'otto/fix', 'main']);
  const head = opened.body.head.sha; const main = (await otto(`/repos/${R}/branches/main`)).body.commit.sha;
  const put = (body: unknown) => call('PUT', `/repos/${R}/pulls/1/merge`, { token: fake.ottoToken('alex'), body });
  assert.equal((await put({ sha: H2, merge_method: 'squash' })).status, 409);
  const done = await put({ sha: head, merge_method: 'squash' });
  assert.deepEqual([done.status, done.body.merged], [200, true]);
  const pull = (await otto(`/repos/${R}/pulls/1`)).body;
  assert.deepEqual([pull.state, pull.merged, pull.merge_commit_sha === done.body.sha], ['closed', true, true]);
  assert.notEqual((await otto(`/repos/${R}/branches/main`)).body.commit.sha, main);
  assert.equal((await put({ sha: head })).status, 405); // already merged
});

test('a repo that requires a review: the merge is 405 until the PR is approved', async () => {
  fake.addRepo('alex/guarded', { reviewRequired: true }); fake.addPull('alex/guarded', { number: 3, head: H1, branch: 'otto/x' });
  const put = () => call('PUT', '/repos/alex/guarded/pulls/3/merge', { token: fake.ottoToken('alex'), body: { sha: H1 } });
  assert.equal((await put()).status, 405);
  fake.state.repos['alex/guarded']!.pulls[3]!.approved = true; assert.equal((await put()).status, 200);
});

test('update-branch checks the expected head and then moves the head', async () => {
  fake.addPull(R, { number: 9, head: H1, branch: 'otto/fix' });
  const put = (expected: string) => call('PUT', `/repos/${R}/pulls/9/update-branch`, { token: fake.ottoToken('alex'), body: { expected_head_sha: expected } });
  assert.equal((await put(H2)).status, 422); assert.equal(fake.state.repos[R]!.pulls[9]!.head, H1);
  assert.equal((await put(H1)).status, 202);
  const head = (await otto(`/repos/${R}/pulls/9`)).body.head.sha; assert.notEqual(head, H1);
  assert.equal((await otto(`/repos/${R}/branches/otto%2Ffix`)).body.commit.sha, head); // the branch moved with it
  fake.setHead(R, 9, H2); assert.equal((await otto(`/repos/${R}/pulls/9`)).body.head.sha, H2);
});

test('check runs and statuses of a commit: by head, by name or app, and the combined status', async () => {
  fake.checkRun(R, H1, 'test', 'success'); fake.checkRun(R, H1, 'lint', null, 999); fake.checkRun(R, H2, 'test', 'failure');
  const list = (await otto(`/repos/${R}/commits/${H1}/check-runs`)).body;
  assert.deepEqual(list.check_runs.map((c: any) => [c.name, c.status, c.conclusion, c.app.id]), [['test', 'completed', 'success', 15368], ['lint', 'in_progress', null, 999]]);
  assert.equal(list.total_count, 2);
  assert.equal((await otto(`/repos/${R}/commits/${H1}/check-runs?check_name=lint`)).body.total_count, 1);
  assert.equal((await otto(`/repos/${R}/commits/${H1}/check-runs?app_id=15368`)).body.total_count, 1);
  const status = (sha: string) => otto(`/repos/${R}/commits/${sha}/status`).then((r) => r.body.state);
  assert.equal(await status(H1), 'pending'); // none yet
  fake.commitStatus(R, H1, 'ci/a', 'success'); assert.equal(await status(H1), 'success');
  fake.commitStatus(R, H1, 'ci/b', 'pending'); assert.equal(await status(H1), 'pending');
  fake.commitStatus(R, H1, 'ci/c', 'failure'); fake.state.repos[R]!.statuses.splice(1, 1); assert.equal(await status(H1), 'failure');
  assert.equal((await otto(`/repos/${R}/commits/main/check-runs`)).body.total_count, 0); // a branch name is resolved
});

test('contents at a ref are base64 wrapped at 60 characters; compare pages commits, with the files on page 1 only and at most 300; a missing one is 404', async () => {
  const text = `name: ${'x'.repeat(100)}\n`;
  fake.setContents(R, H1, '.dulystaff/repo.yaml', text);
  const file = (await otto(`/repos/${R}/contents/.dulystaff/repo.yaml?ref=${H1}`)).body;
  assert.equal(Buffer.from(file.content, 'base64').toString(), text); assert.ok(file.content.includes('\n') && file.content.split('\n')[0].length === 60);
  assert.equal((await otto(`/repos/${R}/contents/.dulystaff/repo.yaml?ref=${H2}`)).status, 404);
  assert.equal((await otto(`/repos/${R}/contents/missing.txt?ref=${H1}`)).status, 404);
  fake.setCompare(R, H1, H2, Array.from({ length: 5 }, (_, i) => ({ filename: `f${i}.ts`, status: i === 4 ? 'renamed' : 'modified', ...(i === 4 ? { previous_filename: 'old.ts' } : {}) })), 2, 5);
  const first = await otto(`/repos/${R}/compare/${H1}...${H2}?per_page=3`); const second = (await otto(`/repos/${R}/compare/${H1}...${H2}?per_page=3&page=2`)).body;
  assert.deepEqual([first.body.files.length, first.body.commits.length, second.commits.length, first.body.behind_by, first.body.files[4].previous_filename, 'files' in second],
    [5, 3, 2, 2, 'old.ts', false]);
  assert.match(first.headers.get('link') ?? '', /page=2>; rel="next"/);
  fake.setCompare(R, H1, H2, Array.from({ length: 301 }, (_, i) => ({ filename: `f${i}.ts`, status: 'added' })));
  const cut = (await otto(`/repos/${R}/compare/${H1}...${H2}?per_page=100`)).body;
  assert.deepEqual([cut.files.length, cut.files.at(-1).filename], [300, 'f299.ts']); // cut with no word, as GitHub does
  assert.equal((await otto(`/repos/${R}/compare/${H2}...${H1}`)).status, 404);
});

test('a tree lists each entry with its mode: the whole tree with recursive, the top level without, its truncated flag, and 404 for a commit it has not', async () => {
  fake.setTree(R, H1, [{ path: 'README.md', mode: '100644' }, { path: 'vendor', mode: '160000' }, { path: 'web/link', mode: '120000' }]);
  const all = (await otto(`/repos/${R}/git/trees/${H1}?recursive=1`)).body;
  assert.deepEqual(all.tree.map((e: { path: string; mode: string; type: string }) => [e.path, e.mode, e.type]),
    [['README.md', '100644', 'blob'], ['vendor', '160000', 'commit'], ['web/link', '120000', 'blob']]);
  assert.equal(all.truncated, false);
  assert.deepEqual((await otto(`/repos/${R}/git/trees/${H1}`)).body.tree.map((e: { path: string }) => e.path), ['README.md', 'vendor']);
  fake.setTree(R, H2, [], true); assert.equal((await otto(`/repos/${R}/git/trees/${H2}?recursive=1`)).body.truncated, true);
  assert.equal((await otto(`/repos/${R}/git/trees/${'3'.repeat(40)}?recursive=1`)).status, 404);
  assert.equal((await otto(`/repos/${R}/git/trees/${H1}?recursive=1`, fake.ottoToken('larch-org'))).status, 404); // another owner's token
});

test('branch protection: the required checks with their apps, a rulesets list, and 404 for a branch that is not there', async () => {
  fake.addRepo('alex/ci', { requiredChecks: [{ context: 'test', appId: 15368 }, { context: 'lint' }] });
  const b = (await otto('/repos/alex/ci/branches/main')).body;
  assert.deepEqual([b.protected, b.protection.required_status_checks.contexts, b.protection.required_status_checks.checks], [true, ['test', 'lint'], [{ context: 'test', app_id: 15368 }, { context: 'lint', app_id: null }]]);
  assert.equal((await otto(`/repos/${R}/branches/main`)).body.protected, false);
  fake.state.repos[R]!.rules.push({ type: 'required_status_checks', parameters: { required_status_checks: [{ context: 'test' }] } });
  assert.equal((await otto(`/repos/${R}/rules/branches/main`)).body[0].type, 'required_status_checks');
  assert.deepEqual((await otto('/repos/alex/ci/rules/branches/main')).body, []);
  assert.equal((await otto(`/repos/${R}/branches/nope`)).status, 404);
});

test('a revert makes a new PR for a merged one, a conflict is a GraphQL error, and a PR that is not merged cannot be reverted', async () => {
  fake.addPull(R, { number: 9, head: H1, branch: 'otto/fix' }); const pull = fake.state.repos[R]!.pulls[9]!;
  const revert = (id: string) => call('POST', '/graphql', { token: fake.ottoToken('alex'), body: { query: 'mutation($x: ID!) { revertPullRequest(input: {pullRequestId: $x}) { revertPullRequest { number } } }', variables: { x: id } } });
  assert.match((await revert(pull.nodeId)).body.errors[0].message, /not merged/);
  pull.merged = true;
  fake.revertConflicts = true; const conflict = (await revert(pull.nodeId)).body; assert.equal(conflict.data.revertPullRequest, null); assert.match(conflict.errors[0].message, /conflict/);
  fake.revertConflicts = false; const done = (await revert(pull.nodeId)).body;
  assert.equal(done.data.revertPullRequest.revertPullRequest.number, 10); assert.equal(fake.state.repos[R]!.pulls[10]!.state, 'open');
  assert.match((await revert('nope')).body.errors[0].type, /NOT_FOUND/);
});
