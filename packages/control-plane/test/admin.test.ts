import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { CLAUDE_CONFIG_DIR } from '@dulystaff/contract/runner';
import { admin, check, listHomes, NotReady, runCommand, type CheckDeps } from '../src/admin.ts';
import { dbFile, getState, openDb, setState } from '../src/db.ts';
import { ALEX_EMAIL, configFixture } from './helpers/config.ts';
import { email } from './helpers/example.ts';
import { tempDir } from './helpers/tmp.ts';

const PUBLIC_KEY = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOZFKxdrNBho9/VWJjvoAtzpoP+VDOmaUgr8+GTNwnOn';

function setup() {
  const fx = configFixture();
  const cfg = fx.write(fx.valid);
  const pubFile = join(fx.dir, 'signing.pub');
  writeFileSync(pubFile, `${PUBLIC_KEY} alex@larch\n`);
  const args = ['init', '--config', cfg, '--owner-github-id', '101', '--owner-access-email', ALEX_EMAIL,
    '--owner-name', 'Alex', '--signing-key', pubFile, '--trusted-charter', 'a'.repeat(40)];
  const swap = (flag: string, value: string) => args.map((a, i) => (args[i - 1] === flag ? value : a));
  const db = () => openDb(dbFile(fx.valid.stateDir));
  return { fx, cfg, pubFile, args, swap, db };
}

test('init writes the owner, the pinned key and the trusted Charter commit, once', async () => {
  const { args, db } = setup();
  await admin(args);
  assert.deepEqual(getState(db(), 'owner'), { githubId: 101, accessEmail: ALEX_EMAIL, name: 'Alex' });
  assert.equal(getState(db(), 'signing_key'), PUBLIC_KEY);
  assert.equal(getState(db(), 'trusted_charter'), 'a'.repeat(40));
  await assert.rejects(admin([...args]), /already set up/);
});

test('a second init changes nothing, even with other values', async () => {
  const { args, swap, db } = setup();
  await admin(args);
  await assert.rejects(admin(swap('--owner-name', 'Sam')), /already set up/);
  assert.equal(getState<{ name: string }>(db(), 'owner')?.name, 'Alex');
});

test('init creates the state folder and the database in it, and says nothing about the email', async () => {
  const { fx, args } = setup();
  const out = await admin(args);
  assert.ok(existsSync(join(fx.valid.stateDir, 'control-plane.db')));
  assert.equal(statSync(fx.valid.stateDir).mode & 0o077, 0);
  assert.ok(!out.includes(ALEX_EMAIL));
  assert.match(out, /Alex/);
});

test('the pinned key is saved without its comment', async () => {
  const { pubFile, args, db } = setup();
  writeFileSync(pubFile, `${PUBLIC_KEY} ${email('some.person')}\n`);
  await admin(args);
  assert.equal(getState(db(), 'signing_key'), PUBLIC_KEY);
});

test('a missing flag is named, and nothing is written', async () => {
  const { fx, args } = setup();
  const short = args.filter((a, i) => a !== '--owner-name' && args[i - 1] !== '--owner-name');
  await assert.rejects(admin(short), /--owner-name/);
  assert.equal(existsSync(join(fx.valid.stateDir, 'control-plane.db')), false);
});

test('a value that is not valid is refused and named', async () => {
  const { fx, swap } = setup();
  await assert.rejects(admin(swap('--trusted-charter', 'abc')), /--trusted-charter/);
  await assert.rejects(admin(swap('--trusted-charter', 'G'.repeat(40))), /--trusted-charter/);
  await assert.rejects(admin(swap('--owner-github-id', 'alex')), /--owner-github-id/);
  await assert.rejects(admin(swap('--owner-github-id', '0')), /--owner-github-id/);
  await assert.rejects(admin(swap('--owner-access-email', 'not-an-email')), /--owner-access-email/);
  await assert.rejects(admin(swap('--owner-name', '  ')), /--owner-name/);
  await assert.rejects(admin(swap('--config', join(fx.dir, 'nope.yaml'))), /nope\.yaml/);
  assert.equal(existsSync(join(fx.valid.stateDir, 'control-plane.db')), false);
});

