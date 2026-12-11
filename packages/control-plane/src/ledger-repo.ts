// Files in the owner's private ledger repo, written with the repo's deploy key. Bare clones and no working tree: no checkout, and so no
// filter or hook, ever runs. Every call runs in a new folder made for it and removed after it, so nothing is kept between calls, and
// nothing planted or left in the module's folder can change what is read, written or pushed. A write fetches only the tip it builds on
// (one commit deep), makes its commit from objects on top, and pushes it by its hash: the remote already has the parent, so nothing more
// is needed. No local branch is moved, so only the remote's main says what is done. A crash at any point leaves at most a folder that
// nothing uses, and the next call starts again from the remote.
//
// git picks a ref from a name by its ref rules, even from a full name, so the remote's main is never named to git. One ls-remote lists
// every ref, main is the line whose name is exactly refs/heads/main, and its commit is fetched by its hash. git.ts sets
// GIT_CONFIG_NOSYSTEM=1 and GIT_CONFIG_GLOBAL=/dev/null on every call, so no system or user config (url.insteadOf, a credential helper) applies.
//
// One LedgerRepo works on one branch: main unless another is named (the heartbeat has its own). "main" below means that branch, and
// every rule holds for it by its own name. Every git call is killed after GIT_TIMEOUT_MS, so a hung remote cannot hold the queue.
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import type { Config } from './config.ts';
import { GIT_TIMEOUT_MS } from './constants.ts';
import { git, GitError, type GitOptions } from './git.ts';
import type { Log } from './log.ts';
import type { Guard } from './ports.ts';

