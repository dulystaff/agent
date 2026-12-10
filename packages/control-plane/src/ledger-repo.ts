// Files in the owner's private ledger repo, written with the repo's deploy key. A bare clone and no working tree: no checkout, and so no
// filter or hook, ever runs. A commit is built from objects and pushed by its hash, and no local branch is moved, so only the remote's
// main says what is done. A crash at any point leaves a loose object that nothing points to, and the next write starts again from the remote.
import { existsSync, mkdirSync, rmSync } from 'node:fs';
import { dirname, isAbsolute, join } from 'node:path';
import type { Config } from './config.ts';
import { git, GitError, type GitOptions } from './git.ts';
import type { Log } from './log.ts';
import type { Guard } from './ports.ts';

export interface LedgerRepo {
  // The file as it is on the remote's main now; null when there is none, or when the repo has no main yet. Throws when the remote cannot be read.
  read(path: string): Promise<string | null>;
  // `change` gets a reader of the files on the remote's main and returns the files to write, whole. It may run more than once, so it
  // must give the same answer each time. False when nothing was written: the guard said no, the remote could not be reached, or the push
  // was refused (the remote moved, or someone made main first). The next write starts again from the remote. A repo with no main gets one:
  // the first write makes a root commit, and creating a branch is not a forced push.
  write(change: (read: (path: string) => string | null) => Record<string, string>, message: string): Promise<boolean>;
  // What main's history says about `path`, oldest first. This is the mark that tells a copy that was cut back from one that is behind.
  // removed: the commits, on any line of the history and on every edge of a merge, that took lines out of it (cut it back, rewrote a line, or deleted it).
  // merges: the merge commits. Our writer only ever adds a commit on top of the tip, so main is a straight line, and a merge was made by someone else:
  // a merge -s ours puts a cut on a commit where the file was already shorter, and a first-parent log never sees it.
  // Null when the remote cannot be read now.
  // Limit: a forced push that rewrites the history takes this evidence with it. Only blocking force pushes on the ledger repo's main stops that,
  // and GitHub Free does not offer that for a private personal repo.
  history(path: string): Promise<{ removed: string[]; merges: string[] } | null>;
}

interface Item { mode: string; type: string; sha: string }
type Dir = Map<string, Item | Dir>;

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