test('a private key is refused as the signing key, and is never copied', async () => {
  const { fx, swap } = setup();
  const priv = join(fx.dir, 'signing.key');
  writeFileSync(priv, '-----BEGIN OPENSSH PRIVATE KEY-----\nsecretsecretsecret\n-----END OPENSSH PRIVATE KEY-----\n');
  await assert.rejects(admin(swap('--signing-key', priv)), (e: Error) => /--signing-key/.test(e.message) && !e.message.includes('secretsecret'));
  await assert.rejects(admin(swap('--signing-key', join(fx.dir, 'gone.pub'))), /--signing-key/);
  assert.equal(existsSync(join(fx.valid.stateDir, 'control-plane.db')), false);
});

test('an unknown subcommand prints the usage', async () => {
  await assert.rejects(admin(['frobnicate']), /usage/i);
  await assert.rejects(admin([]), /usage/i);
});

test('the command line runs init, and a repeat exits 1 with the reason and no stack trace', async () => {
  const { args } = setup();
  const run = promisify(execFile);
  const bin = join(import.meta.dirname, '../src/admin.ts');
  const ok = await run(process.execPath, [bin, ...args]);
  assert.match(ok.stdout, /Alex/);
  await assert.rejects(run(process.execPath, [bin, ...args]), (e: { code: number; stderr: string }) => {
    assert.equal(e.code, 1);
    assert.match(e.stderr, /already set up/);
    assert.doesNotMatch(e.stderr, /\n\s+at /);
    return true;
  });
});

// ---- check

const USERS = '/Users'; // kept apart so the publish guard does not take these made-up folders for a real home
const TEAM = 'larch.cloudflareaccess.com';
const CP_JOB = 'system/com.dulystaff.control-plane'; const CF_JOB = 'system/com.dulystaff.cloudflared'; const RUNNER_JOB = 'system/com.dulystaff.runner';
const FIREWALL_JOB = 'system/com.dulystaff.firewall';
const RAN = '\tlast exit code = 0\n'; // what launchctl print says of a job whose last run ended well: the firewall's, here
const SETTINGS = '/Library/Application Support/ClaudeCode/managed-settings.json';
const SETTINGS_TEXT = '{"allowManagedHooksOnly":true}\n';
// The managed settings as the installer leaves them: root's, mode 0644.
const managed = (path: string) => (path === SETTINGS ? { data: Buffer.from(SETTINGS_TEXT), uid: 0, mode: 0o100644 } : null);
const login = () => new Response(null, { status: 302, headers: { location: `https://${TEAM}/cdn-cgi/access/login/otto.example.com?kid=1` } });
type Line = { ok: boolean; line: string };
const notReady = (lines: Line[]) => lines.filter((l) => !l.ok).map((l) => l.line);
// The accounts dscl lists under /Users, by name: each has the home /Users/<name>, and this user ID. 99 is macOS's _unknown.
const ACCOUNTS: Record<string, number> = { alex: 501, kit: 502, ali: 503, _unknown: 99 };
const dsclList = (key: string) => Object.entries(ACCOUNTS).map(([n, uid]) => `${n.padEnd(12)} ${key === 'UniqueID' ? uid : `${USERS}/${n}`}`).join('\n') + '\n'; // dscl pads the name into a column
// One home folder of /Users, as listHomes sees it.
const homeOf = (name: string, mode: number, uid = ACCOUNTS[name]!) => ({ path: `${USERS}/${name}`, mode, uid });
// An owner, two passkeys and a tunnel that is up: the machine as the check wants it. Returns the fixtures, and deps that find all well.
async function ready() {
  const s = setup();
  await admin(s.args);
  const db = s.db();
  for (const name of ['Phone', 'Key']) db.prepare("INSERT INTO passkeys (credential_id, public_key, counter, name, added_at, added_how) VALUES (?, x'00', 0, ?, ?, 'setup_link')").run(`cred-${name}`, name, '2026-12-10T14:00:00.000Z');
  setState(db, 'tunnel_connected', true);
  setState(db, 'claude_signed_in', true);
  db.close();
  const requests: { url: string; init?: RequestInit }[] = [];
  const deps: CheckDeps = {
    config: s.cfg,
    run: async (args) => (args.slice(0, 4).join(' ') === '/usr/bin/dscl . -list /Users' ? { code: 0, out: dsclList(args[4]!) } : { code: 0, out: `${args.join(' ')}\n\tstate = running\n${RAN}` }),
    fetch: (async (url: string, init?: RequestInit) => { requests.push({ url, init }); return login(); }) as typeof fetch,
    isSocket: () => true,
    homes: () => [homeOf('alex', 0o40700)],
    readFile: managed,
  };
  return { ...s, deps, requests };
}

