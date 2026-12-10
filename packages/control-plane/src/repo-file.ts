// A repo's .dulystaff/repo.yaml, and the files of a change. Together they give the kind of change, its risk fields and the irreversible
// set (docs/design.md, "Repos in v0.1" and "Evidence by kind of change"). Every doubt fails safe:
//   the repo file is read at the base commit, never the head, so a change cannot rewrite the rules it is judged by;
//   a diff that cannot be read in full is refused, never classified as smaller;
//   the irreversible set and the risk match any spelling of a protected path, while a kind other than behaviour needs a strict match.
import { posix } from 'node:path';
import { parse } from 'yaml';
import type { ChangeKind, Sha } from '@dulystaff/contract';
import { GITHUB_COMPARE_FILES_MAX, GITHUB_MAX_PAGES, GITHUB_PAGE_SIZE, MAX_DIFF_FILES } from './constants.ts';
import { GitHubError, type GitHub } from './github.ts';
import type { PathKey, RepoFile } from './ports.ts';

export type { PathKey, RepoFile } from './ports.ts';

const REPO_FILE = '.dulystaff/repo.yaml';
const PATH_KEYS: Record<PathKey, true> = { tests: true, docs: true, ui: true, manifests: true, lockfiles: true, migrations: true, auth: true };
const TOP_KEYS = new Set(['test', 'new_tests', 'docs_build', 'preview', 'design_tokens', 'paths']);
const SHA = /^[0-9a-f]{40}$/; // shortcut: SHA-1 only; add the 64-character form when GitHub serves SHA-256 repos
const repoOk = (repo: string) => /^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/.test(repo) && !/\/\.{1,2}$/.test(repo);

export class RepoFileError extends Error {
  problems: string[];
  constructor(problems: string[]) { super(`the repo file is refused: ${problems.join('; ')}`); this.name = new.target.name; this.problems = problems; }
}
export class DiffError extends Error {
  constructor(message: string) { super(message); this.name = new.target.name; }
}

const isMap = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
// A glob that starts at the repo root. GitHub lists paths with no leading / or ./ and no . or .. segment, so any other glob never
// matches, and a protected path written that way would be switched off without a word.
const fromRoot = (g: string) => g !== '' && !g.startsWith('/') && !g.split('/').some((s) => s === '.' || s === '..');

// Throws RepoFileError listing every problem. `test` and all seven path keys are required (an empty list is allowed); an unknown key,
// at the top or under paths, is an error, so a misspelt key never silently leaves a path out.
export function parseRepoFile(text: string): RepoFile {
  let doc: unknown;
  try { doc = parse(text); } catch (e) { throw new RepoFileError([`it is not valid YAML: ${(e as Error).message.split('\n')[0]}`]); }
  if (!isMap(doc)) throw new RepoFileError(['it must be a mapping of keys to values']);
  const map = doc; const problems: string[] = [];
  for (const k of Object.keys(map)) if (!TOP_KEYS.has(k)) problems.push(`unknown key ${k}`);
  const command = (key: string, required: boolean): string | null => {
    const v = map[key];
    if (v === undefined || v === null) { if (required) problems.push(`${key} is required`); return null; }
    if (typeof v === 'string' && v.trim() !== '') return v;
    problems.push(`${key} must be a command or a path`); return null;
  };
  const test = command('test', true); const newTests = command('new_tests', false);
  const docsBuild = command('docs_build', false); const preview = command('preview', false); const designTokens = command('design_tokens', false);
  if (newTests !== null && !newTests.includes('{files}')) problems.push('new_tests must contain {files}, where the test files go');

  const paths = {} as Record<PathKey, string[]>;
  const raw = map['paths'];
  if (raw === undefined || raw === null) problems.push('paths is required');
  else if (!isMap(raw)) problems.push('paths must be a mapping');
  else {
    for (const k of Object.keys(raw)) if (!Object.hasOwn(PATH_KEYS, k)) problems.push(`unknown key paths.${k}`);
    for (const k of Object.keys(PATH_KEYS) as PathKey[]) {
      const v = raw[k];
      if (v === undefined || v === null) { problems.push(`paths.${k} is required`); continue; }
      if (!Array.isArray(v) || !v.every((g) => typeof g === 'string')) { problems.push(`paths.${k} must be a list of globs`); continue; }
      for (const g of v as string[]) if (!fromRoot(g)) problems.push(`paths.${k}: ${JSON.stringify(g)} is not a glob from the repo root`);
      paths[k] = v as string[];
    }
  }
  if (problems.length > 0) throw new RepoFileError(problems);
  return { test: test!, newTests, docsBuild, preview, designTokens, paths };
}

