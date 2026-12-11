import { afterEach, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import fs, { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import { GITHUB_APP_SETUP_MS } from '@dulystaff/contract';
import { createAppSetup, type AppSetup } from '../src/app-setup.ts';
import { createBus } from '../src/bus.ts';
import { appFiles, loadConfig, type Config } from '../src/config.ts';
import type { Db } from '../src/db.ts';
import { BadRequestError, RefusedError } from '../src/errors.ts';
import { createGitHub, GitHubError } from '../src/github.ts';
import { createLedger } from '../src/ledger.ts';
import { createLog } from '../src/log.ts';
import { fakeClock, type FakeClock } from './helpers/clock.ts';
import { appConfig, configFixture } from './helpers/config.ts';
import { tempDb } from './helpers/db.ts';
import { startFakeGitHub, type FakeGitHub, type FakeResponse } from './helpers/fake-github.ts';

let fake: FakeGitHub, clock: FakeClock, config: Config, cfgFile: string, logFile: string, db: Db, setup: AppSetup, restarts: number;

const make = (c: Config, o: { fetch?: typeof fetch } = {}) => {
  db = tempDb();
  return createAppSetup({ db, config: c, clock, log: createLog(logFile, () => []), ledger: createLedger(db, createBus(), clock), restart: () => { restarts++; }, ...o });
};
const conversions = () => fake.calls.filter((c) => c.path.startsWith('/app-manifests/'));
const logged = () => (existsSync(logFile) ? readFileSync(logFile, 'utf8') : '');
const there = (p: string) => { try { lstatSync(p); return true; } catch { return false; } };
const stateFiles = () => readdirSync(config.stateDir).sort();
const PERMISSIONS = { contents: 'write', pull_requests: 'write', issues: 'write', checks: 'write', metadata: 'read' };
const MADE = 'The App is made. Install it on the repos Otto may work on.';
const SAVING = 'The App is being saved on the machine. Reload this page in a minute.';
// The fake's App as GitHub's conversion answers it, with one field changed or taken out.
const whole = (o: Record<string, unknown> = {}) => ({ id: 5, slug: 'otto', pem: readFileSync(fake.appKeyFile, 'utf8'), owner: { login: 'alex' }, permissions: PERMISSIONS, events: [], ...o });

beforeEach(async () => {
  clock = fakeClock(); restarts = 0;
  fake = await startFakeGitHub({ clock });
  const f = configFixture();
  cfgFile = f.write({ ...f.valid, github: { apiUrl: fake.url } }); // path A, the default, with no App made yet
  config = loadConfig(cfgFile);
  mkdirSync(config.stateDir, { recursive: true, mode: 0o700 }); // main makes it before anything runs
  logFile = join(f.dir, 'control-plane.log');
  setup = make(config);
});
afterEach(() => fake.close());

test('the form holds the manifest for this origin, with no administration and no workflow permission', () => {
  const f = setup.form(null);
  assert.equal(f.action, 'https://github.com/settings/apps/new');
  // The whole manifest, so nothing else can creep in: no administration, no workflows, no webhook, not public.
  assert.deepEqual(JSON.parse(f.manifest), {
    name: 'Otto (Dulystaff)', url: 'https://otto.example.com', redirect_url: 'https://otto.example.com/setup/github-app',
    description: 'Otto, an AI agent run by Alex with Dulystaff.', public: false, default_permissions: PERMISSIONS, default_events: [],
  });
  assert.match(f.state, /^[\w-]{43}$/, '32 random bytes');
  assert.notEqual(setup.form(null).state, f.state);
  assert.equal(setup.form('larch-org').action, 'https://github.com/organizations/larch-org/settings/apps/new');
  for (const bad of ['', 'a/b', '../x', 'a b', '-x', 'x'.repeat(40), 'a?b']) assert.throws(() => setup.form(bad), BadRequestError, bad);
});

test('finish trades the code once, writes the key only to a 0600 file, never logs or returns it, then restarts', async () => {
  const f = setup.form(null);
  const { code, secrets } = fake.manifestCode();
  const made = await setup.finish({ code, state: f.state });
  assert.deepEqual(made, { slug: fake.appSlug, owner: 'alex', installUrl: `https://github.com/apps/${fake.appSlug}/installations/new` });
  const files = appFiles(config.stateDir);
  assert.deepEqual(stateFiles(), ['github-app.json', 'github-app.pem'], 'the two files, and no file of the writing left beside them');
  for (const p of [files.pem, files.json]) assert.deepEqual([lstatSync(p).mode & 0o777, lstatSync(p).nlink], [0o600, 1], p);
  const pem = readFileSync(fake.appKeyFile, 'utf8'); // the fake answers with its App's own key
  assert.equal(readFileSync(files.pem, 'utf8'), pem);
  assert.deepEqual(JSON.parse(readFileSync(files.json, 'utf8')), { appId: fake.appId, slug: fake.appSlug, botId: fake.state.otto.id });
  assert.deepEqual(conversions().map((c) => [c.method, c.path, c.credential, c.auth]), [['POST', `/app-manifests/${code}/conversions`, 'none', '']], 'once, with no credential');
  assert.deepEqual(fake.calls.filter((c) => c.path.startsWith('/users/')).map((c) => [c.method, decodeURIComponent(c.path), c.credential, c.auth]),
    [['GET', `/users/${fake.appSlug}[bot]`, 'none', '']], "the bot user's ID is read once, with no credential");
  assert.equal(restarts, 1);
  assert.match(logged(), new RegExp(`"msg":"github app made","appId":${fake.appId},"slug":"${fake.appSlug}","owner":"alex"`));
  const lines = pem.split('\n').filter((l) => l !== '' && !l.startsWith('-----'));
  for (const s of [...lines, code, ...secrets]) {
    assert.ok(!logged().includes(s), `the log holds ${s.slice(0, 6)}`);
    assert.ok(!JSON.stringify(made).includes(s), `the answer holds ${s.slice(0, 6)}`);
  }
  // The key passes the checks the next start makes: the config takes the App, and the client signs with the key it opens.
  const next = loadConfig(cfgFile);
  assert.deepEqual([next.github.app, next.github.account], [{ appId: fake.appId, privateKeyFile: files.pem, botId: fake.state.otto.id }, `${fake.appSlug}[bot]`]);
  fake.oneApp = true; fake.addRepo('alex/site', { installation: 7 });
  const gh = createGitHub({ config: next, clock, guard: { allows: () => true }, log: createLog(null, () => []), onRevoked: async () => {}, onAppSuspended: () => {} });
  assert.deepEqual((await gh.installations()).map((i) => i.id), [7]);
  // Made once: until the restart, the form and a second finish are refused in words that say it is made, and nothing more goes to GitHub.
  assert.throws(() => setup.form(null), (e: unknown) => e instanceof RefusedError && e.message === MADE);
  await assert.rejects(setup.finish({ code, state: f.state }), RefusedError);
  assert.equal(conversions().length, 1);
  assert.equal(readFileSync(files.pem, 'utf8'), pem);
});

test('the App made is on the record: an owner entry that names the App, its owner and who made it', async () => {
  const f = setup.form(null);
  await setup.finish({ code: fake.manifestCode().code, state: f.state });
  const rows = db.prepare('SELECT kind, status, body FROM receipts').all();
  assert.equal(rows.length, 1);
  const body = JSON.parse(String(rows[0]!['body'])) as Record<string, unknown>;
  assert.deepEqual([rows[0]!['kind'], rows[0]!['status'], body['what'], body['whoDecided'], body['decidedBy'], body['agent'], body['undo'], body['data']],
    ['owner', 'done', `GitHub App made: ${fake.appSlug}, owned by alex`, 'Alex, signed in on the site', 'owner', null, 'Delete the App in its GitHub settings',
      { appId: fake.appId, slug: fake.appSlug, owner: 'alex' }]);
});

test('a wrong, expired or reused state is refused, and GitHub is not called', async () => {
  const { code } = fake.manifestCode();
  setup.form(null);
  await assert.rejects(setup.finish({ code, state: 'not-the-state' }), RefusedError, 'wrong');
  const late = setup.form(null);
  clock.advance(GITHUB_APP_SETUP_MS + 1);
  await assert.rejects(setup.finish({ code, state: late.state }), RefusedError, 'expired');
  const guessed = setup.form(null);
  await assert.rejects(setup.finish({ code, state: 'a-guess' }), RefusedError);
  await assert.rejects(setup.finish({ code, state: guessed.state }), RefusedError, 'a wrong try spends the state, so a guess gets one go');
  const old = setup.form(null); setup.form(null);
  await assert.rejects(setup.finish({ code, state: old.state }), RefusedError, 'a newer form replaced it');
  const good = setup.form(null);
  for (const bad of ['', '../x', 'a/b', 'a'.repeat(101), 7, null]) await assert.rejects(setup.finish({ code: bad as string, state: good.state }), BadRequestError, String(bad));
  await assert.rejects(setup.finish({ code, state: 7 as unknown as string }), BadRequestError);
  assert.deepEqual(conversions(), []);
  // Reused: a state spent on a code GitHub refused cannot carry a second code.
  const spent = setup.form(null);
  await assert.rejects(setup.finish({ code: 'unknown', state: spent.state }), GitHubError);
  await assert.rejects(setup.finish({ code, state: spent.state }), RefusedError, 'reused');
  assert.deepEqual(conversions().map((c) => c.path), ['/app-manifests/unknown/conversions']);
  assert.equal(restarts, 0);
  assert.equal(there(appFiles(config.stateDir).pem), false);
});

test('an empty or missing state is refused with 400 before the state is spent, so the real one still works', async () => {
  const f = setup.form(null);
  const { code } = fake.manifestCode();
  for (const state of ['', undefined]) await assert.rejects(setup.finish({ code, state: state as string }), BadRequestError, String(state));
  assert.deepEqual(conversions(), []);
  assert.equal((await setup.finish({ code, state: f.state })).slug, fake.appSlug);
});

test('once Otto has an identity, the form and finish are refused, so a stolen session cannot swap it', async () => {
  const { code } = fake.manifestCode();
  const pathB = configFixture();
  for (const [c, words] of [[appConfig(fake), MADE], [loadConfig(pathB.write(pathB.valid)), 'Otto already has a GitHub identity: its own account. The site cannot change it.']] as const) {
    const s = make(c);
    assert.throws(() => s.form(null), (e: unknown) => e instanceof RefusedError && e.status === 409 && e.message === words);
    await assert.rejects(s.finish({ code, state: 'any' }), RefusedError);
  }
  assert.deepEqual(conversions(), []);
  assert.equal(restarts, 0);
});

test('one file left from an unfinished setup is refused in words that name it, so the page and Today agree; a link there is never followed', async () => {
  const files = appFiles(config.stateDir);
  for (const [left, other] of [[files.pem, files.json], [files.json, files.pem]] as const) {
    writeFileSync(left, 'x', { mode: 0o600 });
    const words = `A file from an unfinished setup is on the machine: ${left}. Remove it. An App GitHub made for a setup that did not finish cannot be used:`
      + ' delete it in your GitHub settings, then start again.';
    assert.throws(() => setup.form(null), (e: unknown) => e instanceof RefusedError && e.message === words, left);
    await assert.rejects(setup.finish({ code: 'c0de', state: 'any' }), (e: unknown) => e instanceof RefusedError && e.message === words);
    assert.equal(there(other), false);
    fs.rmSync(left);
  }
  symlinkSync(join(config.stateDir, 'elsewhere.pem'), files.pem); // a link to nowhere counts as a file
  assert.throws(() => setup.form(null), (e: unknown) => e instanceof RefusedError && e.message.includes(files.pem));
  assert.equal(there(join(config.stateDir, 'elsewhere.pem')), false);
  assert.deepEqual(conversions(), []);
});

test('a redirect, a refusal, or an answer without an ID, slug or key writes nothing and does not restart', async () => {
  // A redirect that keeps the POST, to a place that would answer with a whole App: followed, it would write the key.
  const answers: FakeResponse[] = [
    { status: 307, headers: { location: `${fake.url}/app-manifests/followed/conversions` } }, { status: 422, body: { message: 'Validation failed' } },
    { status: 201, body: whole({ pem: 'not a key' }) }, { status: 201, body: whole({ id: '5' }) }, { status: 201, body: whole({ slug: '../otto' }) },
    { status: 201, body: whole({ slug: undefined }) }, { status: 201, body: 'not JSON' },
  ];
  let answer = answers[0]!;
  fake.route('POST', '/app-manifests/:code/conversions', (req) => (req.params['code'] === 'followed' ? { status: 201, body: whole() } : answer));
  for (answer of answers) {
    const f = setup.form(null);
    await assert.rejects(setup.finish({ code: 'c0de', state: f.state }), GitHubError, JSON.stringify(answer).slice(0, 60));
  }
  assert.equal(conversions().length, answers.length);
  assert.deepEqual([stateFiles(), restarts], [[], 0]);
  const lines = whole().pem.split('\n').filter((l) => l !== '' && !l.startsWith('-----'));
  for (const s of lines) assert.ok(!logged().includes(s));
});

test('a key with the right header and a broken body, or a key that is not RSA, writes nothing and does not restart', async () => {
  const ec = generateKeyPairSync('ec', { namedCurve: 'prime256v1' }).privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
  for (const pem of ['-----BEGIN RSA PRIVATE KEY-----\nbroken\n-----END RSA PRIVATE KEY-----\n', '-----BEGIN junk', ec]) {
    fake.route('POST', '/app-manifests/:code/conversions', () => ({ status: 201, body: whole({ pem }) }));
    await assert.rejects(setup.finish({ code: 'c0de', state: setup.form(null).state }), GitHubError, pem.slice(0, 30));
  }
  assert.deepEqual([stateFiles(), restarts], [[], 0]);
});

test('an App that may do more than the form asked is not saved: another permission, a higher level, no list, any event, or another owner', async () => {
  const unlike = [whole({ permissions: { ...PERMISSIONS, administration: 'write' } }), whole({ permissions: { ...PERMISSIONS, issues: 'admin' } }),
    whole({ permissions: { ...PERMISSIONS, metadata: 'write' } }), whole({ permissions: { ...PERMISSIONS, contents: 'none' } }), whole({ permissions: 'all' }),
    whole({ permissions: undefined }), whole({ permissions: { ...PERMISSIONS, contents: ['write'] } }), whole({ permissions: { ...PERMISSIONS, issues: 1 } }),
    whole({ events: ['push'] }), whole({ events: 'push' })];
  for (const body of unlike) {
    fake.route('POST', '/app-manifests/:code/conversions', () => ({ status: 201, body }));
    await assert.rejects(setup.finish({ code: 'c0de', state: setup.form(null).state }), GitHubError, JSON.stringify(body).slice(-120));
  }
  fake.route('POST', '/app-manifests/:code/conversions', () => ({ status: 201, body: whole({ owner: { login: 'mallory' } }) }));
  await assert.rejects(setup.finish({ code: 'c0de', state: setup.form('larch-org').state }), GitHubError, 'another owner');
  assert.deepEqual([stateFiles(), restarts], [[], 0]);
  // The organization's own login, in any case, is the owner asked for.
  fake.route('POST', '/app-manifests/:code/conversions', () => ({ status: 201, body: whole({ owner: { login: 'Larch-Org' } }) }));
  assert.deepEqual(await setup.finish({ code: 'c0de', state: setup.form('larch-org').state }), { slug: 'otto', owner: 'Larch-Org', installUrl: 'https://github.com/apps/otto/installations/new' });
});

test('an App that may do the same or less than the form asked is saved: metadata read, which GitHub adds, a lower level, a missing permission, no events list', async () => {
  const { metadata: _, ...withoutMetadata } = PERMISSIONS;
  const { issues: __, ...withoutIssues } = PERMISSIONS;
  const like = [whole({ permissions: { contents: 'write', metadata: 'read' } }), whole({ permissions: { ...withoutMetadata, metadata: 'read' } }),
    whole({ permissions: { ...PERMISSIONS, contents: 'read' } }), whole({ permissions: withoutIssues }), whole({ events: undefined })];
  for (const body of like) {
    for (const f of Object.values(appFiles(config.stateDir))) fs.rmSync(f, { force: true }); // each one made in turn
    fake.route('POST', '/app-manifests/:code/conversions', () => ({ status: 201, body }));
    assert.equal((await setup.finish({ code: 'c0de', state: setup.form(null).state })).slug, 'otto', JSON.stringify(body).slice(-120));
  }
  assert.equal(restarts, like.length);
});

test("when the bot user's ID cannot be read, the App is still made, with no ID: the commits' address falls back to the bot's login", async () => {
  for (const answer of [{ status: 404, body: { message: 'Not Found' } }, { status: 200, body: { id: 'x', login: `${fake.appSlug}[bot]` } }, { status: 200, body: { id: 9, login: 'mallory' } },
    { status: 302, headers: { location: `${fake.url}/users/mallory` } }] as FakeResponse[]) {
    fake.route('GET', '/users/:login', () => answer);
    const s = make(config);
    await s.finish({ code: fake.manifestCode().code, state: s.form(null).state });
    assert.deepEqual(JSON.parse(readFileSync(appFiles(config.stateDir).json, 'utf8')), { appId: fake.appId, slug: fake.appSlug }, JSON.stringify(answer));
    for (const f of Object.values(appFiles(config.stateDir))) fs.rmSync(f, { force: true });
  }
});

test('a refusal from GitHub keeps its status, even when its body is not JSON', async () => {
  const s = make(config, { fetch: async () => new Response('nope', { status: 404 }) });
  await assert.rejects(s.finish({ code: 'c0de', state: s.form(null).state }), (e: unknown) => e instanceof GitHubError && e.status === 404);
});

test('while a finish waits on GitHub, a form and a second finish are refused: the App is being saved, and nothing else is spent', async () => {
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  const s = make(config, { fetch: async (url, init) => { await gate; return fetch(url, init); } });
  const first = s.finish({ code: fake.manifestCode().code, state: s.form(null).state }); // spends its state, then waits on GitHub
  const saving = (e: unknown) => e instanceof RefusedError && e.status === 409 && e.message === SAVING;
  assert.throws(() => s.form(null), saving, 'a reload of the return page asks for a form, which would bring the advice to delete');
  await assert.rejects(s.finish({ code: fake.manifestCode().code, state: 'a-second-tab' }), saving);
  release();
  assert.equal((await first).slug, fake.appSlug);
  assert.deepEqual([conversions().length, stateFiles(), restarts], [1, ['github-app.json', 'github-app.pem'], 1]);
  assert.equal(db.prepare('SELECT count(*) n FROM receipts').get()!['n'], 1);
  assert.throws(() => s.form(null), (e: unknown) => e instanceof RefusedError && e.message === MADE);
});

test('a finish that fails lets the next form through: the App is no longer being saved', async () => {
  fake.route('POST', '/app-manifests/:code/conversions', () => ({ status: 422, body: { message: 'Validation failed' } }));
  await assert.rejects(setup.finish({ code: 'c0de', state: setup.form(null).state }), GitHubError);
  assert.equal(setup.form(null).action, 'https://github.com/settings/apps/new');
});

test('a write that fails half way removes what it made, so no half App is left', async () => {
  const mutable = fs as unknown as { linkSync: typeof fs.linkSync };
  const real = mutable.linkSync;
  mutable.linkSync = (from, to) => {
    if (String(to).endsWith('.json')) throw Object.assign(new Error('no space left on device'), { code: 'ENOSPC' });
    real(from, to);
  };
  syncBuiltinESMExports(); // the module's named import sees the stand-in
  try {
    await assert.rejects(setup.finish({ code: fake.manifestCode().code, state: setup.form(null).state }), /no space left/);
  } finally {
    mutable.linkSync = real; syncBuiltinESMExports();
  }
  assert.deepEqual([stateFiles(), restarts], [[], 0]);
  assert.equal(db.prepare('SELECT count(*) n FROM receipts').get()!['n'], 0);
  assert.equal(setup.form(null).action, 'https://github.com/settings/apps/new', 'and the setup can start again');
});

test('temp files left by a setup that stopped are removed when a form or a finish starts, and nothing else is', async () => {
  const leftover = (n: string) => { writeFileSync(join(config.stateDir, n), 'x', { mode: 0o600 }); return n; };
  const temps = () => [leftover('github-app.pem.0123456789ab.new'), leftover('github-app.json.abcdef012345.new')];
  const kept = [leftover('control-plane.db'), leftover('github-app.pem.backup'), leftover('other.new')];
  temps();
  setup.form(null);
  assert.deepEqual(stateFiles(), kept.sort());
  temps();
  await assert.rejects(setup.finish({ code: 'c0de', state: 'any' }), RefusedError); // refused, and still swept first
  assert.deepEqual(stateFiles(), kept.sort());
  // A link under a temp name goes, and its target stays. A folder under one stays, and the routes still answer.
  const outside = join(config.stateDir, '..', 'outside.txt');
  writeFileSync(outside, 'keep');
  symlinkSync(outside, join(config.stateDir, 'github-app.json.0123456789ab.new'));
  mkdirSync(join(config.stateDir, 'github-app.pem.aaaaaaaaaaaa.new'));
  assert.equal(setup.form(null).action, 'https://github.com/settings/apps/new');
  assert.deepEqual(stateFiles(), [...kept, 'github-app.pem.aaaaaaaaaaaa.new'].sort());
  assert.equal(readFileSync(outside, 'utf8'), 'keep');
});