export interface LedgerRepo {
  readonly branch: string; // the one branch it reads and writes ("main" below)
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

// Who the commits are by, from the identity: never a GitHub login guessed from the agent's name, which could be a stranger's.
// Path A: the App's bot, at GitHub's own address for it (account is <slug>[bot]): its bot user's ID, a +, and the login; the login alone when
// setup could not read the ID, as no person can hold a [bot] login. Before the App: the agent's name at a reserved domain, which can be no
// one's. Path B: the machine account.
function authorOf(config: Config): { name: string; email: string } {
  const { identity, account, app } = config.github;
  if (identity === 'account') return { name: config.agentName, email: `${account}@users.noreply.github.com` };
  // joined: a force-push scan refuses "+" then "${"
  if (app) return { name: account, email: `${app.botId === undefined ? account : [app.botId, account].join('+')}@users.noreply.github.com` };
  return { name: config.agentName, email: `${config.agentName.toLowerCase().replace(/[^a-z0-9-]/g, '') || 'agent'}@noreply.invalid` };
}

const remove = (path: string) => { try { rmSync(path, { recursive: true, force: true }); } catch { /* it cannot be removed now: it stays, and is never used */ } };

// `dir` is a folder this module owns, with an absolute path and no `:` in it (the path goes in GIT_CEILING_DIRECTORIES, which splits on `:`).
// It is made on first use, and from then on only its real path is used, so `<d>/.`, `<d>/x/..` and a symlink to `<d>` all behave as `<d>`.
// Inside it: a new folder for each read, each write and each ls-remote, removed after it. Anything else there (a clone an earlier
// version kept) is never used, and left alone. Two LedgerRepos never share a dir. `branch` is the one branch this LedgerRepo reads and
// writes: main when none is named. `gitTimeoutMs`: every git call is killed after this long (GIT_TIMEOUT_MS unless a test names another).
export function createLedgerRepo(deps: { config: Config; guard: Guard; log: Log; dir: string; branch?: string; gitTimeoutMs?: number }): LedgerRepo {
  const { config, guard, log, dir } = deps;
  const branch = deps.branch ?? 'main';
  if (!BRANCH.test(branch)) throw new Error('ledger repo: a branch name is lower case letters, digits and hyphens');
  const DECOY = decoyOf(branch);
  if (!isAbsolute(dir) || dir.includes(':')) throw new Error('ledger repo: dir must be an absolute path with no ":" in it');
  const url = config.ledgerRepo.url;
  let home: string | undefined;
  const at = (): string => {
    if (home) return home;
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const real = realpathSync(dir);
    if (real.includes(':')) throw new Error('ledger repo: dir must be an absolute path with no ":" in it');
    return home = real;
  };
  // Every call runs in a folder directly inside home, with home as the ceiling, so git looks for a repo in that folder and nowhere above it.
  // A call on a repo folder also names it in GIT_DIR, so git does not look for a repo at all (a `.git` planted there is not followed).
  // No replace ref is read: a replacement of a commit would show other files in its place.
  const o = (cwd: string, extra: Partial<GitOptions> = {}, repo = true): GitOptions =>
    ({ cwd, sshKey: config.ledgerRepo.deployKeyFile, knownHosts: config.knownHostsFile, timeoutMs: deps.gitTimeoutMs ?? GIT_TIMEOUT_MS, ...extra,
      env: { GIT_CEILING_DIRECTORIES: at(), GIT_NO_REPLACE_OBJECTS: '1', ...(repo ? { GIT_DIR: cwd } : {}), ...extra.env } });
  const { name, email } = authorOf(config);
  const asAgent = { GIT_AUTHOR_NAME: name, GIT_AUTHOR_EMAIL: email, GIT_COMMITTER_NAME: name, GIT_COMMITTER_EMAIL: email };

  // One call at a time: two writes would race to push on the same tip, and the second would be refused.
  let tail: Promise<unknown> = Promise.resolve();
  const serial = <T>(fn: () => Promise<T>): Promise<T> => { const p = tail.then(fn); tail = p.catch(() => {}); return p; };
  const run = (repo: string, args: string[], extra: Partial<GitOptions> = {}): Promise<string> => git(args, o(repo, extra));

  // main's commit, and the decoys, from one ls-remote with no pattern. It runs in an empty folder made for it, so no repo's config
  // applies to it. Throws GitError when the remote cannot be read: that is how an unreachable remote is told apart from one with no main.
  async function remote(): Promise<{ main: string | null; decoys: string[] }> {
    const empty = mkdtempSync(join(at(), 'ls-'));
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
    if ((await run(repo, ['rev-parse', '--verify', 'FETCH_HEAD^{commit}'])).trim() !== sha) throw new GitError('fetch', -1, 'FETCH_HEAD is not the commit ls-remote named');
  }
  // A new bare clone made for one call, holding `sha` (one commit deep when shallow) or nothing when the branch has no commit yet, and
  // removed after it, whatever happens.
  async function fresh<T>(sha: string | null, shallow: boolean, fn: (repo: string) => Promise<T>): Promise<T> {
    const repo = mkdtempSync(join(at(), 'git-'));
    try {
      await run(repo, ['init', '--bare', '-b', 'main']);
      if (sha !== null) await fetchCommit(repo, sha, shallow);
      return await fn(repo);
    } finally { remove(repo); }
  }
  const filesOf = async (repo: string, sha: string): Promise<Map<string, Item>> => {
    const files = new Map<string, Item>();
    for (const rec of (await run(repo, ['ls-tree', '-r', '-z', sha])).split('\0')) {
      const m = /^(\d+) (\w+) ([0-9a-f]+)\t([^]*)$/.exec(rec);
      if (m) files.set(m[4]!, { mode: m[1]!, type: m[2]!, sha: m[3]! });
    }
    return files;
  };
  // shortcut: the copy is read whole, and one git call returns at most GIT_OUTPUT_LIMIT (64 MiB), about 85,000 entries; split the copy
  // into a file per month before v0.1.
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
    branch,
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
        return await fresh(main, true, async (repo) => {
          const files = main === null ? new Map<string, Item>() : await filesOf(repo, main);
          const loaded = new Map<string, string | null>();
          let changes: Record<string, string>;
          for (;;) { // change reads synchronously, so a file it asks for that is not loaded yet is loaded, and change runs again
            const missed = new Set<string>();
            changes = change((p) => { if (loaded.has(p)) return loaded.get(p) ?? null; missed.add(p); return null; });
            if (missed.size === 0) break;
            for (const p of missed) loaded.set(p, await textOf(repo, files, p));
          }
          const root: Dir = new Map();
          for (const [p, item] of files) put(root, p, item);
          let changed = false;
          for (const [p, content] of Object.entries(changes)) {
            checkPath(p);
            const sha = (await run(repo, ['hash-object', '-w', '--no-filters', '--stdin'], { input: content })).trim();
            put(root, p, { mode: '100644', type: 'blob', sha });
            if (files.get(p)?.sha !== sha) changed = true;
          }
          if (!changed) return true;
          const commit = (await run(repo, ['commit-tree', await treeOf(repo, root), ...(main === null ? [] : ['-p', main]), '-m', message], { env: asAgent })).trim();
          // Pushed only after the ls-remote above showed no decoy, so git has no other ref to take refs/heads/main for. A refused push
          // throws, and the commit goes with the folder.
          await run(repo, ['push', '--', url, `${commit}:refs/heads/${branch}`]);
          return true;
        });
      } catch (e) {
        if (!(e instanceof GitError)) throw e;
        log.warn('ledger repo: a write did not reach the remote', { error: e.message });
        return false;
      }
    }),
  };
}