// The repo file at the base commit, never the head. A 404 is RepoFileError; any other failure is GitHub's error as it came.
export async function readRepoFile(gh: GitHub, repo: string, base: Sha): Promise<RepoFile> {
  if (!repoOk(repo) || !SHA.test(base)) throw new RepoFileError([`it is read from a repo (owner/name) at a full commit SHA, not ${repo} at ${base}`]);
  const where = `${REPO_FILE} in ${repo} at ${base}`;
  let data: unknown;
  try { data = (await gh.request('GET', `/repos/${repo}/contents/${REPO_FILE}?ref=${base}`, { repo })).data; } catch (e) {
    if (e instanceof GitHubError && e.status === 404) throw new RepoFileError([`there is no ${where}`]);
    throw e;
  }
  // A file over 1 MB comes with encoding "none" and no content; a directory comes as a list; a symlink or a submodule has no content.
  if (!isMap(data) || data['encoding'] !== 'base64' || typeof data['content'] !== 'string') {
    throw new RepoFileError([`GitHub did not send ${where} in full as a file`]);
  }
  return parseRepoFile(Buffer.from(data['content'], 'base64').toString('utf8'));
}

export interface DiffFile { path: string; status: 'added' | 'modified' | 'removed' | 'renamed'; previousPath: string | null }
// GitHub's statuses: a copy is a new file; a mode change, or an entry listed as unchanged, is a change. Any other status is refused.
const STATUS = new Map<string, DiffFile['status']>([
  ['added', 'added'], ['modified', 'modified'], ['removed', 'removed'], ['renamed', 'renamed'], ['copied', 'added'], ['changed', 'modified'], ['unchanged', 'modified'],
]);
function toDiffFile(f: unknown): DiffFile {
  const m = isMap(f) ? f : {} as Record<string, unknown>;
  const path = m['filename']; const status = typeof m['status'] === 'string' ? STATUS.get(m['status']) : undefined; const prev = m['previous_filename'] ?? null;
  if (typeof path !== 'string' || path === '' || status === undefined || (prev !== null && (typeof prev !== 'string' || prev === '')) || (status === 'renamed' && prev === null)) {
    throw new DiffError(`GitHub listed a changed file it did not describe in full: ${JSON.stringify(f)?.slice(0, 200)}`);
  }
  return { path, status, previousPath: prev as string | null };
}

// The files changed from base to head, from the compare API, every page. Refused (DiffError), never cut: more than MAX_DIFF_FILES files,
// a list as long as GitHub's compare limit (it says nothing when it cuts the rest), a file it did not describe, or a next page that is
// not this comparison (it would be another diff, or another repo of the same owner, read with the same token).
export async function diffFiles(gh: GitHub, repo: string, base: Sha, head: Sha): Promise<DiffFile[]> {
  const what = `the diff of ${repo} ${base}...${head}`;
  if (!repoOk(repo) || !SHA.test(base) || !SHA.test(head)) throw new DiffError(`a diff is read for a repo (owner/name) between two full commit SHAs, not ${what}`);
  const route = `/repos/${repo}/compare/${base}...${head}`;
  const out: DiffFile[] = [];
  let path: string | null = `${route}?per_page=${GITHUB_PAGE_SIZE}`;
  for (let page = 1; path !== null; page++) {
    if (page > GITHUB_MAX_PAGES) throw new DiffError(`${what} has more than ${GITHUB_MAX_PAGES} pages`);
    if (path.split('?')[0]!.toLowerCase() !== route.toLowerCase()) throw new DiffError(`GitHub's next page is not ${what}`);
    const r: { data: unknown; next: string | null } = await gh.request('GET', path, { repo });
    const files = isMap(r.data) ? r.data['files'] : undefined;
    if (page === 1 || files !== undefined) { // GitHub lists the files on the first page only; later pages page the commits
      if (!Array.isArray(files)) throw new DiffError(`GitHub sent no list of files for ${what}`);
      for (const f of files) out.push(toDiffFile(f));
    }
    if (out.length > MAX_DIFF_FILES) throw new DiffError(`${what} has more than ${MAX_DIFF_FILES} changed files`);
    path = r.next;
  }
  if (out.length >= GITHUB_COMPARE_FILES_MAX) throw new DiffError(`${what} lists ${out.length} files, GitHub's most for a comparison, so it may be cut short`);
  return out;
}