test('check names what is not ready yet, in plain words', async () => {
  const { fx, deps, db } = await ready();
  const one = db(); one.prepare("UPDATE passkeys SET revoked_at = '2026-12-10T15:00:00.000Z' WHERE name = 'Key'").run(); one.close(); // one passkey left
  deps.config = fx.write({ ...fx.valid, github: { identity: 'app' } }); // path A, and the App is not made yet
  deps.fetch = (async () => new Response('<!doctype html>', { status: 200 })) as typeof fetch;
  assert.deepEqual(notReady(await check(deps)), [
    'Cloudflare Access does not guard https://otto.example.com/ yet: it answered without a login.',
    'Otto has no GitHub identity yet. Open https://otto.example.com/setup/github-app.',
    'Only one passkey. Add a second one, on another device or a security key.',
  ]);
});

test('check lists nothing as not ready when the machine is ready, and sends one GET with no token to the site and nothing to the reported path', async () => {
  const { deps, requests } = await ready();
  const lines = await check(deps);
  assert.deepEqual(notReady(lines), []);
  for (const part of ['The config loads', 'The owner is set', "The control plane's job is running", "cloudflared's job is running", "The runner's job is running", "The site's socket is there",
    'The tunnel is connected', 'Claude is signed in on the runner', 'The managed settings are in place', 'Cloudflare Access guards https://otto.example.com/', "Your Mac's reports are on",
    'Otto has a GitHub identity', '2 passkeys', "The firewall's job loaded the firewall rule"]) assert.ok(lines.some((l) => l.line.includes(part)), part);
  assert.equal(requests.length, 1);
  assert.equal(requests[0]!.url, 'https://otto.example.com/');
  assert.equal(requests[0]!.init?.redirect, 'manual');
  assert.equal(requests[0]!.init?.method ?? 'GET', 'GET');
  assert.equal(requests[0]!.init?.headers, undefined, 'no token, no cookie, nothing sent with it');
});

test('check reads what the site does with a visit that has no login', async () => {
  const { deps } = await ready();
  const lineFor = async (res: () => Response) => {
    deps.fetch = (async () => res()) as typeof fetch;
    return (await check(deps)).find((l) => l.line.includes('https://otto.example.com/'));
  };
  assert.deepEqual(await lineFor(login), { ok: true, line: `Cloudflare Access guards https://otto.example.com/: a visit with no login is sent to ${TEAM}.` });
  assert.deepEqual(await lineFor(() => new Response(null, { status: 302, headers: { location: 'https://elsewhere.example.net/login' } })),
    { ok: false, line: `Cloudflare Access does not guard https://otto.example.com/ yet: it sent a visit to elsewhere.example.net, not to ${TEAM}.` });
  assert.deepEqual(await lineFor(() => new Response(null, { status: 302 })),
    { ok: false, line: `Cloudflare Access does not guard https://otto.example.com/ yet: it sent a visit somewhere other than ${TEAM}.` });
  assert.deepEqual(await lineFor(() => new Response('no', { status: 403 })),
    { ok: false, line: `A visit with no login to https://otto.example.com/ got 403, where Cloudflare Access should send it to ${TEAM}. Check the Access application and the tunnel.` });
  assert.deepEqual(await lineFor(() => { throw new TypeError('fetch failed'); }), { ok: false, line: 'Could not reach https://otto.example.com/ from this machine: fetch failed' });
});

