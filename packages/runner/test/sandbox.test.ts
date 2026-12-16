import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { createServer as createNetServer, type AddressInfo } from 'node:net';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { SandboxManager } from '@anthropic-ai/sandbox-runtime';
import { SANDBOX_ALLOWED_DOMAINS } from '@dulystaff/contract/runner';
import { git, GitError } from '@dulystaff/control-plane/src/git.ts';
import { identity } from '@dulystaff/control-plane/test/helpers/git-fixtures.ts';
import { CHECK_OUTPUT_MAX_BYTES } from '../src/constants.ts';
import { CHECK_MARK, createInSandbox, createSandbox, type Sandbox } from '../src/sandbox.ts';
import { tempDir, testConfig, until } from './helpers.ts';

// Seatbelt (sandbox-exec) is macOS's: these run only there. The sandbox's `~` is this process's home, so the home is a temp folder.
const macOS = { skip: process.platform !== 'darwin' };
const home = tempDir(); process.env['HOME'] = home;
const config = testConfig(tempDir());
const sandbox = createSandbox(config);
after(() => SandboxManager.reset());
const exec = promisify(execFile);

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
  await assert.rejects(createInSandbox(sandbox, tempDir())('true', join(process.cwd(), 'clone'), { env: {}, timeoutMs: 10_000, args: [] }), /working folder/);
});

// The code checks' commands. These run under a stand-in sandbox that wraps nothing, so they run on every platform; the ones below them
// run in the real one.
const PATH = { PATH: '/usr/bin:/bin' };
const bare = (ids: (string | undefined)[] = []): Sandbox => async (_writable, network) => { ids.push(network); return []; };
const settle = (ms: number) => new Promise((r) => setTimeout(r, ms));

test('a check command gets its arguments as its own parameters, never as shell text, and only the environment it is given', async () => {
  const dir = tempDir(); const ids: (string | undefined)[] = [];
  const run = createInSandbox(bare(ids), tempDir());
  process.env['DS_RUNNER_ONLY'] = '1';
  try {
    assert.deepEqual(await run('printf "%s|" "$@" "$X" "${DS_RUNNER_ONLY-unset}"', dir, { env: { ...PATH, X: 'given' }, timeoutMs: 10_000, args: ['$(touch pwned)', 'a b', '; touch pwned2', '`touch pwned3`'] }),
      { code: 0, out: '$(touch pwned)|a b|; touch pwned2|`touch pwned3`|given|unset|', timedOut: false });
  } finally { delete process.env['DS_RUNNER_ONLY']; }
  assert.deepEqual(readdirSync(dir), ['.git']); // .git holds the temp folder only
  await run('true', dir, { env: PATH, timeoutMs: 10_000, args: [] });
  assert.equal(ids.length, 2); assert.notEqual(ids[0], ids[1]);
  for (const id of ids) assert.match(id ?? '', /^[A-Za-z0-9_-]{22}$/); // 16 random bytes: the runtime asks for at least 128 bits
});

test('a check command passes its own clone to the sandbox, which opens local ports and unix sockets in that clone to it', async () => {
  const dir = tempDir(); const local: (string | undefined)[] = [];
  const run = createInSandbox(async (_writable, _network, clone) => { local.push(clone); return []; }, tempDir());
  await run('true', dir, { env: PATH, timeoutMs: 10_000, args: [] });
  assert.deepEqual(local, [dir]);
});

test('a check command gives back its exit code and its output with stderr, and of a long output only the end', async () => {
  const dir = tempDir(); const run = createInSandbox(bare(), tempDir());
  assert.deepEqual(await run('echo out; echo err >&2; exit 3', dir, { env: PATH, timeoutMs: 10_000, args: [] }), { code: 3, out: 'out\nerr\n', timedOut: false });
  const long = await run(`head -c ${CHECK_OUTPUT_MAX_BYTES * 3} /dev/zero | tr '\\000' a; printf END`, dir, { env: PATH, timeoutMs: 10_000, args: [] });
  assert.equal(long.out.length, CHECK_OUTPUT_MAX_BYTES); assert.ok(long.out.endsWith('aaaEND'));
});

