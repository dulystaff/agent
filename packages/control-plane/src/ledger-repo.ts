// Files in the owner's private ledger repo, written with the repo's deploy key. Bare clones and no working tree: no checkout, and so no
// filter or hook, ever runs. A commit is built from objects and pushed by its hash, and no local branch is moved, so only the remote's
// main says what is done. A crash at any point leaves a loose object that nothing points to, and the next write starts again from the remote.
//
// git picks a ref from a name by its ref rules, even from a full name, so the remote's main is never named to git. One ls-remote lists
// every ref, main is the line whose name is exactly refs/heads/main, and its commit is fetched by its hash. git.ts sets
// GIT_CONFIG_NOSYSTEM=1 and GIT_CONFIG_GLOBAL=/dev/null on every call, so no system or user config (url.insteadOf, a credential helper) applies.
//
// One LedgerRepo works on one branch: main unless another is named (the heartbeat has its own). "main" below means that branch, and
// every rule holds for it by its own name. Every git call is killed after GIT_TIMEOUT_MS, so a hung remote cannot hold the queue.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import type { Config } from './config.ts';
import { GIT_TIMEOUT_MS } from './constants.ts';
import { git, GitError, type GitOptions } from './git.ts';
import type { Log } from './log.ts';
import type { Guard } from './ports.ts';

export interface LedgerRepo {
  // The file as it is on the remote's main now; null when there is none, or when the repo has no main yet. Throws when the remote cannot be read.
  read(path: string): Promise<string | null>;
  // `change` gets a reader of the files on the remote's main and returns the files to write, whole. It may run more than once, so it
  // must give the same answer each time. False when nothing was written: the guard said no, the remote could not be reached, the remote
  // has a ref that git could take for main (history names it), or the push was refused (the remote moved, or someone made main first).
  // The next write starts again from the remote. A repo with no main gets one: the first write makes a root commit, and creating a
  // branch is not a forced push.
  write(change: (read: (path: string) => string | null) => Record<string, string>, message: string): Promise<boolean>;
  // What the remote says about `path`, oldest first. This is the mark that tells a copy that was cut back from one that is behind.
  // removed: the commits, on any line of main's history and on every edge of a merge, that took lines out of it (cut it back, rewrote a
  // line, or deleted it).
  // merges: the merge commits in main's history. Our writer only ever adds a commit on top of the tip, so main is a straight line, and a
  // merge was made by someone else: a merge -s ours puts a cut on a commit where the file was already shorter, and a first-parent log never sees it.
  // decoys: the remote's refs, other than main, that git's ref rules could take for main or refs/heads/main (see DECOY).
  // Null when the remote cannot be read now.
  // Limit: a forced push that rewrites the history takes this evidence with it. Only blocking force pushes on the ledger repo's main stops that,
  // and GitHub Free does not offer that for a private personal repo.
  history(path: string): Promise<{ removed: string[]; merges: string[]; decoys: string[] } | null>;
}

interface Item { mode: string; type: string; sha: string }
type Dir = Map<string, Item | Dir>;

// A ref that git's ref rules can take for `main` (main, refs/main, refs/tags/main, refs/remotes/main, refs/remotes/main/HEAD) or for
// `refs/heads/main` (refs/refs/heads/main, refs/tags/..., refs/heads/..., refs/remotes/... and .../HEAD). Any other ref whose name ends
// in /refs/heads/main counts too. A push to refs/heads/main is refused as ambiguous beside some of these, and with no main a fetch reads them.
// The same for another branch, by its name. A branch name is lower case letters, digits and hyphens, so it needs no escaping here.
const BRANCH = /^[a-z][a-z0-9-]*$/;
const decoyOf = (b: string) => new RegExp(`^(?:${b}|refs/${b}|refs/tags/${b}|refs/remotes/${b}(?:/HEAD)?|.+/refs/heads/${b}(?:/HEAD)?)$`);
// The config the kept clone is given when it is made. A clone's own config can send a push to another URL or name a program to run, and a
// commondir file makes git read another folder's config, so a clone with any other config, or with a commondir file, is not used.
const CLONE_CONFIG = '[core]\n\trepositoryformatversion = 0\n\tbare = true\n';

