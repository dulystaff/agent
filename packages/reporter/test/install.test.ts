// The installer on the Mac, with a temp home, a fake `run` for security, a stand-in `security` for the read back, and a stand-in server.
// Nothing here touches the real settings, the real Keychain or the real support folder.
import { afterEach, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { REPORTED_DEVICE_MAX } from '@dulystaff/contract';
import { KEYCHAIN_SERVICE } from '../src/constants.ts';
import { atLeast, HOOK_EVENTS, hookCommand, install, mergeHooks, options } from '../src/install.ts';
import { readConfig } from '../src/spool.ts';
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
  o = { url: server.url, clientId: CLIENT_ID, device: DEVICE, settingsFile, dir, node: NODE, hookFile: HOOK_FILE, fetch, security: sec.path,
    run: async (cmd, args, stdio) => { calls.push({ cmd, args, stdio }); return runCode; } };
});
afterEach(() => server.close());

// Every path and content under the temp home, so a test can see that nothing changed.
const state = () => JSON.stringify(readdirSync(home, { recursive: true, encoding: 'utf8' }).sort()
  .map((n) => [n, statSync(join(home, n)).isFile() ? readFileSync(join(home, n), 'utf8') : 'folder']));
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

  // A write that cannot be made leaves the settings as they were.
  chmodSync(claude, 0o500);
  try {
    await assert.rejects(install(o));
  } finally {
    chmodSync(claude, 0o700);
  }
  assert.deepEqual(readdirSync(claude).sort(), names);
  assert.deepEqual(JSON.parse(readFileSync(settingsFile, 'utf8')), mergeHooks(JSON.parse(old), CMD));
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
  const cases: { answers: Parameters<typeof server.answer>; secret?: boolean; says: string[] }[] = [
    { answers: [{ status: 403 }, { status: 403 }], says: [NOT_TAKEN, REFUSES] },
    { answers: [redirect, redirect], says: [NOT_TAKEN, REFUSES] },
    { answers: [{ status: 404 }, { status: 401 }], says: ['The control plane has no reported section in its config yet.', REFUSES] },
    { answers: [{ status: 200, body: { accepted: 0, dropped: 0 } }, { status: 200, body: { accepted: 0, dropped: 0 } }],
      says: [REACHES, 'Without the token, the path answered 200. Check that a Cloudflare Access application covers /api/reported.'] },
    { answers: ['drop', 'drop'], says: [`The control plane did not answer at ${server.url}. Check the url, and that its tunnel runs.`,
      'Without the token, the control plane did not answer.'] },
    { answers: [{ status: 403 }], secret: false,
      says: ["The service token's secret could not be read back from the Keychain. Run the installer again to store it.", REFUSES] },
  ];
  for (const [i, c] of cases.entries()) {
    server.answer(...c.answers);
    const lines = await install({ ...o, settingsFile: join(claude, `s${i}.json`), security: c.secret === false ? fakeSecurity('', 44).path : sec.path });
    for (const line of c.says) assert.ok(lines.includes(line), `case ${i}: ${line}\n${lines.join('\n')}`);
  }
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
  for (const device of ['', 'x'.repeat(REPORTED_DEVICE_MAX + 1), 'Alex\nMac', 'Alex\u0085Mac']) {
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
