import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { userInfo } from 'node:os';
import { mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { CLONE_ENV } from '../src/hook.ts';
import { COMMAND_KEYS, assertFixedFlags, cleanEnv, loginProblem, readLogin, repoSettingsRefusal, startArgs, type SessionSpec } from '../src/start.ts';
import { tempDir, testConfig } from './helpers.ts';

const cfg = testConfig('/tmp/ds-config');
const SID = '0b8a5a0e-6f0e-4c0e-9d6a-5f2b7a1c9e11';
const spec: SessionSpec = { model: 'claude-opus-5-5', effort: 'high', tools: ['Read', 'Grep', 'Glob'], maxTurns: 200, schema: { type: 'object' }, sessionId: SID, resume: false };
const canary = (): string => `canary-${randomBytes(8).toString('hex')}`;

const made: string[] = [];
after(() => { for (const d of made) rmSync(d, { recursive: true, force: true }); });
const freshDir = (): string => { const d = tempDir(); made.push(d); return d; };
const dirWith = (file: string, content: unknown): string => {
  const d = freshDir();
  mkdirSync(dirname(join(d, file)), { recursive: true });
  writeFileSync(join(d, file), typeof content === 'string' ? content : JSON.stringify(content));
  return d;
};

test('sessions get no token variables, whatever the runner\'s own environment holds', () => {
  const key = canary(), gh = canary();
  const home = `/tmp/${canary()}`;
  const before = { a: process.env.ANTHROPIC_API_KEY, g: process.env.GH_TOKEN, h: process.env.HOME };
  process.env.ANTHROPIC_API_KEY = key; process.env.GH_TOKEN = gh; process.env.HOME = home;
  try {
    const env = cleanEnv(cfg, '/w');
    assert.deepEqual(Object.keys(env).sort(), ['CLAUDE_CODE_SUBPROCESS_ENV_SCRUB', 'CLAUDE_CONFIG_DIR', CLONE_ENV, 'GIT_CONFIG_COUNT', 'GIT_CONFIG_KEY_0',
      'GIT_CONFIG_KEY_1', 'GIT_CONFIG_VALUE_0', 'GIT_CONFIG_VALUE_1', 'HOME', 'PATH', 'SHELL', 'USER', 'npm_config_cache']);
    assert.ok(!Object.values(env).some((v) => v.includes(key) || v.includes(gh) || v.includes(home))); // HOME is the user's, from the user database
  } finally {
    if (before.a === undefined) delete process.env.ANTHROPIC_API_KEY; else process.env.ANTHROPIC_API_KEY = before.a;
    if (before.g === undefined) delete process.env.GH_TOKEN; else process.env.GH_TOKEN = before.g;
    if (before.h === undefined) delete process.env.HOME; else process.env.HOME = before.h;
  }
});

test('PATH holds the claude folder, then the installer\'s Node folder, then the system folders only', () => {
  assert.equal(cleanEnv(cfg, '/w').PATH, `${dirname(cfg.claude.bin)}:${cfg.nodeBin}:/usr/bin:/bin:/usr/sbin:/sbin`);
});

test('the other variables: the clone, the config folder, the scrub, git\'s flush, the npm cache inside the clone\'s .git, the runner\'s own home and user, and a shell that is not its account\'s', () => {
  assert.deepEqual(cleanEnv(cfg, '/w/task-1/repo'), {
    [CLONE_ENV]: '/w/task-1/repo', HOME: userInfo().homedir, USER: userInfo().username, SHELL: '/bin/zsh', PATH: cleanEnv(cfg, '/w').PATH, CLAUDE_CONFIG_DIR: cfg.claude.configDir, CLAUDE_CODE_SUBPROCESS_ENV_SCRUB: '1',
    GIT_CONFIG_COUNT: '2', GIT_CONFIG_KEY_0: 'core.fsync', GIT_CONFIG_VALUE_0: 'all', GIT_CONFIG_KEY_1: 'core.fsyncMethod', GIT_CONFIG_VALUE_1: 'fsync',
    npm_config_cache: '/w/task-1/repo/.git/npm-cache',
  });
});

test('the start command is exactly the fixed list, and never holds the prompt', () => {
  assert.deepEqual(startArgs(spec), ['-p', '--output-format', 'json', '--setting-sources', 'user', '--tools', 'Read,Grep,Glob', '--model', 'claude-opus-5-5',
    '--effort', 'high', '--max-turns', '200', '--json-schema', JSON.stringify(spec.schema), '--session-id', SID]);
  assert.deepEqual(startArgs({ ...spec, effort: null, resume: true }).slice(-2), ['--resume', SID]);
  assert.ok(!startArgs({ ...spec, effort: null }).includes('--effort'));
});

test('the fixed list passes its own check, with or without an effort, fresh or resumed', () => {
  for (const s of [spec, { ...spec, effort: null }, { ...spec, resume: true }, { ...spec, tools: [] }]) assert.doesNotThrow(() => assertFixedFlags(startArgs(s)));
});

for (const bad of [['--settings', '{}'], ['--add-dir', '/'], ['--dangerously-skip-permissions'], ['--permission-mode', 'bypassPermissions'], ['--mcp-config', 'x'],
  ['--plugin-dir', 'x'], ['--bare'], ['--bg'], ['--exec', 'x'], ['--setting-sources', 'user,project'], ['--settings={}'], ['do the thing']])
  test(`a start command with ${bad[0]} is refused`, () => { assert.throws(() => assertFixedFlags([...startArgs(spec), ...bad]), /not in the fixed list/); });

test('a fixed flag with another value, a repeat, or a missing one is refused', () => {
  const argv = startArgs(spec);
  const swap = (flag: string, value: string): string[] => argv.map((a, i) => (argv[i - 1] === flag ? value : a));
  assert.throws(() => assertFixedFlags(swap('--output-format', 'text')), /not in the fixed list/);
  assert.throws(() => assertFixedFlags(swap('--setting-sources', 'user,project')), /not in the fixed list/);
  assert.throws(() => assertFixedFlags([...argv, '--model', 'x']), /not in the fixed list/); // a flag twice
  assert.throws(() => assertFixedFlags([...argv, '--resume', SID]), /not in the fixed list/); // --session-id and --resume together
  assert.throws(() => assertFixedFlags(argv.filter((a, i) => a !== '--setting-sources' && argv[i - 1] !== '--setting-sources')), /missing --setting-sources/);
  assert.throws(() => assertFixedFlags(argv.slice(1)), /missing -p/);
});

test('a value that reads as a flag is refused, so a model or tool name cannot smuggle one in', () => {
  assert.throws(() => startArgs({ ...spec, model: '--settings' }), /not in the fixed list/);
  assert.throws(() => startArgs({ ...spec, effort: '--bg' }), /not in the fixed list/);
});

test('the list of command-running settings is the design\'s twelve', () => {
  assert.deepEqual([...COMMAND_KEYS], ['apiKeyHelper', 'awsAuthRefresh', 'awsCredentialExport', 'gcpAuthRefresh', 'otelHeadersHelper', 'customHeadersHelper', 'policyHelper',
    'statusLine', 'fileSuggestion', 'hooks', 'processWrapper', 'sshHostCommands']);
});

for (const file of ['.claude/settings.json', '.claude/settings.local.json']) for (const key of COMMAND_KEYS)
  test(`${file} naming ${key} is refused, naming both`, () => { assert.deepEqual(repoSettingsRefusal(dirWith(file, { [key]: 'x' })), { file, setting: key }); });

test('a repo with no settings, or settings that run nothing, is let through', () => {
  assert.equal(repoSettingsRefusal(freshDir()), null);
  const d = dirWith('.claude/settings.json', { permissions: { allow: ['Read'] }, env: { A: '1' } });
  writeFileSync(join(d, '.claude', 'settings.local.json'), '{}');
  assert.equal(repoSettingsRefusal(d), null);
});

test('the first file that fails is the one named, and a clean first file does not hide a bad second', () => {
  const d = dirWith('.claude/settings.json', { hooks: {} });
  writeFileSync(join(d, '.claude', 'settings.local.json'), JSON.stringify({ statusLine: {} }));
  assert.deepEqual(repoSettingsRefusal(d), { file: '.claude/settings.json', setting: 'hooks' });
  const e = dirWith('.claude/settings.json', {});
  writeFileSync(join(e, '.claude', 'settings.local.json'), JSON.stringify({ statusLine: {} }));
  assert.deepEqual(repoSettingsRefusal(e), { file: '.claude/settings.local.json', setting: 'statusLine' });
});

test('a settings file that is not a JSON object, or a link, is refused too', () => {
  for (const text of ['[]', 'x', 'null', '"hooks"', '']) assert.deepEqual(repoSettingsRefusal(dirWith('.claude/settings.json', text)), { file: '.claude/settings.json', setting: null }, text);
  const linked = dirWith('.claude/real.json', {});
  symlinkSync(join(linked, '.claude', 'real.json'), join(linked, '.claude', 'settings.local.json'));
  assert.deepEqual(repoSettingsRefusal(linked), { file: '.claude/settings.local.json', setting: null });
  const folder = freshDir();
  mkdirSync(join(folder, '.claude', 'settings.json'), { recursive: true });
  assert.deepEqual(repoSettingsRefusal(folder), { file: '.claude/settings.json', setting: null });
});

test('a .claude that is a link is refused, so nothing outside the clone is read', () => {
  const outside = dirWith('settings.json', {});
  const d = freshDir();
  symlinkSync(outside, join(d, '.claude'));
  assert.deepEqual(repoSettingsRefusal(d), { file: '.claude', setting: null });
});

test('a settings file over the size limit is refused unread', () => {
  assert.deepEqual(repoSettingsRefusal(dirWith('.claude/settings.json', JSON.stringify({ a: 'x'.repeat(1_048_577) }))), { file: '.claude/settings.json', setting: null });
});

test('a pipe in place of a settings file is refused at once, not waited on', () => {
  const d = dirWith('.claude/settings.json', {});
  execFileSync('mkfifo', [join(d, '.claude', 'settings.local.json')]); // no writer ever opens it: a blocking read would wait for ever
  assert.deepEqual(repoSettingsRefusal(d), { file: '.claude/settings.local.json', setting: null });
});

const fakeRun = (code: number, out: string) => {
  const calls: { args: string[]; env: Record<string, string> }[] = [];
  return { calls, run: async (args: string[], env: Record<string, string>) => { calls.push({ args, env }); return { code, out }; } };
};
const env = { PATH: '/usr/bin' };

test('signed out starts nothing; a login method other than claude.ai starts nothing', async () => {
  assert.equal(loginProblem(await readLogin(fakeRun(1, '{"loggedIn":false,"authMethod":"none"}').run, env)), 'signed_out');
  assert.equal(loginProblem(await readLogin(fakeRun(0, '{"loggedIn":true,"authMethod":"api_key"}').run, env)), 'wrong_login');
  assert.equal(loginProblem(await readLogin(fakeRun(0, '{"loggedIn":true,"authMethod":"claude.ai"}').run, env)), null);
});

test('the login check runs `claude auth status` with the environment it is given, and returns the method and expiry', async () => {
  const f = fakeRun(0, '{"loggedIn":true,"authMethod":"claude.ai","loginExpiresAt":"2027-01-01T00:00:00Z"}');
  assert.deepEqual(await readLogin(f.run, env), { signedIn: true, method: 'claude.ai', until: '2027-01-01T00:00:00Z' });
  assert.deepEqual(f.calls, [{ args: ['auth', 'status'], env }]);
  assert.deepEqual(await readLogin(fakeRun(0, '{"loggedIn":true,"authMethod":"claude.ai"}').run, env), { signedIn: true, method: 'claude.ai', until: null });
});

test('output that is not JSON is unknown, not signed out', async () => {
  for (const [code, out] of [[0, ''], [0, 'not json'], [2, 'crash'], [1, '{"loggedIn":']] as const) {
    const l = await readLogin(fakeRun(code, out).run, env);
    assert.deepEqual(l, { signedIn: null, method: 'none', until: null }, `${code} ${out}`);
    assert.equal(loginProblem(l), 'unknown', `${code} ${out}`);
  }
});

test('JSON that is not a login answer, or an exit code other than 0, counts as signed out', async () => {
  for (const [code, out] of [[0, '[]'], [0, 'null'], [0, '{"loggedIn":"yes"}'], [1, '{"loggedIn":true,"authMethod":"claude.ai"}']] as const) {
    const l = await readLogin(fakeRun(code, out).run, env);
    assert.equal(l.signedIn, false, `${code} ${out}`);
    assert.equal(loginProblem(l), 'signed_out', `${code} ${out}`);
  }
});

test('the account\'s email never reaches the login it returns, nor an error', async () => {
  const email = `${canary()}@example.com`;
  const body = JSON.stringify({ loggedIn: true, authMethod: 'claude.ai', email, orgName: 'x', configDirectory: '/elsewhere', loginExpiresAt: '2027-01-01T00:00:00Z' });
  const l = await readLogin(fakeRun(0, body).run, env);
  assert.deepEqual(Object.keys(l).sort(), ['method', 'signedIn', 'until']);
  assert.ok(!JSON.stringify(l).includes(email) && !JSON.stringify(l).includes('/elsewhere'));
  const bad = await readLogin(fakeRun(0, `signed in as ${email}`).run, env); // a non-JSON answer that holds it; a parse error must not carry it out
  assert.ok(!JSON.stringify(bad).includes(email));
});
