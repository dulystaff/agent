// A repo's .dulystaff/repo.yaml, and the files of a change. Together they give the kind of change, its risk fields and the irreversible
// set (docs/design.md, "Repos in v0.1" and "Evidence by kind of change"). Every doubt fails safe:
//   the repo file is read at the base commit, never the head, so a change cannot rewrite the rules it is judged by;
//   a diff that cannot be read in full is refused, never classified as smaller;
//   the irreversible set and the risk match any spelling of a protected path, while a kind other than behaviour needs a strict match.
import { posix } from 'node:path';
import { parse } from 'yaml';
import type { ChangeKind, Sha } from '@dulystaff/contract';
import {
  DIFF_PATH_MAX_CHARS, GITHUB_COMPARE_FILES_MAX, GITHUB_MAX_PAGES, REPO_FILE_MAX_PATTERNS, GITHUB_PAGE_SIZE, REPO_GLOB_MAX_BRACES, REPO_GLOB_MAX_CHARS, REPO_GLOB_MAX_EXPANSIONS, REPO_GLOB_MAX_STARS,
} from './constants.ts';
import { GitHubError, type GitHub } from './github.ts';
import type { PathKey, RepoFile } from './ports.ts';

export type { PathKey, RepoFile } from './ports.ts';

// Paths in the irreversible set in every repo, whatever its repo file says (docs/design.md, "Approvals"; docs/security.md, the
// irreversible set and CODEOWNERS): a repo file cannot list them away. Secrets are found by name only; reading contents is F24.
export const BUILT_IN_IRREVERSIBLE: Record<'repo_file' | 'ci_and_deploy' | 'secrets', string[]> = {
  repo_file: ['.dulystaff/**'], // the whole folder, not only repo.yaml: it moves the paths the policy reads
  ci_and_deploy: [
    '.github/**', 'CODEOWNERS', 'docs/CODEOWNERS', // workflows, dependabot, and CODEOWNERS wherever GitHub reads it: who must review
    '.gitlab-ci.yml', '.circleci/**', '.buildkite/**', '**/Jenkinsfile', 'azure-pipelines.yml', '**/cloudbuild.yaml', // other CI
    '**/Dockerfile', '**/Dockerfile.*', '**/Containerfile', '**/docker-compose*', '**/compose.yaml', '**/compose.yml', // containers
    '**/*.tf', '**/*.tfvars', // Terraform
    '**/fly.toml', '**/vercel.json', '**/netlify.toml', '**/wrangler.toml', '**/serverless.yml', // hosting
    '**/k8s/**', '**/kubernetes/**', // Kubernetes
    // Helm by its own files, and its folders at the root only: a UI folder named charts is common and is not Helm
    '**/Chart.yaml', '**/Chart.lock', '**/values.yaml', '**/values-*.yaml', 'helm/**', 'charts/**',
  ],
  secrets: [
    '**/.env*', '**/*.env', '**/*.pem', '**/*.key', '**/*.p12', '**/*.pfx', '**/*.p8', '**/*.jks', '**/*.keystore', // keys and env files
    '**/id_rsa*', '**/id_ed25519*', '**/id_ecdsa*', '**/id_dsa*', // SSH keys
    '**/.npmrc', '**/.netrc', '**/.pypirc', '**/.htpasswd', '**/kubeconfig*', '**/*.tfstate', '**/*.tfstate.*', // files that hold tokens
    '**/*credentials*', '**/*credentials*/**', '**/*secret*', '**/*secret*/**',
  ],
};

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
const count = (s: string, re: RegExp) => (s.match(re) ?? []).length;
// How many patterns the braces expand to, at most: each group multiplies by its number of alternatives (a nested group counts twice).
function expansions(g: string): number {
  let total = 1; const open: number[] = [];
  for (const c of g) {
    if (c === '{') open.push(1);
    else if (c === ',' && open.length > 0) open[open.length - 1]! += 1;
    else if (c === '}' && open.length > 0) total *= open.pop()!;
  }
  return total;
}
// Why a glob may not stand in the repo file, or null. GitHub lists paths with no leading / or ./ and no . or .. segment, so such a
// glob never matches, and a protected path written that way would be switched off without a word. Every glob is matched against
// every path of a PR, and the PR picks the paths, so a glob also stays within the limits that keep that fast: brace ranges and
// extglobs are refused outright (one range took 25.7 s for one file; @(a|a) 21 times about 29 s for 299 files).
function globProblem(g: string): string | null {
  if (g === '' || g.startsWith('/') || g.split('/').some((s) => s === '.' || s === '..')) return 'is not a glob from the repo root';
  if (g.length > REPO_GLOB_MAX_CHARS) return `is longer than ${REPO_GLOB_MAX_CHARS} characters`;
  if (/\{[^}]*\.\./.test(g)) return 'has a range (..) in braces, which can expand to any number of patterns';
  if (/[@?*+!]\(/.test(g)) return 'has an extglob, @( ), ?( ), *( ), +( ) or !( ), which can take exponential time on a crafted file name';
  if (count(g, /\{/g) > REPO_GLOB_MAX_BRACES) return `has more than ${REPO_GLOB_MAX_BRACES} brace groups`;
  if (expansions(g) > REPO_GLOB_MAX_EXPANSIONS) return `expands to more than ${REPO_GLOB_MAX_EXPANSIONS} patterns`;
  if (g.split('/').some((s) => count(s, /\*/g) > REPO_GLOB_MAX_STARS)) return `has more than ${REPO_GLOB_MAX_STARS} stars in one segment`;
  return null;
}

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
      for (const g of v as string[]) { const why = globProblem(g); if (why !== null) problems.push(`paths.${k}: ${JSON.stringify(g)} ${why}`); }
      paths[k] = v as string[];
    }
    const total = Object.values(paths).flat().reduce((n, g) => n + expansions(g), 0);
    if (total > REPO_FILE_MAX_PATTERNS) problems.push(`the paths expand to ${total} patterns in all, more than ${REPO_FILE_MAX_PATTERNS}: list fewer globs or fewer brace alternatives`);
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
  // A file over 1 MB comes with encoding "none" and no content; a directory comes as a list; a submodule has no content.
  if (!isMap(data) || data['encoding'] !== 'base64' || typeof data['content'] !== 'string') {
    throw new RepoFileError([`GitHub did not send ${where} in full as a file`]);
  }
  // A symlink to a file comes as that file, with the target's path: only the file itself, at its own path, is the repo file.
  if (data['type'] !== 'file' || data['path'] !== REPO_FILE) throw new RepoFileError([`${where} is not a plain file at that path (a symlink is refused)`]);
  return parseRepoFile(Buffer.from(data['content'], 'base64').toString('utf8'));
}