test('past its time limit a check command and everything it started are killed, and so is what it leaves running when it ends', async () => {
  const dir = tempDir(); const run = createInSandbox(bare(), tempDir());
  const started = Date.now();
  const r = await run('(sleep 1; touch late) & sleep 30', dir, { env: PATH, timeoutMs: 300, args: [] });
  assert.deepEqual([r.timedOut, r.code !== 0], [true, true]); assert.ok(Date.now() - started < 5_000);
  assert.deepEqual(await run('(sleep 1; touch left) & echo done', dir, { env: PATH, timeoutMs: 10_000, args: [] }), { code: 0, out: 'done\n', timedOut: false });
  await settle(1_500);
  assert.deepEqual(readdirSync(dir), ['.git']); // .git holds the temp folder only
});

const groupAlive = (pid: number): boolean => { try { process.kill(-pid, 0); return true; } catch { return false; } };

test('a running check command\'s group is on record with its mark, which its leader\'s command line carries, until it ends', async () => {
  const dir = tempDir(); const records = tempDir(); const run = createInSandbox(bare(), records);
  await run('true', dir, { env: PATH, timeoutMs: 10_000, args: [] });
  assert.deepEqual(readdirSync(records), [], 'a command that ended leaves no record');
  const going = run('sleep 30 & wait', dir, { env: PATH, timeoutMs: 60_000, args: [] });
  await until(() => readdirSync(records).length === 1);
  const pid = Number(readdirSync(records)[0]); const mark = readFileSync(join(records, String(pid)), 'utf8');
  assert.match(mark, new RegExp(`^${CHECK_MARK} [A-Za-z0-9_-]{22}$`));
  assert.ok(execFileSync('/bin/ps', ['-ww', '-o', 'args=', '-p', String(pid)], { encoding: 'utf8' }).includes(mark), 'the leader carries the mark');
  // The runner's stop ends every running check command, children and all, and starts none after it.
  run.stop();
  assert.notEqual((await going).code, 0);
  await until(() => !groupAlive(pid));
  assert.deepEqual(readdirSync(records), []);
  await assert.rejects(run('true', dir, { env: PATH, timeoutMs: 10_000, args: [] }), /stopping/);
});

test('each run of a check command gets a fresh temp folder inside the clone\'s .git, as TMPDIR, TMP and TEMP', async () => {
  const dir = tempDir(); mkdirSync(join(dir, '.git')); const run = createInSandbox(bare(), tempDir());
  const tmp = join(dir, '.git', 'dulystaff-tmp');
  assert.deepEqual(await run('printf "%s|%s|%s" "$TMPDIR" "$TMP" "$TEMP"; touch "$TMPDIR/left"', dir, { env: { ...PATH, TMPDIR: '/elsewhere' }, timeoutMs: 10_000, args: [] }),
    { code: 0, out: `${tmp}|${tmp}|${tmp}`, timedOut: false });
  assert.deepEqual(readdirSync(tmp), ['left']);
  assert.deepEqual(await run('ls -A "$TMPDIR"', dir, { env: PATH, timeoutMs: 10_000, args: [] }), { code: 0, out: '', timedOut: false });
  assert.deepEqual(readdirSync(join(dir, '.git')), ['dulystaff-tmp']);
});

test('in the sandbox a check command that writes a temp file passes, and git does not list the temp folder', macOS, async () => {
  const dir = await clone(); const run = createInSandbox(sandbox, tempDir());
  // Perl's File::Temp, as Node's os.tmpdir() does, goes by TMPDIR (macOS's mktemp does not).
  const write = `f=$(/usr/bin/perl -MFile::Temp=tempfile -e '($fh, $f) = tempfile(); print $fh "hi\\n"; print $f') && cat "$f" && dirname "$f"`;
  assert.deepEqual(await run(write, dir, { env: PATH, timeoutMs: 60_000, args: [] }),
    { code: 0, out: `hi\n${join(dir, '.git', 'dulystaff-tmp')}\n`, timedOut: false });
  assert.equal(await git(['status', '--porcelain', '--untracked-files=all'], { cwd: dir }), '');
});

