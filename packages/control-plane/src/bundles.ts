// Repo contents move between GitHub and the runner as git bundles (docs/design.md, "How it works"). Inbound: the control plane fetches
// the base and the task's branch into its own bare mirror of the repo, and writes a bundle of them that the runner's group can read.
// Outbound: the runner's bundle is untrusted. It is copied out of the outbound folder, then checked as spike S5 says before anything of
// it can be pushed: its name, size, hash and header; git's own checks; exactly one ref, the task's branch, at the commit the runner
// named; descending from the base and from the last pushed commit. Only then is that commit pushed, by its SHA, with no force. Nothing
// is ever checked out, and git runs with no hooks (git.ts), so nothing in a bundle runs here.
import { createHash, randomBytes } from 'node:crypto';
import { chmodSync, closeSync, constants, existsSync, mkdirSync, openSync, readdirSync, readSync, renameSync, rmSync } from 'node:fs';
import { open, type FileHandle } from 'node:fs/promises';
import { join } from 'node:path';
import { REPORTED_REPO_PATTERN, redactAndCut, type Sha } from '@dulystaff/contract';
import type { BundleRef, Inbound } from '@dulystaff/contract/runner';
import { BASE_BRANCH, BUNDLE_GIT_TIMEOUT_MS, BUNDLE_MAX_BYTES, SCAN_FINDINGS_MAX } from './constants.ts';
import { git, GitError } from './git.ts';
import { GuardRefused } from './github.ts';
import type { Log } from './log.ts';

export interface Bundles {
  // Fetches main and the task's branch from GitHub and writes <inboundDir>/task-<id>/<sha256>.bundle with refs/dulystaff/base at `base`
  // and, once the branch is on GitHub, refs/heads/<branch> at its tip.
  inbound(taskId: number, repo: string, base: Sha, branch: string): Promise<Inbound>;
  // Checks the runner's bundle `b` in the outbound folder. Throws BundleRefused, and logs the reason, when it fails a check. Each take
  // first drops what the one before it took, so push only ever pushes what the latest take accepted.
  take(taskId: number, repo: string, b: BundleRef, commit: Sha, base: Sha, lastPushed: Sha | null): Promise<void>;
  // The commit take accepted, to the task's branch; never forced. allowed: asked in the mirror's queue just before git pushes, so a Pause
  // that lands while the push waits there holds it (GuardRefused), and nothing is pushed.
  push(taskId: number, repo: string, branch: string, allowed?: () => boolean): Promise<Sha>;
  forget(taskId: number): Promise<void>; // the task's inbound folder, and what was taken for it
  // The scan before a push: each commit take accepted since `since`, its message and the lines it adds, each run through `hits`. One
  // finding per message or line with a hit, saying where and what kind, never the text; at most SCAN_FINDINGS_MAX, then a count of the
  // rest. Commits git cannot list or diff in time, or past its output limit, are one finding: the push then waits for you, never goes out.
  scan(taskId: number, repo: string, since: Sha, hits: (text: string) => string[]): Promise<string[]>;
  // The branch's head on GitHub when it is past `since` and descends from it: what a push the control plane lost track of left there.
  // Null when it is at `since`, is not there, or does not descend from it.
  ahead(taskId: number, repo: string, branch: string, since: Sha): Promise<Sha | null>;
  // Every object no ref holds goes from each mirror where a take failed since its last prune, so a runner that sends bad bundles
  // cannot fill the disk. Any other mirror runs no git.
  prune(): Promise<void>;
}
export type RefusedReason = 'link' | 'too_large' | 'hash' | 'not_a_bundle' | 'corrupt' | 'refs' | 'tip' | 'not_from_base' | 'rewrite';
export class BundleRefused extends Error {
  reason: RefusedReason;
  constructor(reason: RefusedReason, detail: string) { super(`The bundle was refused (${reason}): ${detail}`); this.name = new.target.name; this.reason = reason; }
}

// GitHub refused the push, as it refuses one that is not a fast-forward: nothing changed there, so nothing waits to be settled.
export class PushRefused extends Error {
  constructor(branch: string) { super(`GitHub refused the push to ${branch}: its branch is not where the control plane left it`); this.name = new.target.name; }
}