// link: the path, or the old path of a rename, is a symlink or a submodule at the head or at the base.
export interface DiffFile { path: string; status: 'added' | 'modified' | 'removed' | 'renamed'; previousPath: string | null; link: boolean }
// GitHub's statuses: a copy is a new file; a mode change, or an entry listed as unchanged, is a change. Any other status is refused.
const STATUS = new Map<string, DiffFile['status']>([
  ['added', 'added'], ['modified', 'modified'], ['removed', 'removed'], ['renamed', 'renamed'], ['copied', 'added'], ['changed', 'modified'], ['unchanged', 'modified'],
]);
// A path as git stores it: no empty, . or .. segment (git refuses those, so GitHub never lists one), and not longer than any real repo needs.
const pathOk = (p: unknown): p is string => typeof p === 'string' && p !== '' && p.length <= DIFF_PATH_MAX_CHARS && !/(^|\/)\.{0,2}(\/|$)/.test(p);
function toDiffFile(f: unknown): DiffFile {
  const m = isMap(f) ? f : {} as Record<string, unknown>;
  const path = m['filename']; const status = typeof m['status'] === 'string' ? STATUS.get(m['status']) : undefined; const prev = m['previous_filename'] ?? null;
  if (!pathOk(path) || status === undefined || (prev !== null && !pathOk(prev)) || (status === 'renamed' && prev === null)) {
    throw new DiffError(`GitHub listed a changed file it did not describe in full: ${JSON.stringify(f)?.slice(0, 200)}`);
  }
  return { path, status, previousPath: prev as string | null, link: false };
}

