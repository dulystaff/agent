import { afterEach, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, lstatSync, mkdirSync, readFileSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { createAppSetup, type AppSetup } from '../src/app-setup.ts';
import { appFiles, loadConfig, type Config } from '../src/config.ts';
import { SETUP_LINK_MS } from '../src/constants.ts';
import { BadRequestError, RefusedError } from '../src/errors.ts';
import { createGitHub, GitHubError } from '../src/github.ts';
import { createLog } from '../src/log.ts';
import { fakeClock, type FakeClock } from './helpers/clock.ts';
import { appConfig, configFixture } from './helpers/config.ts';
import { tempDb } from './helpers/db.ts';
import { startFakeGitHub, type FakeGitHub, type FakeResponse } from './helpers/fake-github.ts';

let fake: FakeGitHub, clock: FakeClock, config: Config, cfgFile: string, logFile: string, setup: AppSetup, restarts: number;

const make = (c: Config) => createAppSetup({ db: tempDb(), config: c, clock, log: createLog(logFile, () => []), restart: () => { restarts++; } });
const conversions = () => fake.calls.filter((c) => c.path.startsWith('/app-manifests/'));
const logged = () => (existsSync(logFile) ? readFileSync(logFile, 'utf8') : '');
const there = (p: string) => { try { lstatSync(p); return true; } catch { return false; } };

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
    description: 'Otto, an AI agent run by Alex with Dulystaff.', public: false,
    default_permissions: { contents: 'write', pull_requests: 'write', issues: 'write', checks: 'write', metadata: 'read' }, default_events: [],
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
  assert.deepEqual(made, { slug: fake.appSlug, installUrl: `https://github.com/apps/${fake.appSlug}/installations/new` });
  const files = appFiles(config.stateDir);
  for (const p of [files.pem, files.json]) assert.equal(lstatSync(p).mode & 0o777, 0o600, p);
  const pem = readFileSync(fake.appKeyFile, 'utf8'); // the fake answers with its App's own key
  assert.equal(readFileSync(files.pem, 'utf8'), pem);
  assert.deepEqual(JSON.parse(readFileSync(files.json, 'utf8')), { appId: fake.appId, slug: fake.appSlug });
  assert.deepEqual(conversions().map((c) => [c.method, c.path, c.credential, c.auth]), [['POST', `/app-manifests/${code}/conversions`, 'none', '']], 'once, with no credential');
  assert.equal(restarts, 1);
  assert.match(logged(), new RegExp(`"msg":"github app made","appId":${fake.appId},"slug":"${fake.appSlug}"`));
  const lines = pem.split('\n').filter((l) => l !== '' && !l.startsWith('-----'));
  for (const s of [...lines, code, ...secrets]) {
    assert.ok(!logged().includes(s), `the log holds ${s.slice(0, 6)}`);
    assert.ok(!JSON.stringify(made).includes(s), `the answer holds ${s.slice(0, 6)}`);
  }
  // The key passes the checks the next start makes: the config takes the App, and the client signs with the key it opens.
  const next = loadConfig(cfgFile);
  assert.deepEqual([next.github.app, next.github.account], [{ appId: fake.appId, privateKeyFile: files.pem }, `${fake.appSlug}[bot]`]);
  fake.oneApp = true; fake.addRepo('alex/site', { installation: 7 });
  const gh = createGitHub({ config: next, clock, guard: { allows: () => true }, log: createLog(null, () => []), onRevoked: async () => {}, onAppSuspended: () => {} });
  assert.deepEqual((await gh.installations()).map((i) => i.id), [7]);
  // Made once: until the restart, the form and a second finish are refused, and nothing more goes to GitHub.
  assert.throws(() => setup.form(null), RefusedError);
  await assert.rejects(setup.finish({ code, state: f.state }), RefusedError);
  assert.equal(conversions().length, 1);
  assert.equal(readFileSync(files.pem, 'utf8'), pem);
});

test('a wrong, expired or reused state is refused, and GitHub is not called', async () => {
  const { code } = fake.manifestCode();
  setup.form(null);
  await assert.rejects(setup.finish({ code, state: 'not-the-state' }), RefusedError, 'wrong');
  const late = setup.form(null);
  clock.advance(SETUP_LINK_MS + 1);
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

test('once Otto has an identity, the form and finish are refused, so a stolen session cannot swap it', async () => {
  const { code } = fake.manifestCode();
  const pathB = configFixture();
  for (const c of [appConfig(fake), loadConfig(pathB.write(pathB.valid))]) {
    const s = make(c);
    assert.throws(() => s.form(null), (e: unknown) => e instanceof RefusedError && e.status === 409 && e.message === 'Otto already has a GitHub identity. The site cannot change it.');
    await assert.rejects(s.finish({ code, state: 'any' }), RefusedError);
  }
  // A file where the key goes, even a link to nowhere, counts as made: it is never followed or replaced.
  symlinkSync(join(config.stateDir, 'elsewhere.pem'), appFiles(config.stateDir).pem);
  assert.throws(() => setup.form(null), RefusedError);
  assert.equal(there(join(config.stateDir, 'elsewhere.pem')), false);
  assert.deepEqual(conversions(), []);
  assert.equal(restarts, 0);
});

test('a redirect, a refusal, or an answer without an ID, slug or key writes nothing and does not restart', async () => {
  const pem = readFileSync(fake.appKeyFile, 'utf8');
  // A redirect that keeps the POST, to a place that would answer with a whole App: followed, it would write the key.
  const answers: FakeResponse[] = [
    { status: 307, headers: { location: `${fake.url}/app-manifests/followed/conversions` } }, { status: 422, body: { message: 'Validation failed' } },
    { status: 201, body: { id: 5, slug: 'otto', pem: 'not a key' } }, { status: 201, body: { id: '5', slug: 'otto', pem } },
    { status: 201, body: { id: 5, slug: '../otto', pem } }, { status: 201, body: { id: 5, pem } }, { status: 201, body: 'not JSON' },
  ];
  let answer = answers[0]!;
  fake.route('POST', '/app-manifests/:code/conversions', (req) => (req.params['code'] === 'followed' ? { status: 201, body: { id: 5, slug: 'otto', pem } } : answer));
  for (answer of answers) {
    const f = setup.form(null);
    await assert.rejects(setup.finish({ code: 'c0de', state: f.state }), GitHubError, JSON.stringify(answer).slice(0, 60));
  }
  assert.equal(conversions().length, answers.length);
  const files = appFiles(config.stateDir);
  assert.deepEqual([there(files.pem), there(files.json), restarts], [false, false, 0]);
  const lines = pem.split('\n').filter((l) => l !== '' && !l.startsWith('-----'));
  for (const s of lines) assert.ok(!logged().includes(s));
});
