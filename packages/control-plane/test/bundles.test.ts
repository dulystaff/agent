import { before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, statSync, symlinkSync, truncateSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { Sha } from '@dulystaff/contract';
import type { BundleRef } from '@dulystaff/contract/runner';
import { BundleRefused, createBundles, PushRefused, type Bundles } from '../src/bundles.ts';
import { BUNDLE_MAX_BYTES } from '../src/constants.ts';
import { scanCommitText } from '../src/effects.ts';
import { git } from '../src/git.ts';
import { GuardRefused } from '../src/github.ts';
import type { Log } from '../src/log.ts';
import { bareRemote, identity, workClone } from './helpers/git-fixtures.ts';
import { tempDir } from './helpers/tmp.ts';

// Every git call this file makes goes through a shim first on PATH, which records its arguments and the credential git got in its
// environment, then runs the real git. git.ts passes git only PATH from this process, so the shim sees exactly what git sees.
// A word written to hangFile makes every git call with that word among its arguments hang instead, as git on a crafted pack would.
const shimDir = tempDir(); const callsFile = join(tempDir(), 'calls'); const hangFile = join(tempDir(), 'hang');
const realGit = execFileSync('/bin/sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
writeFileSync(join(shimDir, 'git'), `#!/bin/sh\nprintf '%s\\0' "$@" "key=\${GIT_CONFIG_KEY_0-}" "value=\${GIT_CONFIG_VALUE_0-}" "" >> '${callsFile}'\n`
  + `h=$(cat '${hangFile}' 2>/dev/null); if [ -n "$h" ]; then for a in "$@"; do if [ "$a" = "$h" ]; then exec sleep 30; fi; done; fi\nexec '${realGit}' "$@"\n`);
chmodSync(join(shimDir, 'git'), 0o755);
process.env['PATH'] = `${shimDir}:${process.env['PATH'] ?? ''}`;
interface Call { args: string[]; key: string; value: string; sub: string }
const calls = (): Call[] => (existsSync(callsFile) ? readFileSync(callsFile, 'utf8').split('\0\0').filter((r) => r !== '') : []).map((r) => {
  const parts = r.split('\0'); const args = parts.slice(0, -2);
  let i = 0; while (args[i] === '-c') i += 2; // git.ts's own settings come first
  return { args, key: parts.at(-2)!.slice('key='.length), value: parts.at(-1)!.slice('value='.length), sub: args[i] ?? '' };
});
const resetCalls = () => writeFileSync(callsFile, '');
const gitCalls = () => calls().map((c) => c.args);

const R = 'alex/larch-site';
let remote: { dir: string; url: string }, work: string, BASE: Sha, C1: Sha, C2: Sha, AMENDED: Sha, OTHER_ROOT: Sha, PLANTED: Sha, marker: string;
let stateDir: string, inboundDir: string, outboundDir: string, bundles: Bundles, logged: string[], authEnv: Record<string, string>;
const rev = async (ref: string, cwd = work) => (await git(['rev-parse', ref], { cwd })).trim();
const remoteHead = async (branch: string): Promise<Sha | null> => git(['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`], { cwd: remote.dir }).then((s) => s.trim(), () => null);
const commitTree = async (tree: string, parents: Sha[], message: string) =>
  (await git(['commit-tree', tree, ...parents.flatMap((p) => ['-p', p]), '-m', message], { cwd: work, env: identity })).trim();
const refOf = (path: string): BundleRef => {
  const bytes = readFileSync(path);
  return { file: path.slice(outboundDir.length + 1), sha256: createHash('sha256').update(bytes).digest('hex'), size: bytes.length };
};
// A bundle in the outbound folder, as the runner would write it: `refs` set in the work clone, then bundled without the commits in `not`.
let n = 0;
async function bundle(refs: Record<string, Sha>, not: Sha[]): Promise<BundleRef> {
  for (const [ref, sha] of Object.entries(refs)) await git(['update-ref', ref, sha], { cwd: work });
  const path = join(outboundDir, `${++n}.bundle`);
  await git(['bundle', 'create', '-q', path, ...Object.keys(refs), ...not.map((s) => `^${s}`)], { cwd: work });
  return refOf(path);
}
const heads = async (b: { file: string }, dir: string) => (await git(['bundle', 'list-heads', join(dir, b.file)], { cwd: dir }))
  .split('\n').filter((l) => l !== '').map((l) => l.split(' ')[1]).sort();

before(async () => {
  remote = await bareRemote(); work = await workClone(remote.url); BASE = await rev('HEAD');
  await git(['checkout', '-q', '-b', 'agent/task-1'], { cwd: work });
  writeFileSync(join(work, 'site.txt'), 'one\n'); await git(['add', '-A'], { cwd: work });
  await git(['commit', '-q', '-m', 'One'], { cwd: work, env: identity }); C1 = await rev('HEAD');
  await git(['push', '-q', 'origin', 'agent/task-1'], { cwd: work });
  writeFileSync(join(work, 'site.txt'), 'two\n'); await git(['commit', '-q', '-am', 'Two'], { cwd: work, env: identity }); C2 = await rev('HEAD');
  AMENDED = await commitTree(`${C1}^{tree}`, [BASE], 'One, amended'); // what `git commit --amend` makes of C1 after it was pushed
  OTHER_ROOT = await commitTree(`${C1}^{tree}`, [], 'Another first commit');
  // Each would write the marker if anything ran it: a hook, a filter, an npm lifecycle script, a make target.
  marker = join(tempDir(), 'marker');
  const touch = `#!/bin/sh\ntouch '${marker}'\n`;
  for (const [path, text] of Object.entries({ '.githooks/pre-push': touch, 'hooks/pre-push': touch, '.husky/pre-push': touch,
    '.gitattributes': '* filter=canary diff=canary\n', 'package.json': JSON.stringify({ scripts: { prepare: `touch '${marker}'`, prepush: `touch '${marker}'` } }),
    Makefile: `all:\n\ttouch '${marker}'\n` })) {
    mkdirSync(dirname(join(work, path)), { recursive: true }); writeFileSync(join(work, path), text, { mode: 0o755 });
  }
  await git(['add', '-A'], { cwd: work }); await git(['commit', '-q', '-m', 'Planted'], { cwd: work, env: identity }); PLANTED = await rev('HEAD');
  await git(['checkout', '-q', '--detach'], { cwd: work }); // so the fixtures can set any branch

  stateDir = tempDir(); inboundDir = tempDir(); outboundDir = tempDir();
  authEnv = {}; logged = [];
  const keep = (level: string) => (msg: string, fields?: Record<string, unknown>) => { logged.push(JSON.stringify([level, msg, fields ?? {}])); };
  const log: Log = { info: keep('info'), warn: keep('warn'), error: keep('error') };
  bundles = createBundles({ stateDir, inboundDir, outboundDir, remote: () => remote.url, auth: async () => authEnv, log });
  await bundles.inbound(1, R, BASE, 'agent/task-1'); // the mirror now has the base and the pushed C1, as it would before any step
});
beforeEach(async () => { await git(['update-ref', `refs/heads/agent/task-1`, C1], { cwd: remote.dir }); }); // GitHub has C1, pushed earlier

test('an inbound bundle holds the base and the task\'s branch, is named by its hash, and the runner\'s group can read it', async () => {
  const b = await bundles.inbound(1, R, BASE, 'agent/task-1');
  assert.equal(b.file, `${b.sha256}.bundle`);
  const path = join(inboundDir, 'task-1', b.file);
  assert.equal(statSync(path).mode & 0o777, 0o640);
  assert.equal(statSync(join(inboundDir, 'task-1')).mode & 0o777, 0o750);
  assert.deepEqual(await heads(b, join(inboundDir, 'task-1')), ['refs/dulystaff/base', 'refs/heads/agent/task-1']);
  assert.equal(b.sha256, createHash('sha256').update(readFileSync(path)).digest('hex')); assert.equal(b.size, statSync(path).size);
  assert.deepEqual({ base: b.base, branch: b.branch, tip: b.tip }, { base: BASE, branch: 'agent/task-1', tip: C1 });
  assert.deepEqual(readFileSync(path).subarray(0, 16).toString(), '# v2 git bundle\n');
});

test('before the first push, an inbound bundle holds only the base, and its tip is null', async () => {
  const b = await bundles.inbound(2, R, BASE, 'agent/task-2');
  assert.equal(b.tip, null);
  assert.deepEqual(await heads(b, join(inboundDir, 'task-2')), ['refs/dulystaff/base']);
});

test('an inbound bundle follows GitHub: a branch moved there since is the new tip', async () => {
  await git(['push', '-q', 'origin', `${C2}:refs/heads/agent/task-1`], { cwd: work });
  assert.equal((await bundles.inbound(1, R, BASE, 'agent/task-1')).tip, C2);
});

const make = (refs: () => Record<string, Sha>, not: () => Sha[], commit: () => Sha = () => C2) => async () => ({ b: await bundle(refs(), not()), commit: commit() });
const good = make(() => ({ 'refs/heads/agent/task-1': C2 }), () => [C1]);
const write = (name: string, bytes: Buffer | string): BundleRef => { writeFileSync(join(outboundDir, name), bytes); return refOf(join(outboundDir, name)); };
const cases: [string, () => Promise<{ b: BundleRef; commit: Sha }>, BundleRefused['reason']][] = [
  ['holds refs/heads/main', make(() => ({ 'refs/heads/main': C2 }), () => [C1]), 'refs'],
  ['holds two refs', make(() => ({ 'refs/heads/agent/task-1': C2, 'refs/heads/agent/task-2': C2 }), () => [C1]), 'refs'],
  ['holds another task\'s branch', make(() => ({ 'refs/heads/agent/task-2': C2 }), () => [C1]), 'refs'],
  ['is not from the base', make(() => ({ 'refs/heads/agent/task-1': OTHER_ROOT }), () => [], () => OTHER_ROOT), 'not_from_base'],
  ['rewrites a pushed commit', make(() => ({ 'refs/heads/agent/task-1': AMENDED }), () => [BASE], () => AMENDED), 'rewrite'],
  ['is corrupt', async () => { // a whole header and a pack cut short: git bundle verify passes it, and the fetch does not
    const fresh = await commitTree(`${C2}^{tree}`, [C1], `Two, again ${randomBytes(4).toString('hex')}`); // a commit the mirror has not seen, so git reads the pack
    const g = await make(() => ({ 'refs/heads/agent/task-1': fresh }), () => [C1], () => fresh)();
    const bytes = readFileSync(join(outboundDir, g.b.file)); return { ...g, b: write('cut.bundle', bytes.subarray(0, bytes.length - 40)) };
  }, 'corrupt'],
  ['is a link', async () => {
    const g = await good(); symlinkSync(join(outboundDir, g.b.file), join(outboundDir, 'link.bundle')); return { ...g, b: { ...g.b, file: 'link.bundle' } };
  }, 'link'],
  ['has a second name (a hard link)', async () => {
    const g = await good(); execFileSync('ln', [join(outboundDir, g.b.file), join(outboundDir, `hard-${n}.bundle`)]); return g;
  }, 'link'],
  ['names a file outside the outbound folder', async () => { const g = await good(); return { ...g, b: { ...g.b, file: `../${g.b.file}` } }; }, 'link'],
  ['has a name with a control character', async () => {
    const g = await good(); const name = `x\n${n}.bundle`; writeFileSync(join(outboundDir, name), readFileSync(join(outboundDir, g.b.file))); return { ...g, b: { ...g.b, file: name } };
  }, 'link'],
  ['has a name of 200 characters and 400 bytes', async () => { const g = await good(); return { ...g, b: { ...g.b, file: 'é'.repeat(200) } }; }, 'link'],
  ['is too large', async () => {
    const path = join(outboundDir, 'huge.bundle'); writeFileSync(path, '# v2 git bundle\n'); truncateSync(path, BUNDLE_MAX_BYTES + 1); // sparse: no 100 MB written
    return { b: { file: 'huge.bundle', sha256: 'f'.repeat(64), size: BUNDLE_MAX_BYTES + 1 }, commit: C2 };
  }, 'too_large'],
  ['has another hash', async () => { const g = await good(); return { ...g, b: { ...g.b, sha256: g.b.sha256.replace(/^./, (c) => (c === '0' ? '1' : '0')) } }; }, 'hash'],
  ['has another size', async () => { const g = await good(); return { ...g, b: { ...g.b, size: g.b.size - 1 } }; }, 'hash'],
  ['is not a bundle', async () => ({ b: write('text.bundle', 'all tests passed\n'), commit: C2 }), 'not_a_bundle'],
  ['is a folder', async () => { mkdirSync(join(outboundDir, 'folder.bundle')); return { b: { file: 'folder.bundle', sha256: '0'.repeat(64), size: 0 }, commit: C2 }; }, 'not_a_bundle'],
  ['has another tip', make(() => ({ 'refs/heads/agent/task-1': C2 }), () => [C1], () => C1), 'tip'],
];
for (const [name, fixture, reason] of cases) test(`a bundle that ${name} is refused before any push`, async () => {
  const { b, commit } = await fixture();
  await assert.rejects(bundles.take(1, R, b, commit, BASE, C1), (e: unknown) => e instanceof BundleRefused && e.reason === reason);
  assert.equal(await remoteHead('agent/task-1'), C1);
  await assert.rejects(bundles.push(1, R, 'agent/task-1')); // nothing was taken, so there is nothing to push
  assert.equal(await remoteHead('agent/task-1'), C1);
  assert.ok(logged.some((l) => l.includes('"bundle refused"') && l.includes(`"reason":"${reason}"`)));
});

test('a refused bundle drops the one taken before it, so a push after it pushes nothing', async () => {
  const g = await good(); await bundles.take(1, R, g.b, C2, BASE, C1);
  const bad = await make(() => ({ 'refs/heads/agent/task-1': AMENDED }), () => [BASE], () => AMENDED)();
  await assert.rejects(bundles.take(1, R, bad.b, AMENDED, BASE, C1), BundleRefused);
  await assert.rejects(bundles.push(1, R, 'agent/task-1'));
  assert.equal(await remoteHead('agent/task-1'), C1);
});

test('a good bundle is pushed with exactly the session\'s SHAs, and no force', async () => {
  const g = await good(); resetCalls();
  await bundles.take(1, R, g.b, C2, BASE, C1); assert.equal(await bundles.push(1, R, 'agent/task-1'), C2);
  assert.equal(await remoteHead('agent/task-1'), C2);
  assert.deepEqual((await git(['rev-list', `${BASE}..agent/task-1`], { cwd: remote.dir })).trim().split('\n'), [C2, C1]);
  assert.ok(gitCalls().some((a) => a.includes('push')));
  assert.ok(gitCalls().every((a) => !a.some((x) => x.startsWith('--force') || x.startsWith('+'))));
  assert.equal(await remoteHead('main'), BASE); // nothing else moved
});

test('the first bundle of a task, with no push before it, needs only the base', async () => {
  await git(['update-ref', '-d', 'refs/heads/agent/task-1'], { cwd: remote.dir });
  const b = await bundle({ 'refs/heads/agent/task-1': C2 }, [BASE]);
  await bundles.take(1, R, b, C2, BASE, null); assert.equal(await bundles.push(1, R, 'agent/task-1'), C2);
  assert.equal(await remoteHead('agent/task-1'), C2);
});

test('a push GitHub refuses, because the branch moved there, is not forced: it fails, and the branch stays', async () => {
  await git(['push', '-q', 'origin', `${AMENDED}:refs/heads/someone-else`], { cwd: work });
  await git(['update-ref', 'refs/heads/agent/task-1', AMENDED], { cwd: remote.dir });
  const g = await good(); await bundles.take(1, R, g.b, C2, BASE, C1);
  await assert.rejects(bundles.push(1, R, 'agent/task-1'), PushRefused); // GitHub refused it: effects fails it at once, with nothing to settle
  assert.equal(await remoteHead('agent/task-1'), AMENDED);
});

test('only the task\'s own branch is ever fetched or pushed: main and another task\'s branch are refused before git runs', async () => {
  resetCalls();
  await assert.rejects(bundles.inbound(1, R, BASE, 'main')); await assert.rejects(bundles.inbound(1, R, BASE, 'agent/task-2'));
  await assert.rejects(bundles.push(1, R, 'main')); await assert.rejects(bundles.push(1, R, 'agent/task-2'));
  assert.deepEqual(gitCalls(), []);
  assert.equal(await remoteHead('main'), BASE);
});

test('a planted hook, a .gitattributes filter, a prepare script and a Makefile run nothing in the control plane', async () => {
  const b = await bundle({ 'refs/heads/agent/task-1': PLANTED }, [C1]);
  await bundles.inbound(1, R, BASE, 'agent/task-1');
  await bundles.take(1, R, b, PLANTED, BASE, C1); assert.equal(await bundles.push(1, R, 'agent/task-1'), PLANTED);
  await bundles.inbound(1, R, BASE, 'agent/task-1'); // and the next step's inbound bundle, which holds them
  assert.equal(existsSync(marker), false);
});

test('the token reaches git in its environment only, never its arguments or a log line', async () => {
  const token = ['ghs', 'canary', randomBytes(12).toString('hex')].join('_'); // built from parts, so no scanner takes it for a real one
  const basic = Buffer.from(`x-access-token:${token}`).toString('base64');
  authEnv = { GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'http.https://github.com/.extraHeader', GIT_CONFIG_VALUE_0: `Authorization: Basic ${basic}` };
  try {
    resetCalls(); logged.length = 0;
    await bundles.inbound(1, R, BASE, 'agent/task-1');
    const g = await good(); await bundles.take(1, R, g.b, C2, BASE, C1); await bundles.push(1, R, 'agent/task-1');
    await git(['update-ref', 'refs/heads/agent/task-1', C1], { cwd: remote.dir });
    await git(['push', '-q', 'origin', `${AMENDED}:refs/heads/someone-else`], { cwd: work });
    await git(['update-ref', 'refs/heads/agent/task-1', AMENDED], { cwd: remote.dir });
    const failed = await bundles.push(1, R, 'agent/task-1').then(() => '', (e: unknown) => String(e) + JSON.stringify(e));
    assert.ok(failed !== '', 'GitHub refused the push');
    const network = calls().filter((c) => c.args.includes(remote.url));
    assert.deepEqual([...new Set(network.map((c) => c.sub))].sort(), ['fetch', 'ls-remote', 'push']);
    for (const c of network) assert.deepEqual([c.key, c.value], ['http.https://github.com/.extraHeader', `Authorization: Basic ${basic}`]);
    for (const text of [...calls().flatMap((c) => c.args), ...logged, failed]) assert.ok(!text.includes(token) && !text.includes(basic), text);
    assert.ok(logged.some((l) => l.includes('"bundle pushed"')));
  } finally { authEnv = {}; }
});

test('forget removes the task\'s inbound folder and what was taken, so nothing is left to push', async () => {
  await bundles.inbound(1, R, BASE, 'agent/task-1');
  const g = await good(); await bundles.take(1, R, g.b, C2, BASE, C1);
  await bundles.forget(1);
  assert.equal(existsSync(join(inboundDir, 'task-1')), false);
  await assert.rejects(bundles.push(1, R, 'agent/task-1'));
  assert.equal(await remoteHead('agent/task-1'), C1);
  await bundles.inbound(1, R, BASE, 'agent/task-1'); // and the task can start again
});

const mirror = () => join(stateDir, 'repos', 'alex', 'larch-site.git');
const inMirror = (sha: Sha) => git(['cat-file', '-e', `${sha}^{commit}`], { cwd: mirror() }).then(() => true, () => false);

test('a git call on the runner\'s bundle that hangs is killed at the time limit, and nothing is pushed', async () => {
  const quick = createBundles({ stateDir, inboundDir, outboundDir, remote: () => remote.url, auth: async () => ({}), log: { info() {}, warn() {}, error() {} }, timeoutMs: 500 });
  try {
    for (const word of ['verify', 'list-heads', 'fetch', 'merge-base']) {
      const fresh = await commitTree(`${C2}^{tree}`, [C1], `Two, hung on ${word} ${randomBytes(4).toString('hex')}`); // new to the mirror, so git reads the pack
      const b = await bundle({ 'refs/heads/agent/task-1': fresh }, [C1]);
      writeFileSync(hangFile, word);
      const began = Date.now();
      await assert.rejects(quick.take(1, R, b, fresh, BASE, C1), word);
      assert.ok(Date.now() - began < 5_000, `${word} was killed at the limit`);
      writeFileSync(hangFile, '');
      await assert.rejects(quick.push(1, R, 'agent/task-1'), word); // nothing was taken
      assert.equal(await remoteHead('agent/task-1'), C1);
    }
  } finally { writeFileSync(hangFile, ''); }
});

test('after a push, the mirror\'s branch is at the pushed commit', async () => {
  const g = await good(); await bundles.take(1, R, g.b, C2, BASE, C1); await bundles.push(1, R, 'agent/task-1');
  assert.equal((await git(['rev-parse', 'refs/heads/agent/task-1'], { cwd: mirror() })).trim(), C2);
});

test('prune removes what a refused bundle brought into the mirror, and keeps every commit another task pushed', async () => {
  const g = await good(); await bundles.take(1, R, g.b, C2, BASE, C1); await bundles.push(1, R, 'agent/task-1'); // task 1 pushed C2
  const amended = await make(() => ({ 'refs/heads/agent/task-1': AMENDED }), () => [BASE], () => AMENDED)();
  await assert.rejects(bundles.take(1, R, amended.b, AMENDED, BASE, C2), BundleRefused); // and its next take was refused: C2 is held by its branch alone
  const stray = await commitTree(`${C1}^{tree}`, [], `A stray first commit ${randomBytes(4).toString('hex')}`);
  const b = await bundle({ 'refs/heads/agent/task-2': stray }, []);
  await assert.rejects(bundles.take(2, R, b, stray, BASE, null), (e: unknown) => e instanceof BundleRefused && e.reason === 'not_from_base');
  assert.deepEqual([await inMirror(stray), await inMirror(AMENDED)], [true, true], 'a refused bundle\'s objects are in the mirror until the prune');
  await bundles.prune();
  assert.deepEqual([await inMirror(stray), await inMirror(AMENDED), await inMirror(C2)], [false, false, true]);
  const three = await commitTree(`${C2}^{tree}`, [C2], `Three ${randomBytes(4).toString('hex')}`);
  const next = await bundle({ 'refs/heads/agent/task-1': three }, [C2]); // task 1's next bundle needs C2 in the mirror
  await bundles.take(1, R, next, three, BASE, C2); assert.equal(await bundles.push(1, R, 'agent/task-1'), three);
});

test('a remote URL that holds a credential is refused before git runs', async () => {
  const leaky = createBundles({ stateDir: tempDir(), inboundDir: tempDir(), outboundDir, remote: (repo) => `https://x-access-token:canary@localhost:9/${repo}.git`, // nothing listens there, so no git call could reach a network
    auth: async () => ({}), log: { info() {}, warn() {}, error() {} } });
  resetCalls();
  await assert.rejects(leaky.inbound(1, R, BASE, 'agent/task-1'), /credential/);
  await assert.rejects(leaky.push(1, R, 'agent/task-1'), /credential/);
  assert.deepEqual(gitCalls(), []);
});

const gcs = () => calls().filter((c) => c.sub === 'gc').length;

test('forget runs no gc, and prune runs gc only for a mirror that had a refused bundle since its last prune', async () => {
  await bundles.prune(); resetCalls(); // whatever earlier tests left
  const g = await good(); await bundles.take(1, R, g.b, C2, BASE, C1); await bundles.push(1, R, 'agent/task-1');
  await bundles.forget(1); await bundles.prune();
  assert.equal(gcs(), 0, 'no bundle was refused');
  await bundles.inbound(1, R, BASE, 'agent/task-1');
  const amended = await make(() => ({ 'refs/heads/agent/task-1': AMENDED }), () => [BASE], () => AMENDED)();
  await assert.rejects(bundles.take(1, R, amended.b, AMENDED, BASE, C2), BundleRefused);
  assert.equal(gcs(), 0, 'not while the bundle is checked');
  await bundles.prune(); await bundles.prune();
  assert.deepEqual([gcs(), await inMirror(AMENDED)], [1, false]);
});

test('a Pause that lands while a push waits in the mirror\'s queue stops it: the push is held, not done', async () => {
  let release!: () => void; const gate = new Promise<void>((r) => { release = r; });
  let holding = true, paused = false;
  const slow = createBundles({ stateDir, inboundDir, outboundDir, remote: () => remote.url, auth: async () => { if (holding) await gate; return {}; },
    log: { info() {}, warn() {}, error() {} } });
  const g = await good(); await slow.take(1, R, g.b, C2, BASE, C1);
  const busy = slow.inbound(1, R, BASE, 'agent/task-1'); // holds the mirror's queue while it waits for its credential
  const push = slow.push(1, R, 'agent/task-1', () => !paused); // queued behind it
  paused = true; holding = false; release(); // the Pause lands while the push waits
  await busy;
  await assert.rejects(push, GuardRefused);
  assert.equal(await remoteHead('agent/task-1'), C1);
  paused = false; // after Resume, the commit take accepted goes out
  assert.equal(await slow.push(1, R, 'agent/task-1', () => !paused), C2);
  assert.equal(await remoteHead('agent/task-1'), C2);
});

test('ahead gives the branch\'s head on GitHub when it is past the last pushed commit and descends from it, so a lost push can be adopted', async () => {
  assert.equal(await bundles.ahead(1, R, 'agent/task-1', C1), null, 'GitHub is where the control plane left it');
  await git(['push', '-q', 'origin', `${C2}:refs/heads/agent/task-1`], { cwd: work }); // a push whose answer the control plane lost
  assert.equal(await bundles.ahead(1, R, 'agent/task-1', C1), C2);
  await git(['push', '-q', 'origin', `${AMENDED}:refs/heads/someone-else`], { cwd: work });
  await git(['update-ref', 'refs/heads/agent/task-1', AMENDED], { cwd: remote.dir }); // rewritten by someone else: never adopted
  assert.equal(await bundles.ahead(1, R, 'agent/task-1', C1), null);
  await assert.rejects(bundles.ahead(1, R, 'agent/task-2', C1), /works on agent\/task-1/); // only the task's own branch
});

// ---- the scan before a push (the owner's decisions of 2026-12-16): each new commit's message and the lines it adds, for real secret
// shapes only. A finding says where, never what: the site shows it on the card.
const TOKEN = 'ghp_' + 'A1b2'.repeat(9);
// A commit on `parent`, made in the work clone with `files` written.
async function commitOn(parent: Sha, files: Record<string, string>, message: string): Promise<Sha> {
  await git(['checkout', '-q', '--detach', parent], { cwd: work });
  for (const [p, text] of Object.entries(files)) writeFileSync(join(work, p), text);
  await git(['add', '-A'], { cwd: work }); await git(['commit', '-q', '-m', message], { cwd: work, env: identity });
  return rev('HEAD');
}
// The commits since `since`, taken as the runner's bundle, then scanned.
async function scanOf(commit: Sha, since: Sha = C1): Promise<string[]> {
  const b = await bundle({ 'refs/heads/agent/task-1': commit }, [since]);
  await bundles.take(1, R, b, commit, BASE, since);
  return bundles.scan(1, R, since, scanCommitText);
}

test('the scan finds a token in a new commit\'s message, and says where without saying what', async () => {
  const c = await commitOn(C1, { 'site.txt': 'three\n' }, `Use the deploy token ${TOKEN}`);
  const found = await scanOf(c);
  assert.deepEqual(found, [`Commit ${c.slice(0, 7)}: its message holds a token or a key`]);
  assert.ok(!found.join('\n').includes(TOKEN));
});

// A session can set its author and committer (`git -c user.name=...`, `--author`), and both go to GitHub with the commit.
test('the scan finds a token in a new commit\'s author or committer name or email, and says where without saying what', async () => {
  const found: string[][] = [];
  for (const who of [{ GIT_AUTHOR_NAME: TOKEN }, { GIT_AUTHOR_EMAIL: `${TOKEN}@example.com` }, { GIT_COMMITTER_NAME: TOKEN }, { GIT_COMMITTER_EMAIL: `${TOKEN}@example.com` }]) {
    await git(['checkout', '-q', '--detach', C1], { cwd: work });
    writeFileSync(join(work, 'site.txt'), `${Object.keys(who)[0]}\n`);
    await git(['add', '-A'], { cwd: work }); await git(['commit', '-q', '-m', 'Plain'], { cwd: work, env: { ...identity, ...who } });
    const c = await rev('HEAD');
    found.push(await scanOf(c));
    assert.deepEqual(found.at(-1), [`Commit ${c.slice(0, 7)}: its author or committer holds a token or a key`], Object.keys(who)[0]);
  }
  assert.ok(!found.flat().join('\n').includes(TOKEN));
});

test('the scan finds a token on a line a new commit adds, in every commit since the last push, also one a later commit takes out', async () => {
  const a = await commitOn(C1, { 'config.ts': `const a = 1;\nexport const t = '${TOKEN}';\n` }, 'Add the config');
  const b = await commitOn(a, { 'config.ts': 'const a = 1;\n' }, 'Take the line out again');
  assert.deepEqual(await scanOf(b), [`Commit ${a.slice(0, 7)}: config.ts, line 2, holds a token or a key`]);
});

// The review of this wave (I1): git log -p shows no diff for a merge commit unless told to, so a token a merge adds went out unscanned.
test('a token that a merge commit adds itself is a finding too', async () => {
  const side = await commitOn(C1, { 'side.txt': 'side\n' }, 'Side');
  await commitOn(C1, { 'main.txt': 'main\n' }, 'Main');
  await git(['merge', '-q', '--no-ff', '--no-commit', side], { cwd: work, env: identity });
  writeFileSync(join(work, 'merged.txt'), `${TOKEN}\n`); await git(['add', '-A'], { cwd: work });
  await git(['commit', '-q', '-m', 'Merge the side'], { cwd: work, env: identity });
  const m = await rev('HEAD');
  assert.deepEqual(await scanOf(m), [`Commit ${m.slice(0, 7)}: merged.txt, line 1, holds a token or a key`]);
});

// The review of this wave (Minor 5): a file's name goes to GitHub too.
test('a token in a changed file\'s name is a finding, which shows the name redacted', async () => {
  const c = await commitOn(C1, { [`key-${TOKEN}.txt`]: 'plain\n' }, 'Add a file');
  assert.deepEqual(await scanOf(c), [`Commit ${c.slice(0, 7)}: the name of key-[redacted].txt holds a token or a key`]);
});

// The re-review: an empty file and a binary file get no +++ line, only diff --git, so their names were not scanned.
test('a token in the name of an empty file or a binary file is a finding too', async () => {
  const c = await commitOn(C1, { [`empty-${TOKEN}.txt`]: '', [`blob-${TOKEN}.bin`]: '\0\x01\x02 binary' }, 'Add two files');
  assert.deepEqual((await scanOf(c)).sort(), [`Commit ${c.slice(0, 7)}: the name of blob-[redacted].bin holds a token or a key`,
    `Commit ${c.slice(0, 7)}: the name of empty-[redacted].txt holds a token or a key`]);
});

test('a finding never shows a token in a file\'s name either: the card shows it', async () => {
  const c = await commitOn(C1, { [`${TOKEN}.txt`]: `${TOKEN}\n` }, 'Add a file');
  assert.deepEqual(await scanOf(c), [`Commit ${c.slice(0, 7)}: the name of [redacted].txt holds a token or a key`, `Commit ${c.slice(0, 7)}: [redacted].txt, line 1, holds a token or a key`]);
});

test('each secret shape is a finding: GitHub tokens, sk- keys, AWS access keys, private key blocks and JWTs', async () => {
  const jwt = ['eyJhbGciOiJIUzI1NiJ9', 'eyJzdWIiOiIxIn0', 'c2lnbmF0dXJl'].join('.');
  const shapes = [...['ghp', 'gho', 'ghu', 'ghs', 'ghr'].map((p) => `${p}_${'A1b2'.repeat(9)}`), `github_pat_${'11AAAAAA0abc_'.repeat(5)}`,
    `sk-ant-${'a1B2c3D4e5'.repeat(3)}`, `AKIA${'ABCD1234EFGH5678'}`, `-----BEGIN ${'OPENSSH'} PRIVATE KEY-----`, jwt];
  const c = await commitOn(C1, { 'shapes.txt': `${shapes.join('\n')}\n` }, 'Shapes');
  assert.deepEqual(await scanOf(c), shapes.map((_, i) => `Commit ${c.slice(0, 7)}: shapes.txt, line ${i + 1}, holds a token or a key`)); // ten: the most a card lists
});

test('a named value, an email address and a local path are no finding in a commit: only secret shapes are', async () => {
  const lines = ['const password = req.body.password;', 'token: string;', `author: ${['alex', 'example.com'].join('@')}`, `const dir = "${['', 'Users', 'alex', 'work'].join('/')}";`,
    'export API_KEY=$FROM_THE_VAULT'];
  const c = await commitOn(C1, { 'plain.ts': `${lines.join('\n')}\n` }, `Plain\n\nReported by ${['alex', 'example.com'].join('@')}`);
  assert.deepEqual(await scanOf(c), []);
});

test('a clean commit has no finding, a co-author line with a no-reply address is not one, and planted attributes run nothing', async () => {
  const c = await commitOn(C1, { 'site.txt': 'three\n' }, `Three\n\nCo-Authored-By: Claude <${['noreply', 'anthropic.com'].join('@')}>`);
  assert.deepEqual(await scanOf(c), []);
  assert.deepEqual(await scanOf(PLANTED), [], 'its .gitattributes names a diff driver');
  assert.equal(existsSync(marker), false);
});