// The paths that are a symlink (mode 120000) or a submodule (160000) in one commit, from its whole tree: the compare API gives no mode.
async function linksAt(gh: GitHub, repo: string, sha: Sha): Promise<Set<string>> {
  const r: { data: unknown } = await gh.request('GET', `/repos/${repo}/git/trees/${sha}?recursive=1`, { repo });
  const tree = isMap(r.data) && r.data['truncated'] === false ? r.data['tree'] : undefined;
  if (!Array.isArray(tree) || !tree.every((e) => isMap(e) && typeof e['path'] === 'string' && typeof e['mode'] === 'string')) {
    throw new DiffError(`GitHub did not send the whole tree of ${repo} at ${sha}, so its symlinks and submodules are not known`);
  }
  return new Set((tree as { path: string; mode: string }[]).filter((e) => e.mode === '120000' || e.mode === '160000').map((e) => e.path));
}

// The files changed from base to head, from the compare API, every page, each marked when it is a symlink or a submodule at the head or
// the base. Refused (DiffError), never cut: a list as long as GitHub's compare limit (it lists the files on the first page only, at most
// GITHUB_COMPARE_FILES_MAX, and says nothing of the rest; so any larger diff is refused too), a file it did not describe, or a tree it
// cut short. A next page that is not this comparison is refused by the client (WrongCredential), which asks this path again.
export async function diffFiles(gh: GitHub, repo: string, base: Sha, head: Sha): Promise<DiffFile[]> {
  const what = `the diff of ${repo} ${base}...${head}`;
  if (!repoOk(repo) || !SHA.test(base) || !SHA.test(head)) throw new DiffError(`a diff is read for a repo (owner/name) between two full commit SHAs, not ${what}`);
  const out: DiffFile[] = [];
  let path: string | null = `/repos/${repo}/compare/${base}...${head}?per_page=${GITHUB_PAGE_SIZE}`;
  for (let page = 1; path !== null; page++) {
    if (page > GITHUB_MAX_PAGES) throw new DiffError(`${what} has more than ${GITHUB_MAX_PAGES} pages`);
    const r: { data: unknown; next: string | null } = await gh.request('GET', path, { repo }); // next: this path again, or refused there
    const files = isMap(r.data) ? r.data['files'] : undefined;
    if (page === 1 || files !== undefined) { // later pages page the commits; one that does list files is counted, never dropped
      if (!Array.isArray(files)) throw new DiffError(`GitHub sent no list of files for ${what}`);
      for (const f of files) out.push(toDiffFile(f));
    }
    path = r.next;
  }
  if (out.length >= GITHUB_COMPARE_FILES_MAX) throw new DiffError(`${what} lists ${out.length} files, GitHub's most for a comparison, so it may be cut short`);
  const links = new Set([...await linksAt(gh, repo, head), ...await linksAt(gh, repo, base)]);
  return out.map((f) => ({ ...f, link: pathsOf(f).some((p) => links.has(p)) }));
}

const nfc = (s: string) => s.normalize('NFC');
// The strict match the kind uses: the path as GitHub lists it, case and all (in one Unicode form). `*.md` matches only the top level.
export const matches = (path: string, globs: string[]): boolean => globs.some((g) => posix.matchesGlob(nfc(path), nfc(g)));