test('check names the job that is not loaded or not running, a socket that is missing and a tunnel that is down or unknown', async () => {
  const { fx, deps, db } = await ready();
  deps.run = async (args) => (args.at(-1) === CF_JOB ? { code: 113, out: 'Could not find service' } : { code: 0, out: args.at(-1) === CP_JOB ? '\tstate = waiting\n' : `\tstate = running\n${RAN}` });
  deps.isSocket = () => false;
  const down = db(); setState(down, 'tunnel_connected', false); down.close();
  assert.deepEqual(notReady(await check(deps)), [
    "The control plane's job is loaded but not running (launchd says: waiting). Its errors are in /Library/Logs/Dulystaff/control-plane.err.",
    "cloudflared's job is not loaded. Run the installer's tunnel-token command to start it.",
    `The site's socket is not there: ${fx.valid.siteSocket}. The control plane is not serving.`,
    'The tunnel is not connected: cloudflared is not running, or its token is wrong.',
  ]);
  const unknown = db(); setState(unknown, 'tunnel_connected', null); unknown.close();
  assert.ok(notReady(await check(deps)).includes("Nothing says yet whether the tunnel is connected: the heartbeat has not read cloudflared's metrics."));
});

test("check names the runner's job, its login state and the managed settings' hash", async () => {
  const { deps, db } = await ready();
  const sha = createHash('sha256').update(SETTINGS_TEXT).digest('hex');
  const line = async (part: string) => (await check(deps)).find((l) => l.line.includes(part));
  assert.deepEqual(await line("The runner's job"), { ok: true, line: "The runner's job is running." });
  assert.deepEqual(await line('signed in'), { ok: true, line: 'Claude is signed in on the runner.' });
  assert.deepEqual(await line('managed settings'), { ok: true, line: `The managed settings are in place: ${SETTINGS}, SHA-256 ${sha}.` });
  const out = db(); setState(out, 'claude_signed_in', false); out.close();
  assert.deepEqual(await line('signed out'), { ok: false,
    line: `Claude is signed out on the runner, so no session starts. Sign in again on the machine: sudo -H -u dulywork /usr/bin/env CLAUDE_CONFIG_DIR="${CLAUDE_CONFIG_DIR}" claude auth login` });
  deps.run = async (args) => (args.at(-1) === RUNNER_JOB ? { code: 113, out: 'Could not find service' } : { code: 0, out: `\tstate = running\n${RAN}` });
  deps.readFile = () => null;
  const lines = notReady(await check(deps));
  assert.ok(lines.includes("The runner's job is not loaded. Run the installer again."), lines.join('\n'));
  assert.ok(lines.includes(`The managed settings are not there: ${SETTINGS}. Run the installer again.`), lines.join('\n'));
  deps.run = async (args) => ({ code: 0, out: args.at(-1) === RUNNER_JOB ? '\tstate = waiting\n' : `\tstate = running\n${RAN}` });
  assert.ok(notReady(await check(deps)).includes("The runner's job is loaded but not running (launchd says: waiting). Its errors are in /Library/Logs/Dulystaff/runner.err."));
  // the file as the installer writes it, root's and 0644: one that another user could change does not count as in place
  for (const f of [{ uid: 401, mode: 0o100644 }, { uid: 0, mode: 0o100666 }]) {
    deps.readFile = (p) => (p === SETTINGS ? { data: Buffer.from(SETTINGS_TEXT), ...f } : null);
    assert.ok(notReady(await check(deps)).some((l) => l.startsWith(`The managed settings, ${SETTINGS}, are not root's with mode 0644`)), JSON.stringify(f));
  }
});

// The check runs as _dulystaff, and only root can read pf (/dev/pf is root's, 0600). So the firewall is judged by launchd's record of its
// job's last run, which pfctl -E -f ends with 0 only once the rule is loaded and pf is on.
test("check says whether the firewall's job loaded the rule and turned pf on when it last ran, from launchd's record, and asks nothing of pf", async () => {
  const { deps } = await ready();
  const runs: string[][] = [];
  const job = (r: { code: number; out: string }) => { deps.run = async (args) => { runs.push(args); return args.at(-1) === FIREWALL_JOB ? r : { code: 0, out: `\tstate = running\n${RAN}` }; }; };
  const line = async () => (await check(deps)).find((l) => l.line.includes('firewall'));
  job({ code: 0, out: `\tstate = not running\n\truns = 1\n${RAN}` });
  assert.deepEqual(await line(), { ok: true, line: "The firewall's job loaded the firewall rule and turned pf on when it last ran." });
  assert.ok(runs.some((a) => a.join(' ') === `/bin/launchctl print ${FIREWALL_JOB}`) && !runs.some((a) => a.some((x) => x.includes('pfctl'))));
  for (const exit of ['1', '(never exited)']) {
    job({ code: 0, out: `\tstate = not running\n\tlast exit code = ${exit}\n` });
    assert.deepEqual(await line(), { ok: false, line: `The firewall rule did not load when its job last ran (launchd says: last exit code ${exit}), so other machines may reach a port a code check opens. Its errors are in /Library/Logs/Dulystaff/firewall.err. Run the installer again.` });
  }
  job({ code: 113, out: 'Could not find service' });
  assert.deepEqual(await line(), { ok: false, line: "The firewall's job is not loaded, so nothing loads the firewall rule at the next start. Run the installer again." });
});

