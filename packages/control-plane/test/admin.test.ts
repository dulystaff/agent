import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';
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
const CP_JOB = 'system/com.dulystaff.control-plane'; const CF_JOB = 'system/com.dulystaff.cloudflared';
const login = () => new Response(null, { status: 302, headers: { location: `https://${TEAM}/cdn-cgi/access/login/otto.example.com?kid=1` } });
type Line = { ok: boolean; line: string };
const notReady = (lines: Line[]) => lines.filter((l) => !l.ok).map((l) => l.line);
// An owner, two passkeys and a tunnel that is up: the machine as the check wants it. Returns the fixtures, and deps that find all well.
async function ready() {
  const s = setup();
  await admin(s.args);
  const db = s.db();
  for (const name of ['Phone', 'Key']) db.prepare("INSERT INTO passkeys (credential_id, public_key, counter, name, added_at, added_how) VALUES (?, x'00', 0, ?, ?, 'setup_link')").run(`cred-${name}`, name, '2026-12-10T14:00:00.000Z');
  setState(db, 'tunnel_connected', true);
  db.close();
  const requests: { url: string; init?: RequestInit }[] = [];
  const deps: CheckDeps = {
    config: s.cfg,
    run: async (args) => ({ code: 0, out: `${args.join(' ')}\n\tstate = running\n` }),
    fetch: (async (url: string, init?: RequestInit) => { requests.push({ url, init }); return login(); }) as typeof fetch,
    isSocket: () => true,
    homes: () => [{ path: `${USERS}/sam`, mode: 0o40700 }],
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
  for (const part of ['The config loads', 'The owner is set', "The control plane's job is running", "cloudflared's job is running", "The site's socket is there", 'The tunnel is connected',
    'Cloudflare Access guards https://otto.example.com/', "Your Mac's reports are on", 'Otto has a GitHub identity', '2 passkeys']) assert.ok(lines.some((l) => l.line.includes(part)), part);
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
  deps.run = async (args) => (args.at(-1) === CF_JOB ? { code: 113, out: 'Could not find service' } : { code: 0, out: args.at(-1) === CP_JOB ? '\tstate = waiting\n' : '' });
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

test("check says when no owner is set, no passkey is made, or the Mac's reports are off, and what to run", async () => {
  const s = setup();
  const deps: CheckDeps = { config: s.cfg, run: async () => ({ code: 0, out: 'state = running' }), fetch: (async () => login()) as typeof fetch, isSocket: () => true, homes: () => [] };
  mkdirSync(s.fx.valid.stateDir); openDb(dbFile(s.fx.valid.stateDir)).close(); // the database is there, made by the control plane's first start, and nobody is set up in it
  assert.deepEqual(notReady(await check(deps)), [
    'No owner is set yet. Run the installer.',
    "Nothing says yet whether the tunnel is connected: the heartbeat has not read cloudflared's metrics.",
    `No passkey yet. Make one: sudo -u _dulystaff ${process.execPath} ${process.argv[1]} setup-link --config ${s.cfg}`,
  ]);
  const { reported: _, ...noReported } = s.fx.valid; // the Mac's hook is not set up yet
  deps.config = s.fx.write(noReported);
  assert.ok(notReady(await check(deps)).includes("Your Mac's reports are off. Run the installer again with --reported-aud and --reported-client-id."));
});

test('check on a config that does not load says so in one line, and does not throw', async () => {
  const { fx } = setup();
  const deps: CheckDeps = { config: join(fx.dir, 'nope.yaml'), run: async () => ({ code: 0, out: '' }), fetch: (async () => login()) as typeof fetch, isSocket: () => true, homes: () => [] };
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
  const deps: CheckDeps = { config: s.cfg, run: async () => ({ code: 0, out: 'state = running' }), fetch: (async () => login()) as typeof fetch, isSocket: () => true, homes: () => [] };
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
  const [sam, kit, ali] = ['sam', 'kit', 'ali'].map((n) => `${USERS}/${n}`) as [string, string, string];
  deps.homes = () => [{ path: sam, mode: 0o40755 }, { path: kit, mode: 0o40700 }, { path: ali, mode: 0o40750 }];
  assert.deepEqual(notReady(await check(deps)), [`The home folders ${sam} and ${ali} are open to other users of this machine, so the agent's users could read them. Close each one, as an administrator: chmod go-rwx <folder>`]);
  deps.homes = () => [{ path: sam, mode: 0o40705 }];
  assert.deepEqual(notReady(await check(deps)), [`The home folder ${sam} is open to other users of this machine, so the agent's users could read it. Close it, as an administrator: chmod go-rwx ${sam}`]);
  deps.homes = () => [{ path: kit, mode: 0o40700 }];
  assert.ok((await check(deps)).some((l) => l.ok && l.line === 'No home folder under /Users is open to other users.'));
});

test('the homes are the folders of /Users but Shared, as their modes say, and a link or a file is no home', () => {
  const root = tempDir('homes');
  for (const [name, mode] of [['alex', 0o755], ['kit', 0o700], ['Shared', 0o1777], ['.hidden', 0o755]] as const) { mkdirSync(join(root, name)); chmodSync(join(root, name), mode); }
  writeFileSync(join(root, '.localized'), ''); symlinkSync(join(root, 'kit'), join(root, 'link'));
  assert.deepEqual(listHomes(root).map((h) => [h.path, h.mode & 0o777]).sort(), [[join(root, 'alex'), 0o755], [join(root, 'kit'), 0o700]]);
  assert.deepEqual(listHomes(join(root, 'nowhere')), []);
});

test('check compares the team domain without regard to case', async () => {
  const { fx, deps } = await ready();
  deps.config = fx.write({ ...fx.valid, access: { teamDomain: 'Larch.CloudflareAccess.com', aud: 'aud-123' } });
  assert.deepEqual(notReady(await check(deps)), []);
});
