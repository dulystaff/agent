// The installer on the Mac, with a temp home, a fake `run` for security, a stand-in `security` for the read back, and a stand-in server.
// Nothing here touches the real settings, the real Keychain or the real support folder.
import { afterEach, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, statSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { REPORTED_DEVICE_MAX } from '@dulystaff/contract';
import { KEYCHAIN_SERVICE } from '../src/constants.ts';
import { atLeast, HOOK_EVENTS, hookCommand, install, isMain, mergeHooks, options, stableNode, writeNew, writeWhole } from '../src/install.ts';
import { readSecret } from '../src/keychain.ts';
import { checkConfig, readConfig } from '../src/spool.ts';
import { parseOptions } from '@dulystaff/control-plane/src/install.ts';
import { fakeSecurity, readAllFiles, standIn, tempHome } from './helpers.ts';

const CLIENT_ID = 'a1b2c3d4e5.access';
const SECRET = ['s3', 'cr', 'et', 'Pw', '42', 'Kq7'.repeat(4)].join(''); // built from parts at run time
const DEVICE = "Alex's Mac";
const NODE = '/usr/local/bin/node';
const HOOK_FILE = '/opt/dulystaff/packages/reporter/src/hook-entry.ts';
const CMD = hookCommand(NODE, HOOK_FILE);
const PACKAGES = fileURLToPath(new URL('../../', import.meta.url)); // this checkout's packages folder
const REACHES = 'Your Mac reaches the control plane through the service token.';
const REFUSES = 'Without the token, Cloudflare Access refuses the path, as it should.';
const NOT_TAKEN = 'Cloudflare Access did not accept the service token, or the second Access application does not cover /api/reported.';

type Call = { cmd: string; args: string[]; stdio: 'inherit' | 'pipe' };
let home: string, dir: string, claude: string, settingsFile: string, calls: Call[], runCode: number;
let server: Awaited<ReturnType<typeof standIn>>;
let sec: ReturnType<typeof fakeSecurity>;
let o: Parameters<typeof install>[0];
beforeEach(async () => {
  ({ home, dir } = tempHome());
  claude = join(home, '.claude');
  mkdirSync(claude);
  settingsFile = join(claude, 'settings.json');
  server = await standIn();
  sec = fakeSecurity(SECRET);
  calls = [];
  runCode = 0;
  o = { url: server.url, clientId: CLIENT_ID, device: DEVICE, settingsFile, dir, node: NODE, hookFile: HOOK_FILE, fetch, secret: (id) => readSecret(id, sec.path),
    run: async (cmd, args, stdio) => { calls.push({ cmd, args, stdio }); return runCode; } };
});
afterEach(() => server.close());

// Every path and content under the temp home, links as where they point, so a test can see that nothing changed.
const state = () => JSON.stringify(readdirSync(home, { recursive: true, encoding: 'utf8' }).sort().map((n) => {
  const f = join(home, n), s = lstatSync(f);
  return [n, s.isFile() ? readFileSync(f, 'utf8') : s.isSymbolicLink() ? `link to ${readlinkSync(f)}` : 'folder'];
}));
async function refusedBeforeAnything(p: Promise<unknown>, why: RegExp): Promise<void> {
  const before = state();
  await assert.rejects(p, why);
  assert.equal(state(), before);
  assert.deepEqual(calls, []); // no Keychain call
  assert.equal(server.seen.length, 0);
}

test('install keeps every hook that was there, and adds one entry per event', () => {
  const before = { model: 'x', hooks: { PostToolUse: [{ matcher: 'Edit|Write', hooks: [{ type: 'command', command: '/opt/lint.sh' }] }] } };
  const after = mergeHooks(before, CMD) as any;
  assert.equal(after.model, 'x');
  assert.deepEqual(after.hooks.PostToolUse[0], before.hooks.PostToolUse[0]);
  for (const e of HOOK_EVENTS) assert.equal(after.hooks[e].filter((g: any) => g.hooks[0].command === CMD).length, 1);
  assert.deepEqual(HOOK_EVENTS, ['SessionStart', 'UserPromptSubmit', 'PostToolUse', 'Stop', 'SubagentStart', 'SubagentStop', 'SessionEnd']);
});

test('installing twice changes nothing', () => assert.deepEqual(mergeHooks(mergeHooks({}, CMD), CMD), mergeHooks({}, CMD)));

test('SessionEnd runs without async; every other entry is async', () => {
  const after = mergeHooks({}, CMD) as any;
  assert.deepEqual(after.hooks.SessionEnd, [{ hooks: [{ type: 'command', command: CMD }] }]);
  for (const e of HOOK_EVENTS.filter((x) => x !== 'SessionEnd')) assert.deepEqual(after.hooks[e], [{ hooks: [{ type: 'command', command: CMD, async: true }] }]);
});

test('a reinstall replaces the old hook.ts entry and an earlier hook-entry.ts one in place, and keeps a hook of yours in the same group', () => {
  const old = { type: 'command', command: "'/usr/bin/node' '/old/checkout/packages/reporter/src/hook.ts'", async: true };
  const earlier = { type: 'command', command: "'/opt/node' '/moved/packages/reporter/src/hook-entry.ts'", async: true };
  const yours = { type: 'command', command: '/opt/notify.sh' };
  const lint = { matcher: 'Edit', hooks: [{ type: 'command', command: '/opt/lint.sh' }] };
  const before = { hooks: { Stop: [lint, { hooks: [old] }, { hooks: [yours, earlier] }], Notification: [{ hooks: [yours] }] } };
  const after = mergeHooks(before, CMD) as any;
  assert.deepEqual(after.hooks.Stop, [lint, { hooks: [{ type: 'command', command: CMD, async: true }] }, { hooks: [yours] }]);
  assert.deepEqual(after.hooks.Notification, before.hooks.Notification);
});

test('settings that do not parse stop the install and change nothing', async () => {
  for (const text of ['{ "model": ', '', '[]', 'null', '{ "hooks": [] }', '{ "hooks": { "Stop": {} } }']) {
    writeFileSync(settingsFile, text);
    await refusedBeforeAnything(install(o), /does not parse as settings/);
  }
});

test('settings that cannot be read stop the install, and the raw error reads as a sentence', async () => {
  mkdirSync(settingsFile); // a folder where the file should be
  await refusedBeforeAnything(install(o), /EISDIR: [^\n]*[^.]\. Nothing was changed\. Fix that, then run the installer again\.$/);
});

test('a backup of the old settings is kept beside them, and the new file is written whole or not at all', async () => {
  const old = '{\n    "model": "x",\n    "env": { "A": "b" }\n}\n';
  writeFileSync(settingsFile, old, { mode: 0o600 });
  const ino = statSync(settingsFile).ino;
  await install(o);
  const names = readdirSync(claude).sort();
  assert.equal(names.length, 2, names.join()); // the settings and one backup: no temp file left
  assert.match(names[1]!, /^settings\.json\.dulystaff-backup-\d{4}-\d\d-\d\dT\d\d-\d\d-\d\d-\d{3}Z$/);
  const backup = join(claude, names[1]!);
  assert.equal(readFileSync(backup, 'utf8'), old);
  assert.equal(statSync(backup).mode & 0o777, 0o600);
  assert.notEqual(statSync(settingsFile).ino, ino); // a new file renamed in, not the old one written over
  assert.equal(statSync(settingsFile).mode & 0o777, 0o600);
  assert.deepEqual(JSON.parse(readFileSync(settingsFile, 'utf8')), mergeHooks(JSON.parse(old), CMD));

  // A write that cannot be made leaves the settings as they were, and says what is in place and what to do.
  chmodSync(claude, 0o500);
  try {
    await assert.rejects(install(o), (e: Error) => {
      assert.match(e.message, new RegExp(`^The secret is in the Keychain\\. The reporter's config is in ${join(dir, 'reporter.json')}\\. Your settings are unchanged\\. `));
      assert.match(e.message, /^.* EACCES: .*'\. Fix that, then run the installer again\.$/); // the raw error gets its full stop
      return true;
    });
  } finally {
    chmodSync(claude, 0o700);
  }
  assert.deepEqual(readdirSync(claude).sort(), names);
  assert.deepEqual(JSON.parse(readFileSync(settingsFile, 'utf8')), mergeHooks(JSON.parse(old), CMD));
});

test("a change to the settings made while security's prompt is open is kept, and the backup holds it", async () => {
  writeFileSync(settingsFile, '{ "model": "x" }', { mode: 0o600 });
  const changed = '{ "model": "x", "permissions": { "allow": ["Bash(npm test)"] } }';
  await install({ ...o, run: async () => { writeFileSync(settingsFile, changed); return 0; } });
  assert.deepEqual(JSON.parse(readFileSync(settingsFile, 'utf8')), mergeHooks(JSON.parse(changed), CMD));
  const backup = readdirSync(claude).find((n) => n.startsWith('settings.json.dulystaff-backup-'))!;
  assert.equal(readFileSync(join(claude, backup), 'utf8'), changed);
  assert.equal(statSync(join(claude, backup)).mode & 0o777, 0o600);
});

test("settings that stop parsing while security's prompt is open stop the install there, and are left as they are", async () => {
  writeFileSync(settingsFile, '{ "model": "x" }');
  const broken = '{ "model": "x", ';
  await assert.rejects(install({ ...o, run: async () => { writeFileSync(settingsFile, broken); return 0; } }), (e: Error) => {
    assert.match(e.message, /^The secret is in the Keychain\. The reporter's config is in .*\. Your settings are unchanged\. .* does not parse as settings\./);
    assert.match(e.message, /run the installer again\.$/);
    return true;
  });
  assert.deepEqual(readdirSync(claude), ['settings.json']); // no backup, no temp file
  assert.equal(readFileSync(settingsFile, 'utf8'), broken);
  assert.equal(server.seen.length, 0);
});

test('a settings link that points at nothing is refused before anything changes, and stays a link', async () => {
  symlinkSync(join(home, 'dotfiles', 'settings.json'), settingsFile);
  await refusedBeforeAnything(install(o), /is a link to .*dotfiles\/settings\.json, which does not exist/);
  assert.ok(lstatSync(settingsFile).isSymbolicLink());
});

test('settings kept elsewhere through a link stay linked: the file the link points to gets the hooks', async () => {
  const dotfiles = mkdtempSync(join(tmpdir(), 'dotfiles-'));
  writeFileSync(join(dotfiles, 'settings.json'), '{ "model": "x" }');
  symlinkSync(join(dotfiles, 'settings.json'), settingsFile);
  await install(o);
  assert.ok(lstatSync(settingsFile).isSymbolicLink());
  assert.deepEqual(JSON.parse(readFileSync(join(dotfiles, 'settings.json'), 'utf8')), mergeHooks({ model: 'x' }, CMD));
  assert.deepEqual(readdirSync(dotfiles), ['settings.json']); // the backup sits beside the link, not in the folder it points to
  assert.equal(readdirSync(claude).filter((n) => n.startsWith('settings.json.dulystaff-backup-')).length, 1);
});

test('with no settings file yet, the installer makes one with only the hooks, and no backup', async () => {
  await install(o);
  assert.deepEqual(readdirSync(claude), ['settings.json']);
  assert.deepEqual(JSON.parse(readFileSync(settingsFile, 'utf8')), mergeHooks({}, CMD));
  assert.equal(statSync(settingsFile).mode & 0o777, 0o600);
});

test("the secret goes to security's own prompt", async () => {
  await install(o);
  const k = calls.find((c) => c.cmd === '/usr/bin/security')!;
  assert.deepEqual([k.args.slice(0, 6), k.args.at(-1), k.stdio], [['add-generic-password', '-U', '-s', KEYCHAIN_SERVICE, '-a', CLIENT_ID], '-w', 'inherit']);
  assert.deepEqual(k.args, ['add-generic-password', '-U', '-s', KEYCHAIN_SERVICE, '-a', CLIENT_ID, '-T', '/usr/bin/security', '-w']);
  assert.equal(calls.length, 1);
  assert.ok(!readAllFiles(home).includes(SECRET)); // not in the settings, the config or a backup
});

test('a Keychain that does not store the secret stops the install, with the settings and the config unchanged', async () => {
  writeFileSync(settingsFile, '{ "model": "x" }');
  const before = state();
  runCode = 128;
  await assert.rejects(install(o), /The Keychain did not store the secret/);
  assert.equal(state(), before);
  assert.equal(calls.length, 1);
  assert.equal(server.seen.length, 0);
});

test('the config goes to reporter.json, 0600, in a support folder only the owner can open', async () => {
  mkdirSync(dir, { recursive: true });
  chmodSync(dir, 0o755); // there already, from an earlier install or by hand, and open to others
  await install(o);
  assert.deepEqual(readConfig(dir), { url: server.url, clientId: CLIENT_ID, device: DEVICE });
  assert.equal(statSync(join(dir, 'reporter.json')).mode & 0o777, 0o600);
  assert.equal(statSync(dir).mode & 0o777, 0o700);
});

test('the check sends an empty batch with the token, and one without, and says what each answer means', async () => {
  server.answer({ status: 200, body: { accepted: 0, dropped: 0 } }, { status: 403 });
  const lines = await install(o);
  const empty = { v: 1, device: DEVICE, items: [] };
  assert.deepEqual(server.seen.map((s) => [s.headers, s.body]), [
    [{ 'cf-access-client-id': CLIENT_ID, 'cf-access-client-secret': SECRET }, empty],
    [{ 'cf-access-client-id': undefined, 'cf-access-client-secret': undefined }, empty],
  ]);
  assert.deepEqual(sec.calls(), [['find-generic-password', '-s', KEYCHAIN_SERVICE, '-a', CLIENT_ID, '-w']]);
  assert.ok(lines.includes(REACHES));
  assert.ok(lines.includes(REFUSES));
  assert.ok(!lines.join('\n').includes(SECRET));
});

test('a failed check says what to fix, in plain words', async () => {
  const redirect = { status: 302, headers: { location: 'https://alex.cloudflareaccess.com/cdn-cgi/access/login' } };
  const ok = { status: 200, body: { accepted: 0, dropped: 0 } };
  const theirs = { status: 403, body: { error: 'access', message: 'Cloudflare Access did not let this request through.' } }; // the control plane's own ApiError
  const tunnel = (s: number) => `Cloudflare answered ${s}: it could not reach the control plane at ${server.url} through its tunnel. Check that the tunnel and the control plane run.`;
  const missing = fakeSecurity('', 44).path; // security's answer for an item that is not there
  const waiting = mkdtempSync(join(tmpdir(), 'dialog-')); // a security that waits, as for an access dialog no one answers
  writeFileSync(join(waiting, 'security'), '#!/bin/sh\nexec sleep 5\n', { mode: 0o700 });
  const cases: { answers: Parameters<typeof server.answer>; secret?: (id: string) => Promise<string>; says: string[] }[] = [
    { answers: [{ status: 403 }, { status: 403 }], says: [NOT_TAKEN, REFUSES] },
    { answers: [redirect, redirect], says: [NOT_TAKEN, REFUSES] },
    { answers: [{ status: 404 }, { status: 401 }], says: ['The control plane has no reported section in its config yet.', REFUSES] },
    { answers: [ok, ok], says: [REACHES, 'Without the token, the path answered 200. Check that a Cloudflare Access application covers /api/reported.'] },
    { answers: ['drop', 'drop'], says: [`The control plane did not answer at ${server.url}. Check the url, and that its tunnel runs.`,
      'Without the token, the control plane did not answer.'] },
    { answers: [{ status: 502 }, redirect], says: [tunnel(502), REFUSES] },
    { answers: [{ status: 503 }, redirect], says: [tunnel(503), REFUSES] },
    { answers: [{ status: 504 }, redirect], says: [tunnel(504), REFUSES] },
    { answers: [{ status: 530 }, redirect], says: [tunnel(530), REFUSES] },
    { answers: [ok, theirs], says: [REACHES,
      'Without the token, the control plane itself refused the path, so Cloudflare Access does not cover /api/reported. Add the path to the second Access application.'] },
    { answers: [{ status: 403 }], secret: (id) => readSecret(id, missing),
      says: ["The service token's secret could not be read back from the Keychain. Run the installer again to store it.", REFUSES] },
    { answers: [{ status: 403 }], secret: (id) => readSecret(id, join(waiting, 'security'), 100),
      says: ['security did not read the secret back in time: a Keychain dialog may be waiting. In Keychain Access, allow /usr/bin/security '
        + 'to use the dulystaff-reported item, then run the installer again.', REFUSES] },
  ];
  const wrong: string[] = []; // every case that fails, not only the first
  for (const [i, c] of cases.entries()) {
    server.answer(...c.answers);
    const lines = await install({ ...o, settingsFile: join(claude, `s${i}.json`), ...(c.secret ? { secret: c.secret } : {}) });
    wrong.push(...c.says.filter((line) => !lines.includes(line)).map((line) => `case ${i}: ${line}`));
  }
  assert.deepEqual(wrong, []);
});

test('a path with a single quote is refused before anything changes', async () => {
  assert.equal(CMD, `'${NODE}' '${HOOK_FILE}'`);
  assert.throws(() => hookCommand("/opt/alex's/node", HOOK_FILE), /single quote/);
  assert.throws(() => hookCommand(NODE, "/opt/alex's/packages/reporter/src/hook-entry.ts"), /single quote/);
  writeFileSync(settingsFile, '{ "model": "x" }');
  await refusedBeforeAnything(install({ ...o, hookFile: "/opt/alex's/packages/reporter/src/hook-entry.ts" }), /single quote/);
  await refusedBeforeAnything(install({ ...o, node: "/opt/alex's/node" }), /single quote/);
});

test('the hook command, run by a shell as Claude Code runs it, starts a journal and prints nothing, from a path with a space', () => {
  const spaced = mkdtempSync(join(tmpdir(), 'with space-'));
  symlinkSync(PACKAGES, join(spaced, 'packages'));
  const cmd = hookCommand(process.execPath, join(spaced, 'packages', 'reporter', 'src', 'hook-entry.ts'));
  const input = JSON.stringify({ hook_event_name: 'SessionStart', session_id: 'abc123', cwd: home });
  const r = spawnSync('/bin/sh', ['-c', cmd], { input, encoding: 'utf8', env: { HOME: home, PATH: process.env['PATH'] } });
  assert.deepEqual([r.status, r.stdout, r.stderr], [0, '', '']);
  assert.ok(existsSync(join(dir, 'journal', 'abc123.jsonl')));
});

test('a device name the control plane would refuse stops the install before anything changes', async () => {
  for (const device of ['', 'x'.repeat(REPORTED_DEVICE_MAX + 1), 'Alex\nMac', 'Alex\u0085Mac', 'Alex\u202eMac']) {
    await refusedBeforeAnything(install({ ...o, device }), /device name/);
  }
  await install({ ...o, device: 'x'.repeat(REPORTED_DEVICE_MAX) }); // the longest it takes
  assert.equal(readConfig(dir).device, 'x'.repeat(REPORTED_DEVICE_MAX));
});

test('a url the sender would refuse stops the install before anything changes', async () => {
  for (const url of ['http://otto.example.com', 'ftp://otto.example.com', 'otto.example.com']) {
    await refusedBeforeAnything(install({ ...o, url }), /url/i);
  }
});

test('a client ID that is not as Cloudflare makes it, or holds a space, stops the install before anything changes', async () => {
  for (const clientId of ['', 'abc\nx.access', 'abc x.access', 'abcé.access', 'abc\tx', 'abc+x.access']) {
    await refusedBeforeAnything(install({ ...o, clientId }), /clientId must be letters, digits, dots, hyphens and underscores/);
  }
});

test('a Node older than .node-version stops the install before anything changes', async () => {
  const want = readFileSync(new URL('../../../.node-version', import.meta.url), 'utf8').trim();
  writeFileSync(settingsFile, '{ "model": "x" }');
  await refusedBeforeAnything(install({ ...o, nodeVersion: '26.9.0' }), new RegExp(`The reporter needs Node ${want} or later\\. This is Node 26\\.9\\.0\\.`));
  await install({ ...o, nodeVersion: want }); // the version it names is enough
});

test('the hooks run Node by a path that outlives an upgrade, when one leads to the same Node', () => {
  const cellar = '/opt/homebrew/Cellar/node/26.14.0/bin/node';
  const links: Record<string, string> = { '/opt/homebrew/bin/node': cellar, '/opt/homebrew/opt/node/bin/node': cellar, [cellar]: cellar,
    '/usr/local/bin/node': '/usr/local/Cellar/node/25.0.0/bin/node', "/opt/it's/node": cellar, '/x/nvm/v26.14.0/bin/node': '/x/nvm/v26.14.0/bin/node',
    'bin/node': cellar, // a relative PATH entry leads there from the installer's folder only, not from where a session runs
    '/tmp/open/node': cellar, '/home/eve/bin/node': cellar, '/opt/wide/node': cellar };
  const me = process.getuid!();
  // Owners and modes: a link is the owner's, 0755; a folder is root's, 0755; unless named here.
  const odd: Record<string, { uid: number; mode: number }> = {
    '/tmp/open': { uid: 0, mode: 0o41777 }, // a folder anyone may write to, as /tmp
    '/home/eve/bin/node': { uid: me + 1, mode: 0o120755 }, // a link another user owns
    '/opt/wide/node': { uid: me, mode: 0o120777 }, // a link others may change
  };
  const fs = (gone: string[] = []) => ({ real: (p: string) => (gone.includes(p) ? null : links[p] ?? null),
    lstat: (p: string) => odd[p] ?? { uid: me, mode: 0o120755 }, stat: (p: string) => odd[p] ?? { uid: 0, mode: 0o40755 } });
  const noBrewLink = fs(['/opt/homebrew/opt/node/bin/node']);
  assert.equal(stableNode(cellar, '/usr/bin:/opt/homebrew/bin', fs()), '/opt/homebrew/bin/node'); // the link the shell runs
  assert.equal(stableNode(cellar, '/usr/bin', fs()), '/opt/homebrew/opt/node/bin/node'); // Homebrew's own link, when PATH has no node
  // The shell runs the first node on PATH; a later one never runs, so one there is not taken, from a folder anyone may write to least of all.
  assert.equal(stableNode(cellar, '/usr/bin:/usr/local/bin:/opt/homebrew/bin', fs()), '/opt/homebrew/opt/node/bin/node');
  assert.equal(stableNode(cellar, '/usr/local/bin:/tmp/open', noBrewLink), cellar);
  // A first node on PATH that others could change is passed over: its folder open to all, a link another user owns, a link others may write.
  for (const d of ['/tmp/open', '/home/eve/bin', '/opt/wide']) assert.equal(stableNode(cellar, `${d}:/usr/bin`, noBrewLink), cellar, d);
  assert.equal(stableNode(cellar, '/tmp/open', fs()), '/opt/homebrew/opt/node/bin/node');
  assert.equal(stableNode(cellar, "bin:/opt/it's:/usr/bin", noBrewLink), cellar); // a relative PATH entry, or a path with a quote, is passed over
  assert.equal(stableNode('/x/nvm/v26.14.0/bin/node', '/x/nvm/v26.14.0/bin:/opt/homebrew/bin', fs()), '/x/nvm/v26.14.0/bin/node'); // no other path to it
});

test('the script runs when started through a link or a folder that is a link, as on a Node without import.meta.main', () => {
  const self = realpathSync(fileURLToPath(new URL('../src/install.ts', import.meta.url)));
  const at = mkdtempSync(join(tmpdir(), 'start-')); // under /var/folders, itself a link to /private/var/folders
  symlinkSync(self, join(at, 'install.ts'));
  assert.equal(isMain(undefined, join(at, 'install.ts'), self), true);
  const copy = join(at, 'copy.ts');
  writeFileSync(copy, '');
  assert.equal(isMain(undefined, copy, realpathSync(copy)), true); // the folder is a link: argv[1] is not the real path
  assert.equal(isMain(undefined, copy, self), false);
  assert.equal(isMain(undefined, undefined, self), false);
  assert.equal(isMain(undefined, join(at, 'missing.ts'), self), false);
  assert.equal(isMain(false, self, self), false); // import.meta.main, where there is one, decides
  assert.equal(isMain(true, copy, self), true);
});

test('the install names the Node and the checkout the hooks run, and says when to run it again', async () => {
  const lines = await install(o);
  assert.ok(lines.includes(`The hooks run ${NODE} with ${HOOK_FILE}. If you upgrade or remove this Node, or move this checkout, run the installer again.`), lines.join('\n'));
});

test('a whole write that fails leaves no temp file, and the file it was to replace as it was', () => {
  const at = mkdtempSync(join(tmpdir(), 'whole-'));
  mkdirSync(join(at, 'settings.json')); // a folder: the rename onto it fails after the temp file is written
  writeFileSync(join(at, 'settings.json', 'inside'), 'kept');
  assert.throws(() => writeWhole(join(at, 'settings.json'), '{}', 0o600));
  assert.deepEqual(readdirSync(at), ['settings.json']);
  assert.equal(readFileSync(join(at, 'settings.json', 'inside'), 'utf8'), 'kept');
  writeWhole(join(at, 'reporter.json'), '{"a":1}', 0o600);
  assert.deepEqual([readFileSync(join(at, 'reporter.json'), 'utf8'), statSync(join(at, 'reporter.json')).mode & 0o777], ['{"a":1}', 0o600]);
});

test('a backup name that is taken already is never written over: the install stops there, with the settings unchanged', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-12-11T09:00:00.000Z') }); // so the backup's name is known
  writeFileSync(settingsFile, '{ "model": "x" }');
  const taken = `${settingsFile}.dulystaff-backup-2026-12-11T09-00-00-000Z`;
  writeFileSync(taken, 'an earlier backup');
  await assert.rejects(install(o), /EEXIST: [^\n]*\. Fix that, then run the installer again\.$/);
  assert.deepEqual([readFileSync(taken, 'utf8'), readFileSync(settingsFile, 'utf8')], ['an earlier backup', '{ "model": "x" }']);
  assert.equal(readdirSync(claude).length, 2); // no temp file left
});

test('a backup is written whole under a name that was free, never over one, and leaves no temp file', () => {
  const at = mkdtempSync(join(tmpdir(), 'backup-'));
  writeNew(join(at, 'b'), Buffer.from('{"model":"x"}'), 0o640);
  assert.deepEqual([readdirSync(at), readFileSync(join(at, 'b'), 'utf8'), statSync(join(at, 'b')).mode & 0o777, statSync(join(at, 'b')).nlink],
    [['b'], '{"model":"x"}', 0o640, 1]);
  assert.throws(() => writeNew(join(at, 'b'), Buffer.from('{}'), 0o600), /EEXIST/);
  assert.deepEqual([readdirSync(at), readFileSync(join(at, 'b'), 'utf8')], [['b'], '{"model":"x"}']);
});

test('Node is compared with .node-version as numbers', () => {
  assert.equal(atLeast('26.14.0', '26.14.0\n'), true);
  assert.equal(atLeast('26.14.1', '26.14.0'), true);
  assert.equal(atLeast('27.0.0', '26.14.0'), true);
  assert.equal(atLeast('v26.14.0', 'v26.14.0'), true);
  assert.equal(atLeast('26.9.0', '26.14.0'), false); // as text, 26.9 would come after 26.14
  assert.equal(atLeast('26.13.99', '26.14.0'), false);
  assert.equal(atLeast('25.99.0', '26.14.0'), false);
});

test("the script reads its settings file from CLAUDE_CONFIG_DIR, else ~/.claude, and the device from the Mac's name", () => {
  const url = 'https://otto.example.com';
  const scutil = () => 'Alex’s MacBook Pro';
  assert.deepEqual(options(['--url', url, '--client-id', CLIENT_ID], { HOME: '/home/alex' }, scutil),
    { url, clientId: CLIENT_ID, device: 'Alex’s MacBook Pro', settingsFile: '/home/alex/.claude/settings.json' });
  assert.deepEqual(options(['--url', url, '--client-id', CLIENT_ID, '--device', DEVICE], { HOME: '/home/alex', CLAUDE_CONFIG_DIR: '/cfg' },
    () => assert.fail('scutil runs only without --device')), { url, clientId: CLIENT_ID, device: DEVICE, settingsFile: '/cfg/settings.json' });
  assert.throws(() => options(['--client-id', CLIENT_ID], { HOME: '/home/alex' }, scutil), /--url/);
  assert.throws(() => options(['--url', url], { HOME: '/home/alex' }, scutil), /--client-id/);
});

test("the Mac and the agent's machine take the same Client IDs: one pattern, from the contract", () => {
  const mac = (id: string) => { try { checkConfig({ url: 'https://agent.example.com', clientId: id, device: DEVICE }); return true; } catch { return false; } };
  const agentMachine = (id: string) => { try { parseOptions(['--reported-client-id', id]); return true; } catch { return false; } };
  for (const id of [CLIENT_ID, 'a+b', 'a"b', 'a b', '', 'x'.repeat(201)]) assert.equal(mac(id), agentMachine(id), JSON.stringify(id));
});
