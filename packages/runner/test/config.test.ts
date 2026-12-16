import { test } from 'node:test';
import assert from 'node:assert/strict';
import { rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { CLAUDE_CONFIG_DIR, CONTROL_PLANE_STATE_DIR, HOOK_LOG_DIR, POLICY_SOCKET, RUNNER_CONFIG_FILE, RUNNER_DIR, RUNNER_LOG_ROOT, RUNNER_RUN_DIR, RUNNER_STATE_DIR, RUNNER_WORK_DIR,
  SANDBOX_ALLOWED_DOMAINS, SANDBOX_DENY_READ } from '@dulystaff/contract/runner';
import { LOG_DIR } from '@dulystaff/control-plane/src/constants.ts';
import { HOOK_CONFIG_TEXT, managedSettings, runnerConfigText } from '@dulystaff/control-plane/src/install-runner.ts';
import { STATE_DIR } from '@dulystaff/control-plane/src/install.ts';
import { loadConfig } from '../src/config.ts';
import { KNOWN_TOOLS, readHookConfig } from '../src/hook.ts';
import { tempDir, testConfig, writeConfig } from './helpers.ts';

function inTemp<T>(fn: (root: string) => T): T {
  const root = tempDir();
  try { return fn(root); } finally { rmSync(root, { recursive: true, force: true }); }
}

test('a valid config loads, every field as written', () => inTemp((root) => {
  assert.deepEqual(loadConfig(writeConfig(root)), testConfig(root));
}));

test('a config without the socket stops the start with its reason', () => inTemp((root) => {
  assert.throws(() => loadConfig(writeConfig(root, (c) => { delete c['socket']; })), /socket is required/);
}));

test('a config with an auth mode other than plan stops the start with its reason', () => inTemp((root) => {
  const withAuth = (auth: unknown) => writeConfig(root, (c) => { (c['claude'] as Record<string, unknown>)['auth'] = auth; });
  assert.throws(() => loadConfig(withAuth({ mode: 'api_key' })), /API-key mode is planned, not built/);
  assert.throws(() => loadConfig(withAuth({ mode: 'banana' })), /claude\.auth\.mode must be "plan"/);
  assert.throws(() => loadConfig(withAuth(null)), /claude\.auth is required/);
}));

test('a path that is not absolute is refused, and every problem is named in one error', () => inTemp((root) => {
  const file = writeConfig(root, (c) => { c['workDir'] = 'work'; c['nodeBin'] = ''; });
  assert.throws(() => loadConfig(file), (e: Error) => /workDir must be an absolute path/.test(e.message) && /nodeBin must be an absolute path/.test(e.message));
}));

test('a file that cannot be read, or is not a JSON object, is refused', () => inTemp((root) => {
  assert.throws(() => loadConfig(join(root, 'missing.json')), /cannot read it/);
  const file = join(root, 'bad.json');
  writeFileSync(file, '[1]');
  assert.throws(() => loadConfig(file), /must be a JSON object/);
  writeFileSync(file, '{');
  assert.throws(() => loadConfig(file), /cannot read it/);
}));

test('the sandbox deny list closes every place the runner and the control plane keep their state, and the home files that hold credentials', () => {
  for (const p of [CLAUDE_CONFIG_DIR, CONTROL_PLANE_STATE_DIR, RUNNER_LOG_ROOT, RUNNER_STATE_DIR, RUNNER_RUN_DIR, RUNNER_CONFIG_FILE, '~/.claude', '~/Library/Keychains', '~/.env',
    '~/.config/gh', '~/.git-credentials']) assert.ok(SANDBOX_DENY_READ.includes(p), p);
  assert.ok(SANDBOX_DENY_READ.every((p) => p.startsWith('/') || p.startsWith('~/')));
  assert.ok(SANDBOX_ALLOWED_DOMAINS.length > 0 && SANDBOX_ALLOWED_DOMAINS.every((d) => /^[a-z0-9.-]+$/.test(d) && !d.startsWith('*')));
});

test('the sandbox allows exactly the three hosts of the S1 baseline', () => {
  assert.deepEqual(SANDBOX_ALLOWED_DOMAINS, ['registry.npmjs.org', 'pypi.org', 'files.pythonhosted.org']);
});

test('the runner state and run folders are inside the runner folder', () => {
  assert.equal(RUNNER_STATE_DIR, `${RUNNER_DIR}/state`);
  assert.equal(RUNNER_RUN_DIR, `${RUNNER_DIR}/run`);
});

test('the control plane paths the contract names are the control plane\'s own', () => {
  assert.equal(CONTROL_PLANE_STATE_DIR, STATE_DIR);
  assert.equal(RUNNER_LOG_ROOT, LOG_DIR);
});

test("the config the installer writes loads as the runner reads it, and the hook's config names the same policy socket and work folder", () => inTemp((root) => {
  const file = join(root, 'config.json');
  writeFileSync(file, runnerConfigText('/opt/homebrew/bin/node', '/opt/homebrew/bin/claude'));
  const c = loadConfig(file);
  assert.equal(c.nodeBin, '/opt/homebrew/bin'); assert.equal(c.claude.bin, '/opt/homebrew/bin/claude'); assert.equal(c.claude.configDir, CLAUDE_CONFIG_DIR);
  const hook = join(root, 'hook.json');
  writeFileSync(hook, HOOK_CONFIG_TEXT, { mode: 0o644 });
  assert.deepEqual(readHookConfig(hook, process.getuid!()), { policySocket: c.policySocket, workDir: c.workDir, logDir: HOOK_LOG_DIR });
  assert.deepEqual([c.policySocket, c.workDir], [POLICY_SOCKET, RUNNER_WORK_DIR]);
}));

test('the managed settings allow exactly the tools the policy hook knows', () => {
  assert.deepEqual((managedSettings('/opt/homebrew/bin/node') as { permissions: { allow: string[] } }).permissions.allow, KNOWN_TOOLS);
});