test("check says when no owner is set, no passkey is made, or the Mac's reports are off, and what to run", async () => {
  const s = setup();
  const deps: CheckDeps = { config: s.cfg, run: async () => ({ code: 0, out: `state = running\n${RAN}` }), fetch: (async () => login()) as typeof fetch, isSocket: () => true, homes: () => [],
    readFile: managed };
  mkdirSync(s.fx.valid.stateDir); openDb(dbFile(s.fx.valid.stateDir)).close(); // the database is there, made by the control plane's first start, and nobody is set up in it
  assert.deepEqual(notReady(await check(deps)), [
    'No owner is set yet. Run the installer.',
    "Nothing says yet whether the tunnel is connected: the heartbeat has not read cloudflared's metrics.",
    'Nothing says yet whether Claude is signed in on the runner: the runner has not connected.',
    `No passkey yet. Make one: sudo -u _dulystaff ${process.execPath} ${process.argv[1]} setup-link --config ${s.cfg}`,
  ]);
  const { reported: _, ...noReported } = s.fx.valid; // the Mac's hook is not set up yet
  deps.config = s.fx.write(noReported);
  assert.ok(notReady(await check(deps)).includes("Your Mac's reports are off. Run the installer again with --reported-aud and --reported-client-id."));
});

test('check on a config that does not load says so in one line, and does not throw', async () => {
  const { fx } = setup();
  const deps: CheckDeps = { config: join(fx.dir, 'nope.yaml'), run: async () => ({ code: 0, out: '' }), fetch: (async () => login()) as typeof fetch, isSocket: () => true, homes: () => [],
    readFile: managed };
  const lines = await check(deps);
  assert.equal(lines.length, 1);
  assert.equal(lines[0]!.ok, false);
  assert.match(lines[0]!.line, /^The config does not load: .*nope\.yaml/);
});

test('the check command prints every line, and fails with them when something is not ready', async () => {
  const good = await ready();
  const text = await admin(['check', '--config', good.cfg], good.deps);
  assert.match(text, /^\[ok\] The config loads\.$/m);
  assert.doesNotMatch(text, /not ready/i);
  good.deps.fetch = (async () => new Response('x', { status: 200 })) as typeof fetch;
  await assert.rejects(admin(['check', '--config', good.cfg], good.deps), (e: Error) => {
    assert.ok(e instanceof NotReady);
    assert.match(e.message, /^\[ok\] The config loads\.$/m);
    assert.match(e.message, /^\[not ready\] Cloudflare Access does not guard https:\/\/otto\.example\.com\/ yet: it answered without a login\.$/m);
    return true;
  });
  await assert.rejects(admin(['check'], good.deps), /missing --config/);
});

// ---- fix round 1: root, the database, the homes

test("runCommand ends the child's stdin, so a command that reads it gets the end of input and does not wait", async () => {
  // A reader that says "end" at the end of its input, and gives up with "waited" after two seconds, so a stdin left open fails the test
  // rather than hanging it. Node, not the shell: dash, Linux's /bin/sh, has no read -t.
  const reader = 'process.stdin.resume().on("end", () => { console.log("end"); process.exit(0); }); setTimeout(() => { console.log("waited"); process.exit(0); }, 2000);';
  const started = Date.now();
  assert.deepEqual(await runCommand([process.execPath, '-e', reader]), { code: 0, out: 'end\n' });
  assert.ok(Date.now() - started < 1500, 'it did not wait for input');
});