// `dir` is a folder this module owns, with an absolute path and no `:` in it (the path goes in GIT_CEILING_DIRECTORIES, which splits on `:`).
// The clone is `<dir>/clone`, and only that is ever removed.
export function createLedgerRepo(deps: { config: Config; guard: Guard; log: Log; dir: string }): LedgerRepo {
  const { config, guard, log, dir } = deps;
  if (!isAbsolute(dir) || dir.includes(':')) throw new Error('ledger repo: dir must be an absolute path with no ":" in it');
  const url = config.ledgerRepo.url;
  const clone = join(dir, 'clone');
  // Every git call is told not to look for a repo above the folder it runs in, because git stops at a ceiling only when it would climb
  // into it: a call in the clone has `dir` as its ceiling, so it looks in the clone and nowhere else (a damaged clone is no repo, and git
  // does not go on to a repo that holds `dir` and write into it), and the ls-remote call runs in `dir`, whose ceiling is its parent, so it
  // looks in `dir` alone, which holds no .git. And no replace ref is read: a replacement of a commit would show other files in its place.
  const o = (extra: Partial<GitOptions> = {}, cwd: string = clone): GitOptions =>
    ({ cwd, sshKey: config.ledgerRepo.deployKeyFile, knownHosts: config.knownHostsFile, ...extra, env: { GIT_CEILING_DIRECTORIES: dirname(cwd), GIT_NO_REPLACE_OBJECTS: '1', ...extra.env } });
  const asAgent = { GIT_AUTHOR_NAME: config.agentName, GIT_AUTHOR_EMAIL: `${config.github.account}@users.noreply.github.com`,
    GIT_COMMITTER_NAME: config.agentName, GIT_COMMITTER_EMAIL: `${config.github.account}@users.noreply.github.com` };

  // One git call at a time on the clone: two fetches would write FETCH_HEAD over each other.
  let tail: Promise<unknown> = Promise.resolve();
  const serial = <T>(fn: () => Promise<T>): Promise<T> => { const p = tail.then(fn); tail = p.catch(() => {}); return p; };

  // The clone is only a cache, and the remote is the truth. A git step on the clone that fails means the clone is damaged (a crash, a full
  // disk, a stray edit): it is removed, and the next call makes a new one.
  const wipe = () => { try { rmSync(clone, { recursive: true, force: true }); } catch { /* it cannot be removed now: the next call tries again, and the error that led here goes up */ } };
  const local = (args: string[], extra: Partial<GitOptions> = {}): Promise<string> =>
    git(args, o(extra)).catch((e: unknown) => { if (e instanceof GitError) wipe(); throw e; });

  // Fetches main by URL: no remote-tracking ref is written, so a crash cannot leave a lock file behind that blocks the next fetch.
  // base is null when the remote answers and has no main. The branch is always named in full, refs/heads/main: a bare `main` is picked by
  // git's ref rules, where refs/main and then refs/tags/main come before refs/heads/main, and a tag is not a forced push.
  // A fetch that fails is told apart by ls-remote, run in `dir` and not in the clone, so that a damaged clone cannot make it fail too:
  // no answer, and the remote is away (the clone is fine, the error goes up); an answer with a main, and the clone is what failed (it is
  // removed, and the error goes up). ls-remote matches a pattern by its tail, so the lines are read, and only a ref that is exactly
  // refs/heads/main counts.
  async function fetchBase(): Promise<{ base: string | null; files: Map<string, Item> }> {
    mkdirSync(clone, { recursive: true, mode: 0o700 });
    if (!existsSync(join(clone, 'HEAD'))) await local(['init', '--bare', '-b', 'main', '.']);
    try {
      await git(['fetch', '--no-tags', '--', url, 'refs/heads/main'], o());
    } catch (e) {
      if (!(e instanceof GitError)) throw e;
      const heads = await git(['ls-remote', '--heads', '--', url, 'refs/heads/main'], o({}, dir));
      if (!heads.split('\n').some((l) => l.split('\t')[1] === 'refs/heads/main')) return { base: null, files: new Map() };
      wipe();
      throw e;
    }
    const base = (await local(['rev-parse', '--verify', 'FETCH_HEAD^{commit}'])).trim();
    const files = new Map<string, Item>();
    for (const rec of (await local(['ls-tree', '-r', '-z', base])).split('\0')) {
      const m = /^(\d+) (\w+) ([0-9a-f]+)\t([^]*)$/.exec(rec);
      if (m) files.set(m[4]!, { mode: m[1]!, type: m[2]!, sha: m[3]! });
    }
    return { base, files };
  }
  const textOf = async (files: Map<string, Item>, path: string): Promise<string | null> => {
    const f = files.get(path);
    return f?.type === 'blob' ? local(['cat-file', 'blob', f.sha]) : null;
  };
  // Trees bottom up, through mktree. --missing: a submodule's commit is not in this clone, and is left as it was.
  const treeOf = async (d: Dir): Promise<string> => {
    const lines: string[] = [];
    for (const [name, v] of d) lines.push(v instanceof Map ? `040000 tree ${await treeOf(v)}\t${name}\0` : `${v.mode} ${v.type} ${v.sha}\t${name}\0`);
    return (await local(['mktree', '-z', '--missing'], { input: lines.join('') })).trim();
  };

  return {
    read: (path) => serial(async () => {
      if (!guard.allows('ledger_repo')) throw new Error('ledger repo: not allowed now');
      return textOf((await fetchBase()).files, path);
    }),
    history: (path) => serial(async () => {
      if (!guard.allows('ledger_repo')) return null;
      try {
        const { base } = await fetchBase();
        if (base === null) return { removed: [], merges: [] };
        const merges = (await local(['rev-list', '--merges', '--topo-order', '--reverse', base])).split('\n').filter((l) => l !== '');
        // --full-history --diff-merges=separate: a merge is diffed against each of its parents, so every edge into the tip is read, not only the first.
        // --numstat: the second number is the lines a commit took out. A rewritten line is one out and one in. A binary file shows '-'.
        const out = await local(['log', '--full-history', '--diff-merges=separate', '--topo-order', '--no-renames', '--numstat', '--format=%H', base, '--', path], { env: { GIT_LITERAL_PATHSPECS: '1' } });
        const found: string[] = [];
        let sha = '';
        for (const line of out.split('\n')) {
          if (/^[0-9a-f]{40,64}$/.test(line)) { sha = line; continue; }
          const taken = /^(?:\d+|-)\t(\d+|-)\t/.exec(line)?.[1];
          if (taken !== undefined && taken !== '0' && !found.includes(sha)) found.push(sha);
        }
        return { removed: found.reverse(), merges };
      } catch (e) {
        if (!(e instanceof GitError)) throw e;
        log.warn('ledger repo: the history of a file could not be read', { error: e.message });
        return null;
      }
    }),
    write: (change, message) => serial(async () => {
      if (!guard.allows('ledger_repo')) return false;
      try {
        const { base, files } = await fetchBase();
        const loaded = new Map<string, string | null>();
        let changes: Record<string, string>;
        for (;;) { // change reads synchronously, so a file it asks for that is not loaded yet is loaded, and change runs again
          const missed = new Set<string>();
          changes = change((p) => { if (loaded.has(p)) return loaded.get(p) ?? null; missed.add(p); return null; });
          if (missed.size === 0) break;
          for (const p of missed) loaded.set(p, await textOf(files, p));
        }
        const root: Dir = new Map();
        for (const [p, item] of files) put(root, p, item);
        let changed = false;
        for (const [p, content] of Object.entries(changes)) {
          checkPath(p);
          const sha = (await local(['hash-object', '-w', '--no-filters', '--stdin'], { input: content })).trim();
          put(root, p, { mode: '100644', type: 'blob', sha });
          if (files.get(p)?.sha !== sha) changed = true;
        }
        if (!changed) return true;
        const commit = (await local(['commit-tree', await treeOf(root), ...(base === null ? [] : ['-p', base]), '-m', message], { env: asAgent })).trim();
        await git(['push', '--', url, `${commit}:refs/heads/main`], o()); // a refused push throws; the commit is left unreferenced
        return true;
      } catch (e) {
        if (!(e instanceof GitError)) throw e;
        log.warn('ledger repo: a write did not reach the remote', { error: e.message });
        return false;
      }
    }),
  };
}