test('in the sandbox a read of a denied path, a request to a host off the list and a write outside the clone all fail', macOS, async () => {
  const dir = await clone(); const elsewhere = tempDir(); const run = createInSandbox(sandbox, tempDir());
  const secret = join(config.claude.configDir, '.credentials.json');
  mkdirSync(config.claude.configDir, { recursive: true }); writeFileSync(secret, 'secret\n');
  let requests = 0;
  const server = createServer((_req, res) => { requests++; res.end(); });
  await new Promise<void>((ready) => server.listen(0, 'localhost', ready));
  try {
    const o = (args: string[]) => ({ env: PATH, timeoutMs: 60_000, args });
    const url = `http://localhost:${(server.address() as AddressInfo).port}/`;
    const read = await run('cat "$1"', dir, o([secret]));
    // Through the sandbox's proxy, which takes only the listed hosts and refuses the rest with an HTTP error (so --fail). A check reaches
    // this machine's localhost straight, past the proxy (a test below).
    const request = await run('env -u NO_PROXY -u no_proxy curl -fsS --max-time 5 "$1"', dir, o([url]));
    const write = await run('echo x > "$1"', dir, o([join(elsewhere, 'f')]));
    assert.deepEqual([read.code !== 0, request.code !== 0, write.code !== 0], [true, true, true]);
    assert.equal(read.out.includes('secret'), false); assert.equal(requests, 0); assert.deepEqual(readdirSync(elsewhere), []);
    assert.deepEqual(await run('echo x > f && cat f', dir, o([])), { code: 0, out: 'x\n', timedOut: false }); // its own clone it writes
  } finally { server.close(); }
});

test('a check command, and no git call, gets the allowed hosts, under an id of its own and only while it runs', macOS, async () => {
  const lists: [string, { allowedDomains?: string[] }][] = []; const dropped: string[] = [];
  const register = SandboxManager.registerCommandNetworkLists; const unregister = SandboxManager.unregisterCommandNetworkLists;
  SandboxManager.registerCommandNetworkLists = (id, l) => { lists.push([id, l]); register(id, l); };
  SandboxManager.unregisterCommandNetworkLists = (id) => { dropped.push(id); unregister(id); };
  try {
    const dir = await clone(); const run = createInSandbox(sandbox, tempDir());
    const proxy = await run('printf %s "$HTTPS_PROXY"', dir, { env: PATH, timeoutMs: 60_000, args: [] });
    await run('true', dir, { env: PATH, timeoutMs: 60_000, args: [] });
    assert.deepEqual(lists.map(([, l]) => l), [{ allowedDomains: SANDBOX_ALLOWED_DOMAINS }, { allowedDomains: SANDBOX_ALLOWED_DOMAINS }]);
    assert.notEqual(lists[0]![0], lists[1]![0]);
    assert.deepEqual(dropped, lists.map(([id]) => id));
    // The command's connections present its id: the proxy's user name is the runtime's label and the id, base64.
    assert.equal(decodeURIComponent(new URL(proxy.out).username), `srt.${Buffer.from(lists[0]![0]).toString('base64')}`);
    await git(['status'], { cwd: dir, wrap: await sandbox([dir]) });
    assert.equal(lists.length, 2);
  } finally { SandboxManager.registerCommandNetworkLists = register; SandboxManager.unregisterCommandNetworkLists = unregister; }
});

// The owner's decision of 2026-12-16: a check command may listen on any port, connect to ports on localhost, and use unix sockets inside
// its own clone, so a repo's tests can start a local server. Perl, because it is in /usr/bin and has both kinds of socket.
const perl = '/usr/bin/perl -e "$1" "$2" "$3"';
const LISTEN_TCP = 'use IO::Socket::INET; my $l = IO::Socket::INET->new(Listen => 1, LocalAddr => "localhost", LocalPort => 0, Proto => "tcp") or die "listen: $!\\n";'
  + ' my $c = IO::Socket::INET->new(PeerAddr => "localhost", PeerPort => $l->sockport, Proto => "tcp") or die "connect: $!\\n";'
  + ' my $s = $l->accept or die "accept: $!\\n"; print $c "tcp\\n"; close $c; print scalar <$s>;';
const LISTEN_UNIX = 'use IO::Socket::UNIX; my $p = "$ENV{TMPDIR}/s.sock"; my $l = IO::Socket::UNIX->new(Local => $p, Listen => 1) or die "listen: $!\\n";'
  + ' my $c = IO::Socket::UNIX->new(Peer => $p) or die "connect: $!\\n"; my $s = $l->accept or die "accept: $!\\n"; print $c "unix\\n"; close $c; print scalar <$s>;';
const CONNECT_TCP = 'use IO::Socket::INET; IO::Socket::INET->new(PeerAddr => $ARGV[0], PeerPort => $ARGV[1], Proto => "tcp", Timeout => 5) or die "connect: $@\\n"; print "connected\\n";';
const CONNECT_UNIX = 'use IO::Socket::UNIX; IO::Socket::UNIX->new(Peer => $ARGV[0]) or die "connect: $!\\n"; print "connected\\n";';
const TEST_NET = ['192', '0', '2', '1'].join('.'); // RFC 5737's documentation range: no host answers there
const REFUSED = /Operation not permitted/; // the sandbox's refusal, never a timeout or a refused connection