// The wide match the irreversible set and the risk use. It always covers the strict match, and adds every spelling that could be the
// protected path: any case, \ as a separator, . and .. resolved (and not), dot files (which a glob's * skips), and the path as a folder,
// so a submodule or a symlink standing where a protected folder goes counts. Matching more only asks the owner more often.
// Each spelling and each glob form is tried once (the cost grows with every pair); the folder needs only the resolved spellings.
const DOT = '\u0001'; // stands in for a dot that starts a segment, in the path and the glob alike
const undot = (s: string) => s.replace(/(^|[/{,])\./g, `$1${DOT}`);
function touches(path: string, globs: string[]): boolean {
  if (matches(path, globs)) return true;
  const p = nfc(path).toLowerCase().replaceAll('\\', '/');
  const n = posix.normalize(p).replace(/^(?:\.{1,2}\/|\/)+/, '');
  const forms = [...new Set([p, undot(p), n, undot(n), `${n}/x`, `${undot(n)}/x`])];
  return globs.some((g) => {
    const lower = nfc(g).toLowerCase();
    return [...new Set([lower, undot(lower)])].some((glob) => forms.some((form) => posix.matchesGlob(form, glob)));
  });
}

export type RiskField = 'migration' | 'repo_file' | 'auth' | 'dependency' | 'ui' | 'tests_changed' | 'tests_removed';
export type Irreversible = 'migration' | 'repo_file' | 'permissions_and_auth_settings' | 'ci_and_deploy' | 'secrets' | 'links_and_submodules';
export interface Classification { kind: ChangeKind; risk: RiskField[]; irreversible: Irreversible[]; ui: boolean; testsRemoved: string[]; why: string[] }
const RISKS: RiskField[] = ['migration', 'repo_file', 'auth', 'dependency', 'ui', 'tests_changed', 'tests_removed'];
const IRREVERSIBLE: Irreversible[] = ['migration', 'repo_file', 'permissions_and_auth_settings', 'ci_and_deploy', 'secrets', 'links_and_submodules'];
const RISK_OF: Partial<Record<Irreversible, RiskField>> = { migration: 'migration', repo_file: 'repo_file', permissions_and_auth_settings: 'auth' };
const REASON: Record<Irreversible, string> = {
  migration: 'a migration', repo_file: 'the .dulystaff folder', permissions_and_auth_settings: 'permission and auth settings',
  ci_and_deploy: 'CI or deploy settings', secrets: 'a file that may hold secrets', links_and_submodules: 'a symlink or a submodule',
};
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
  const globsOf: Record<Exclude<Irreversible, 'links_and_submodules'>, string[]> = { migration: rf.paths.migrations, permissions_and_auth_settings: rf.paths.auth, ...BUILT_IN_IRREVERSIBLE };

  const risk = new Set<RiskField>(); const irreversible = new Set<Irreversible>(); const testsRemoved: string[] = []; const why: string[] = [];
  for (const f of files) {
    const hit = (globs: string[]) => pathsOf(f).some((p) => touches(p, globs));
    const on = IRREVERSIBLE.filter((i) => (i === 'links_and_submodules' ? f.link : hit(globsOf[i])));
    for (const i of on) { irreversible.add(i); const r = RISK_OF[i]; if (r) risk.add(r); }
    if (hit(deps)) risk.add('dependency');
    if (hit(rf.paths.ui)) risk.add('ui');
    if (hit(rf.paths.tests)) risk.add('tests_changed');
    // A test removed, or moved where the test paths (strictly) do not reach, is a test gone.
    const gone = f.status === 'removed' ? f.path : f.status === 'renamed' && f.previousPath !== null && !matches(f.path, rf.paths.tests) ? f.previousPath : null;
    if (gone !== null && touches(gone, rf.paths.tests)) testsRemoved.push(gone);
    if (on.length > 0) why.push(`${f.status === 'renamed' && f.previousPath !== null ? `moves ${f.previousPath} to ${f.path}` : `${VERB[f.status]} ${f.path}`}: ${on.map((i) => REASON[i]).join('; ')}`);
  }
  if (testsRemoved.length > 0) risk.add('tests_removed');
  return { kind, risk: RISKS.filter((r) => risk.has(r)), irreversible: IRREVERSIBLE.filter((i) => irreversible.has(i)), ui: risk.has('ui'), testsRemoved, why };
}
