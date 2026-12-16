import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { SandboxManager } from '@anthropic-ai/sandbox-runtime';
import { git, GitError } from '@dulystaff/control-plane/src/git.ts';
import { identity } from '@dulystaff/control-plane/test/helpers/git-fixtures.ts';
import { createSandbox } from '../src/sandbox.ts';
import { tempDir, testConfig } from './helpers.ts';

// Seatbelt (sandbox-exec) is macOS's: these run only there. The sandbox's `~` is this process's home, so the home is a temp folder.
const macOS = { skip: process.platform !== 'darwin' };
const home = tempDir(); process.env['HOME'] = home;
const config = testConfig(tempDir());
const sandbox = createSandbox(config);
after(() => SandboxManager.reset());

async function clone(): Promise<string> {
  const dir = tempDir();
  await git(['init', '-q', '-b', 'main'], { cwd: dir });
  writeFileSync(join(dir, 'a.txt'), 'a\n');
  await git(['add', 'a.txt'], { cwd: dir });
  await git(['commit', '-q', '-m', 'One'], { cwd: dir, env: identity });
  return dir;
}

test('git in the sandbox cannot read the Claude login or a file planted in the home', macOS, async () => {
  const dir = await clone();
  const planted = [join(home, '.git-credentials'), join(home, '.claude', '.credentials.json'), join(config.claude.configDir, '.credentials.json')];
  for (const f of planted) { mkdirSync(join(f, '..'), { recursive: true }); writeFileSync(f, 'secret\n'); }
  const wrap = await sandbox([dir]);
  assert.match(await git(['hash-object', join(dir, 'a.txt')], { cwd: dir, wrap }), /^[0-9a-f]{40}\n$/); // the clone itself is readable
  for (const f of planted) {
    await git(['hash-object', f], { cwd: dir }); // readable outside the sandbox
    await assert.rejects(git(['hash-object', f], { cwd: dir, wrap }), (e: GitError) => e instanceof GitError && /Operation not permitted/.test(e.stderr));
  }
});

test('git in the sandbox writes only inside the folders it is given', macOS, async () => {
  const dir = await clone(); const out = tempDir(); const elsewhere = tempDir();
  await git(['commit', '-q', '--allow-empty', '-m', 'Two'], { cwd: dir, env: identity, wrap: await sandbox([dir]) });
  await git(['bundle', 'create', '-q', join(out, 'a.bundle'), 'main'], { cwd: dir, wrap: await sandbox([dir, out]) });
  assert.equal(existsSync(join(out, 'a.bundle')), true);
  await assert.rejects(git(['bundle', 'create', '-q', join(elsewhere, 'a.bundle'), 'main'], { cwd: dir, wrap: await sandbox([dir, out]) }), GitError);
  await assert.rejects(git(['init', '-q', join(elsewhere, 'repo')], { cwd: dir, wrap: await sandbox([dir]) }), GitError);
  assert.equal(existsSync(join(elsewhere, 'a.bundle')), false); assert.equal(existsSync(join(elsewhere, 'repo')), false);
  // The runtime's own default write folders (sandbox-utils.js, SANDBOX_OWN_WRITE_PATHS and HOME_CONVENIENCE_WRITE_DIRS) are closed too.
  const name = `ds-${randomBytes(6).toString('hex')}`;
  for (const d of ['/tmp/claude', '/private/tmp/claude', join(home, '.npm', '_logs'), join(home, '.claude', 'debug')]) {
    mkdirSync(d, { recursive: true });
    try {
      await assert.rejects(git(['bundle', 'create', '-q', join(d, `${name}.bundle`), 'main'], { cwd: dir, wrap: await sandbox([dir]) }), GitError, d);
      await assert.rejects(git(['init', '-q', join(d, name)], { cwd: dir, wrap: await sandbox([dir]) }), GitError, d);
    } finally { rmSync(join(d, `${name}.bundle`), { force: true }); rmSync(join(d, name), { recursive: true, force: true }); }
  }
});

test('git in the sandbox reaches no network, not even this machine', macOS, async () => {
  const dir = await clone();
  let requests = 0;
  const server = createServer((_req, res) => { requests++; res.end(); });
  await new Promise<void>((ready) => server.listen(0, 'localhost', ready));
  try {
    const url = `http://localhost:${(server.address() as AddressInfo).port}/alex/larch-site.git`;
    await git(['ls-remote', '--', url], { cwd: dir }).catch(() => ''); // outside the sandbox the server is asked
    const seen = requests; assert.ok(seen > 0);
    await assert.rejects(git(['ls-remote', '--', url], { cwd: dir, wrap: await sandbox([dir]) }), GitError);
    assert.equal(requests, seen);
  } finally { server.close(); }
});

// The runtime's own write denies (.git/hooks, .vscode, .gitmodules and others) are anchored at this process's working folder, so a clone
// inside it could not check out such a file. The runner's working folder must hold no clone.
test('a folder the sandbox may write cannot be inside the runner\'s working folder', async () => {
  await assert.rejects(sandbox([join(process.cwd(), 'clone')]), /working folder/);
  await assert.rejects(sandbox([process.cwd()]), /working folder/);
});
