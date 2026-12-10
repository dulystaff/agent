import { afterEach, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { loadConfig, type Config } from '../src/config.ts';
import { APP_JWT_BACKDATE_S, APP_JWT_LIFETIME_S, RATE_LIMIT_FLOOR, TOKEN_RENEW_BEFORE_MS } from '../src/constants.ts';
import {
  AppNotInstalled, createGitHub, GitHubError, GuardRefused, NoToken, TokenRevoked, WrongCredential, type GitHub,
} from '../src/github.ts';
import { createLog, type Log } from '../src/log.ts';
import type { GuardAction } from '../src/ports.ts';
import { fakeClock, type FakeClock } from './helpers/clock.ts';
import { configFixture } from './helpers/config.ts';
import { startFakeGitHub, type FakeGitHub } from './helpers/fake-github.ts';

const HEAD = 'a'.repeat(40);
const MIN = 60_000;

let fake: FakeGitHub, clock: FakeClock, gh: GitHub, config: Config;
let guard: { locked: boolean; paused: boolean; allows(a: GuardAction): boolean };
let logged: string[], logFile: string, revokedOwners: string[], appSuspendedCalls: number, tokenFiles: Record<string, string>;

// The same kill-path table as the real Guard, for the three levels this client sees: running, paused (reads only), locked down (nothing).
const makeGuard = () => ({
  locked: false, paused: false,
  allows(a: GuardAction) { return this.locked ? false : this.paused ? a === 'github_read' : true; },
});

// `fields` are kept as the client passed them, before the log's own redaction: a leak must not be hidden by it.
const makeLog = (file: string, secrets: () => string[]): Log => {
  const real = createLog(file, secrets);
  const keep = (level: 'info' | 'warn' | 'error') => (msg: string, fields?: Record<string, unknown>) => {
    logged.push(JSON.stringify([level, msg, fields ?? {}])); real[level](msg, fields);
  };
  return { info: keep('info'), warn: keep('warn'), error: keep('error') };
};

// The config of configFixture, pointed at the fake: Alex's classic token first, then the organization's fine-grained token.
function setup(extra?: (raw: { github: Record<string, unknown> }) => void) {
  const f = configFixture();
  const raw = structuredClone(f.valid) as unknown as { github: Record<string, unknown> };
  raw.github['apiUrl'] = fake.url;
  raw.github['app'] = { appId: fake.appId, privateKeyFile: fake.appKeyFile };
  raw.github['tokens'] = [
    { owner: 'alex', kind: 'classic', file: f.alexTokenFile }, { owner: 'larch-org', kind: 'fine_grained', file: f.tokenFile },
  ];
  extra?.(raw);
  tokenFiles = { alex: f.alexTokenFile, 'larch-org': f.tokenFile };
  for (const [owner, file] of Object.entries(tokenFiles)) writeFileSync(file, `${fake.ottoToken(owner)}\n`);
  config = loadConfig(f.write(raw));
  logFile = join(f.dir, 'agent.log');
  gh = createGitHub({
    config, clock, guard, log: makeLog(logFile, () => gh.secrets()),
    onRevoked: async (owner) => { revokedOwners.push(owner); }, onAppSuspended: () => { appSuspendedCalls += 1; },
  });
}

beforeEach(async () => {
  clock = fakeClock(); guard = makeGuard(); logged = []; revokedOwners = []; appSuspendedCalls = 0;
  fake = await startFakeGitHub({ clock });
  fake.addRepo('alex/site', { installation: 7 });
  fake.addRepo('alex/no-app', { private: true });
  fake.addRepo('larch-org/shop', { private: true, installation: 8 });
  setup();
});
afterEach(async () => { await fake.close(); });

const read = () => gh.request('GET', '/repos/alex/site', { repo: 'alex/site' });
const checkRunOn = (repo: string) => gh.request('POST', `/repos/${repo}/check-runs`, {
  repo, as: 'app', write: true, body: { name: 'dulystaff', head_sha: HEAD, status: 'completed', conclusion: 'success' },
});
const checkRun = () => checkRunOn('alex/site');
// Installation 7 is alex/site's; other installations get their own tokens while the list is read.
const tokenRequests = () => fake.calls.filter((c) => /^\/app\/installations\/7\/access_tokens$/.test(c.path)).length;
const nowSec = () => Math.floor(clock.now() / 1000);

test('Otto\'s calls carry the token of the repo\'s owner, and never the App\'s', async () => {
  await gh.request('GET', '/repos/larch-org/shop', { repo: 'larch-org/shop' }); await gh.request('GET', '/repos/alex/site', { repo: 'alex/site' });
  assert.deepEqual(fake.calls.map((c) => [c.credential, c.auth]), [['otto', `Bearer ${fake.ottoToken('larch-org')}`], ['otto', `Bearer ${fake.ottoToken('alex')}`]]);
});

test('an owner can be named without a repo, and the owner of a repo is found whatever its case', async () => {
  await gh.request('GET', '/user/repos', { owner: 'larch-org' }); await gh.request('GET', '/repos/Alex/Site', { repo: 'Alex/Site' });
  assert.deepEqual(fake.calls.map((c) => c.auth), [`Bearer ${fake.ottoToken('larch-org')}`, `Bearer ${fake.ottoToken('alex')}`]);
});

test('a repo with no token for its owner throws NoToken, and no call is made', async () => {
  await assert.rejects(gh.request('GET', '/repos/stranger/app', { repo: 'stranger/app' }), (e: unknown) => e instanceof NoToken && e.message.includes('stranger'));
  await assert.rejects(gh.request('GET', '/user/repos'), NoToken); // no repo and no owner: no token to pick
  assert.equal(fake.calls.length, 0);
});

test('the App is used for check runs and its own lookups only', async () => {
  await assert.rejects(gh.request('GET', '/repos/alex/site', { repo: 'alex/site', as: 'app' }), WrongCredential);
  await assert.rejects(gh.request('PUT', '/repos/alex/site/pulls/9/merge', { repo: 'alex/site', as: 'app', write: true }), WrongCredential);
  await assert.rejects(gh.request('DELETE', '/app/installations/7', { as: 'app', write: true }), WrongCredential); // a lookup route, but not a lookup
  await assert.rejects(gh.request('GET', '/repos/alex/site/check-runs', { repo: 'alex/site', as: 'app' }), WrongCredential); // reading is not creating
  assert.equal(fake.calls.length, 0);
  await checkRun(); await gh.repos();
  assert.ok(fake.calls.filter((c) => c.credential !== 'otto').every((c) => /\/check-runs$|^\/app\b|^\/installation\b/.test(c.path)));
  assert.ok(fake.calls.filter((c) => /\/check-runs$/.test(c.path)).every((c) => c.credential === 'installation'));
  assert.ok(fake.calls.filter((c) => c.credential === 'jwt').every((c) => /^\/app\b/.test(c.path)));
});

test('a repo without the App installed cannot get a check run, and nothing else changes', async () => {
  await gh.installations(); // the list of installations is cached first, so the answer needs no call (F23)
  const before = fake.calls.length;
  await assert.rejects(checkRunOn('alex/no-app'), AppNotInstalled);
  assert.equal(fake.calls.length, before);
  assert.deepEqual(fake.state.repos['alex/no-app']!.checkRuns, []);
});

test('the first check run loads the installations once, and a repo outside them is refused after that load', async () => {
  await assert.rejects(checkRunOn('alex/no-app'), AppNotInstalled);
  const listCalls = () => fake.calls.filter((c) => c.path.startsWith('/app/installations?')).length;
  assert.equal(listCalls(), 1);
  await assert.rejects(checkRunOn('alex/no-app'), AppNotInstalled); await checkRun();
  assert.equal(listCalls(), 1);
  assert.equal(fake.state.repos['alex/site']!.checkRuns.length, 1);
});

test('the lookups the App may make go with its JWT or an installation token, for a repo or an owner it is installed on', async () => {
  const list = await gh.request<{ id: number }[]>('GET', '/app/installations', { as: 'app' });
  assert.deepEqual(list.data.map((i) => i.id), [7, 8]); assert.equal(fake.calls.at(-1)!.credential, 'jwt');
  const byRepo = await gh.request<{ repositories: { full_name: string }[] }>('GET', '/installation/repositories', { as: 'app', repo: 'alex/site' });
  assert.deepEqual(byRepo.data.repositories.map((r) => r.full_name), ['alex/site']); assert.equal(fake.calls.at(-1)!.credential, 'installation');
  const byOwner = await gh.request<{ repositories: { full_name: string }[] }>('GET', '/installation/repositories', { as: 'app', owner: 'larch-org' });
  assert.deepEqual(byOwner.data.repositories.map((r) => r.full_name), ['larch-org/shop']);
  await assert.rejects(gh.request('GET', '/installation/repositories', { as: 'app', repo: 'alex/no-app' }), AppNotInstalled);
  await assert.rejects(gh.request('GET', '/installation/repositories', { as: 'app' }), AppNotInstalled); // neither a repo nor an owner
});

test('a check run is made by the App, with the body the caller gave', async () => {
  const r = await checkRun();
  assert.equal(r.status, 201);
  const made = fake.state.repos['alex/site']!.checkRuns;
  assert.deepEqual(made.map((c) => [c.name, c.head, c.conclusion, c.appId]), [['dulystaff', HEAD, 'success', fake.appId]]);
});

test('the App JWT is RS256, names the App, and lives at most 10 minutes', async () => {
  await checkRun();
  const jwt = fake.calls.find((c) => c.path.endsWith('/access_tokens'))!.auth.replace('Bearer ', '');
  const [h, p] = jwt.split('.').slice(0, 2).map((s) => JSON.parse(Buffer.from(s as string, 'base64url').toString()));
  assert.equal(h.alg, 'RS256'); assert.equal(h.typ, 'JWT'); assert.equal(p.iss, fake.appId); assert.ok(p.exp - p.iat <= 600);
  assert.equal(p.iat, nowSec() - APP_JWT_BACKDATE_S); assert.equal(p.exp, nowSec() + APP_JWT_LIFETIME_S);
});

test('a JWT for another App is refused by the fake, so a wrong iss fails a test', async () => {
  const other = structuredClone(config); other.github.app.appId = fake.appId + 1;
  const wrong = createGitHub({ config: other, clock, guard, log: makeLog(logFile, () => []), onRevoked: async () => {}, onAppSuspended: () => {} });
  await assert.rejects(wrong.installations(), (e: unknown) => e instanceof GitHubError && e.status === 401);
});

test('an installation token is renewed 10 minutes before it expires, not earlier', async () => {
  assert.equal(TOKEN_RENEW_BEFORE_MS, 10 * MIN);
  await checkRun(); clock.advance(49 * MIN); await checkRun(); assert.equal(tokenRequests(), 1);
  clock.advance(2 * MIN); await checkRun(); assert.equal(tokenRequests(), 2);
  assert.equal(fake.state.repos['alex/site']!.checkRuns.length, 3); // all three went through, on a token the fake still accepted
});

test('check runs made together share one load of the installations and one token request', async () => {
  await Promise.all([checkRun(), checkRun(), checkRun()]);
  assert.equal(fake.calls.filter((c) => c.path.startsWith('/app/installations?')).length, 1);
  assert.equal(tokenRequests(), 1);
  clock.advance(51 * MIN); // the token is due for renewal: three calls at once make one request
  await Promise.all([checkRun(), checkRun(), checkRun()]);
  assert.equal(tokenRequests(), 2);
});

test('no token reaches the log', async () => {
  await read(); await checkRun();
  fake.failNext('GET', '/repos', 500); await assert.rejects(read());
  const secrets = gh.secrets();
  assert.ok(secrets.includes(fake.ottoToken('alex')) && secrets.includes(fake.ottoToken('larch-org')));
  assert.ok(secrets.some((s) => s.startsWith('ghs_')), 'an installation token is in the list');
  assert.ok(secrets.some((s) => s.split('.').length === 3), 'the JWT is in the list');
  const raw = logged.join('\n'); const file = readFileSync(logFile, 'utf8');
  assert.ok(raw.includes('/repos/alex/site') && raw.includes('/check-runs'), 'the calls were logged, so the check below can fail');
  for (const s of secrets) { assert.ok(!raw.includes(s)); assert.ok(!file.includes(s)); }
});

test('an error names the route and never the credential', async () => {
  fake.failNext('GET', '/repos', 500, { message: 'Server Error' });
  const e = await read().then(() => null, (x: unknown) => x as GitHubError);
  assert.ok(e instanceof GitHubError); assert.equal(e.status, 500); assert.deepEqual(e.body, { message: 'Server Error' });
  assert.match(e.message, /GET \/repos\/alex\/site/); assert.match(e.message, /500/);
  for (const s of gh.secrets()) assert.ok(!e.message.includes(s) && !String(e.stack).includes(s));
});

test('a call that gets no answer is a GitHubError with status 0, and it is not a revocation', async () => {
  fake.failNext('GET', '/repos', 'network');
  await assert.rejects(read(), (e: unknown) => e instanceof GitHubError && e.status === 0 && /GET \/repos\/alex\/site/.test(e.message));
  await read(); assert.deepEqual(revokedOwners, []);
});

test('a call that answers 4xx throws GitHubError with the status and body, so the caller can tell a 409 from a 404', async () => {
  fake.addPull('alex/site', { number: 9, head: HEAD, branch: 'otto/fix' });
  await assert.rejects(
    gh.request('PUT', '/repos/alex/site/pulls/9/merge', { repo: 'alex/site', write: true, body: { sha: 'b'.repeat(40) } }),
    (e: unknown) => e instanceof GitHubError && e.status === 409,
  );
  await assert.rejects(gh.request('GET', '/repos/alex/missing', { repo: 'alex/missing' }), (e: unknown) => e instanceof GitHubError && e.status === 404);
});

test('installations lists where the App is installed, with the repos in each', async () => {
  assert.deepEqual(await gh.installations(), [
    { id: 7, account: 'alex', repos: ['alex/site'] }, { id: 8, account: 'larch-org', repos: ['larch-org/shop'] },
  ]);
});

test('repos lists what Otto can push to, with the App\'s installation or null', async () => {
  assert.deepEqual(await gh.repos(), [
    { fullName: 'alex/site', private: false, installation: 7 }, { fullName: 'alex/no-app', private: true, installation: null },
    { fullName: 'larch-org/shop', private: true, installation: 8 },
  ]);
});

test('repos lists every page, and not a repo Otto can only read', async () => {
  for (let i = 0; i < 101; i++) fake.addRepo(`alex/extra-${String(i).padStart(3, '0')}`);
  fake.addRepo('alex/read-only', { push: false });
  const all = await gh.repos();
  assert.equal(all.length, 3 + 101);
  assert.ok(all.some((r) => r.fullName === 'alex/extra-100') && !all.some((r) => r.fullName === 'alex/read-only'));
});

test('a repo is listed only through the token of its owner, even when another token can see it', async () => {
  // A classic token sees the organization's repos too. They are listed once, from the organization's own token.
  fake.route('GET', '/user/repos', (req) => ({ status: 200, body: [
    { full_name: 'alex/site', private: false, owner: { login: 'alex' }, permissions: { push: true } },
    { full_name: 'larch-org/shop', private: true, owner: { login: 'larch-org' }, permissions: { push: true } },
    { full_name: 'other-org/tool', private: true, owner: { login: 'other-org' }, permissions: { push: true } },
  ].filter((r) => req.credential === 'otto' && (req.owner === 'alex' || r.owner.login === req.owner)) }));
  assert.deepEqual((await gh.repos()).map((r) => r.fullName), ['alex/site', 'larch-org/shop']);
});

test('a broken App does not stop the repo list: the repos come back with no installation', async () => {
  fake.failNext('GET', '/app/installations', 401, { message: 'A JSON web token could not be decoded' });
  assert.deepEqual((await gh.repos()).map((r) => [r.fullName, r.installation]), [['alex/site', null], ['alex/no-app', null], ['larch-org/shop', null]]);
  assert.ok(logged.some((l) => l.includes('"warn"')));
});

test('the end date of each of Otto\'s tokens is read from GitHub\'s header', async () => {
  assert.deepEqual(gh.tokenEnds(), [{ owner: 'alex', at: null }, { owner: 'larch-org', at: null }]);
  fake.setTokenEnd('alex', '2027-03-01T00:00:00Z'); await read(); assert.deepEqual(gh.tokenEnds().find((t) => t.owner === 'alex'), { owner: 'alex', at: '2027-03-01T00:00:00.000Z' });
  assert.equal(gh.tokenEnds().find((t) => t.owner === 'larch-org')!.at, null); // the other token has made no call
});

test('a token with no end date gives null, and a bad header gives null too', async () => {
  fake.setTokenEnd('alex', '2027-03-01T00:00:00Z'); await read();
  fake.setTokenEnd('alex', null); await read(); assert.equal(gh.tokenEnds()[0]!.at, null);
  fake.route('GET', '/repos/alex/site', () => ({ status: 200, body: {}, headers: { 'github-authentication-token-expiration': 'next Tuesday' } }));
  fake.setTokenEnd('alex', '2027-03-01T00:00:00Z'); await read(); assert.equal(gh.tokenEnds()[0]!.at, null);
});

test('polling sends If-None-Match, and a 304 returns the cached body', async () => {
  const events = '/repos/alex/site/issues/events'; const repo = 'alex/site';
  fake.label(repo, 1, 5, 'otto');
  const a = await gh.request('GET', events, { repo, etag: true }); const b = await gh.request('GET', events, { repo, etag: true });
  assert.equal(fake.calls[0]!.headers['if-none-match'], undefined);
  assert.ok(fake.calls.at(-1)!.headers['if-none-match']); assert.equal(a.notModified, false); assert.equal(b.notModified, true); assert.deepEqual(b.data, a.data);
  assert.equal(b.status, 304);
  fake.label(repo, 2, 5, 'otto'); const c = await gh.request('GET', events, { repo, etag: true });
  assert.equal(c.notModified, false); assert.equal((c.data as unknown[]).length, 2); // a change gives the new body
});

test('without etag: true, nothing is cached and no If-None-Match is sent', async () => {
  await read(); await read(); assert.ok(fake.calls.every((c) => c.headers['if-none-match'] === undefined));
});

test('the ETag cache is kept per URL and per token', async () => {
  const get = (path: string, repo: string) => gh.request('GET', path, { repo, etag: true });
  fake.label('alex/site', 1, 5, 'otto'); fake.label('larch-org/shop', 1, 5, 'otto'); fake.label('larch-org/shop', 2, 5, 'otto');
  const a1 = await get('/repos/alex/site/issues/events', 'alex/site'); const b1 = await get('/repos/larch-org/shop/issues/events', 'larch-org/shop');
  const a2 = await get('/repos/alex/site/issues/events', 'alex/site'); const b2 = await get('/repos/larch-org/shop/issues/events', 'larch-org/shop');
  assert.deepEqual([a1.notModified, b1.notModified, a2.notModified, b2.notModified], [false, false, true, true]);
  assert.deepEqual(a2.data, a1.data); assert.deepEqual(b2.data, b1.data); assert.notDeepEqual(a2.data, b2.data);
});

test('the same URL for two owners keeps two ETags', async () => {
  const get = (owner: string) => gh.request<unknown[]>('GET', '/user/repos?per_page=100', { owner, etag: true });
  const [a1, b1] = [await get('alex'), await get('larch-org')]; const [a2, b2] = [await get('alex'), await get('larch-org')];
  assert.deepEqual([a1.notModified, b1.notModified, a2.notModified, b2.notModified], [false, false, true, true]);
  assert.notDeepEqual(a2.data, b2.data);
});

test('under 20% of the rate limit, polls wait for the reset; writes still go', async () => {
  assert.equal(RATE_LIMIT_FLOOR, 0.2);
  assert.equal(gh.pollAllowed(), true);
  fake.setRateLimit(900, 5000, nowSec() + 600); await read();
  assert.equal(gh.pollAllowed(), false);
  await gh.request('POST', '/repos/alex/site/issues', { repo: 'alex/site', write: true, body: { title: 't', body: 'b' } }); // still goes
  clock.advance(601_000); assert.equal(gh.pollAllowed(), true);
});

test('exactly 20% left still polls; one under does not', async () => {
  fake.setRateLimit(1000, 5000, nowSec() + 600); await read(); assert.equal(gh.pollAllowed(), true);
  fake.setRateLimit(999, 5000, nowSec() + 600); await read(); assert.equal(gh.pollAllowed(), false);
});

test('one token under the floor stops polling, and a later answer for another token does not lift it', async () => {
  fake.setRateLimit(100, 5000, nowSec() + 600); await read();
  fake.setRateLimit(4000, 5000, nowSec() + 600); await gh.request('GET', '/repos/larch-org/shop', { repo: 'larch-org/shop' });
  assert.equal(gh.pollAllowed(), false);
});

test('a secondary rate limit waits for retry-after', async () => {
  fake.failNext('GET', '/repos', 403, { message: 'secondary rate limit' }, { 'retry-after': '60' });
  await assert.rejects(read(), (e: unknown) => e instanceof GitHubError && e.status === 403); assert.equal(gh.pollAllowed(), false);
  assert.deepEqual(revokedOwners, []);
  clock.advance(59_000); assert.equal(gh.pollAllowed(), false);
  clock.advance(1_000); assert.equal(gh.pollAllowed(), true);
});

test('a revoked token calls onRevoked once, and a call as Otto then throws TokenRevoked', async () => {
  fake.revokeOtto('alex'); await assert.rejects(read(), TokenRevoked);
  const before = fake.calls.length;
  await assert.rejects(read(), TokenRevoked);
  assert.equal(fake.calls.length, before); // at once, without a request
  assert.deepEqual(revokedOwners, ['alex']);
  await gh.request('GET', '/repos/larch-org/shop', { repo: 'larch-org/shop' }); // another owner's token is not touched
});

test('calls made together with a revoked token call onRevoked once', async () => {
  fake.revokeOtto('alex'); await Promise.allSettled([read(), read(), read()]);
  assert.deepEqual(revokedOwners, ['alex']);
});

test('a failing onRevoked does not hide the revocation', async () => {
  const failing = createGitHub({ config, clock, guard, log: makeLog(logFile, () => []), onRevoked: async () => { throw new Error('the database is busy'); }, onAppSuspended: () => {} });
  fake.revokeOtto('alex'); await assert.rejects(failing.request('GET', '/repos/alex/site', { repo: 'alex/site' }), TokenRevoked);
});

test('a new token in the file is picked up after a 401, and that is not a revocation', async () => {
  fake.revokeOtto('alex'); writeFileSync(tokenFiles['alex']!, fake.issueOttoToken('alex')); await read();
  assert.deepEqual(revokedOwners, []);
  assert.equal(fake.calls.at(-1)!.auth, `Bearer ${fake.ottoToken('alex')}`);
  assert.ok(gh.secrets().includes(fake.ottoToken('alex')) && !gh.secrets().includes(fake.calls[0]!.auth.replace('Bearer ', '')));
});

test('after a revocation, a new token in the file works without a 401 first', async () => {
  fake.revokeOtto('alex'); await assert.rejects(read(), TokenRevoked);
  writeFileSync(tokenFiles['alex']!, fake.issueOttoToken('alex')); await read();
  assert.equal(fake.calls.filter((c) => c.path === '/repos/alex/site').length, 2); // the 401, then the new token's call
  fake.revokeOtto('alex'); await assert.rejects(read(), TokenRevoked);
  assert.deepEqual(revokedOwners, ['alex', 'alex']); // revoked again: that is a new revocation
});

test('a replaced token that GitHub also refuses is a revocation', async () => {
  fake.revokeOtto('alex'); writeFileSync(tokenFiles['alex']!, 'a-token-that-github-never-issued'); await assert.rejects(read(), TokenRevoked);
  assert.deepEqual(revokedOwners, ['alex']);
});

test('a suspended App stops only check runs: Otto still reads and writes, and one notice is raised', async () => {
  fake.suspendApp(); await assert.rejects(checkRun()); await assert.rejects(checkRun()); await read();
  assert.equal(appSuspendedCalls, 1); assert.deepEqual(revokedOwners, []);
  await gh.request('POST', '/repos/alex/site/issues', { repo: 'alex/site', write: true, body: { title: 't', body: 'b' } });
});

test('a suspension that comes while a token is cached is found from the 403, and a new suspension after a recovery raises a new notice', async () => {
  await checkRun(); fake.suspendApp(); await assert.rejects(checkRun(), (e: unknown) => e instanceof GitHubError && e.status === 403);
  assert.equal(appSuspendedCalls, 1);
  fake.unsuspendApp(); await checkRun(); // the old token is dropped and a new one is made
  fake.suspendApp(); await assert.rejects(checkRun());
  assert.equal(appSuspendedCalls, 2);
});

test('an installation listed as suspended raises the notice and is listed with no repos', async () => {
  fake.suspendApp();
  assert.deepEqual(await gh.installations(), [{ id: 7, account: 'alex', repos: [] }, { id: 8, account: 'larch-org', repos: [] }]);
  assert.equal(appSuspendedCalls, 1); // one notice for the App, not one for each installation
  await assert.rejects(checkRun(), AppNotInstalled);
});

test('a suspension seen in the list raises the notice again after a list that shows none', async () => {
  fake.suspendApp(); await gh.installations(); await gh.installations(); assert.equal(appSuspendedCalls, 1);
  fake.unsuspendApp(); await gh.installations(); assert.equal(appSuspendedCalls, 1);
  fake.suspendApp(); await gh.installations(); assert.equal(appSuspendedCalls, 2);
});

test('a 403 on a check run that is not a suspension raises no notice', async () => {
  fake.failNext('POST', '/repos/alex/site/check-runs', 403, { message: 'Resource not accessible by integration' });
  await assert.rejects(checkRun(), (e: unknown) => e instanceof GitHubError && e.status === 403);
  assert.equal(appSuspendedCalls, 0);
});

test('while locked down no token is used', async () => {
  guard.locked = true;
  await assert.rejects(read(), GuardRefused); await assert.rejects(gh.repos(), GuardRefused); await assert.rejects(gh.installations(), GuardRefused);
  await assert.rejects(checkRun(), GuardRefused);
  assert.equal(fake.calls.length, 0);
});

test('while paused a write is refused before any call, and a read goes', async () => {
  guard.paused = true;
  await assert.rejects(gh.request('POST', '/repos/alex/site/issues', { repo: 'alex/site', write: true, body: {} }), (e: unknown) => e instanceof GuardRefused && e.action === 'github_write');
  await assert.rejects(checkRun(), GuardRefused);
  await assert.rejects(gh.graphql('mutation { x }', {}, 'alex/site'), GuardRefused);
  assert.equal(fake.calls.length, 0);
  await read(); await gh.repos(); assert.ok(fake.calls.length > 0);
  assert.deepEqual(fake.state.repos['alex/site']!.checkRuns, []);
});

test('a call that is not a GET is a write unless the caller says it is not', async () => {
  guard.paused = true;
  await assert.rejects(gh.request('POST', '/repos/alex/site/issues', { repo: 'alex/site', body: {} }), GuardRefused); // no write flag: still a write
  await assert.rejects(gh.request('DELETE', '/repos/alex/site/issues/1', { repo: 'alex/site' }), GuardRefused);
  assert.equal(fake.calls.length, 0);
});

test('graphql goes out as Otto with the token of the repo\'s owner; a query is a read and a mutation is a write', async () => {
  fake.route('POST', '/graphql', () => ({ status: 200, body: { data: { x: 1 } } }));
  guard.paused = true;
  const q = await gh.graphql<{ x: number }>('query { x }', { a: 1 }, 'alex/site');
  assert.equal(q.x, 1);
  assert.deepEqual(fake.calls.at(-1)!.body, { query: 'query { x }', variables: { a: 1 } });
  assert.equal(fake.calls.at(-1)!.auth, `Bearer ${fake.ottoToken('alex')}`);
  const before = fake.calls.length;
  await assert.rejects(gh.graphql('mutation Revert($id: ID!) { revertPullRequest(input: {pullRequestId: $id}) { pullRequest { number } } }', { id: 'x' }, 'alex/site'), GuardRefused);
  await assert.rejects(gh.graphql('# revert\n  mutation { x }', {}, 'alex/site'), GuardRefused);
  assert.equal(fake.calls.length, before);
});

const REVERT = 'mutation Revert($id: ID!) { revertPullRequest(input: {pullRequestId: $id}) { revertPullRequest { number } } }';
const mergedPull = () => {
  fake.addPull('alex/site', { number: 9, head: HEAD, branch: 'otto/fix' });
  const pull = fake.state.repos['alex/site']!.pulls[9]!; pull.merged = true; pull.state = 'closed'; return pull;
};

test('a revert goes through GraphQL as Otto, and makes the revert PR', async () => {
  const pull = mergedPull();
  const r = await gh.graphql<{ revertPullRequest: { revertPullRequest: { number: number } } }>(REVERT, { id: pull.nodeId }, 'alex/site');
  assert.equal(r.revertPullRequest.revertPullRequest.number, 10);
  assert.ok(fake.state.repos['alex/site']!.pulls[10]);
});

test('a GraphQL error is a GitHubError that carries the body, even though GitHub answered 200', async () => {
  const pull = mergedPull(); fake.revertConflicts = true;
  await assert.rejects(
    gh.graphql(REVERT, { id: pull.nodeId }, 'alex/site'),
    (e: unknown) => e instanceof GitHubError && e.status === 200 && /conflict/i.test(e.message) && Array.isArray((e.body as { errors: unknown }).errors),
  );
  assert.equal(fake.state.repos['alex/site']!.pulls[10], undefined);
});

test('the JWT lifetimes, the page size and the fetch timeout are constants', () => {
  assert.equal(APP_JWT_BACKDATE_S + APP_JWT_LIFETIME_S, 600);
  const src = readFileSync(new URL('../src/github.ts', import.meta.url), 'utf8');
  assert.ok(!/\b(?:540|600|30_?000)\b/.test(src), 'no magic number for a lifetime or a timeout in github.ts');
});