test('every admin command refuses to run as root, and names the form to use', async () => {
  const { fx, args, cfg } = setup();
  for (const a of [args, ['setup-link', '--config', cfg], ['check', '--config', cfg], ['owner', `--state-dir=${fx.valid.stateDir}`], ['frobnicate']]) {
    await assert.rejects(admin(a, undefined, 0), (e: Error) => /must not run as root/.test(e.message) && /sudo -u _dulystaff \S+ \S*admin\.ts /.test(e.message), a[0]);
  }
  assert.equal(existsSync(fx.valid.stateDir), false, 'nothing was made');
});

test('setup-link refuses when the database is not there, and makes no folder or file', async () => {
  const { fx, cfg, args } = setup();
  await assert.rejects(admin(['setup-link', '--config', cfg]), /not set up yet.*installer/);
  assert.equal(existsSync(fx.valid.stateDir), false);
  await admin(args);
  assert.match(await admin(['setup-link', '--config', cfg]), /setup#token=/);
});

test('owner prints what init saved and null where nothing is, makes nothing, and needs no config', async () => {
  const { fx, args, db } = setup();
  const ask = () => admin(['owner', '--state-dir', fx.valid.stateDir]);
  assert.equal(await ask(), 'OWNER null');
  assert.equal(existsSync(fx.valid.stateDir), false);
  mkdirSync(fx.valid.stateDir); openDb(dbFile(fx.valid.stateDir)).close(); // a database that nobody is set up in
  assert.equal(await ask(), 'OWNER null');
  rmDb(fx.valid.stateDir);
  await admin(args);
  assert.deepEqual(JSON.parse((await ask()).replace(/^OWNER /, '')),
    { githubId: 101, accessEmail: ALEX_EMAIL, name: 'Alex', signingKey: PUBLIC_KEY, trustedCharter: 'a'.repeat(40) });
  assert.equal(getState<{ name: string }>(db(), 'owner')?.name, 'Alex');
});
const rmDb = (stateDir: string) => { for (const f of readdirSync(stateDir)) if (f.startsWith('control-plane.db')) rmSync(join(stateDir, f)); };

test('check opens the database read-only: a missing one says not set up and is not made, and a present one is left as it was', async () => {
  const s = setup();
  const deps: CheckDeps = { config: s.cfg, run: async () => ({ code: 0, out: `state = running\n${RAN}` }), fetch: (async () => login()) as typeof fetch, isSocket: () => true, homes: () => [],
    readFile: managed };
  assert.deepEqual(notReady(await check(deps)), ['The control plane is not set up yet: its database is not there. Run the installer.']);
  assert.equal(existsSync(s.fx.valid.stateDir), false, 'no state folder, no database');
  const good = await ready();
  const file = dbFile(good.fx.valid.stateDir); const folder = good.fx.valid.stateDir;
  const sha = () => createHash('sha256').update(readFileSync(file)).digest('hex');
  const before = sha();
  await check(good.deps);
  assert.equal(sha(), before, 'the database file is as it was');
  // a read-only connection to a WAL database leaves its two side files, which hold nothing of the database's own
  assert.deepEqual(readdirSync(folder).filter((f) => !/^control-plane\.db(-wal|-shm)?$/.test(f)), [], 'no other file');
  assert.equal(statSync(`${file}-wal`).size, 0);
});

test('check flags a home folder under /Users that others can read, and says how to close it', async () => {
  const { deps } = await ready();
  const [alex, kit, ali] = ['alex', 'kit', 'ali'].map((n) => `${USERS}/${n}`) as [string, string, string];
  deps.homes = () => [homeOf('alex', 0o40755), homeOf('kit', 0o40700), homeOf('ali', 0o40750)];
  assert.deepEqual(notReady(await check(deps)), [`The home folders ${alex} and ${ali} are open to other users of this machine, so the agent's users could read them. Close each one, as an administrator: chmod go-rwx <folder>`]);
  deps.homes = () => [homeOf('alex', 0o40705)];
  assert.deepEqual(notReady(await check(deps)), [`The home folder ${alex} is open to other users of this machine, so the agent's users could read it. Close it, as an administrator: chmod go-rwx ${alex}`]);
  deps.homes = () => [homeOf('kit', 0o40700)];
  assert.ok((await check(deps)).some((l) => l.ok && l.line === 'No home folder under /Users is open to other users.'));
});

test('check flags a home folder owned by _unknown (uid 99) or by another user, closed or not, and says how to give it back', async () => {
  const { deps } = await ready();
  const alex = `${USERS}/alex`;
  const fix = `Give it back to its user, as an administrator: sudo chown alex ${alex}`;
  const only = async () => notReady(await check(deps));
  // uid 99: macOS treats it as owned by whoever asks, so mode 0700 keeps nobody out
  deps.homes = () => [homeOf('alex', 0o40700, 99)];
  assert.deepEqual(await only(), [`The home folder ${alex} is owned by _unknown (uid 99), which macOS treats as owned by whoever asks, so the agent's users could read it whatever its mode says. ${fix}`]);
  // another user, named when an account has that ID
  deps.homes = () => [homeOf('alex', 0o40700, 502)];
  assert.deepEqual(await only(), [`The home folder ${alex} is owned by kit (uid 502), not by alex, so its owner could read it whatever its mode says. ${fix}`]);
  // an ID no account has is named by the ID
  deps.homes = () => [homeOf('alex', 0o40700, 777)];
  assert.deepEqual(await only(), [`The home folder ${alex} is owned by uid 777, not by alex, so its owner could read it whatever its mode says. ${fix}`]);
  // its own user, and closed: not flagged, and the check says all is well
  deps.homes = () => [homeOf('alex', 0o40700, 501)];
  const lines = await check(deps);
  assert.deepEqual(notReady(lines), []);
  assert.ok(lines.some((l) => l.ok && l.line === 'No home folder under /Users is open to other users.'));
  // an open mode and a wrong owner are two faults, each with its own line
  deps.homes = () => [homeOf('alex', 0o40755, 99), homeOf('kit', 0o40700), homeOf('ali', 0o40700, 502)];
  const both = await only();
  assert.equal(both.length, 3);
  assert.match(both[0]!, new RegExp(`^The home folder ${alex} is open to other users`));
  assert.match(both[1]!, new RegExp(`^The home folder ${alex} is owned by _unknown \\(uid 99\\)`));
  assert.match(both[2]!, new RegExp(`^The home folder ${USERS}/ali is owned by kit \\(uid 502\\), not by ali.* sudo chown ali ${USERS}/ali$`));
});

test('a home that no account claims is flagged only when uid 99 owns it, and a dscl that fails flags no owner', async () => {
  const { deps } = await ready();
  const gone = `${USERS}/gone`; // a folder left behind by a user that was deleted
  deps.homes = () => [{ path: gone, mode: 0o40700, uid: 501 }];
  assert.deepEqual(notReady(await check(deps)), []);
  deps.homes = () => [{ path: gone, mode: 0o40700, uid: 99 }];
  assert.match(notReady(await check(deps))[0]!, new RegExp(`^The home folder ${gone} is owned by _unknown \\(uid 99\\).* sudo chown gone ${gone}$`));
  deps.homes = () => [homeOf('alex', 0o40700, 502)];
  const others = deps.run;
  deps.run = async (args) => (args[0] === '/usr/bin/dscl' ? { code: 1, out: 'dscl: not found' } : others(args));
  assert.deepEqual(notReady(await check(deps)), []);
});

test('the homes are the folders of /Users but Shared, as their modes say, and a link or a file is no home', () => {
  const root = tempDir('homes');
  for (const [name, mode] of [['alex', 0o755], ['kit', 0o700], ['Shared', 0o1777], ['.hidden', 0o755]] as const) { mkdirSync(join(root, name)); chmodSync(join(root, name), mode); }
  writeFileSync(join(root, '.localized'), ''); symlinkSync(join(root, 'kit'), join(root, 'link'));
  assert.deepEqual(listHomes(root).map((h) => [h.path, h.mode & 0o777]).sort(), [[join(root, 'alex'), 0o755], [join(root, 'kit'), 0o700]]);
  assert.ok(listHomes(root).length === 2 && listHomes(root).every((h) => h.uid === statSync(h.path).uid), 'each home has its owner');
  assert.deepEqual(listHomes(join(root, 'nowhere')), []);
});

test('check compares the team domain without regard to case', async () => {
  const { fx, deps } = await ready();
  deps.config = fx.write({ ...fx.valid, access: { teamDomain: 'Larch.CloudflareAccess.com', aud: 'aud-123' } });
  assert.deepEqual(notReady(await check(deps)), []);
});