const HEADERS = ['# v2 git bundle\n', '# v3 git bundle\n'];
const FILE_NAME_SHOWN = 200; // the characters of a file's name a finding keeps
// The runner's name for its bundle is untrusted: a name in the outbound folder only, with no separator, no `..` and no control character,
// and at most NAME_MAX bytes (the contract counts characters). A name that could lead elsewhere counts as a link.
const BAD_NAME = /[/\\\x00-\x1f\x7f-\x9f]|\.\./;
const NAME_MAX = 255;
const MAIN = 'refs/dulystaff/main', BASE = 'refs/dulystaff/base';
const taken = (taskId: number) => `refs/dulystaff/in/task-${taskId}`; // what take accepted, and push pushes
const refuse = (reason: RefusedReason, detail: string): never => { throw new BundleRefused(reason, detail); };
const code = (e: unknown) => (e as NodeJS.ErrnoException).code ?? '';

// Reads `from` to its end into `to`, hashing what it copies. Stops once more than `max` bytes were read, so a file that grows is not followed.
async function copy(from: FileHandle, to: FileHandle, max = Infinity): Promise<{ size: number; sha256: string }> {
  const hash = createHash('sha256'); const buf = Buffer.alloc(1 << 20); let size = 0;
  for (;;) {
    const { bytesRead } = await from.read(buf, 0, buf.length, null);
    if (bytesRead === 0) break;
    size += bytesRead;
    if (size > max) break;
    hash.update(buf.subarray(0, bytesRead)); await to.write(buf, 0, bytesRead);
  }
  return { size, sha256: hash.digest('hex') };
}
const create = (path: string) => open(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);