test('in the sandbox a check command can listen on a local port and connect to it, and use a unix socket inside its clone', macOS, async () => {
  const dir = await clone(); const run = createInSandbox(sandbox, tempDir());
  const o = (args: string[]) => ({ env: PATH, timeoutMs: 60_000, args });
  assert.deepEqual(await run(perl, dir, o([LISTEN_TCP])), { code: 0, out: 'tcp\n', timedOut: false });
  assert.deepEqual(await run(perl, dir, o([LISTEN_UNIX])), { code: 0, out: 'unix\n', timedOut: false });
});

test('in the sandbox a check command reaches what listens on localhost, but no other address and no unix socket outside its clone', macOS, async () => {
  const dir = await clone(); const run = createInSandbox(sandbox, tempDir());
  const o = (args: string[]) => ({ env: PATH, timeoutMs: 60_000, args });
  let requests = 0;
  const server = createServer((_req, res) => { requests++; res.end('seen\n'); });
  await new Promise<void>((ready) => server.listen(0, 'localhost', ready));
  const outside = join(tempDir(), 'o.sock'); const socket = createNetServer();
  await new Promise<void>((ready) => socket.listen(outside, ready));
  try {
    // The risk the owner accepted: a check reaches whatever listens on this machine's localhost.
    const url = `http://localhost:${(server.address() as AddressInfo).port}/`;
    assert.deepEqual(await run('curl -sS --max-time 5 "$1"', dir, o([url])), { code: 0, out: 'seen\n', timedOut: false });
    assert.equal(requests, 1);
    const away = await run(perl, dir, o([CONNECT_TCP, TEST_NET, '9']));
    const straight = await run(perl, dir, o([CONNECT_UNIX, outside]));
    const linked = await run(`ln -s "$4" l.sock && ${perl}`, dir, o([CONNECT_UNIX, 'l.sock', '', outside]));
    for (const [name, r] of Object.entries({ away, straight, linked })) {
      assert.notEqual(r.code, 0, name); assert.match(r.out, REFUSED, name);
    }
  } finally { server.close(); socket.close(); }
});

test('the runner\'s git reaches no port on this machine, also when its sandbox is made beside a check command\'s', macOS, async () => {
  const dir = await clone();
  let requests = 0;
  const server = createServer((_req, res) => { requests++; res.end(); });
  await new Promise<void>((ready) => server.listen(0, 'localhost', ready));
  try {
    const url = `http://localhost:${(server.address() as AddressInfo).port}/alex/larch-site.git`;
    for (const gitFirst of [true, false]) {
      const made = gitFirst ? await Promise.all([sandbox([dir]), sandbox([dir], undefined, dir)])
        : (await Promise.all([sandbox([dir], undefined, dir), sandbox([dir])])).toReversed();
      const [wrap, check] = made as [string[], string[]];
      const seen = requests;
      await assert.rejects(git(['ls-remote', '--', url], { cwd: dir, wrap }), GitError);
      assert.equal(requests, seen, 'git reached the port');
      await exec(check[0]!, [...check.slice(1), '/usr/bin/curl', '-sS', '--max-time', '5', '-o', '/dev/null', url], { cwd: dir });
      assert.equal(requests, seen + 1, 'the check made beside it did not');
    }
  } finally { server.close(); }
});

test('a wrap that fails does not stop the turns: the next git wrap installs git\'s own config, with no local ports', macOS, async () => {
  const local: boolean[] = []; let fail = true;
  const update = SandboxManager.updateConfig; const wrap = SandboxManager.wrapWithSandbox;
  SandboxManager.updateConfig = (c) => { local.push(c.network.allowLocalBinding === true); update(c); };
  SandboxManager.wrapWithSandbox = (async (...a: Parameters<typeof wrap>) => {
    if (fail) { fail = false; throw new Error('the runtime refused'); }
    return wrap(...a);
  }) as typeof wrap;
  try {
    const dir = await clone();
    await assert.rejects(sandbox([dir], undefined, dir), /the runtime refused/); // a check's
    await sandbox([dir]); // then git's, which does not wait for ever on the one that failed
    assert.deepEqual(local, [true, false]);
  } finally { SandboxManager.updateConfig = update; SandboxManager.wrapWithSandbox = wrap; }
});
