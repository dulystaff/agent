import { afterEach, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { loadConfig, type Config } from '../src/config.ts';
import {
  APP_JWT_BACKDATE_S, APP_JWT_LIFETIME_S, GITHUB_ETAG_CACHE_MAX, GITHUB_MAX_PAGES, GITHUB_RATE_LIMIT_WAIT_MS, RATE_LIMIT_FLOOR, TOKEN_RENEW_BEFORE_MS,
} from '../src/constants.ts';
import {
  AppNotInstalled, createGitHub, GitHubError, GuardRefused, idleGitHub, NoIdentity, NoToken, TokenRevoked, WrongCredential, type CutCause, type GitHub,
  type KnownInstallation,
} from '../src/github.ts';
import { createLog, type Log } from '../src/log.ts';
import type { GuardAction } from '../src/ports.ts';
import { fakeClock, type FakeClock } from './helpers/clock.ts';
import { appConfig, configFixture } from './helpers/config.ts';
import { startFakeGitHub, type FakeGitHub } from './helpers/fake-github.ts';

const HEAD = 'a'.repeat(40);
const MIN = 60_000;

let fake: FakeGitHub, clock: FakeClock, gh: GitHub, config: Config;
let guard: { locked: boolean; paused: boolean; lockAfterCalls: number | null; allows(a: GuardAction): boolean };
let logged: string[], logFile: string, revokedOwners: string[], appSuspendedCalls: number, tokenFiles: Record<string, string>;
let causes: CutCause[]; // why each onRevoked was called

// The same kill-path table as the real Guard, for the three levels this client sees: running, paused (reads only), locked down (nothing).
// lockAfterCalls: the agent is locked down once the fake has seen that many calls, so a test can lock it between two requests of one operation.
const makeGuard = () => ({
  locked: false, paused: false, lockAfterCalls: null as number | null,
  allows(a: GuardAction) {
    if (this.locked || (this.lockAfterCalls !== null && fake.calls.length >= this.lockAfterCalls)) return false;
    return this.paused ? a === 'github_read' : true;
  },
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
  connect();
}
// The client for `config`. `known`: path A's installations kept across restarts, as main keeps them in the state table.
function connect(known?: { load(): KnownInstallation[]; save(list: KnownInstallation[]): void }) {
  gh = createGitHub({
    config, clock, guard, log: makeLog(logFile, () => gh.secrets()), known,
    onRevoked: async (owner, cause) => { revokedOwners.push(owner); causes.push(cause); }, onAppSuspended: () => { appSuspendedCalls += 1; },
  });
}

beforeEach(async () => {
  clock = fakeClock(); guard = makeGuard(); logged = []; revokedOwners = []; appSuspendedCalls = 0; causes = [];
  fake = await startFakeGitHub({ clock });
  fake.addRepo('alex/site', { installation: 7 });
  fake.addRepo('alex/no-app', { private: true });
  fake.addRepo('larch-org/shop', { private: true, installation: 8 });
  setup();
});
afterEach(async () => { await fake.close(); });

const read = () => gh.request('GET', '/repos/alex/site', { repo: 'alex/site' });
// Path A: Otto is the App (alex owns it), from its two files in the state folder; larch-org is listed as an owner too, unless told otherwise.
function setupApp(github: Record<string, unknown> = { owners: ['larch-org'] }, known?: Parameters<typeof connect>[0]) {
  config = appConfig(fake, github); logFile = join(dirname(config.stateDir), 'agent.log');
  connect(known);
}
// A place to keep path A's installations, as the state table keeps them across a restart.
const memory = () => { let list: KnownInstallation[] = []; return { load: () => list, save: (l: KnownInstallation[]) => { list = structuredClone(l); }, get list() { return list; } }; };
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

// What git gets to fetch from and push to GitHub as Otto: the credential as a header in git's config, through its environment.
const gitEnv = (token: string) => ({ GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'http.https://github.com/.extraHeader',
  GIT_CONFIG_VALUE_0: `Authorization: Basic ${Buffer.from(`x-access-token:${token}`).toString('base64')}` });

test('gitAuth gives git the token of the repo\'s owner, in its environment, and sends nothing', async () => {
  assert.deepEqual(await gh.gitAuth('alex/site'), gitEnv(fake.ottoToken('alex')));
  assert.deepEqual(await gh.gitAuth('Larch-Org/shop'), gitEnv(fake.ottoToken('larch-org')));
  await assert.rejects(gh.gitAuth('stranger/app'), (e: unknown) => e instanceof NoToken && e.owner === 'stranger');
  assert.equal(fake.calls.length, 0);
  guard.paused = true; assert.deepEqual(await gh.gitAuth('alex/site'), gitEnv(fake.ottoToken('alex'))); // a fetch still goes while paused; the push is the caller's to hold
});

test('gitAuth gives nothing while locked down, or for an owner whose token is known revoked', async () => {
  fake.revokeOtto('alex'); await assert.rejects(read(), TokenRevoked);
  await assert.rejects(gh.gitAuth('alex/site'), TokenRevoked);
  assert.deepEqual(revokedOwners, ['alex']);
  writeFileSync(tokenFiles['alex']!, `${fake.issueOttoToken('alex')}\n`); // a new token in the file is used at once
  assert.deepEqual(await gh.gitAuth('alex/site'), gitEnv(fake.ottoToken('alex')));
  guard.locked = true; await assert.rejects(gh.gitAuth('larch-org/shop'), GuardRefused);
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
  const other = structuredClone(config); other.github.app!.appId = fake.appId + 1;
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
  assert.deepEqual((await gh.repos()).map(({ id: _, ...r }) => r), [
    { fullName: 'alex/site', private: false, installation: 7 }, { fullName: 'alex/no-app', private: true, installation: null },
    { fullName: 'larch-org/shop', private: true, installation: 8 },
  ]);
});

test('repos carries GitHub\'s numeric repo ID, which stays the same when the repo is renamed', async () => {
  const before = (await gh.repos()).find((r) => r.fullName === 'alex/site')!;
  assert.ok(Number.isSafeInteger(before.id) && before.id > 0);
  fake.renameRepo('alex/site', 'alex/web');
  const after = await gh.repos();
  assert.equal(after.find((r) => r.fullName === 'alex/web')?.id, before.id);
  assert.equal(after.some((r) => r.fullName === 'alex/site'), false);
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

test('a response carries GitHub\'s own time, from its Date header, a 304 included', async () => {
  const first = await gh.request('GET', '/repos/alex/site', { repo: 'alex/site', etag: true });
  assert.equal(first.date, new Date(clock.now()).toUTCString());
  clock.advance(5_000);
  const again = await gh.request('GET', '/repos/alex/site', { repo: 'alex/site', etag: true });
  assert.deepEqual([again.notModified, again.date], [true, new Date(clock.now()).toUTCString()]);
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

// --- fix round 1: kill paths, and the safety rulings R1 to R7 ---

const flakyRevoke = (fail: (attempt: number) => Promise<void>) => {
  const state = { attempts: 0 };
  const client = createGitHub({
    config, clock, guard, log: makeLog(logFile, () => []), onAppSuspended: () => {},
    onRevoked: async (owner) => { state.attempts += 1; await fail(state.attempts); revokedOwners.push(owner); },
  });
  return { state, read: () => client.request('GET', '/repos/alex/site', { repo: 'alex/site' }) };
};

test('a failed onRevoked is tried again by the next call, and is not called once it has worked', async () => {
  const f = flakyRevoke(async (n) => { if (n === 1) throw new Error('the database is busy'); });
  fake.revokeOtto('alex');
  await assert.rejects(f.read(), TokenRevoked); assert.deepEqual([f.state.attempts, revokedOwners], [1, []]); // nothing was paused
  const before = fake.calls.length;
  await assert.rejects(f.read(), TokenRevoked); assert.deepEqual([f.state.attempts, revokedOwners], [2, ['alex']]);
  await assert.rejects(f.read(), TokenRevoked); assert.equal(f.state.attempts, 2);
  assert.equal(fake.calls.length, before); // the later calls sent no request
});

test('calls made while onRevoked is running share it, even when it fails; the next call tries again', async () => {
  let release!: () => void; const gate = new Promise<void>((r) => { release = r; });
  let started!: () => void; const running = new Promise<void>((r) => { started = r; });
  const f = flakyRevoke(async () => { started(); await gate; throw new Error('the database is busy'); });
  fake.revokeOtto('alex');
  const first = f.read(); await running;
  const later = [f.read(), f.read()]; // the token is known to be revoked now: they wait for the same call
  release();
  for (const p of [first, ...later]) await assert.rejects(p, TokenRevoked);
  assert.equal(f.state.attempts, 1);
  await assert.rejects(f.read(), TokenRevoked); assert.equal(f.state.attempts, 2);
});

test('two calls that both get a 401 both wait for the one onRevoked before they throw', async () => {
  let release!: () => void; const gate = new Promise<void>((r) => { release = r; });
  let started!: () => void; const running = new Promise<void>((r) => { started = r; });
  const f = flakyRevoke(async () => { started(); await gate; });
  fake.revokeOtto('alex');
  let settled = 0; const both = [f.read(), f.read()].map((p) => p.catch((e: unknown) => e).finally(() => { settled += 1; }));
  await running;
  for (let turn = 0; turn < 500 && fake.calls.length < 2; turn++) await new Promise((r) => setImmediate(r)); // both 401s have come back
  for (let turn = 0; turn < 20; turn++) await new Promise((r) => setImmediate(r));
  assert.equal(fake.calls.length, 2); assert.equal(settled, 0, 'neither call has thrown while the pause is being made');
  release(); const errors = await Promise.all(both);
  assert.ok(errors.every((e) => e instanceof TokenRevoked)); assert.deepEqual([f.state.attempts, revokedOwners], [1, ['alex']]);
});

test('a token replaced while onRevoked runs is a new token: its own revocation is reported too', async () => {
  let release!: () => void; const gate = new Promise<void>((r) => { release = r; });
  let started!: () => void; const running = new Promise<void>((r) => { started = r; });
  const f = flakyRevoke(async (n) => { if (n === 1) { started(); await gate; } });
  fake.revokeOtto('alex');
  const first = f.read(); await running;
  writeFileSync(tokenFiles['alex']!, fake.issueOttoToken('alex')); await f.read(); // the new token works while the first report is still being made
  release(); await assert.rejects(first, TokenRevoked); assert.deepEqual(revokedOwners, ['alex']);
  fake.revokeOtto('alex'); await assert.rejects(f.read(), TokenRevoked);
  assert.deepEqual([f.state.attempts, revokedOwners], [2, ['alex', 'alex']]);
});

test('the guard is asked before every request: a 401 retry makes none once the agent is locked down', async () => {
  fake.revokeOtto('alex'); writeFileSync(tokenFiles['alex']!, fake.issueOttoToken('alex')); // the first request is a 401 and the retry would work
  guard.lockAfterCalls = 1;
  await assert.rejects(read(), GuardRefused); assert.equal(fake.calls.length, 1);
  assert.deepEqual(revokedOwners, []);
  guard.lockAfterCalls = null; await read(); // the new token is the one in use
});

test('the guard is asked before the token request that follows the list of installations', async () => {
  guard.lockAfterCalls = 1;
  await assert.rejects(gh.installations(), GuardRefused);
  assert.deepEqual(fake.calls.map((c) => c.path.split('?')[0]), ['/app/installations']); // the list went out; no token was bought
});

test('the guard is asked before the second page of installations', async () => {
  for (let i = 100; i < 201; i++) fake.state.installations[i] = { id: i, account: `org-${i}`, suspended: false };
  guard.lockAfterCalls = 1;
  await assert.rejects(gh.installations(), GuardRefused);
  assert.equal(fake.calls.length, 1);
});

test('the guard is asked before the suspension check that follows a 403', async () => {
  await gh.installations();
  fake.failNext('POST', '/repos/alex/site/check-runs', 403, { message: 'Resource not accessible by integration' });
  guard.lockAfterCalls = fake.calls.length + 1;
  await assert.rejects(checkRun(), (e: unknown) => e instanceof GitHubError && e.status === 403);
  assert.equal(fake.calls.length, guard.lockAfterCalls);
  assert.ok(!fake.calls.some((c) => c.path === '/app/installations/7'));
});

test('R1: a token never goes to the path of another owner, whatever the path says once it is resolved', async () => {
  const bad: [string, { repo?: string; owner?: string }][] = [
    ['/repos/larch-org/shop', { repo: 'alex/site' }], ['/repos/larch-org/shop', { owner: 'alex' }], ['/repos/alex/site/../../larch-org/shop', { repo: 'alex/site' }],
    ['/repos/alex/%2e%2e/larch-org/shop', { repo: 'alex/site' }], ['/repos//larch-org/shop', { owner: 'alex' }], ['/repos/%6Carch-org/shop', { owner: 'alex' }],
    ['/repos/alex/site', { owner: 'larch-org' }],
  ];
  for (const [path, o] of bad) {
    await assert.rejects(gh.request('GET', path, o), (e: unknown) => e instanceof WrongCredential && e.message.includes(path.split('?')[0]!), path);
    await assert.rejects(gh.request('POST', path, { ...o, write: true, body: {} }), WrongCredential, path);
  }
  for (const path of ['@elsewhere.example/repos/alex/site', 'repos/alex/site']) { // base + path must not change the host
    await assert.rejects(gh.request('GET', path, { repo: 'alex/site' }), (e: unknown) => e instanceof WrongCredential && e.message.includes(path), path);
  }
  assert.equal(fake.calls.length, 0);
  await gh.request('GET', '/repos/ALEX/site?x=1', { repo: 'alex/site' }); await gh.request('GET', '/repos/%61lex/site', { repo: 'alex/site' });
  await gh.request('GET', '/repos/larch-org/shop', { owner: 'larch-org' }); await gh.request('GET', '/user/repos', { owner: 'alex' });
  assert.equal(fake.calls.length, 4);
});

test('R2: GraphQL fails closed: only a document that clearly starts as a query, with no mutation in it, is a read', async () => {
  fake.route('POST', '/graphql', () => ({ status: 200, body: { data: { x: 1 } } }));
  guard.paused = true;
  const reads = ['query { x }', '  \n\tquery Q($a: Int) { x }', '{ x }', 'query Q { x }\n'];
  const writes = [
    'fragment F on Q { x }\nquery { ...F }', '﻿query { x }', 'query { x }\nmutation { y }', 'subscription { x }', 'mutation { x }', '# c\nquery { x }', 'queryX { x }',
    'query { x } # mutation', '', 'q',
  ];
  for (const q of reads) await gh.graphql(q, {}, 'alex/site');
  assert.equal(fake.calls.length, reads.length);
  for (const q of writes) await assert.rejects(gh.graphql(q, {}, 'alex/site'), GuardRefused, JSON.stringify(q));
  assert.equal(fake.calls.length, reads.length);
});

test('R3: the ETag cache holds at most GITHUB_ETAG_CACHE_MAX entries and drops the oldest first', async () => {
  const poll = (i: number) => gh.request('GET', `/repos/alex/site/issues/events?page=${i}`, { repo: 'alex/site', etag: true });
  for (let i = 1; i <= GITHUB_ETAG_CACHE_MAX + 1; i++) await poll(i);
  await poll(1); assert.equal(fake.calls.at(-1)!.headers['if-none-match'], undefined); // the oldest is gone
  const last = await poll(GITHUB_ETAG_CACHE_MAX + 1); assert.ok(fake.calls.at(-1)!.headers['if-none-match']); assert.equal(last.notModified, true); // the newest is kept
  const second = await poll(2); assert.equal(fake.calls.at(-1)!.headers['if-none-match'], undefined); assert.equal(second.notModified, false); // 2 was next to go when 1 came back
});

test('R3: an entry that is stored again counts as the newest, not as the oldest', async () => {
  const poll = (i: number) => gh.request('GET', `/repos/alex/site/issues/events?page=${i}`, { repo: 'alex/site', etag: true });
  for (let i = 1; i <= GITHUB_ETAG_CACHE_MAX; i++) await poll(i);
  fake.label('alex/site', 1, 5, 'otto'); // page 1 changes: the next poll of it gets a new body and stores it again
  assert.equal((await poll(1)).notModified, false);
  await poll(GITHUB_ETAG_CACHE_MAX + 1); // one over the cap: the oldest goes, and that is page 2, not page 1
  const again = await poll(1); assert.ok(fake.calls.at(-1)!.headers['if-none-match']); assert.equal(again.notModified, true);
  await poll(2); assert.equal(fake.calls.at(-1)!.headers['if-none-match'], undefined);
});

test('R3: a 304 gives a copy: changing what one call returned does not change what the next one returns', async () => {
  fake.label('alex/site', 1, 5, 'otto');
  const get = () => gh.request<{ id: number }[]>('GET', '/repos/alex/site/issues/events', { repo: 'alex/site', etag: true });
  const first = await get(); const id = first.data[0]!.id;
  first.data[0]!.id = -1; first.data.push({ id: -2 }); // the first answer is changed by its caller
  const second = await get(); assert.equal(second.notModified, true); assert.deepEqual(second.data.map((e) => e.id), [id]);
  second.data.length = 0; // and so is the 304's
  const third = await get(); assert.deepEqual(third.data.map((e) => e.id), [id]); assert.notEqual(third.data, second.data);
});

test('R4: a token file that is gone does not matter while the token in memory works', async () => {
  rmSync(tokenFiles['alex']!);
  await read(); await read();
  assert.deepEqual(revokedOwners, []); assert.equal(fake.calls.at(-1)!.auth, `Bearer ${fake.ottoToken('alex')}`);
  assert.ok(!logged.some((l) => l.includes('unreadable')), 'the file is not read while the token works');
});

test('R4: a token file that cannot be read after a 401 is logged by owner and error code, never by content', async () => {
  rmSync(tokenFiles['alex']!); fake.revokeOtto('alex');
  await assert.rejects(read(), TokenRevoked); assert.deepEqual(revokedOwners, ['alex']);
  const line = logged.find((l) => l.includes('unreadable'))!;
  assert.ok(line, 'the unreadable file was logged'); assert.match(line, /alex/); assert.match(line, /ENOENT/);
  for (const s of gh.secrets()) assert.ok(!logged.join('\n').includes(s));
  writeFileSync(tokenFiles['alex']!, fake.issueOttoToken('alex')); await read(); // the file is back with a new token: the next call uses it
});

test('R5: a 429, or a rate-limit 403, with no Retry-After waits GITHUB_RATE_LIMIT_WAIT_MS; a 403 that is not a rate limit does not stop polling', async () => {
  assert.equal(GITHUB_RATE_LIMIT_WAIT_MS, 60_000);
  fake.failNext('GET', '/repos', 429, { message: 'API rate limit exceeded' });
  await assert.rejects(read(), (e: unknown) => e instanceof GitHubError && e.status === 429);
  assert.equal(gh.pollAllowed(), false); clock.advance(GITHUB_RATE_LIMIT_WAIT_MS - 1); assert.equal(gh.pollAllowed(), false);
  clock.advance(1); assert.equal(gh.pollAllowed(), true);
  fake.failNext('GET', '/repos', 403, { message: 'You have exceeded a secondary rate limit.' });
  await assert.rejects(read()); assert.equal(gh.pollAllowed(), false);
  clock.advance(GITHUB_RATE_LIMIT_WAIT_MS); assert.equal(gh.pollAllowed(), true);
  fake.failNext('GET', '/repos', 403, { message: 'Resource not accessible by personal access token' });
  await assert.rejects(read()); assert.equal(gh.pollAllowed(), true); // a missing permission on one repo must not stop polling of every repo
  assert.deepEqual(revokedOwners, []);
});

test('R5: a Retry-After longer than the minimum is kept, and a 429 with a short one is not stretched', async () => {
  fake.failNext('GET', '/repos', 429, { message: 'slow down' }, { 'retry-after': '300' });
  await assert.rejects(read()); clock.advance(299_000); assert.equal(gh.pollAllowed(), false); clock.advance(1_000); assert.equal(gh.pollAllowed(), true);
  fake.failNext('GET', '/repos', 429, { message: 'slow down' }, { 'retry-after': '5' });
  await assert.rejects(read()); clock.advance(5_000); assert.equal(gh.pollAllowed(), true);
});

test('R5: a 403 on a check run keeps the installation token, and a 401 drops it', async () => {
  await checkRun(); assert.equal(tokenRequests(), 1);
  fake.failNext('POST', '/repos/alex/site/check-runs', 403, { message: 'Resource not accessible by integration' });
  await assert.rejects(checkRun()); await checkRun(); assert.equal(tokenRequests(), 1);
  assert.equal(appSuspendedCalls, 0);
  fake.failNext('POST', '/repos/alex/site/check-runs', 401, { message: 'Bad credentials' });
  await assert.rejects(checkRun()); await checkRun(); assert.equal(tokenRequests(), 2);
});

test('R6: one suspended installation and one healthy one raise one notice, not one at every refresh', async () => {
  fake.suspendApp(7);
  await gh.installations(); await gh.installations(); await gh.repos(); await gh.repos();
  assert.equal(appSuspendedCalls, 1);
  await assert.rejects(checkRun(), AppNotInstalled); // the suspended installation is listed with no repos
  await checkRunOn('larch-org/shop'); // the healthy one works, and that does not clear the suspension of the other
  await gh.installations();
  assert.equal(appSuspendedCalls, 1);
  fake.unsuspendApp(7); await gh.installations(); assert.equal(appSuspendedCalls, 1);
  fake.suspendApp(7); await gh.installations(); assert.equal(appSuspendedCalls, 2); // a new suspension after a recovery
});

test('R6: a second installation suspended while the first still is raises no second notice', async () => {
  fake.suspendApp(7); await gh.installations(); fake.suspendApp(8); await gh.installations();
  assert.equal(appSuspendedCalls, 1);
  fake.unsuspendApp(7); await gh.installations(); fake.unsuspendApp(8); await gh.installations(); // 7 is healthy, 8 healthy: none are suspended
  fake.suspendApp(8); await gh.installations(); assert.equal(appSuspendedCalls, 2);
});

test('R6: an installation that is gone is no longer suspended: it raises a notice again if it comes back suspended', async () => {
  fake.suspendApp(7); await gh.installations(); assert.equal(appSuspendedCalls, 1);
  const gone = fake.state.installations[7]!; delete fake.state.installations[7]; await gh.installations(); // uninstalled
  fake.state.installations[7] = gone; await gh.installations(); // installed again, still suspended
  assert.equal(appSuspendedCalls, 2);
});

test('R7: a short page with rel=next is followed, and a full page with no rel=next is the last', async () => {
  const repoOf = (n: number) => ({ full_name: `alex/p${n}`, private: false, owner: { login: 'alex' }, permissions: { push: true } });
  const link = (at: number) => `<${fake.url}/user/repos?per_page=100&page=${at}>`;
  fake.route('GET', '/user/repos', (req) => {
    const at = Number(req.query['page'] ?? 1);
    if (req.owner !== 'alex') return { status: 200, body: [] };
    if (at === 3) return { status: 200, body: Array.from({ length: 100 }, (_, i) => repoOf(300 + i)), headers: { link: `${link(2)}; rel="prev"` } };
    return { status: 200, body: [repoOf(at)], headers: { link: `${link(at + 1)}; rel="next", ${link(3)}; rel="last"` } };
  });
  const all = await gh.repos();
  assert.deepEqual(all.slice(0, 2).map((r) => r.fullName), ['alex/p1', 'alex/p2']); assert.equal(all.length, 102);
  assert.equal(fake.calls.filter((c) => c.path.startsWith('/user/repos')).length, 3 + 1); // alex's three pages, and the organization's one
});

test('R7: a Link to another host is not followed, and a Link that never ends stops at GITHUB_MAX_PAGES', async () => {
  fake.route('GET', '/user/repos', () => ({ status: 200, body: [], headers: { link: '<https://elsewhere.example/user/repos?page=2>; rel="next"' } }));
  assert.deepEqual(await gh.repos(), []); // a request to that host would fail, and so would this call
  fake.calls.length = 0;
  let served = 0; // the list does end, a few pages after the cap, so a client with no cap fails this test and does not run for ever
  // each link names a new page (one naming the same page again is refused at once: R10)
  fake.route('GET', '/user/repos', () => ({ status: 200, body: [], headers: ++served > GITHUB_MAX_PAGES + 5 ? {} as Record<string, string> : { link: `<${fake.url}/user/repos?page=${served + 1}>; rel="next"` } }));
  await assert.rejects(gh.repos(), (e: unknown) => e instanceof GitHubError && /pages/.test(e.message));
  assert.equal(fake.calls.filter((c) => c.path.startsWith('/user/repos') && c.auth.endsWith(fake.ottoToken('alex'))).length, GITHUB_MAX_PAGES);
});

test('R7: request returns the path of the next page from the Link header, and a 304 returns it too', async () => {
  for (let n = 1; n <= 3; n++) fake.label('alex/site', n, 5, 'otto');
  const get = (page: number) => gh.request('GET', `/repos/alex/site/issues/events?per_page=2&page=${page}`, { repo: 'alex/site', etag: true });
  const first = await get(1); assert.equal(first.next, '/repos/alex/site/issues/events?per_page=2&page=2');
  assert.equal((await get(1)).next, first.next); // from the copy on a 304
  const last = await get(2); assert.equal(last.next, null);
});

const appCalls = () => fake.calls.filter((c) => c.credential === 'jwt' || c.credential === 'installation');

test('R8: the App allowlist is matched on the path as it resolves, so a dot segment never takes the App to another route', async () => {
  const bad: [string, string, { repo?: string }][] = [
    ['GET', '/app/../user/repos', {}], ['GET', '/app/%2e%2e/user/repos', {}], ['GET', '/app/installations/../../user/repos', {}],
    ['GET', '/installation/../repos/alex/site', { repo: 'alex/site' }], ['GET', '/installation/%2E%2E/repos/alex/site', { repo: 'alex/site' }],
    ['GET', '/installation/%2e%2e%2frepos/alex/site', { repo: 'alex/site' }], // not a dot segment to the URL, but a server may decode it
    ['POST', '/repos/alex/%2e%2e/check-runs', { repo: 'alex/site' }], // resolves to /repos/check-runs
  ];
  for (const [method, path, o] of bad) {
    const body = method === 'GET' ? undefined : { name: 'x', head_sha: HEAD };
    await assert.rejects(gh.request(method, path, { ...o, as: 'app', write: method !== 'GET', body }), WrongCredential, path);
  }
  assert.equal(fake.calls.length, 0); // no call at all, so none with the App's JWT or an installation token
  await gh.request('GET', '/app/installations', { as: 'app' }); await checkRun();
  assert.ok(appCalls().length > 0);
});

test('R8: a next page the App follows stays inside its allowlist, for its JWT and for an installation token', async () => {
  fake.route('GET', '/installation/repositories', () => ({
    status: 200, body: { total_count: 0, repositories: [] }, headers: { link: `<${fake.url}/installation/../repos/alex/site?page=2>; rel="next"` },
  }));
  await assert.rejects(gh.installations(), WrongCredential);
  assert.equal(fake.calls.filter((c) => c.path.startsWith('/repos/')).length, 0);
  fake.route('GET', '/app/installations', () => ({ status: 200, body: [], headers: { link: `<${fake.url}/app/../user/repos?page=2>; rel="next"` } }));
  await assert.rejects(gh.installations(), WrongCredential);
  assert.equal(fake.calls.filter((c) => c.path.startsWith('/user/')).length, 0);
  assert.ok(appCalls().length > 0 && appCalls().every((c) => /^\/(?:app|installation)\//.test(c.path)));
});

test('R8: with a path prefix in apiUrl, a path that resolves outside it is refused, for Otto and for the App', async () => {
  setup((raw) => { raw.github['apiUrl'] = `${fake.url}/api/v3`; });
  await assert.rejects(gh.request('GET', '/../../repos/larch-org/shop', { owner: 'alex' }), WrongCredential);
  await assert.rejects(gh.request('GET', '/../v3x/user/repos', { owner: 'alex' }), WrongCredential); // shares the prefix, but is not under it
  await assert.rejects(gh.request('GET', '/app/../../../app/installations', { as: 'app' }), WrongCredential);
  assert.equal(fake.calls.length, 0);
});

test('R9: Otto\'s token never goes to a repo named by id, to the org of another owner, or to a write under /users', async () => {
  fake.route('GET', '/orgs/:o/repos', () => ({ status: 200, body: [] }));
  fake.route('GET', '/users/:u', (req) => ({ status: 200, body: { login: req.params['u'] } }));
  const bad: [string, string, { repo?: string; owner?: string }][] = [
    ['GET', '/repositories/123/compare/a...b', { repo: 'alex/site' }], ['GET', '/repositories/123', { owner: 'alex' }], ['GET', '/repositories', { owner: 'alex' }],
    ['GET', '/repos/alex/../../repositories/123', { repo: 'alex/site' }], // the owner of an id is unknown without a lookup
    ['GET', '/orgs/larch-org/repos', { owner: 'alex' }], ['GET', '/orgs/%6Carch-org/repos', { owner: 'alex' }], ['GET', '/orgs/alex/../larch-org/repos', { owner: 'alex' }],
    ['POST', '/orgs/larch-org/repos', { owner: 'alex' }], ['GET', '/orgs//repos', { owner: 'alex' }],
    ['POST', '/users/someone/x', { owner: 'alex' }], ['PUT', '/users/someone/following', { owner: 'alex' }], ['DELETE', '/users/someone', { owner: 'alex' }],
  ];
  for (const [method, path, o] of bad) {
    await assert.rejects(gh.request(method, path, { ...o, body: method === 'GET' ? undefined : {} }), WrongCredential, `${method} ${path}`);
  }
  assert.equal(fake.calls.length, 0);
  await gh.request('GET', '/orgs/larch-org/repos', { owner: 'larch-org' }); await gh.request('GET', '/orgs/LARCH-ORG/repos', { owner: 'larch-org' });
  await gh.request('GET', '/users/someone', { owner: 'alex' }); await gh.request('GET', '/repositoriesx', { owner: 'alex' }).catch(() => {}); // another route
  assert.equal(fake.calls.length, 4);
});

test('R9: a check run goes only to the repo the caller named, whatever the path resolves to', async () => {
  const body = { name: 'dulystaff', head_sha: HEAD, status: 'completed', conclusion: 'success' };
  const bad: [string, string | undefined][] = [
    ['/repos/alex/site/../../larch-org/shop/check-runs', 'alex/site'], ['/repos/larch-org/shop/check-runs', 'alex/site'], ['/repos/alex/site/check-runs', undefined],
  ];
  for (const [path, repo] of bad) {
    await assert.rejects(gh.request('POST', path, { ...(repo ? { repo } : {}), as: 'app', write: true, body }), WrongCredential, path);
  }
  assert.equal(fake.calls.length, 0); assert.deepEqual(fake.state.repos['larch-org/shop']!.checkRuns, []);
  await gh.request('POST', '/repos/Larch-Org/shop/check-runs', { repo: 'larch-org/shop', as: 'app', write: true, body });
  assert.equal(fake.state.repos['larch-org/shop']!.checkRuns.length, 1);
});

test('R10: GitHub\'s next link by repo id is followed on the original path with only its paging query, and that URL is never called', async () => {
  for (let n = 1; n <= 5; n++) fake.label('alex/site', n, 5, 'otto'); // the fake, like GitHub, names the next page /repositories/{id}/...
  const first = await gh.request('GET', '/repos/alex/site/issues/events?per_page=2', { repo: 'alex/site' });
  assert.equal(first.next, '/repos/alex/site/issues/events?per_page=2&page=2');
  const second = await gh.request('GET', first.next!, { repo: 'alex/site' });
  assert.equal(second.next, '/repos/alex/site/issues/events?per_page=2&page=3');
  assert.ok(fake.calls.length === 2 && !fake.calls.some((c) => c.path.startsWith('/repositories')));
  const id = fake.state.repos['alex/site']!.id;
  const linked = (link: string) => { fake.route('GET', '/repos/alex/site/issues', () => ({ status: 200, body: [], headers: { link: `<${fake.url}${link}>; rel="next"` } })); };
  linked(`/repositories/${id}/issues?state=closed&page=4&per_page=5&after=Y2&before=X1&labels=evil`); // only page, per_page, after and before are taken
  assert.equal((await gh.request('GET', '/repos/alex/site/issues?state=all', { repo: 'alex/site' })).next, '/repos/alex/site/issues?state=all&page=4&per_page=5&after=Y2&before=X1');
  linked('/repos/ALEX/Site/issues?page=2'); // the same path in another case
  assert.equal((await gh.request('GET', '/repos/alex/site/issues', { repo: 'alex/site' })).next, '/repos/alex/site/issues?page=2');
  linked(`/repositories/${id}/issues?page=5`); // a paging key the link leaves out goes too
  assert.equal((await gh.request('GET', '/repos/alex/site/issues?after=X&page=4&state=open', { repo: 'alex/site' })).next, '/repos/alex/site/issues?page=5&state=open');
});

test('R10: a next link that is neither the same path nor /repositories/{id} with the same rest is refused, and not followed', async () => {
  const id = fake.state.repos['alex/site']!.id;
  for (const link of [`/repositories/${id}/pulls`, `/repositories/${id}/issues/extra`, '/repositories/abc/issues', '/repositories/1e3/issues', '/repos/alex/other/issues',
    '/repos/larch-org/shop/issues', '/user/repos', '/repositories//issues', `/repositories/${id}`]) {
    fake.calls.length = 0;
    fake.route('GET', '/repos/alex/site/issues', () => ({ status: 200, body: [], headers: { link: `<${fake.url}${link}?page=2>; rel="next"` } }));
    await assert.rejects(gh.request('GET', '/repos/alex/site/issues', { repo: 'alex/site' }), WrongCredential, link);
    assert.equal(fake.calls.length, 1, link);
  }
});

test('R10: a next link that names the same page again is refused, so a since-only link cannot read one page GITHUB_MAX_PAGES times', async () => {
  const id = fake.state.repos['alex/site']!.id;
  for (const [asked, link] of [['/repos/alex/site/issues', `/repositories/${id}/issues?since=2026-01-01`], ['/repos/alex/site/issues?page=2', `/repositories/${id}/issues?page=2`],
    ['/repos/alex/site/issues?state=all&page=3', '/repos/alex/site/issues?page=3&state=closed']] as const) {
    fake.calls.length = 0;
    fake.route('GET', '/repos/alex/site/issues', () => ({ status: 200, body: [], headers: { link: `<${fake.url}${link}>; rel="next"` } }));
    await assert.rejects(gh.request('GET', asked, { repo: 'alex/site' }), (e: unknown) => e instanceof WrongCredential && /same page/.test(e.message), link);
    assert.equal(fake.calls.length, 1, link);
  }
});

test('R10: a redirect is never followed: a renamed or moved repo is an error that says so, and the token goes nowhere else', async () => {
  const to = { location: `${fake.url}/repositories/42/pulls/1` };
  fake.failNext('GET', '/repos/alex/site', 301, { message: 'Moved Permanently', url: to.location }, to);
  await assert.rejects(gh.request('GET', '/repos/alex/site/pulls/1', { repo: 'alex/site' }),
    (e: unknown) => e instanceof GitHubError && e.status === 301 && e.message.includes('alex/site') && /renamed or moved/.test(e.message) && /settings/.test(e.message));
  fake.failNext('POST', '/repos/alex/site', 307, { message: 'Temporary Redirect' }, to);
  await assert.rejects(gh.request('POST', '/repos/alex/site/issues', { repo: 'alex/site', body: { title: 'x' } }), (e: unknown) => e instanceof GitHubError && e.status === 307);
  fake.failNext('PATCH', '/repos/alex/site', 308, { message: 'Permanent Redirect' }, to);
  await assert.rejects(gh.request('PATCH', '/repos/alex/site/issues/1', { repo: 'alex/site', body: { title: 'x' } }), (e: unknown) => e instanceof GitHubError && e.status === 308);
  assert.equal(fake.calls.length, 3); assert.ok(!fake.calls.some((c) => c.path.startsWith('/repositories')));
  assert.equal((await read()).status, 200); // nothing else changed
});

// ---- path A: Otto is the App, which also makes the check runs

test('path A: a write to alex/site uses the token of the App on alex, and never a personal token', async () => {
  setupApp();
  await gh.request('POST', '/repos/alex/site/issues', { repo: 'alex/site', body: { title: 't' } });
  const used = fake.calls.at(-1)!.auth.replace('Bearer ', '');
  await gh.request('GET', '/repos/larch-org/shop', { repo: 'larch-org/shop' });
  assert.deepEqual(fake.calls.filter((c) => c.path.startsWith('/repos/')).map((c) => [c.method, c.credential, c.installation]),
    [['POST', 'installation', 7], ['GET', 'installation', 8]]);
  assert.ok(!fake.calls.some((c) => c.credential === 'otto'));
  assert.equal(fake.state.repos['alex/site']!.issues[1]!.title, 't');
  assert.ok(gh.secrets().includes(used), 'the log redacts it');
  await assert.rejects(gh.request('GET', '/repos/larch-org/shop', { repo: 'alex/site' }), WrongCredential); // alex's token never goes to another owner's path
});

test('path A: repos() lists the repos of every active installation, with GitHub\'s IDs, and reads no personal list', async () => {
  setupApp(); fake.addRepo('alex/web', { installation: 7, private: true });
  const list = await gh.repos();
  const want = (n: string) => [n, fake.state.repos[n]!.id, fake.state.repos[n]!.private, fake.state.repos[n]!.installation];
  assert.deepEqual(list.map((r) => [r.fullName, r.id, r.private, r.installation]), ['alex/site', 'alex/web', 'larch-org/shop'].map(want));
  assert.ok(!fake.calls.some((c) => c.path.startsWith('/user')));
});

for (const how of ['uninstalled', 'suspended'] as const) {
  test(`path A: an App ${how} on an owner pauses with token_revoked once, the repo list says so, and a new install does not resume`, async () => {
    setupApp(); await read();
    if (how === 'uninstalled') fake.uninstallApp(7); else fake.suspendApp(7);
    await assert.rejects(read(), (e: unknown) => e instanceof TokenRevoked && e.owner === 'alex'); // the token in hand fails: the installation is read again
    const n = fake.calls.length;
    await assert.rejects(read(), TokenRevoked); assert.equal(fake.calls.length, n, 'no request while the App is cut off there');
    await assert.rejects(gh.repos(), TokenRevoked); // rather than a list without alex's repos, which would lose each of them
    assert.deepEqual(revokedOwners, ['alex']); assert.equal(appSuspendedCalls, 0, 'on path A the pause says it all');
    await gh.request('GET', '/repos/larch-org/shop', { repo: 'larch-org/shop' }); // the App on another owner still works
    if (how === 'suspended') { // Resume before it is unsuspended pauses again at the next call; an uninstall is forgotten instead (tests below)
      assert.deepEqual(gh.rearm(), []); await assert.rejects(read(), TokenRevoked);
    }
    const pauses = how === 'suspended' ? ['alex', 'alex'] : ['alex'];
    assert.deepEqual(revokedOwners, pauses);
    const id = how === 'uninstalled' ? 9 : 7;
    if (how === 'uninstalled') fake.installApp('alex/site', id); else fake.unsuspendApp(7);
    assert.ok((await gh.repos()).some((r) => r.fullName === 'alex/site' && r.installation === id));
    await read(); assert.equal(fake.calls.at(-1)!.installation, id);
    assert.deepEqual(revokedOwners, pauses, 'the new install calls nothing: the pause stays until Resume');
  });
}

test('path A: a repo the App is not on gets NoToken, and no request goes out', async () => {
  setupApp(); await gh.installations();
  const n = fake.calls.length;
  await assert.rejects(gh.request('GET', '/repos/stranger/app', { repo: 'stranger/app' }), (e: unknown) => e instanceof NoToken && e.owner === 'stranger');
  await assert.rejects(gh.request('GET', '/user/repos'), (e: unknown) => e instanceof NoToken && e.owner === null);
  assert.equal(fake.calls.length, n);
});

test('path A: gitAuth gives git the token of the App\'s installation on the repo\'s owner, and none once the App is cut off there', async () => {
  setupApp();
  const env = await gh.gitAuth('alex/site');
  await read(); assert.deepEqual(env, gitEnv(fake.calls.at(-1)!.auth.replace('Bearer ', '')));
  await assert.rejects(gh.gitAuth('stranger/app'), (e: unknown) => e instanceof NoToken && e.owner === 'stranger');
  fake.uninstallApp(7); await assert.rejects(read(), TokenRevoked);
  await assert.rejects(gh.gitAuth('alex/site'), TokenRevoked);
});

test('path A: no token end is reported', async () => {
  setupApp(); await read();
  assert.deepEqual(gh.tokenEnds(), []);
});

test('path A: a 401 reads the installation again once; still installed, the call goes again with a new token, and nothing pauses', async () => {
  setupApp(); await read();
  fake.failNext('GET', '/repos/alex/site', 401, { message: 'Bad credentials' });
  await read();
  assert.deepEqual(fake.calls.slice(-4).map((c) => [c.method, c.path.split('?')[0], c.credential]), [
    ['GET', '/repos/alex/site', 'installation'], ['GET', '/app/installations/7', 'jwt'], ['POST', '/app/installations/7/access_tokens', 'jwt'],
    ['GET', '/repos/alex/site', 'installation']]);
  assert.deepEqual(revokedOwners, []);
  fake.failNext('GET', '/repos/alex/site', 403, { message: 'Resource not accessible by integration' }); // a permission, not a cut
  const n = fake.calls.length;
  await assert.rejects(read(), (e: unknown) => e instanceof GitHubError && e.status === 403);
  assert.deepEqual(revokedOwners, []);
  assert.equal(fake.calls.length, n + 1, 'a permission 403 reads no installation');
});

test('path A: the guard is asked before the installation is read again: locked down after a 403, nothing more goes out', async () => {
  setupApp(); await read();
  fake.failNext('GET', '/repos/alex/site', 403, { message: 'This installation has been suspended' });
  guard.lockAfterCalls = fake.calls.length + 1;
  await assert.rejects(read(), GuardRefused);
  assert.equal(fake.calls.length, guard.lockAfterCalls); assert.deepEqual(revokedOwners, []);
});

test('path A: check runs go with the same App, through the installation of the repo', async () => {
  setupApp(); await checkRun();
  assert.deepEqual(fake.state.repos['alex/site']!.checkRuns.map((c) => c.appId), [fake.appId]);
  assert.deepEqual(fake.calls.filter((c) => c.path.endsWith('/check-runs')).map((c) => c.installation), [7]);
});

test('path A: an owner renamed on GitHub keeps its installation: nothing is cut, and its calls go under the new name', async () => {
  setupApp(); await gh.repos(); await read();
  fake.state.installations[7]!.account = 'alex2'; fake.renameRepo('alex/site', 'alex2/site'); // the same installation, under a new login
  assert.ok((await gh.repos()).some((r) => r.fullName === 'alex2/site' && r.installation === 7));
  await gh.repos(); gh.rearm(); await gh.repos();
  await gh.request('GET', '/repos/alex2/site', { repo: 'alex2/site' }); assert.equal(fake.calls.at(-1)!.installation, 7);
  assert.deepEqual(revokedOwners, []);
});

test('path A: the installations Otto knows are kept: one missing at a restart cuts its owner once, and Resume forgets it', async () => {
  const kept = memory();
  setupApp(undefined, kept); await gh.repos();
  const pinned = (id: number, login: string) => ({ id, login, accountId: fake.state.installations[id]?.accountId }); // each owner's account ID is kept too
  assert.deepEqual(kept.list, [pinned(7, 'alex'), pinned(8, 'larch-org')]);
  fake.uninstallApp(8); // while the control plane was down
  connect(kept);
  await assert.rejects(gh.repos(), (e: unknown) => e instanceof TokenRevoked && e.owner === 'larch-org');
  await assert.rejects(gh.request('GET', '/repos/larch-org/shop', { repo: 'larch-org/shop' }), TokenRevoked);
  assert.deepEqual([revokedOwners, causes], [['larch-org'], ['app']]);
  assert.deepEqual(gh.rearm(), ['larch-org'], 'Resume forgets an installation that is gone');
  assert.deepEqual((await gh.repos()).map((r) => r.fullName), ['alex/site'], 'its repos go the way of any lost repo');
  await assert.rejects(gh.request('GET', '/repos/larch-org/shop', { repo: 'larch-org/shop' }), NoToken);
  assert.deepEqual([revokedOwners, kept.list], [['larch-org'], [pinned(7, 'alex')]]);
});

test('path A: a suspended installation stays known and keeps cutting until it is unsuspended, Resume or not', async () => {
  const kept = memory();
  setupApp(undefined, kept); await gh.repos(); fake.suspendApp(8);
  await assert.rejects(gh.repos(), TokenRevoked);
  assert.deepEqual(gh.rearm(), []); await assert.rejects(gh.repos(), TokenRevoked);
  assert.deepEqual([revokedOwners, kept.list.map((k) => k.id)], [['larch-org', 'larch-org'], [7, 8]]);
  fake.unsuspendApp(8); assert.equal((await gh.repos()).length, 2);
});

test('path A: only the App\'s own owner and the owners listed count; another installation is ignored, and its removal cuts nothing', async () => {
  setupApp({}); fake.addRepo('stranger/x', { installation: 99 });
  assert.deepEqual((await gh.repos()).map((r) => r.fullName), ['alex/site'], 'larch-org is not listed, and stranger never is');
  setupApp({ owners: ['Larch-Org'] });
  assert.deepEqual((await gh.repos()).map((r) => r.fullName), ['alex/site', 'larch-org/shop'], 'a listed owner counts, whatever its case');
  await assert.rejects(gh.request('GET', '/repos/stranger/x', { repo: 'stranger/x' }), NoToken);
  logged.length = 0; await gh.repos(); fake.suspendApp(99); await gh.repos(); fake.uninstallApp(99); await gh.repos();
  assert.deepEqual(revokedOwners, []);
  assert.equal(logged.filter((l) => l.includes('github App installation ignored')).length, 0, 'logged once, when first seen');
  setupApp({}); await gh.repos(); logged.length = 0; fake.addRepo('stranger/y', { installation: 98 }); await gh.repos(); await gh.repos();
  assert.equal(logged.filter((l) => l.includes('github App installation ignored')).length, 1, 'logged once');
  fake.state.app.owner = 'larch-org'; setupApp({}); // the App's owner is found by GitHub's account ID
  assert.deepEqual((await gh.repos()).map((r) => r.fullName), ['larch-org/shop']);
});

test('path A: a quick reinstall between two lists does not pause: the call goes through the new installation', async () => {
  setupApp(); await read();
  fake.uninstallApp(7); fake.installApp('alex/site', 9);
  await read(); assert.equal(fake.calls.at(-1)!.installation, 9);
  assert.deepEqual(revokedOwners, []);
});

test('path A: a deleted App pauses once, in its own words, after one re-check of the App', async () => {
  setupApp(); await gh.repos();
  fake.deleteApp(); fake.calls.length = 0;
  await assert.rejects(gh.repos(), TokenRevoked);
  assert.deepEqual(fake.calls.map((c) => [c.method, c.path.split('?')[0]]), [['GET', '/app/installations'], ['GET', '/app']]);
  await assert.rejects(read(), TokenRevoked); await assert.rejects(gh.repos(), TokenRevoked);
  assert.deepEqual([revokedOwners, causes], [[config.github.account], ['app_gone']]);
  fake.state.app.deleted = false; assert.equal((await gh.repos()).length, 2, 'a key that works again lists again'); await read();
});

test('path A: a token dropped after a 401, or replaced when it is renewed, stays redacted until it ends', async () => {
  setupApp(); await read(); const first = fake.calls.at(-1)!.auth.replace('Bearer ', '');
  fake.failNext('GET', '/repos/alex/site', 401, { message: 'Bad credentials' }); await read();
  const second = fake.calls.at(-1)!.auth.replace('Bearer ', '');
  assert.notEqual(first, second); assert.ok(gh.secrets().includes(first), 'the dropped token');
  clock.advance(51 * MIN); await read(); // renewed: the second is replaced
  assert.ok(gh.secrets().includes(second), 'the replaced token');
  clock.advance(10 * MIN); assert.ok(!gh.secrets().includes(first) && !gh.secrets().includes(second), 'each leaves once it has ended');
});

test('the App key is checked again before each JWT: loosened, or a link, nothing goes out', async () => {
  setupApp(); const key = config.github.app!.privateKeyFile;
  chmodSync(key, 0o644);
  await assert.rejects(gh.installations(), /must be mode 0600/); assert.equal(fake.calls.length, 0);
  chmodSync(key, 0o600); rmSync(key); symlinkSync(fake.appKeyFile, key);
  await assert.rejects(gh.installations(), /ELOOP|link/); assert.equal(fake.calls.length, 0);
});

test('the App key swapped for a named pipe is refused at once, and nothing blocks', () => {
  setupApp(); const key = config.github.app!.privateKeyFile;
  rmSync(key); execFileSync('mkfifo', [key]);
  // In a child process: an open that blocked would stop this process's own event loop, and a test timeout could never fire.
  const script = `const { createGitHub } = await import(${JSON.stringify(new URL('../src/github.ts', import.meta.url).href)});
    const gh = createGitHub({ config: ${JSON.stringify(config)}, clock: { now: Date.now }, guard: { allows: () => true }, log: { info() {}, warn() {}, error() {} },
      onRevoked: async () => {}, onAppSuspended: () => {} });
    await gh.installations().then(() => console.log('read it'), (e) => console.log(e.message));`;
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', script], { timeout: 5_000, encoding: 'utf8' });
  assert.equal(r.signal, null, 'it did not block'); assert.match(r.stdout, /is not a file/);
});

test('path A: a known list that is not a list reads as none, with one line that names it, and the client still works', async () => {
  setupApp(undefined, { load: () => ({ 7: 'alex' }) as unknown as KnownInstallation[], save: () => {} });
  assert.equal((await gh.repos()).length, 2);
  assert.equal(logged.filter((l) => l.includes('github_installations')).length, 1);
  setupApp(undefined, { load: () => [null, { id: 'x', login: 1 }, { id: 0, login: 'alex' }, { id: 7 }] as unknown as KnownInstallation[], save: () => {} });
  assert.equal((await gh.repos()).length, 2, 'entries that are not installations are left out');
});

test('path A: a listed owner renamed on GitHub pauses once, and stays known: it is not forgotten without a word', async () => {
  const kept = memory(); setupApp(undefined, kept); await gh.repos();
  fake.state.installations[8]!.account = 'larch-new'; fake.renameRepo('larch-org/shop', 'larch-new/shop'); // github.owners still names larch-org
  await assert.rejects(gh.repos(), (e: unknown) => e instanceof TokenRevoked && e.owner === 'larch-org');
  await assert.rejects(gh.repos(), TokenRevoked);
  assert.deepEqual([revokedOwners, causes], [['larch-org'], ['owner_renamed']]);
  assert.deepEqual(gh.rearm(), [], 'Resume forgets nothing'); await assert.rejects(gh.repos(), TokenRevoked);
  assert.deepEqual(kept.list.map((k) => [k.id, k.login]), [[7, 'alex'], [8, 'larch-org']]);
  setupApp({ owners: ['larch-new'] }, kept); // the new name in github.owners, and a restart
  assert.deepEqual((await gh.repos()).map((r) => r.fullName), ['alex/site', 'larch-new/shop']);
});

test('path A: a listed owner\'s login taken by another account is refused and logged, and its installation gets no token', async () => {
  const kept = memory(); setupApp(undefined, kept); await gh.repos();
  assert.deepEqual(kept.list.map((k) => k.accountId), [fake.state.installations[7]!.accountId, fake.state.installations[8]!.accountId], 'each account ID is kept');
  fake.state.installations[8]!.account = 'larch-new'; fake.renameRepo('larch-org/shop', 'larch-new/shop');
  fake.addRepo('larch-org/evil', { installation: 50 }); fake.state.installations[50]!.accountId = 999_999; // another account, under the old login
  await assert.rejects(gh.repos(), TokenRevoked);
  await assert.rejects(gh.request('GET', '/repos/larch-org/evil', { repo: 'larch-org/evil' }), TokenRevoked);
  assert.ok(!fake.calls.some((c) => c.installation === 50 || c.path.startsWith('/app/installations/50')), 'no token for it');
  assert.equal(logged.filter((l) => l.includes('github App installation ignored') && l.includes('another account')).length, 1);
});

test('path A: Resume forgets only an uninstall it was told of: one a list saw quietly pauses first', async () => {
  setupApp(); await gh.repos();
  fake.uninstallApp(8);
  await gh.installations(); // a list that tells no one
  assert.deepEqual([gh.rearm(), revokedOwners], [[], []], 'not forgotten: no one was told');
  await assert.rejects(gh.repos(), TokenRevoked); assert.deepEqual(revokedOwners, ['larch-org']);
  assert.deepEqual(gh.rearm(), ['larch-org'], 'now it was told, and Resume takes it as meant');
});

test('path A: an installation the call reads as gone twice pauses, but Resume does not forget it: the next list decides', async () => {
  const kept = memory(); setupApp(undefined, kept); await read();
  for (let i = 0; i < 2; i++) { fake.failNext('GET', '/repos/alex/site', 401, { message: 'Bad credentials' }); fake.failNext('GET', '/app/installations/7', 404, { message: 'Not Found' }); }
  await assert.rejects(read(), TokenRevoked); assert.deepEqual(revokedOwners, ['alex']);
  assert.deepEqual(gh.rearm(), []);
  assert.deepEqual((await gh.repos()).map((r) => r.fullName), ['alex/site', 'larch-org/shop'], 'listed: it was never gone');
  assert.deepEqual(kept.list.map((k) => k.id), [7, 8]);
});

test('idleGitHub never sends a request, and never holds a secret', async () => {
  const sent: string[] = []; const real = globalThis.fetch;
  globalThis.fetch = ((u: string | URL | Request, init?: RequestInit) => { sent.push(String(u)); return real(u, init); }) as typeof fetch;
  try {
    const idle = idleGitHub();
    await assert.rejects(idle.request('GET', '/repos/alex/site', { repo: 'alex/site' }), NoIdentity);
    await assert.rejects(idle.request('POST', '/repos/alex/site/check-runs', { repo: 'alex/site', as: 'app', body: {} }), NoIdentity);
    await assert.rejects(idle.graphql('query { viewer { login } }', {}, 'alex/site'), NoIdentity);
    await assert.rejects(idle.repos(), NoIdentity);
    await assert.rejects(idle.installations(), NoIdentity);
    assert.deepEqual([idle.pollAllowed(), idle.tokenEnds(), idle.secrets(), idle.rearm(), idle.appSuspended()], [false, [], [], [], false]);
  } finally { globalThis.fetch = real; }
  assert.deepEqual(sent, []);
});