// The strict match the kind uses: the path exactly as GitHub lists it, case and all. `*.md` matches only the top level.
export const matches = (path: string, globs: string[]): boolean => globs.some((g) => posix.matchesGlob(path, g));

// The wide match the irreversible set and the risk use: any spelling that could be the protected path counts. Any case, \ as a
// separator, . and .. resolved (and not), and dot files, which a glob's * skips. Matching more only asks the owner more often.
const DOT = '\u0001'; // stands in for a dot that starts a segment, in the path and the glob alike
// shortcut: a segment-leading dot written as \. or inside [] in a glob is not replaced; upgrade if a repo file needs one
const undot = (s: string) => s.replace(/(^|[/{,])\./g, `$1${DOT}`);
function touches(path: string, globs: string[]): boolean {
  const p = path.toLowerCase().replaceAll('\\', '/');
  const forms = [p, posix.normalize(p).replace(/^(?:\.{1,2}\/|\/)+/, '')].map(undot);
  return globs.some((g) => { const glob = undot(g.toLowerCase()); return forms.some((f) => posix.matchesGlob(f, glob)); });
}

export type RiskField = 'migration' | 'repo_file' | 'auth' | 'dependency' | 'ui' | 'tests_changed' | 'tests_removed';
export type Irreversible = 'migration' | 'repo_file' | 'permissions_and_auth_settings';
export interface Classification { kind: ChangeKind; risk: RiskField[]; irreversible: Irreversible[]; ui: boolean; testsRemoved: string[]; why: string[] }
const RISKS: RiskField[] = ['migration', 'repo_file', 'auth', 'dependency', 'ui', 'tests_changed', 'tests_removed'];
const IRREVERSIBLE: Irreversible[] = ['migration', 'repo_file', 'permissions_and_auth_settings'];
const VERB = { added: 'adds', modified: 'changes', removed: 'removes', renamed: 'moves' } as const;
// A file's paths: its path and, for a rename, its old path. A rule that reaches either reaches the file.
const pathsOf = (f: DiffFile) => (f.previousPath === null ? [f.path] : [f.path, f.previousPath]);

// kind: docs when every path matches paths.docs, dependency when every path matches the manifests or lockfiles, refactor when the plan
// says so, and behaviour otherwise (and for no files at all). why: one line per irreversible file.
export function classify(files: DiffFile[], rf: RepoFile, refactor: boolean): Classification {
  const all = files.flatMap(pathsOf);
  const only = (globs: string[]) => all.length > 0 && all.every((p) => matches(p, globs));
  const deps = [...rf.paths.manifests, ...rf.paths.lockfiles];
  const kind: ChangeKind = only(rf.paths.docs) ? 'docs' : only(deps) ? 'dependency' : refactor ? 'refactor' : 'behaviour';

  const risk = new Set<RiskField>(); const irreversible = new Set<Irreversible>(); const testsRemoved: string[] = []; const why: string[] = [];
  for (const f of files) {
    const hit = (globs: string[]) => pathsOf(f).some((p) => touches(p, globs));
    const reasons: string[] = [];
    const protect = (globs: string[], field: RiskField, set: Irreversible, reason: string) => {
      if (hit(globs)) { risk.add(field); irreversible.add(set); reasons.push(reason); }
    };
    protect(rf.paths.migrations, 'migration', 'migration', 'a migration');
    protect([REPO_FILE], 'repo_file', 'repo_file', 'the repo file');
    protect(rf.paths.auth, 'auth', 'permissions_and_auth_settings', 'permission and auth settings');
    if (hit(deps)) risk.add('dependency');
    if (hit(rf.paths.ui)) risk.add('ui');
    if (hit(rf.paths.tests)) risk.add('tests_changed');
    // A test removed, or moved where the test paths (strictly) do not reach, is a test gone.
    const gone = f.status === 'removed' ? f.path : f.status === 'renamed' && f.previousPath !== null && !matches(f.path, rf.paths.tests) ? f.previousPath : null;
    if (gone !== null && touches(gone, rf.paths.tests)) testsRemoved.push(gone);
    if (reasons.length > 0) why.push(`${f.status === 'renamed' && f.previousPath !== null ? `moves ${f.previousPath} to ${f.path}` : `${VERB[f.status]} ${f.path}`}: ${reasons.join('; ')}`);
  }
  if (testsRemoved.length > 0) risk.add('tests_removed');
  return { kind, risk: RISKS.filter((r) => risk.has(r)), irreversible: IRREVERSIBLE.filter((i) => irreversible.has(i)), ui: risk.has('ui'), testsRemoved, why };
}