// A path to write comes from the code, never from outside: still, nothing may write above the repo or into .git.
function checkPath(path: string): void {
  if (path.split('/').some((p) => p === '' || p === '.' || p === '..' || p.toLowerCase() === '.git' || /[\0\n]/.test(p))) throw new Error(`ledger repo: ${JSON.stringify(path)} is not a path inside the repo`);
}

// Puts a file in the tree. A file may not become a folder, nor a folder a file.
function put(root: Dir, path: string, item: Item): void {
  const parts = path.split('/');
  let dir = root;
  for (const p of parts.slice(0, -1)) {
    const next = dir.get(p) ?? new Map<string, Item | Dir>();
    if (!(next instanceof Map)) throw new Error(`ledger repo: ${JSON.stringify(path)}: ${p} is a file`);
    dir.set(p, next);
    dir = next;
  }
  const name = parts[parts.length - 1]!;
  if (dir.get(name) instanceof Map) throw new Error(`ledger repo: ${JSON.stringify(path)} is a folder`);
  dir.set(name, item);
}

const remove = (path: string) => { try { rmSync(path, { recursive: true, force: true }); } catch { /* it cannot be removed now: the next call tries again */ } };

// `dir` is a folder this module owns, with an absolute path and no `:` in it (the path goes in GIT_CEILING_DIRECTORIES, which splits on `:`).
// It is made on first use, and from then on only its real path is used, so `<d>/.`, `<d>/x/..` and a symlink to `<d>` all behave as `<d>`.
// Inside it: `clone`, the clone writes reuse, and a new folder for each read and each ls-remote, removed after it. Two LedgerRepos never
// share a dir. `branch` is the one branch this LedgerRepo reads and writes: main when none is named.
export function createLedgerRepo(deps: { config: Config; guard: Guard; log: Log; dir: string; branch?: string }): LedgerRepo {
  const { config, guard, log, dir } = deps;
  const branch = deps.branch ?? 'main';
  if (!BRANCH.test(branch)) throw new Error('ledger repo: a branch name is lower case letters, digits and hyphens');
  const DECOY = decoyOf(branch);
  if (!isAbsolute(dir) || dir.includes(':')) throw new Error('ledger repo: dir must be an absolute path with no ":" in it');
  const url = config.ledgerRepo.url;
  let made: { home: string; clone: string } | undefined;
  const at = (): { home: string; clone: string } => {
    if (made) return made;
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const home = realpathSync(dir);
    if (home.includes(':')) throw new Error('ledger repo: dir must be an absolute path with no ":" in it');
    return made = { home, clone: join(home, 'clone') };
  };
  // Every call runs in a folder directly inside home, with home as the ceiling, so git looks for a repo in that folder and nowhere above it.
  // A call on a clone also names it in GIT_DIR, so git does not look for a repo at all (a `.git` planted in the clone is not followed).
  // No replace ref is read: a replacement of a commit would show other files in its place.
  const o = (cwd: string, extra: Partial<GitOptions> = {}, repo = true): GitOptions =>
    ({ cwd, sshKey: config.ledgerRepo.deployKeyFile, knownHosts: config.knownHostsFile, timeoutMs: GIT_TIMEOUT_MS, ...extra,
      env: { GIT_CEILING_DIRECTORIES: at().home, GIT_NO_REPLACE_OBJECTS: '1', ...(repo ? { GIT_DIR: cwd } : {}), ...extra.env } });
  const asAgent = { GIT_AUTHOR_NAME: config.agentName, GIT_AUTHOR_EMAIL: `${config.github.account}@users.noreply.github.com`,
    GIT_COMMITTER_NAME: config.agentName, GIT_COMMITTER_EMAIL: `${config.github.account}@users.noreply.github.com` };

  // One call at a time: two writes would race on the kept clone.
  let tail: Promise<unknown> = Promise.resolve();
  const serial = <T>(fn: () => Promise<T>): Promise<T> => { const p = tail.then(fn); tail = p.catch(() => {}); return p; };

  // A clone is only a cache, and the remote is the truth. A git step on a clone that fails means the clone is damaged (a crash, a full
  // disk, a stray edit): it is removed, and the next call makes a new one.
  const run = (repo: string, args: string[], extra: Partial<GitOptions> = {}): Promise<string> =>
    git(args, o(repo, extra)).catch((e: unknown) => { if (e instanceof GitError) remove(repo); throw e; });

  // main's commit, and the decoys, from one ls-remote with no pattern. It runs in an empty folder made for it, so no repo's config
  // applies to it. Throws GitError when the remote cannot be read: that is how an unreachable remote is told apart from one with no main.
  async function remote(): Promise<{ main: string | null; decoys: string[] }> {
    const empty = mkdtempSync(join(at().home, 'ls-'));
    try {
      let main: string | null = null;
      const decoys: string[] = [];
      for (const line of (await git(['ls-remote', '--', url], o(empty, {}, false))).split('\n')) {
        if (line === '') continue;
        const m = /^([0-9a-f]{40}|[0-9a-f]{64})\t([^\t]+)$/.exec(line);
        if (!m) throw new GitError('ls-remote', -1, 'a line that is not a hash, a tab and a ref name');
        const name = m[2]!.replace(/\^\{\}$/, ''); // a tag's peeled line
        if (m[2] === `refs/heads/${branch}`) main = m[1]!;
        else if (DECOY.test(name) && !decoys.includes(name)) decoys.push(name);
      }
      return { main, decoys };
    } finally { remove(empty); }
  }
  // Fetches the commit by its hash, never by a name, and refuses unless FETCH_HEAD is that commit.
  async function fetchCommit(repo: string, sha: string, shallow: boolean): Promise<void> {
    await run(repo, ['fetch', '--no-tags', ...(shallow ? ['--depth=1'] : []), '--', url, sha]);
    if ((await run(repo, ['rev-parse', '--verify', 'FETCH_HEAD^{commit}'])).trim() !== sha) {
      remove(repo);
      throw new GitError('fetch', -1, 'FETCH_HEAD is not the commit ls-remote named');
    }
  }
  // Reads run in a new clone made for them and removed after, so nothing planted in an old clone (info/grafts, shallow, a commit-graph,
  // its config) can change what they read. A file read needs only main's tip, so it fetches one commit deep.
  async function fresh<T>(sha: string, shallow: boolean, fn: (repo: string) => Promise<T>): Promise<T> {
    const repo = mkdtempSync(join(at().home, 'read-'));
    try {
      await run(repo, ['init', '--bare', '-b', 'main']);
      await fetchCommit(repo, sha, shallow);
      return await fn(repo);
    } finally { remove(repo); }
  }
  // The clone writes reuse, so a write fetches only what is new. Its config is checked before each write (see CLONE_CONFIG).
  async function keptClone(): Promise<string> {
    const { clone } = at();
    mkdirSync(clone, { recursive: true, mode: 0o700 });
    if (!existsSync(join(clone, 'HEAD'))) {
      await run(clone, ['init', '--bare', '-b', 'main']);
      writeFileSync(join(clone, 'config'), CLONE_CONFIG);
    }
    let ours = false;
    try { ours = readFileSync(join(clone, 'config'), 'utf8') === CLONE_CONFIG && !existsSync(join(clone, 'commondir')); } catch { /* no config */ }
    if (!ours) { remove(clone); throw new GitError('fetch', -1, 'the clone was changed outside the control plane, so it was removed'); }
    return clone;
  }
  const filesOf = async (repo: string, sha: string): Promise<Map<string, Item>> => {
    const files = new Map<string, Item>();
    for (const rec of (await run(repo, ['ls-tree', '-r', '-z', sha])).split('\0')) {
      const m = /^(\d+) (\w+) ([0-9a-f]+)\t([^]*)$/.exec(rec);
      if (m) files.set(m[4]!, { mode: m[1]!, type: m[2]!, sha: m[3]! });
    }
    return files;
  };
  const textOf = async (repo: string, files: Map<string, Item>, path: string): Promise<string | null> => {
    const f = files.get(path);
    return f?.type === 'blob' ? run(repo, ['cat-file', 'blob', f.sha]) : null;
  };
  // Trees bottom up, through mktree. --missing: a submodule's commit is not in this clone, and is left as it was.
  const treeOf = async (repo: string, d: Dir): Promise<string> => {
    const lines: string[] = [];
    for (const [name, v] of d) lines.push(v instanceof Map ? `040000 tree ${await treeOf(repo, v)}\t${name}\0` : `${v.mode} ${v.type} ${v.sha}\t${name}\0`);
    return (await run(repo, ['mktree', '-z', '--missing'], { input: lines.join('') })).trim();
  };

  return {
    read: (path) => serial(async () => {
      if (!guard.allows('ledger_repo')) throw new Error('ledger repo: not allowed now');
      const { main } = await remote();
      return main === null ? null : fresh(main, true, async (repo) => textOf(repo, await filesOf(repo, main), path));
    }),
    history: (path) => serial(async () => {
      if (!guard.allows('ledger_repo')) return null;
      try {
        const { main, decoys } = await remote();
        if (main === null) return { removed: [], merges: [], decoys };
        return await fresh(main, false, async (repo) => {
          const merges = (await run(repo, ['rev-list', '--merges', '--topo-order', '--reverse', main])).split('\n').filter((l) => l !== '');
          // --full-history --diff-merges=separate: a merge is diffed against each of its parents, so every edge into the tip is read, not only the first.
          // --numstat: the second number is the lines a commit took out. A rewritten line is one out and one in. A binary file shows '-'.
          const out = await run(repo, ['log', '--full-history', '--diff-merges=separate', '--topo-order', '--no-renames', '--numstat', '--format=%H', main, '--', path], { env: { GIT_LITERAL_PATHSPECS: '1' } });
          const found: string[] = [];
          let sha = '';
          for (const line of out.split('\n')) {
            if (/^[0-9a-f]{40,64}$/.test(line)) { sha = line; continue; }
            const taken = /^(?:\d+|-)\t(\d+|-)\t/.exec(line)?.[1];
            if (taken !== undefined && taken !== '0' && !found.includes(sha)) found.push(sha);
          }
          return { removed: found.reverse(), merges, decoys };
        });
      } catch (e) {
        if (!(e instanceof GitError)) throw e;
        log.warn('ledger repo: the history of a file could not be read', { error: e.message });
        return null;
      }
    }),
    write: (change, message) => serial(async () => {
      if (!guard.allows('ledger_repo')) return false;
      try {
        const { main, decoys } = await remote();
        if (decoys.length > 0) { log.warn(`ledger repo: a ref could be taken for ${branch}, so nothing is pushed`, { refs: decoys.join(' ') }); return false; }
        const clone = await keptClone();
        let files = new Map<string, Item>();
        if (main !== null) { await fetchCommit(clone, main, false); files = await filesOf(clone, main); }
        const loaded = new Map<string, string | null>();
        let changes: Record<string, string>;
        for (;;) { // change reads synchronously, so a file it asks for that is not loaded yet is loaded, and change runs again
          const missed = new Set<string>();
          changes = change((p) => { if (loaded.has(p)) return loaded.get(p) ?? null; missed.add(p); return null; });
          if (missed.size === 0) break;
          for (const p of missed) loaded.set(p, await textOf(clone, files, p));
        }
        const root: Dir = new Map();
        for (const [p, item] of files) put(root, p, item);
        let changed = false;
        for (const [p, content] of Object.entries(changes)) {
          checkPath(p);
          const sha = (await run(clone, ['hash-object', '-w', '--no-filters', '--stdin'], { input: content })).trim();
          put(root, p, { mode: '100644', type: 'blob', sha });
          if (files.get(p)?.sha !== sha) changed = true;
        }
        if (!changed) return true;
        const commit = (await run(clone, ['commit-tree', await treeOf(clone, root), ...(main === null ? [] : ['-p', main]), '-m', message], { env: asAgent })).trim();
        // Pushed only after the ls-remote above showed no decoy, so git has no other ref to take refs/heads/main for. A refused push
        // throws, and the commit is left unreferenced.
        await git(['push', '--', url, `${commit}:refs/heads/${branch}`], o(clone));
        return true;
      } catch (e) {
        if (!(e instanceof GitError)) throw e;
        log.warn('ledger repo: a write did not reach the remote', { error: e.message });
        return false;
      }
    }),
  };
}
