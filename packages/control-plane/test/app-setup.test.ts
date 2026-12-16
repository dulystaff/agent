import { afterEach, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync } from 'node:crypto';
import fs, { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import { GITHUB_APP_SETUP_MS, type AppSetupRequest, type WebAuthnJSON } from '@dulystaff/contract';
import { createAppSetup, type AppSetup } from '../src/app-setup.ts';
import { canonical } from '../src/canonical.ts';
import { appFiles, loadConfig, type Config } from '../src/config.ts';
import { CHALLENGE_MS } from '../src/constants.ts';
import type { Db } from '../src/db.ts';
import { BadRequestError, HttpError, ProofError, RefusedError } from '../src/errors.ts';
import { createGitHub, GitHubError } from '../src/github.ts';
import { createLog } from '../src/log.ts';
import { bound } from '../src/stepup.ts';
import { passkeyWorld, type Tamper } from './helpers/authenticator.ts';
import type { FakeClock } from './helpers/clock.ts';
import { appConfig, configFixture } from './helpers/config.ts';
import { release } from './helpers/db.ts';
import { startFakeGitHub, type FakeGitHub, type FakeResponse } from './helpers/fake-github.ts';

let fake: FakeGitHub, clock: FakeClock, config: Config, cfgFile: string, logFile: string, db: Db, setup: AppSetup, restarts: number;
let w: Awaited<ReturnType<typeof passkeyWorld>>; // Alex's phone, and a session signed in with it

const ALEX_ID = 1001; // Alex's GitHub account ID, as dulystaff-admin init stored it
const make = (c: Config, o: { fetch?: typeof fetch; restart?: () => void; ownerGithubId?: number } = {}) => createAppSetup({ db, config: c, clock,
  log: createLog(logFile, () => []), ledger: w.ledger, passkeys: w.passkeys, ownerGithubId: ALEX_ID, restart: () => { restarts++; }, ...o });
// The owner's Face ID for finishing the setup this state names, as the page gets it: a challenge for this session, signed by the phone.
const faceId = async (s: AppSetup, state: string, o: Tamper = {}) => w.auth.sign((await s.challenge(state, w.sid)).options, o);
const finish = async (s: AppSetup, req: { code: string; state: string }) => s.finish({ ...req, response: await faceId(s, req.state) }, w.sid);
const refusedProof = (e: unknown) => e instanceof ProofError && e.status === 422; // the status every Face ID refusal has
const pickInfo = ({ org, startedAt }: { org: string | null; startedAt: string }) => ({ org, startedAt }); // what the page shows besides the options
const appEntries = () => db.prepare("SELECT kind, status, body FROM receipts WHERE body LIKE '%GitHub App made%'").all(); // the phone's own entry comes first
const setupEntries = () => db.prepare("SELECT seq, kind, status, body FROM receipts WHERE body LIKE '%GitHub App%' ORDER BY seq").all()
  .map((r) => ({ seq: Number(r['seq']), kind: r['kind'], status: r['status'],
    ...(JSON.parse(String(r['body'])) as { what: string; whoDecided: string; decidedBy: string; undo: string; data: Record<string, unknown> }) }));
const EXPIRED = 'This answer from GitHub is too old, was used already, or is not for the newest setup page. Start again.';
const OTHER_ACCOUNT = "GitHub made this App for another account. Delete it in that account's settings, then start again.";
const conversions = () => fake.calls.filter((c) => c.path.startsWith('/app-manifests/'));
const logged = () => (existsSync(logFile) ? readFileSync(logFile, 'utf8') : '');
const there = (p: string) => { try { lstatSync(p); return true; } catch { return false; } };
const stateFiles = () => readdirSync(config.stateDir).sort();
// statuses: Commit statuses, read: the merge gate reads a private repo's commit statuses on every judgement, which GitHub refuses without it
// (https://docs.github.com/en/rest/authentication/permissions-required-for-github-apps#repository-permissions-for-commit-statuses).
const PERMISSIONS = { contents: 'write', pull_requests: 'write', issues: 'write', checks: 'write', statuses: 'read', metadata: 'read' };
const MADE = 'The App is made. Install it on the repos Otto may work on.';
const SAVING = 'The App is being saved on the machine. Reload this page in a minute.';
// The fake's App as GitHub's conversion answers it, with one field changed or taken out.
const whole = (o: Record<string, unknown> = {}) => ({ id: 5, slug: 'otto', pem: readFileSync(fake.appKeyFile, 'utf8'), owner: { login: 'alex', id: ALEX_ID }, permissions: PERMISSIONS, events: [], ...o });

beforeEach(async () => {
  w = await passkeyWorld();
  db = w.db; clock = w.clock; restarts = 0;
  fake = await startFakeGitHub({ clock });
  fake.state.app.ownerId = ALEX_ID; // the App GitHub makes from the form is Alex's own
  const f = configFixture();
  cfgFile = f.write({ ...f.valid, github: { apiUrl: fake.url } }); // path A, the default, with no App made yet
  config = loadConfig(cfgFile);
  mkdirSync(config.stateDir, { recursive: true, mode: 0o700 }); // main makes it before anything runs
  logFile = join(f.dir, 'control-plane.log');
  setup = make(config);
});
afterEach(() => fake.close());

test('the form holds the manifest for this origin, with Commit statuses read, no administration and no workflow permission', () => {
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
  const made = await finish(setup, { code, state: f.state });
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
  await assert.rejects(finish(setup, { code, state: f.state }), RefusedError);
  await assert.rejects(setup.finish({ code, state: f.state, response: {} }, w.sid), RefusedError, 'before any Face ID is checked');
  assert.equal(conversions().length, 1);
  assert.equal(readFileSync(files.pem, 'utf8'), pem);
});

test('the App made is on the record: an owner entry that names the App, its owner and who made it', async () => {
  const f = setup.form(null);
  await finish(setup, { code: fake.manifestCode().code, state: f.state });
  const rows = appEntries();
  assert.equal(rows.length, 1);
  const body = JSON.parse(String(rows[0]!['body'])) as Record<string, unknown>;
  assert.deepEqual([rows[0]!['kind'], rows[0]!['status'], body['what'], body['whoDecided'], body['decidedBy'], body['agent'], body['undo'], body['data']],
    ['owner', 'done', `GitHub App made: ${fake.appSlug}, owned by alex`, 'Alex, with Face ID', 'owner', null, 'Delete the App in its GitHub settings',
      { appId: fake.appId, slug: fake.appSlug, owner: 'alex', approvedWith: setupEntries()[0]!.seq }]);
});

test('a wrong, expired, replaced or reused state is refused, and GitHub is not called', async () => {
  const { code } = fake.manifestCode();
  // At the challenge: a state that is not the newest one in time gets no Face ID at all (below). At the finish, one try spends it, right
  // or wrong: here the newest form replaced the state after its Face ID, and then it expired after its Face ID.
  const replaced = setup.form(null);
  const forReplaced = await faceId(setup, replaced.state);
  const newest = setup.form(null);
  await assert.rejects(setup.finish({ code, state: replaced.state, response: forReplaced }, w.sid), (e: unknown) => e instanceof RefusedError && e.message === EXPIRED, 'replaced');
  await assert.rejects(finish(setup, { code, state: newest.state }), RefusedError, 'the try spent the newest state too');
  const late = setup.form(null);
  clock.advance(GITHUB_APP_SETUP_MS - 1000);
  const forLate = await faceId(setup, late.state);
  clock.advance(2000);
  await assert.rejects(setup.finish({ code, state: late.state, response: forLate }, w.sid), (e: unknown) => e instanceof RefusedError && e.message === EXPIRED, 'expired');
  const good = setup.form(null);
  for (const bad of ['', '../x', 'a/b', 'a'.repeat(101), 7, null]) await assert.rejects(setup.finish({ code: bad as string, state: good.state, response: {} }, w.sid), BadRequestError, String(bad));
  await assert.rejects(setup.finish({ code, state: 7 as unknown as string, response: {} }, w.sid), BadRequestError);
  assert.deepEqual(conversions(), []);
  // Reused: a state spent on a code GitHub refused cannot carry a second code.
  const spent = setup.form(null);
  await assert.rejects(finish(setup, { code: 'unknown', state: spent.state }), GitHubError);
  await assert.rejects(finish(setup, { code, state: spent.state }), RefusedError, 'reused');
  assert.deepEqual(conversions().map((c) => c.path), ['/app-manifests/unknown/conversions']);
  assert.equal(restarts, 0);
  assert.equal(there(appFiles(config.stateDir).pem), false);
});

test('a challenge for a state that is not the newest one in time is refused with 409 before any Face ID, and spends nothing', async () => {
  const { code } = fake.manifestCode();
  const expired = (e: unknown) => e instanceof RefusedError && e.status === 409 && e.message === EXPIRED;
  await assert.rejects(setup.challenge('never-made', w.sid), expired, 'no form yet');
  const old = setup.form(null);
  const late = setup.form(null);
  for (const state of ['never-made', old.state]) await assert.rejects(setup.challenge(state, w.sid), expired, state);
  clock.advance(GITHUB_APP_SETUP_MS + 1);
  await assert.rejects(setup.challenge(late.state, w.sid), expired, 'expired');
  const f = setup.form(null);
  await assert.rejects(setup.challenge(old.state, w.sid), expired, 'replaced');
  await assert.rejects(setup.finish({ code, state: f.state, response: {} }, w.sid), refusedProof, 'a refused challenge opened none');
  await notSpent(f.state, code);
});

test('the challenge names the setup it is for: your own account, or the organization chosen, and when it started', async () => {
  const mine = setup.form(null);
  assert.deepEqual(pickInfo(await setup.challenge(mine.state, w.sid)), { org: null, startedAt: new Date(clock.now()).toISOString() });
  clock.advance(60_000);
  const theirs = setup.form('larch-org');
  assert.deepEqual(pickInfo(await setup.challenge(theirs.state, w.sid)), { org: 'larch-org', startedAt: new Date(clock.now()).toISOString() });
});

test('an empty or missing state is refused with 400 before the state is spent, so the real one still works', async () => {
  const f = setup.form(null);
  const { code } = fake.manifestCode();
  for (const state of ['', undefined]) await assert.rejects(setup.finish({ code, state: state as string, response: {} }, w.sid), BadRequestError, String(state));
  assert.deepEqual(conversions(), []);
  assert.equal((await finish(setup, { code, state: f.state })).slug, fake.appSlug);
});

test('once Otto has an identity, the form and finish are refused, so a stolen session cannot swap it', async () => {
  const { code } = fake.manifestCode();
  const pathB = configFixture();
  for (const [c, words] of [[appConfig(fake), MADE], [loadConfig(pathB.write(pathB.valid)), 'Otto already has a GitHub identity: its own account. The site cannot change it.']] as const) {
    const s = make(c);
    assert.throws(() => s.form(null), (e: unknown) => e instanceof RefusedError && e.status === 409 && e.message === words);
    await assert.rejects(s.challenge('any', w.sid), (e: unknown) => e instanceof RefusedError && e.message === words, 'no Face ID is asked for');
    await assert.rejects(s.finish({ code, state: 'any', response: {} }, w.sid), RefusedError);
  }
  assert.deepEqual(conversions(), []);
  assert.equal(restarts, 0);
});

// Finishing decides who Otto acts as on GitHub, so it needs Face ID, bound to the setup its state names. Every refusal below is a 422,
// calls nothing at GitHub, and leaves the state for a good try within its time.
const notSpent = async (state: string, code: string) => {
  assert.deepEqual([conversions(), restarts, appEntries().length], [[], 0, 0], 'GitHub was not called and nothing was saved');
  assert.equal((await finish(setup, { code, state })).slug, fake.appSlug, 'the state still works, with a good Face ID');
};

test('finishing with no Face ID is refused with 422, and nothing is spent', async () => {
  const f = setup.form(null);
  const { code } = fake.manifestCode();
  for (const response of [undefined, null, {}, 'yes'])
    await assert.rejects(setup.finish({ code, state: f.state, response } as unknown as AppSetupRequest, w.sid), refusedProof, String(response));
  await setup.challenge(f.state, w.sid); // a challenge open is not an assertion
  await assert.rejects(setup.finish({ code, state: f.state } as AppSetupRequest, w.sid), refusedProof);
  await notSpent(f.state, code);
});

test('an assertion made for another action is refused: a card\'s Face ID, or a sign-in', async () => {
  const f = setup.form(null);
  const { code } = fake.manifestCode();
  const card = w.decisions.open(release());
  const others: (() => Promise<WebAuthnJSON>)[] = [
    async () => w.auth.sign(await w.step.challenge(card, w.sid)),
    async () => w.auth.sign(await w.sessions.signInOptions()),
  ];
  for (const other of others) {
    await setup.challenge(f.state, w.sid);
    await assert.rejects(setup.finish({ code, state: f.state, response: await other() }, w.sid), refusedProof);
  }
  await notSpent(f.state, code);
});

test('an assertion bound to another state is refused: one made for an older form', async () => {
  const old = setup.form(null);
  const forOld = await faceId(setup, old.state);
  const f = setup.form(null);
  const { code } = fake.manifestCode();
  await assert.rejects(setup.finish({ code, state: f.state, response: forOld }, w.sid), refusedProof, "the older form's");
  await notSpent(f.state, code);
});

test('a challenge works once and in time, and only for the session that asked for it', async () => {
  const f = setup.form(null);
  const { code } = fake.manifestCode();
  const { options } = await setup.challenge(f.state, w.sid);
  const good = w.auth.sign(options);
  await assert.rejects(setup.finish({ code, state: f.state, response: w.auth.sign(options, { uv: false }) }, w.sid), refusedProof, 'no user verification');
  await assert.rejects(setup.finish({ code, state: f.state, response: good }, w.sid), refusedProof, 'a refused try used the challenge');
  const late = await faceId(setup, f.state);
  clock.advance(CHALLENGE_MS + 1);
  await assert.rejects(setup.finish({ code, state: f.state, response: late }, w.sid), refusedProof, 'too late');
  const other = await w.signIn(w.auth); // the owner's second tab, or a stolen session: its challenge is its own
  const theirs = w.auth.sign((await setup.challenge(f.state, other.sessionId)).options);
  await assert.rejects(setup.finish({ code, state: f.state, response: theirs }, w.sid), refusedProof, "another session's challenge");
  await notSpent(f.state, code);
  // An assertion that was accepted cannot be sent again: here its finish failed at GitHub, so the state was spent, and the replay is a 422.
  for (const p of Object.values(appFiles(config.stateDir))) fs.rmSync(p);
  const g = setup.form(null);
  const accepted = await faceId(setup, g.state);
  await assert.rejects(setup.finish({ code: 'unknown', state: g.state, response: accepted }, w.sid), GitHubError);
  await assert.rejects(setup.finish({ code, state: g.state, response: accepted }, w.sid), refusedProof, 'replayed');
});

test('a good Face ID saves the App and counts as a use of that passkey', async () => {
  const f = setup.form(null);
  assert.deepEqual(await finish(setup, { code: fake.manifestCode().code, state: f.state }),
    { slug: fake.appSlug, owner: 'alex', installUrl: `https://github.com/apps/${fake.appSlug}/installations/new` });
  const key = db.prepare('SELECT counter, last_used_at FROM passkeys WHERE id = ?').get(w.phone.id)!;
  assert.deepEqual([key['counter'], key['last_used_at']], [2, new Date(clock.now()).toISOString()], 'the counter of its second signature (sign-in was the first)');
});

test("on your own account's path, an App GitHub made for another account is refused before anything is written", async () => {
  // Another account, even one that took Alex's name, or no ID at all: a stolen session's form, made into an App on the thief's account.
  for (const owner of [{ login: 'mallory', id: 666 }, { login: 'alex', id: 666 }, { login: 'alex' }, { login: 'alex', id: String(ALEX_ID) }]) {
    fake.route('POST', '/app-manifests/:code/conversions', () => ({ status: 201, body: whole({ owner }) }));
    await assert.rejects(finish(setup, { code: 'c0de', state: setup.form(null).state }),
      (e: unknown) => e instanceof RefusedError && e.status === 409 && e.message === OTHER_ACCOUNT, JSON.stringify(owner));
  }
  assert.deepEqual([stateFiles(), restarts, appEntries().length], [[], 0, 0]);
  assert.ok(!logged().includes('github app made'));
  // Alex's account under a new name is still Alex's: the ID is what counts.
  fake.route('POST', '/app-manifests/:code/conversions', () => ({ status: 201, body: whole({ owner: { login: 'alex-renamed', id: ALEX_ID } }) }));
  assert.equal((await finish(setup, { code: 'c0de', state: setup.form(null).state })).owner, 'alex-renamed');
});

test("the module is not made without the owner's GitHub ID as a positive whole number, so the owner check cannot pass on two missing IDs", () => {
  for (const bad of [undefined, null, 0, -1, 1.5, Number.NaN, Infinity, 2 ** 53, '1001'])
    assert.throws(() => make(config, { ownerGithubId: bad as number }), /the owner's GitHub ID/, String(bad));
});

test('an App whose owner ID is not a whole number is refused on your own account\'s path', async () => {
  for (const id of [undefined, null, '1001', 1001.5, Number.NaN, [ALEX_ID]]) {
    fake.route('POST', '/app-manifests/:code/conversions', () => ({ status: 201, body: whole({ owner: { login: 'alex', id } }) }));
    await assert.rejects(finish(setup, { code: 'c0de', state: setup.form(null).state }), (e: unknown) => e instanceof RefusedError && e.message === OTHER_ACCOUNT, String(id));
  }
  assert.deepEqual([stateFiles(), appEntries().length], [[], 0]);
});

test('once the App is on the record, a step after it that fails never adds an entry saying nothing was saved', async () => {
  const s = make(config, { restart: () => { throw new Error('the restart failed'); } });
  await assert.rejects(finish(s, { code: fake.manifestCode().code, state: s.form(null).state }), /the restart failed/);
  assert.deepEqual(setupEntries().map((e) => [e.status, e.what]),
    [['done', "Approved with Face ID: finish the GitHub App's setup"], ['done', `GitHub App made: ${fake.appSlug}, owned by alex`]]);
  assert.deepEqual(stateFiles(), ['github-app.json', 'github-app.pem'], 'the App is saved');
});

test('the approval is on the record in the transaction that spends the state: its passkey, session, nonce and a hash of the signed response', async () => {
  const f = setup.form(null);
  const { options } = await setup.challenge(f.state, w.sid);
  const response = w.auth.sign(options);
  await setup.finish({ code: fake.manifestCode().code, state: f.state, response }, w.sid);
  const [approved, made, ...more] = setupEntries();
  assert.deepEqual(more, []);
  assert.deepEqual([approved!.kind, approved!.status, approved!.what, approved!.whoDecided, approved!.decidedBy, approved!.undo],
    ['owner', 'done', "Approved with Face ID: finish the GitHub App's setup", 'Alex, with Face ID', 'owner', 'Delete the App in its GitHub settings, if GitHub made one']);
  const data = approved!.data as { passkey: number; session: number; nonce: string; response: string };
  assert.deepEqual([data.passkey, data.session, data.response], [w.phone.id, w.sid, createHash('sha256').update(JSON.stringify(response)).digest('hex')]);
  const action = createHash('sha256').update(canonical({ finish: 'github_app_setup', state: createHash('sha256').update(f.state).digest('hex') })).digest('hex');
  assert.equal(bound(data.nonce, action).toString('base64url'), options['challenge'], 'the nonce kept is the one the passkey signed for');
  assert.equal((made!.data as Record<string, unknown>)['approvedWith'], approved!.seq, "the App's entry points to the approval");
});

test('when the setup does not finish after a good Face ID, the record says it was approved and not finished', async () => {
  const unlike = (body: unknown) => () => fake.route('POST', '/app-manifests/:code/conversions', () => ({ status: 201, body }));
  const cases: [() => void, (e: unknown) => boolean][] = [
    [() => fake.route('POST', '/app-manifests/:code/conversions', () => ({ status: 422, body: { message: 'Validation failed' } })), (e) => e instanceof GitHubError],
    [unlike(whole({ owner: { login: 'mallory', id: 666 } })), (e) => e instanceof RefusedError],
    [unlike(whole({ events: ['push'] })), (e) => e instanceof GitHubError],
  ];
  for (const [arrange, error] of cases) {
    arrange();
    const before = setupEntries().length;
    await assert.rejects(finish(setup, { code: 'c0de', state: setup.form(null).state }), error);
    const [approved, notFinished] = setupEntries().slice(before);
    assert.equal(approved!.what, "Approved with Face ID: finish the GitHub App's setup");
    assert.deepEqual([notFinished!.kind, notFinished!.status, notFinished!.what, notFinished!.data],
      ['owner', 'failed', "The GitHub App's setup was approved with Face ID, and GitHub did not finish it: nothing was saved", { approval: approved!.seq }]);
  }
  assert.deepEqual([stateFiles(), restarts, appEntries().length], [[], 0, 0]);
});

test('the challenge asks for user verification from the active passkeys, on the site\'s own rp ID', async () => {
  const { options } = await setup.challenge(setup.form(null).state, w.sid);
  const credential = String(db.prepare('SELECT credential_id FROM passkeys WHERE id = ?').get(w.phone.id)!['credential_id']);
  assert.deepEqual([options['rpId'], options['userVerification'], (options['allowCredentials'] as { id: string }[]).map((c) => c.id)], ['otto.example.com', 'required', [credential]]);
  for (const bad of ['', undefined, 7]) await assert.rejects(setup.challenge(bad as string, w.sid), BadRequestError, String(bad));
});

test('a session that ended while Face ID was checked spends nothing', async () => {
  const f = setup.form(null);
  const { code } = fake.manifestCode();
  const response = await faceId(setup, f.state);
  db.prepare('UPDATE sessions SET ended_at = ?').run(new Date(clock.now()).toISOString()); // Lock down, say
  await assert.rejects(setup.finish({ code, state: f.state, response }, w.sid), (e: unknown) => e instanceof HttpError && e.status === 401);
  assert.deepEqual([conversions(), restarts], [[], 0]);
  const again = await w.signIn(w.auth);
  const r = w.auth.sign((await setup.challenge(f.state, again.sessionId)).options);
  assert.equal((await setup.finish({ code, state: f.state, response: r }, again.sessionId)).slug, fake.appSlug, 'the state was kept');
});

test('one file left from an unfinished setup is refused in words that name it, so the page and Today agree; a link there is never followed', async () => {
  const files = appFiles(config.stateDir);
  for (const [left, other] of [[files.pem, files.json], [files.json, files.pem]] as const) {
    writeFileSync(left, 'x', { mode: 0o600 });
    const words = `A file from an unfinished setup is on the machine: ${left}. Remove it. An App GitHub made for a setup that did not finish cannot be used:`
      + ' delete it in your GitHub settings, then start again.';
    assert.throws(() => setup.form(null), (e: unknown) => e instanceof RefusedError && e.message === words, left);
    await assert.rejects(setup.finish({ code: 'c0de', state: 'any', response: {} }, w.sid), (e: unknown) => e instanceof RefusedError && e.message === words);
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
    await assert.rejects(finish(setup, { code: 'c0de', state: f.state }), GitHubError, JSON.stringify(answer).slice(0, 60));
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
    await assert.rejects(finish(setup, { code: 'c0de', state: setup.form(null).state }), GitHubError, pem.slice(0, 30));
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
    await assert.rejects(finish(setup, { code: 'c0de', state: setup.form(null).state }), GitHubError, JSON.stringify(body).slice(-120));
  }
  fake.route('POST', '/app-manifests/:code/conversions', () => ({ status: 201, body: whole({ owner: { login: 'mallory' } }) }));
  await assert.rejects(finish(setup, { code: 'c0de', state: setup.form('larch-org').state }), GitHubError, 'another owner');
  assert.deepEqual([stateFiles(), restarts], [[], 0]);
  // The organization's own login, in any case, is the owner asked for.
  fake.route('POST', '/app-manifests/:code/conversions', () => ({ status: 201, body: whole({ owner: { login: 'Larch-Org' } }) }));
  assert.deepEqual(await finish(setup, { code: 'c0de', state: setup.form('larch-org').state }), { slug: 'otto', owner: 'Larch-Org', installUrl: 'https://github.com/apps/otto/installations/new' });
});

test('an App that may do the same or less than the form asked is saved: metadata read, which GitHub adds, a lower level, a missing permission, no events list', async () => {
  const { metadata: _, ...withoutMetadata } = PERMISSIONS;
  const { issues: __, ...withoutIssues } = PERMISSIONS;
  const like = [whole({ permissions: { contents: 'write', metadata: 'read' } }), whole({ permissions: { ...withoutMetadata, metadata: 'read' } }),
    whole({ permissions: { ...PERMISSIONS, contents: 'read' } }), whole({ permissions: withoutIssues }), whole({ events: undefined })];
  for (const body of like) {
    for (const f of Object.values(appFiles(config.stateDir))) fs.rmSync(f, { force: true }); // each one made in turn
    fake.route('POST', '/app-manifests/:code/conversions', () => ({ status: 201, body }));
    assert.equal((await finish(setup, { code: 'c0de', state: setup.form(null).state })).slug, 'otto', JSON.stringify(body).slice(-120));
  }
  assert.equal(restarts, like.length);
});

test("when the bot user's ID cannot be read, the App is still made, with no ID: the commits' address falls back to the bot's login", async () => {
  for (const answer of [{ status: 404, body: { message: 'Not Found' } }, { status: 200, body: { id: 'x', login: `${fake.appSlug}[bot]` } }, { status: 200, body: { id: 9, login: 'mallory' } },
    { status: 302, headers: { location: `${fake.url}/users/mallory` } }] as FakeResponse[]) {
    fake.route('GET', '/users/:login', () => answer);
    const s = make(config);
    await finish(s, { code: fake.manifestCode().code, state: s.form(null).state });
    assert.deepEqual(JSON.parse(readFileSync(appFiles(config.stateDir).json, 'utf8')), { appId: fake.appId, slug: fake.appSlug }, JSON.stringify(answer));
    for (const f of Object.values(appFiles(config.stateDir))) fs.rmSync(f, { force: true });
  }
});

test('a refusal from GitHub keeps its status, even when its body is not JSON', async () => {
  const s = make(config, { fetch: async () => new Response('nope', { status: 404 }) });
  await assert.rejects(finish(s, { code: 'c0de', state: s.form(null).state }), (e: unknown) => e instanceof GitHubError && e.status === 404);
});

test('while a finish waits on GitHub, a form and a second finish are refused: the App is being saved, and nothing else is spent', async () => {
  let release!: () => void, reached!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  const atGitHub = new Promise<void>((r) => { reached = r; });
  const s = make(config, { fetch: async (url, init) => { reached(); await gate; return fetch(url, init); } });
  const first = finish(s, { code: fake.manifestCode().code, state: s.form(null).state }); // spends its state, then waits on GitHub
  await atGitHub;
  const saving = (e: unknown) => e instanceof RefusedError && e.status === 409 && e.message === SAVING;
  assert.throws(() => s.form(null), saving, 'a reload of the return page asks for a form, which would bring the advice to delete');
  await assert.rejects(s.challenge('a-second-tab', w.sid), saving, 'and no Face ID is asked for');
  await assert.rejects(s.finish({ code: fake.manifestCode().code, state: 'a-second-tab', response: {} }, w.sid), saving);
  release();
  assert.equal((await first).slug, fake.appSlug);
  assert.deepEqual([conversions().length, stateFiles(), restarts], [1, ['github-app.json', 'github-app.pem'], 1]);
  assert.equal(appEntries().length, 1);
  assert.throws(() => s.form(null), (e: unknown) => e instanceof RefusedError && e.message === MADE);
});

test('a finish that fails lets the next form through: the App is no longer being saved', async () => {
  fake.route('POST', '/app-manifests/:code/conversions', () => ({ status: 422, body: { message: 'Validation failed' } }));
  await assert.rejects(finish(setup, { code: 'c0de', state: setup.form(null).state }), GitHubError);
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
    await assert.rejects(finish(setup, { code: fake.manifestCode().code, state: setup.form(null).state }), /no space left/);
  } finally {
    mutable.linkSync = real; syncBuiltinESMExports();
  }
  assert.deepEqual([stateFiles(), restarts], [[], 0]);
  assert.equal(appEntries().length, 0);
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
  await assert.rejects(setup.finish({ code: 'c0de', state: 'any', response: {} }, w.sid), refusedProof); // refused, and still swept first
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
