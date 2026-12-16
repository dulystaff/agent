import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { GIT_STDERR_KEEP, SSH_ALIVE_INTERVAL_S, SSH_CONNECT_TIMEOUT_S } from '../src/constants.ts';
import { git, GitError, gitWithStderr } from '../src/git.ts';
import { sshHost, sshSchemeUrl } from './helpers/example.ts';
import { bareRemote, identity, workClone } from './helpers/git-fixtures.ts';
import { tempDir } from './helpers/tmp.ts';

test('a hook in the repo never runs', async () => {
  const work = await workClone((await bareRemote()).url);
  writeFileSync(join(work, '.git/hooks/pre-commit'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  await git(['commit', '--allow-empty', '-m', 'x'], { cwd: work, env: identity });
});

test('a repo setting that names a command to run is ignored', async () => {
  const work = await workClone((await bareRemote()).url);
  const marker = join(work, 'ran');
  const script = join(tempDir('script'), 'fsmonitor.sh');
  writeFileSync(script, `#!/bin/sh\ntouch '${marker}'\n`, { mode: 0o755 });
  await git(['config', 'core.fsmonitor', script], { cwd: work });
  await git(['status'], { cwd: work });
  assert.equal(existsSync(marker), false);
});

test('git flushes commits and refs to disk, with fsync, on every command', async () => {
  const work = await workClone((await bareRemote()).url);
  assert.equal((await git(['config', '--get', 'core.fsync'], { cwd: work })).trim(), 'committed');
  assert.equal((await git(['config', '--get', 'core.fsyncMethod'], { cwd: work })).trim(), 'fsync');
});

test('git never starts its own maintenance: no automatic gc, no background maintenance', async () => {
  const work = await workClone((await bareRemote()).url);
  assert.equal((await git(['config', '--get', 'gc.auto'], { cwd: work })).trim(), '0');
  assert.equal((await git(['config', '--get', 'maintenance.auto'], { cwd: work })).trim(), 'false');
});

test('stdout comes back as it is, and input goes to stdin', async () => {
  const dir = tempDir('plain');
  assert.equal(await git(['hash-object', '--stdin'], { cwd: dir, input: 'hello\n' }), 'ce013625030ba8dba906f756967f9e9ca394464a\n');
});

test('gitWithStderr also returns what git reports on stderr when it succeeds', async () => {
  const work = await workClone((await bareRemote()).url);
  assert.deepEqual(await gitWithStderr(['checkout', '-b', 'side'], { cwd: work }), { stdout: '', stderr: "Switched to a new branch 'side'\n" });
});

test('a failing command throws GitError with its exit code', async () => {
  const work = await workClone((await bareRemote()).url);
  await assert.rejects(git(['show', 'nope'], { cwd: work }), (e: GitError) => e instanceof GitError && e instanceof Error && e.code === 128 && /nope/.test(e.stderr));
});

test('GitError carries the command name in its message but a redacted stderr', async () => {
  const work = await workClone((await bareRemote()).url);
  const token = 'ghp_' + 'A1b2'.repeat(9);
  await assert.rejects(git(['show', token], { cwd: work }), (e: GitError) => {
    assert.equal(e.code, 128);
    assert.ok(e.stderr.includes('[redacted]'));
    assert.ok(!e.stderr.includes(token) && !e.message.includes(token));
    assert.match(e.message, /git show/);
    return true;
  });
});

test('GitError keeps the end of 64 MiB of stderr, from a line start, and makes its message in well under a second with no secret', () => {
  const token = 'ghp_' + 'A1b2'.repeat(9);
  const cutLine = 'export DB_PASSWORD=hunter2hunter2hunter2\n'; // the cut lands in its value, past its name
  const last = `fatal: could not read ${token}\n`;
  const filler = 'remote: Counting objects:  50% (5/10)\n';
  const fill = (n: number) => filler.repeat(Math.ceil(n / filler.length)).slice(-n);
  const kept = fill(GIT_STDERR_KEEP - 10 - last.length) + last; // with the last 10 bytes of cutLine, the end that is kept
  const stderr = fill(64 * 1024 * 1024 - cutLine.length - kept.length) + cutLine + kept;
  const start = performance.now();
  const e = new GitError('push', 1, stderr);
  const ms = performance.now() - start;
  assert.ok(ms < 250, `${ms.toFixed(0)} ms`);
  assert.ok(!e.message.includes(token) && !e.message.includes('hunter2'), 'no secret, and no piece of one cut from its name');
  assert.match(e.message, /fatal: could not read \[redacted\]$/);
  assert.match(e.message, /\d+ bytes of git's stderr before this are left out/);
  assert.ok(e.stderr.length < GIT_STDERR_KEEP + 100, `${e.stderr.length} characters kept`);
});

test('a command that cannot start throws GitError with code -1', async () => {
  await assert.rejects(git(['status'], { cwd: tempDir('plain'), env: { PATH: '/nonexistent' } }), (e: GitError) => e instanceof GitError && e.code === -1);
});

test('a global git config is not read', async () => {
  const home = tempDir('home');
  writeFileSync(join(home, '.gitconfig'), '[user]\n\tname = Leaked\n');
  await assert.rejects(git(['config', 'user.name'], { cwd: await workClone((await bareRemote()).url), env: { HOME: home } }), (e: GitError) => e.code === 1);
});

test('the caller\'s environment does not reach git, and the env option does', async () => {
  const work = await workClone((await bareRemote()).url);
  await git(['config', 'alias.showenv', '!env'], { cwd: work });
  process.env['CANARY_FROM_PARENT'] = 'leak';
  try {
    const out = await git(['showenv'], { cwd: work, env: { CANARY_FROM_CALLER: 'given' } });
    assert.ok(!out.includes('CANARY_FROM_PARENT'));
    assert.match(out, /^CANARY_FROM_CALLER=given$/m);
    assert.match(out, /^GIT_TERMINAL_PROMPT=0$/m);
  } finally { delete process.env['CANARY_FROM_PARENT']; }
});

test('wrap runs git under another program, such as a sandbox, with the same settings and environment', async () => {
  const dir = tempDir('plain');
  const r = await gitWithStderr(['config', '--get', 'core.hooksPath'], { cwd: dir, env: { CANARY_FROM_CALLER: 'given' },
    wrap: ['/bin/sh', '-c', 'echo "wrapped $CANARY_FROM_CALLER $GIT_CONFIG_NOSYSTEM" >&2; exec "$0" "$@"'] }); // git is $0
  assert.deepEqual(r, { stdout: '/dev/null\n', stderr: 'wrapped given 1\n' });
});

test('a subcommand comes first, so no caller can override the settings above', async () => {
  const dir = tempDir('plain');
  await assert.rejects(git(['-c', 'core.hooksPath=.git/hooks', 'status'], { cwd: dir }), /subcommand/);
  await assert.rejects(git([], { cwd: dir }), /subcommand/);
});

test('the SSH key and the known hosts file go through GIT_SSH_COMMAND, never the URL', async () => {
  const bin = tempDir('bin');
  const argsFile = join(bin, 'args');
  writeFileSync(join(bin, 'ssh'), `#!/bin/sh\nprintf '%s\\n' "$@" > '${argsFile}'\nexit 255\n`, { mode: 0o755 });
  const secrets = tempDir('keys');
  const sshKey = join(secrets, 'deploy_key');
  const knownHosts = join(secrets, 'known_hosts');
  const url = sshSchemeUrl('alex/site.git');
  await assert.rejects(git(['ls-remote', url], { cwd: bin, sshKey, knownHosts, env: { PATH: `${bin}:${process.env['PATH']}` } }), GitError);
  const args = readFileSync(argsFile, 'utf8').split('\n'); // git adds its own options after ours, then the host
  assert.deepEqual(args.slice(0, 16), ['-i', sshKey, '-o', 'IdentitiesOnly=yes', '-o', 'StrictHostKeyChecking=yes', '-o', `UserKnownHostsFile=${knownHosts}`,
    '-o', `ConnectTimeout=${SSH_CONNECT_TIMEOUT_S}`, '-o', `ServerAliveInterval=${SSH_ALIVE_INTERVAL_S}`, // a dead server cannot hold a call for ever
    '-F', '/dev/null', '-o', 'ControlMaster=no']); // no user or system ssh config, and no shared master connection
  assert.ok(args.includes(sshHost));
  assert.equal(args.filter((a) => a.includes(sshKey)).length, 1); // only after -i: not in the host or the repo path ssh is given
});

// The timeout is 3 seconds, not 1: under a full test run, git took over a second to start the ssh at times, so the call was killed before
// the pid file was written, and the check below had nothing to look at (evals/FAILURES.md). The server sleeps 20 seconds, so the bound
// below still shows the call did not wait for it.
test('a call that runs past its timeout is killed, with what it started, and fails', async () => {
  const bin = tempDir('bin');
  const pidFile = join(bin, 'pid');
  writeFileSync(join(bin, 'ssh'), `#!/bin/sh\necho $$ > '${pidFile}'\nexec sleep 20\n`, { mode: 0o755 }); // a server that never answers
  const secrets = tempDir('keys');
  const started = performance.now();
  const err = await git(['ls-remote', sshSchemeUrl('alex/site.git')], { cwd: bin, sshKey: join(secrets, 'k'), knownHosts: join(secrets, 'kh'),
    env: { PATH: `${bin}:${process.env['PATH']}` }, timeoutMs: 3_000 }).catch((e: unknown) => e);
  assert.ok(err instanceof GitError, String(err));
  assert.equal(err.code, -1);
  assert.match(err.message, /no answer in 3000 ms/);
  assert.ok(performance.now() - started < 10_000, 'it did not wait for the server');
  const pid = Number(readFileSync(pidFile, 'utf8'));
  let alive = true;
  for (let i = 0; i < 50 && alive; i++) { // the kill is sent at once; the process table may take a moment to drop it
    try { process.kill(pid, 0); await new Promise((r) => setTimeout(r, 20)); } catch { alive = false; }
  }
  assert.equal(alive, false, 'the ssh that git started is gone too');
});

test('a call within its timeout is not touched', async () => {
  assert.equal(await git(['hash-object', '--stdin'], { cwd: tempDir('plain'), input: 'hello\n', timeoutMs: 10_000 }), 'ce013625030ba8dba906f756967f9e9ca394464a\n');
});

test('an SSH key without a known hosts file is refused, because host checking needs one', async () => {
  await assert.rejects(git(['ls-remote', sshSchemeUrl('alex/site.git')], { cwd: tempDir('plain'), sshKey: '/k' }), /knownHosts/);
});

test('a key path with a space, a quote or a shell character is refused, because it goes into a shell command line', async () => {
  for (const bad of ['/keys/deploy key', "/keys/it's", '/keys/a;touch x', '/keys/$(id)', '/keys/a"b'])
    await assert.rejects(git(['ls-remote', sshSchemeUrl('alex/site.git')], { cwd: tempDir('plain'), sshKey: bad, knownHosts: '/keys/known_hosts' }), /spaces, quotes/, bad);
});

test('a push works, and a force push never runs', async () => {
  const remote = await bareRemote();
  const work = await workClone(remote.url);
  writeFileSync(join(work, 'a.txt'), 'a\n');
  await git(['add', 'a.txt'], { cwd: work });
  await git(['commit', '-m', 'Add a'], { cwd: work, env: identity });
  await git(['push', 'origin', 'HEAD:refs/heads/agent/a'], { cwd: work });
  const head = (await git(['rev-parse', 'HEAD'], { cwd: work })).trim();
  assert.equal((await git(['rev-parse', 'agent/a'], { cwd: remote.dir })).trim(), head);

  await git(['reset', '--hard', 'HEAD~1'], { cwd: work });
  for (const args of [
    ['push', '--force', 'origin', 'HEAD:refs/heads/agent/a'], ['push', '-f', 'origin', 'HEAD:refs/heads/agent/a'],
    ['push', '-uf', 'origin', 'HEAD:refs/heads/agent/a'], ['push', '--force-with-lease', 'origin', 'HEAD:refs/heads/agent/a'],
    ['push', '--force-with-lease=agent/a', 'origin', 'HEAD:refs/heads/agent/a'], ['push', '--force-if-includes', 'origin', 'HEAD:refs/heads/agent/a'],
    ['push', 'origin', '+HEAD:refs/heads/agent/a'],
  ]) await assert.rejects(git(args, { cwd: work }), /force/, args.join(' '));
  assert.equal((await git(['rev-parse', 'agent/a'], { cwd: remote.dir })).trim(), head);
});

test('a fetch may still use a forcing refspec', async () => {
  const remote = await bareRemote();
  const work = await workClone(remote.url);
  await git(['fetch', 'origin', '+refs/heads/main:refs/remotes/origin/main'], { cwd: work });
});

// The test setup (helpers/no-network.ts, loaded first by the test script) refuses both, so no test reaches a real host. The address is
// in a range kept for documentation: without the setup, nothing answers there and the calls fail another way, after their time limit.
const DOC_HOST = ['192', '0', '2', '1'].join('.');
test('the test setup refuses a git call or a fetch to a host other than this machine, before anything is sent', async () => {
  await assert.rejects(git(['ls-remote', '--', `https://${DOC_HOST}/alex/larch-site.git`], { cwd: tempDir(), timeoutMs: 3_000 }), /reach no host but this machine/);
  await assert.rejects(fetch(`https://${DOC_HOST}/`, { signal: AbortSignal.timeout(3_000) }), /reach no host but this machine/);
  const { refused } = await import('./helpers/no-network.ts');
  assert.deepEqual(refused.splice(-2), [`a git call to ${DOC_HOST}`, `a request to ${DOC_HOST}`]); // meant: the file must not fail for them
});