// remote: a URL with no credential in it (the credential goes in git's environment, from auth). timeoutMs: smaller only in tests.
export function createBundles(deps: { stateDir: string; inboundDir: string; outboundDir: string; remote(repo: string): string;
  auth(repo: string): Promise<Record<string, string>>; log: Log; timeoutMs?: number }): Bundles {
  const { stateDir, inboundDir, outboundDir, log } = deps;
  const timeoutMs = deps.timeoutMs ?? BUNDLE_GIT_TIMEOUT_MS;
  const scratch = join(stateDir, 'taken'); // copies the control plane works on: the runner cannot reach them
  mkdirSync(scratch, { recursive: true, mode: 0o700 });
  const repos = join(stateDir, 'repos');

  // One bare mirror per repo. Every call on a mirror waits for the one before it, so the refs a call sets are its own until it ends.
  const queues = new Map<string, Promise<unknown>>();
  const serial = <T>(mirror: string, f: () => Promise<T>): Promise<T> => {
    const p = (queues.get(mirror) ?? Promise.resolve()).then(f, f);
    queues.set(mirror, p.catch(() => undefined));
    return p;
  };
  const mirrorOf = (repo: string): string => {
    if (!REPORTED_REPO_PATTERN.test(repo)) throw new Error(`Not a repo name: ${repo}`);
    const [owner, name] = repo.toLowerCase().split('/') as [string, string]; // GitHub's names ignore case
    return join(repos, owner, `${name}.git`);
  };
  const ready = async (m: string) => {
    if (existsSync(join(m, 'HEAD'))) return;
    mkdirSync(m, { recursive: true, mode: 0o700 });
    await git(['init', '-q', '--bare', '-b', BASE_BRANCH, m], { cwd: m });
  };
  // Only the task's own branch is ever fetched for it or pushed to: never main, never another task's.
  const own = (taskId: number, branch: string) => { if (branch !== `agent/task-${taskId}`) throw new Error(`Task ${taskId} works on agent/task-${taskId}, not ${branch}`); };
  const network = async (repo: string, m: string) => ({ cwd: m, env: await deps.auth(repo), timeoutMs });
  // A URL holds no name or password: a command line is readable by every user of the machine.
  const remoteOf = (repo: string): string => {
    const url = deps.remote(repo);
    if (!URL.canParse(url) || new URL(url).username !== '' || new URL(url).password !== '') throw new Error('A remote URL must hold no credential');
    return url;
  };

  async function inbound(taskId: number, repo: string, base: Sha, branch: string): Promise<Inbound> {
    own(taskId, branch);
    const m = mirrorOf(repo); const url = remoteOf(repo);
    return serial(m, async () => {
      await ready(m);
      const net = await network(repo, m); const head = `refs/heads/${branch}`;
      const listed = (await git(['ls-remote', '--', url, `refs/heads/${BASE_BRANCH}`, head], net)).split('\n').map((l) => l.split('\t')[1]);
      const onGitHub = listed.includes(head);
      // The local refs go first and the fetch makes them again, so no refspec needs a +: GitHub's branch may have moved any way.
      for (const r of [MAIN, head]) await git(['update-ref', '-d', r], { cwd: m });
      await git(['fetch', '--no-tags', '--no-write-fetch-head', '--no-recurse-submodules', '--', url, `refs/heads/${BASE_BRANCH}:${MAIN}`,
        ...(onGitHub ? [`${head}:${head}`] : [])], net);
      await git(['update-ref', BASE, base], { cwd: m }); // fails when the base is not in what was fetched
      const tip = onGitHub ? (await git(['rev-parse', head], { cwd: m })).trim() : null;
      const made = join(scratch, `inbound-${randomBytes(6).toString('hex')}.bundle`);
      try {
        await git(['bundle', 'create', '-q', made, BASE, ...(onGitHub ? [head] : [])], { cwd: m });
        const dir = join(inboundDir, `task-${taskId}`);
        mkdirSync(dir, { recursive: true }); chmodSync(dir, 0o750); // the inbound folder is the control plane's: no one else can put a link here
        // A new name made with O_EXCL, its mode set through the descriptor, then renamed: the runner never sees a part-written bundle.
        const next = join(dir, `.${randomBytes(6).toString('hex')}.new`);
        const from = await open(made, 'r'); let to: FileHandle | undefined; let got: { size: number; sha256: string };
        try {
          to = await create(next); await to.chmod(0o640);
          got = await copy(from, to); await to.sync();
        } catch (e) { rmSync(next, { force: true }); throw e; } finally { await from.close(); await to?.close(); }
        const file = `${got.sha256}.bundle`;
        renameSync(next, join(dir, file));
        return { file, sha256: got.sha256, size: got.size, base, branch, tip };
      } finally { rmSync(made, { force: true }); }
    });
  }

  // The S5 checks, in order, on a copy in the control plane's own folder: the runner can change nothing once it is copied. Every git call
  // on it has the time limit too: a crafted pack can keep git busy for long, and the mirror's queue waits for it.
  async function check(m: string, taskId: number, b: BundleRef, commit: Sha, base: Sha, lastPushed: Sha | null, copied: string): Promise<void> {
    const local = { cwd: m, timeoutMs };
    if (BAD_NAME.test(b.file) || Buffer.byteLength(b.file) > NAME_MAX) refuse('link', 'its name is not a plain file name in the outbound folder');
    if (b.size > BUNDLE_MAX_BYTES) refuse('too_large', `it is over ${BUNDLE_MAX_BYTES} bytes`);
    let from: FileHandle;
    // O_NOFOLLOW: a link is refused, not followed. O_NONBLOCK: a pipe opens without waiting for a writer, and is then not a file.
    try { from = await open(join(outboundDir, b.file), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); }
    catch (e) { if (['ELOOP', 'EMLINK'].includes(code(e))) refuse('link', 'it is a link'); throw e; }
    let got: { size: number; sha256: string };
    try {
      const st = await from.stat();
      if (!st.isFile()) refuse('not_a_bundle', 'it is not a file');
      if (st.nlink !== 1) refuse('link', 'it has another name, a hard link'); // it could be a file of someone else's
      if (st.size > BUNDLE_MAX_BYTES) refuse('too_large', `it is over ${BUNDLE_MAX_BYTES} bytes`);
      const to = await create(copied);
      try { got = await copy(from, to, BUNDLE_MAX_BYTES); } finally { await to.close(); }
    } finally { await from.close(); }
    if (got.size > BUNDLE_MAX_BYTES) refuse('too_large', `it grew past ${BUNDLE_MAX_BYTES} bytes while it was read`);
    if (got.size !== b.size || got.sha256 !== b.sha256) refuse('hash', 'its size or SHA-256 is not the one the runner sent');
    const head = Buffer.alloc(16); const fd = openSync(copied, 'r');
    try { readSync(fd, head, 0, head.length, 0); } finally { closeSync(fd); }
    if (!HEADERS.includes(head.toString('latin1'))) refuse('not_a_bundle', 'it does not start as a git bundle');
    await git(['bundle', 'verify', '-q', copied], local).catch(() => refuse('corrupt', 'git bundle verify refused it'));
    const heads = (await git(['bundle', 'list-heads', copied], local)).split('\n').filter((l) => l !== '');
    const branch = `refs/heads/agent/task-${taskId}`;
    if (heads.length !== 1 || heads[0]!.slice(heads[0]!.indexOf(' ') + 1) !== branch) refuse('refs', `it does not hold exactly one ref, ${branch}`);
    if (heads[0]!.slice(0, heads[0]!.indexOf(' ')) !== commit) refuse('tip', 'its branch is not at the commit the runner named');
    // Objects only: no ref moves until every check has passed. A pack that is cut short or bad fails here.
    await git(['fetch', '--no-tags', '--no-write-fetch-head', '--no-recurse-submodules', '--', copied, branch], local)
      .catch(() => refuse('corrupt', 'git could not fetch from it'));
    const descends = (from: Sha) => git(['merge-base', '--is-ancestor', from, commit], local)
      .then(() => true, (e: unknown) => { if (e instanceof GitError && e.code === 1) return false; throw e; });
    if (!(await descends(base))) refuse('not_from_base', 'its commit does not descend from the task\'s base');
    if (lastPushed !== null && !(await descends(lastPushed))) refuse('rewrite', 'its commit does not descend from the last pushed one');
  }

  const refused = new Set<string>(); // the mirrors where a take failed since their last prune: what it fetched may be left there, unreachable
  async function take(taskId: number, repo: string, b: BundleRef, commit: Sha, base: Sha, lastPushed: Sha | null): Promise<void> {
    const m = mirrorOf(repo);
    return serial(m, async () => {
      await ready(m);
      await git(['update-ref', '-d', taken(taskId)], { cwd: m });
      const copied = join(scratch, `task-${taskId}.bundle`);
      rmSync(copied, { force: true });
      try {
        await check(m, taskId, b, commit, base, lastPushed, copied);
        await git(['update-ref', taken(taskId), commit], { cwd: m });
      } catch (e) {
        refused.add(m);
        if (e instanceof BundleRefused) log.warn('bundle refused', { taskId, repo, reason: e.reason, detail: e.message });
        throw e;
      } finally { rmSync(copied, { force: true }); }
    });
  }

  async function push(taskId: number, repo: string, branch: string, allowed: () => boolean = () => true): Promise<Sha> {
    own(taskId, branch);
    const m = mirrorOf(repo); const url = remoteOf(repo);
    return serial(m, async () => {
      await ready(m);
      const commit = await git(['rev-parse', '--verify', '--quiet', `${taken(taskId)}^{commit}`], { cwd: m }).then((s) => s.trim(), () => '');
      if (commit === '') throw new Error(`Task ${taskId} has no checked bundle to push`);
      // The SHA read above, not the ref, so what is pushed is what was checked. A branch that moved on GitHub refuses it: no force.
      const net = await network(repo, m);
      if (!allowed()) throw new GuardRefused('github_write');
      await git(['push', '--', url, `${commit}:refs/heads/${branch}`], net).catch((e: unknown) => {
        if (e instanceof GitError && e.code > 0 && /\[(?:remote )?rejected\]/.test(e.stderr)) throw new PushRefused(branch);
        throw e;
      });
      // What GitHub now holds, so the pushed commit stays in the mirror whatever the next take drops, and no prune removes it.
      await git(['update-ref', `refs/heads/${branch}`, commit], { cwd: m });
      log.info('bundle pushed', { taskId, repo, commit });
      return commit;
    });
  }

  async function scan(taskId: number, repo: string, since: Sha, hits: (text: string) => string[]): Promise<string[]> {
    const m = mirrorOf(repo);
    const range = `${since}..${taken(taskId)}`;
    const found: string[] = [];
    const add = (sha: string, where: string, text: string) => { const h = hits(text); if (h.length) found.push(`Commit ${sha.slice(0, 7)}: ${where} ${h.join(', and ')}`); };
    try {
      await serial(m, async () => {
        const local = { cwd: m, timeoutMs };
        // NUL ends each commit's record: a message may hold any other character. No textconv or external diff: a .gitattributes in a
        // commit names only drivers this mirror's config has, and it has none, but nothing in a bundle gets to choose.
        // The author's and committer's names and emails, which git keeps on one line each, go to GitHub too: a session can set them.
        for (const rec of (await git(['log', '-z', '--format=%H%n%an %ae %cn %ce%n%B', range, '--'], local)).split('\0').filter((r) => r !== '')) {
          const [sha = '', who = ''] = rec.split('\n', 2);
          add(sha, 'its author or committer holds', who);
          add(sha, 'its message holds', rec.slice(sha.length + who.length + 2));
        }
        // A file's header runs from its diff line to its first hunk, so an added line that starts with ++ is never taken for one. A merge
        // commit is diffed against its first parent, so what it adds itself, in a conflict's resolution say, is read too. Each changed file's
        // name goes to GitHub as well, so its diff line is scanned too.
        let sha = '', file = '', line = 0, header = false;
        const diff = await git(['log', '-p', '--diff-merges=first-parent', '--format=%x00%H', '--unified=0', '--no-color', '--no-ext-diff', '--no-textconv', '--no-renames', range, '--'], local);
        for (const l of diff.split('\n')) {
          if (l.startsWith('\0')) { sha = l.slice(1); header = false; continue; }
          if (l.startsWith('diff --git ')) { // every changed file has this line, an empty or a binary one too, which gets no +++ line
            header = true;
            const names = l.slice('diff --git '.length);
            add(sha, `the name of ${redactAndCut(names.replace(/^"?a\/.*? "?b\//, '').replace(/"$/, ''), FILE_NAME_SHOWN)} holds`, names);
            continue;
          }
          const hunk = /^@@ -\S+ \+(\d+)/.exec(l);
          if (hunk) { line = Number(hunk[1]); header = false; continue; }
          if (header) { if (l.startsWith('+++ ')) file = redactAndCut(l.slice(4).replace(/^b\//, ''), FILE_NAME_SHOWN); continue; } // the card shows it
          if (l.startsWith('+')) add(sha, `${file}, line ${line++}, holds`, l.slice(1));
        }
      });
    } catch (e) {
      log.warn('the scan before a push failed', { taskId, repo, error: e instanceof Error ? e.name : 'unknown' });
      return [`The new commits since ${since.slice(0, 7)} could not be scanned`];
    }
    return found.length > SCAN_FINDINGS_MAX ? [...found.slice(0, SCAN_FINDINGS_MAX), `And ${found.length - SCAN_FINDINGS_MAX} more`] : found;
  }

  async function forget(taskId: number): Promise<void> {
    rmSync(join(inboundDir, `task-${taskId}`), { recursive: true, force: true });
    const mirrors = existsSync(repos) ? readdirSync(repos).flatMap((o) => readdirSync(join(repos, o)).map((r) => join(repos, o, r))) : [];
    for (const m of mirrors) {
      await serial(m, async () => { for (const r of [taken(taskId), `refs/heads/agent/task-${taskId}`]) await git(['update-ref', '-d', r], { cwd: m }); });
    }
  }

  async function ahead(taskId: number, repo: string, branch: string, since: Sha): Promise<Sha | null> {
    own(taskId, branch);
    const m = mirrorOf(repo); const url = remoteOf(repo); const head = `refs/heads/${branch}`;
    return serial(m, async () => {
      await ready(m);
      const net = await network(repo, m);
      const tip = (await git(['ls-remote', '--', url, head], net)).split('\t')[0]!.trim();
      if (tip === '' || tip === since) return null;
      await git(['update-ref', '-d', head], { cwd: m }); // fetched again, as in inbound, so no refspec needs a +
      await git(['fetch', '--no-tags', '--no-write-fetch-head', '--no-recurse-submodules', '--', url, `${head}:${head}`], net);
      return git(['merge-base', '--is-ancestor', since, tip], { cwd: m, timeoutMs })
        .then(() => tip, (e: unknown) => { if (e instanceof GitError && e.code === 1) return null; throw e; });
    });
  }

  // Safe at any time: every live object is held by a ref (main, the base, each task's branch at its last push, each accepted bundle).
  async function prune(): Promise<void> {
    for (const m of [...refused]) {
      refused.delete(m); // a take that fails while this runs marks it again
      // In the mirror's queue: no fetch writes objects meanwhile. One that fails is tried again at the next prune.
      await serial(m, () => git(['gc', '--quiet', '--prune=now'], { cwd: m, timeoutMs })).catch((e: unknown) => { refused.add(m); throw e; });
    }
  }

  return { inbound, take, push, scan, forget, ahead, prune };
}
