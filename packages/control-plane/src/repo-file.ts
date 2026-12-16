// A repo's .dulystaff/repo.yaml, and the files of a change. Together they give the kind of change, its risk fields and the irreversible
// set (docs/design.md, "Repos in v0.1" and "Evidence by kind of change"). Every doubt fails safe:
//   the repo file is read at the base commit, never the head, so a change cannot rewrite the rules it is judged by;
//   a diff that cannot be read in full is refused, never classified as smaller;
//   the irreversible set and the risk match any spelling of a protected path, dot files included, while a kind other than behaviour
//   needs a strict match, with minimatch's rule that a wildcard skips a leading dot.
import { posix } from 'node:path';
import { parse } from 'yaml';
import type { ChangeKind, Sha } from '@dulystaff/contract';
import {
  CLASSIFY_BUDGET_MS, DIFF_PATH_MAX_CHARS, DIFF_SEGMENT_MAX_CHARS, GITHUB_COMPARE_FILES_MAX, GITHUB_MAX_PAGES, GITHUB_PAGE_SIZE, REPO_FILE_MAX_PATTERNS,
  REPO_GLOB_MAX_BRACES, REPO_GLOB_MAX_CHARS, REPO_GLOB_MAX_EXPANSIONS, REPO_GLOB_MAX_STARS,
} from './constants.ts';
import { GitHubError, type GitHub } from './github.ts';
import type { Clock, PathKey, RepoFile } from './ports.ts';

export type { PathKey, RepoFile } from './ports.ts';

// Paths in the irreversible set in every repo, whatever its repo file says (docs/design.md, "Approvals"; docs/security.md, the
// irreversible set and CODEOWNERS): a repo file cannot list them away. Secrets are found by name only; reading contents is F24.
export const BUILT_IN_IRREVERSIBLE: Record<'repo_file' | 'permissions_and_auth_settings' | 'ci_and_deploy' | 'secrets' | 'instruction_files', string[]> = {
  repo_file: ['.dulystaff/**'], // the whole folder, not only repo.yaml: it moves the paths the policy reads
  // What every later agent session in the repo reads as its instructions, in any folder: a change there is a change to those sessions.
  instruction_files: ['**/CLAUDE.md', '**/CLAUDE.local.md', '**/AGENTS.md', '**/.claude/**'],
  permissions_and_auth_settings: ['**/firestore.rules', '**/storage.rules', '**/database.rules.json'], // Firebase rules: who may read and write the data
  ci_and_deploy: [
    '.github/**', 'CODEOWNERS', 'docs/CODEOWNERS', // workflows, dependabot, and CODEOWNERS wherever GitHub reads it: who must review
    '.gitlab-ci.yml', '.circleci/**', '.buildkite/**', '.travis.yml', 'bitbucket-pipelines.yml', '.drone.yml', '.woodpecker.yml', '.woodpecker.yaml', // other CI
    '.woodpecker/**', '**/Jenkinsfile', '**/Jenkinsfile.*', 'azure-pipelines.yml', '**/cloudbuild.yaml',
    '**/Dockerfile', '**/Dockerfile.*', '**/Dockerfile-*', '**/*.Dockerfile', '**/Containerfile', '**/docker-compose*', '**/compose.yaml', '**/compose.yml', // containers
    '**/*.tf', '**/*.tf.json', '**/*.tfvars', '**/terragrunt.hcl', // Terraform
    '**/fly.toml', '**/vercel.json', '**/netlify.toml', '**/wrangler.toml', '**/serverless.yml', '**/serverless.yaml', '**/Procfile', '**/render.yaml', // hosting
    '**/railway.json', '**/railway.toml', '**/firebase.json', '**/heroku.yml', '**/apprunner.yaml', '**/amplify.yml',
    '**/serverless.ts', '**/serverless.json', '**/serverless.js', '**/cloudbuild.yml', '**/cloudbuild.json', // more hosting and build
    '**/Pulumi.yaml', '**/Pulumi.yml', '**/Pulumi.*.yaml', '**/cdk.json', '**/buildspec.yml', '**/appspec.yml', '**/appspec.yaml', // Pulumi, AWS CDK, CodeBuild
    '**/taskdef.json', // CodeDeploy and ECS (not app.yaml: too generic)
    '**/k8s/**', '**/kubernetes/**', '**/skaffold.yaml', '**/skaffold.yml', '**/kustomization.yaml', '**/kustomization.yml', '**/Kustomization', // Kubernetes
    // Helm: any helm or werf .helm folder, a chart's own files and folders, and charts/ at the root; a UI folder named charts elsewhere
    // is not Helm. diffFiles also marks each file under a folder whose tree holds a Chart.yaml, wherever it sits.
    '**/helm/**', '**/.helm/**', '**/Chart.yaml', '**/Chart.lock', '**/values.yaml', '**/values-*.yaml', 'charts/**',
    '**/charts/*/templates/**', '**/charts/*/crds/**', '**/charts/*/values*.yaml', '**/charts/*/values/**',
  ],
  secrets: [
    '**/.env*', '**/*.env', '**/.dev.vars', '**/*.pem', '**/*.key', '**/*.p12', '**/*.pfx', '**/*.p8', '**/*.jks', '**/*.keystore', // keys and env files
    '**/*.asc', '**/*.gpg', '**/id_rsa*', '**/id_ed25519*', '**/id_ecdsa*', '**/id_dsa*', // PGP and SSH keys
    '**/.npmrc', '**/.netrc', '**/.pypirc', '**/.htpasswd', '**/kubeconfig*', '**/.kube/config', '**/.docker/config.json', // files that hold tokens
    '**/*.tfstate', '**/*.tfstate.*', '**/service-account*.json', '**/sa-key*.json',
    '**/*credentials*', '**/*credentials*/**', '**/*secret*', '**/*secret*/**',
  ],
};

const REPO_FILE = '.dulystaff/repo.yaml';
const PATH_KEYS: Record<PathKey, true> = { tests: true, docs: true, ui: true, manifests: true, lockfiles: true, migrations: true, auth: true };
const TOP_KEYS = new Set(['install', 'test', 'new_tests', 'docs_build', 'preview', 'design_tokens', 'paths']);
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
// The patterns a glob's braces expand to, as brace expansion does it: a group with no comma, or right after $, stays text. The
// grammar below has no nested braces.
const expand = (g: string): string[] => g.split(/(\{[^{}]*\})/).reduce<string[]>((out, part, i, all) => {
  const alts = i % 2 === 1 && part.includes(',') && !all[i - 1]!.endsWith('$') ? part.slice(1, -1).split(',') : [part];
  return out.flatMap((o) => alts.map((a) => o + a));
}, ['']);

// The glob grammar of a repo file. A glob outside it is refused, naming the rule; a glob inside it means the same to the matcher
// below in strict mode as to path.matchesGlob, and wide mode also lets wildcards take a leading dot.
//   glob    = segment *("/" segment)        from the repo root: no leading /, and no empty, . or .. segment (GitHub lists none)
//   segment = "**" | 1*part                 at most REPO_GLOB_MAX_STARS "*" in a segment, counted after the braces expand
//   part    = literal | "?" | "*" | class | braces
//   class   = "[" ["!" | "^"] 1*(char | char "-" char) "]"   closed in its segment; no "[", "{" or "}" inside; a range low to high
//   braces  = "{" alt *("," alt) "}"        closed in its segment; an alternative is text and "?" only: no "/", "*", class or braces;
//                                           a group with no comma, or right after $, is text, as brace expansion leaves it
//   literal = any character but \ * ? [ ] { }      ("(" right after @ ? * + ! is refused too, also when braces build it: an extglob)
// The caps: REPO_GLOB_MAX_CHARS characters, REPO_GLOB_MAX_BRACES groups, REPO_GLOB_MAX_EXPANSIONS patterns, and REPO_FILE_MAX_PATTERNS
// for the whole file. A brace range (..) is refused: brace expansion would count it out, and the matcher does not.
function segmentProblem(s: string): string | null {
  if (s === '**') return null;
  if (s === '') return 'has an empty segment (// or a / at the end), which no path GitHub lists has';
  for (let i = 0; i < s.length; i++) {
    const c = s[i]!;
    if (c === ']' || c === '}') return `has a ${c} with no ${c === ']' ? '[' : '{'} before it`;
    if (c !== '[' && c !== '{') continue;
    const end = s.indexOf(c === '[' ? ']' : '}', i + 1);
    if (end < 0) return c === '[' ? 'has a [ with no ] to close it in its segment' : 'has a { with no } to close it in its segment: a brace alternative may not hold a /';
    const body = s.slice(i + 1, end);
    if (c === '[' && (/^[!^]?$/.test(body) || /[[{}]/.test(body))) return 'has a class [...] that is empty or holds [, { or }: a class lists characters and ranges, with no nesting';
    if (c === '[' && [...body.replace(/^[!^]/, '').matchAll(/(.)-(.)/g)].some((r) => r[1]! > r[2]!)) return 'has a class range out of order, such as z-a, which takes nothing: write it low to high';
    if (c === '{' && /[*[\]{]/.test(body)) return 'has a brace alternative holding *, a class or braces: an alternative is only text and ?';
    i = end;
  }
  return null;
}
function globProblem(g: string): string | null {
  if (g === '' || g.startsWith('/') || g.split('/').some((s) => s === '.' || s === '..')) return 'is not a glob from the repo root';
  if (g.length > REPO_GLOB_MAX_CHARS) return `is longer than ${REPO_GLOB_MAX_CHARS} characters`;
  if (g.includes('\\')) return 'has a backslash: write / between folders';
  if (/\{[^}]*\.\./.test(g)) return 'has a range (..) in braces, which can expand to any number of patterns';
  for (const s of g.split('/')) { const why = segmentProblem(s); if (why !== null) return why; }
  if (count(g, /\{/g) > REPO_GLOB_MAX_BRACES) return `has more than ${REPO_GLOB_MAX_BRACES} brace groups`;
  if (expansions(g) > REPO_GLOB_MAX_EXPANSIONS) return `expands to more than ${REPO_GLOB_MAX_EXPANSIONS} patterns`;
  if (expand(g).some((p) => /[@?*+!]\(/.test(p))) return 'has an extglob, @( ), ?( ), *( ), +( ) or !( ), as written or once its braces expand, which the matcher does not take';
  if (expand(g).some((p) => p.split('/').some((s) => s !== '**' && count(s, /\*/g) > REPO_GLOB_MAX_STARS))) return `has more than ${REPO_GLOB_MAX_STARS} stars in one segment`;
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
  const install = command('install', false); const test = command('test', true); const newTests = command('new_tests', false);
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
  return { install, test: test!, newTests, docsBuild, preview, designTokens, paths };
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
// chart: either path is under a folder whose tree, at the head or at the base, holds a Chart.yaml (a Helm chart).
// patch: the file's diff as GitHub sent it; GitHub sends none for a binary file or a large diff.
export interface DiffFile { path: string; status: 'added' | 'modified' | 'removed' | 'renamed'; previousPath: string | null; link: boolean; chart: boolean; patch?: string }
// GitHub's statuses: a copy is a new file; a mode change, or an entry listed as unchanged, is a change. Any other status is refused.
const STATUS = new Map<string, DiffFile['status']>([
  ['added', 'added'], ['modified', 'modified'], ['removed', 'removed'], ['renamed', 'renamed'], ['copied', 'added'], ['changed', 'modified'], ['unchanged', 'modified'],
]);
// A path as git stores it: no empty, . or .. segment (git refuses those, so GitHub never lists one). A path too long to check is
// read, and classify counts it as irreversible.
export const pathOk = (p: unknown): p is string => typeof p === 'string' && p !== '' && !/(^|\/)\.{0,2}(\/|$)/.test(p);
function toDiffFile(f: unknown): DiffFile {
  const m = isMap(f) ? f : {} as Record<string, unknown>;
  const path = m['filename']; const status = typeof m['status'] === 'string' ? STATUS.get(m['status']) : undefined; const prev = m['previous_filename'] ?? null;
  if (!pathOk(path) || status === undefined || (prev !== null && !pathOk(prev)) || (status === 'renamed' && prev === null)) {
    throw new DiffError(`GitHub listed a changed file it did not describe in full: ${JSON.stringify(f)?.slice(0, 200)}`);
  }
  return { path, status, previousPath: prev as string | null, link: false, chart: false, ...(typeof m['patch'] === 'string' ? { patch: m['patch'] } : {}) };
}

// From one commit's whole tree (the compare API gives no mode): the paths that are a symlink (mode 120000) or a submodule (160000),
// and, in lower case, the folders that hold a Chart.yaml ('' for the root).
async function treeFacts(gh: GitHub, repo: string, sha: Sha): Promise<{ links: string[]; charts: string[] }> {
  const r: { data: unknown } = await gh.request('GET', `/repos/${repo}/git/trees/${sha}?recursive=1`, { repo });
  const tree = isMap(r.data) && r.data['truncated'] === false ? r.data['tree'] : undefined;
  if (!Array.isArray(tree) || !tree.every((e) => isMap(e) && typeof e['path'] === 'string' && typeof e['mode'] === 'string')) {
    throw new DiffError(`GitHub did not send the whole tree of ${repo} at ${sha}, so its symlinks, submodules and charts are not known`);
  }
  const entries = tree as { path: string; mode: string }[];
  const chart = /(^|\/)chart\.yaml$/;
  return {
    links: entries.filter((e) => e.mode === '120000' || e.mode === '160000').map((e) => e.path),
    charts: entries.map((e) => e.path.toLowerCase()).filter((p) => chart.test(p)).map((p) => p.replace(chart, '')),
  };
}

// The files changed from base to head, from the compare API, every page, each marked when it is a symlink or a submodule, or sits in a
// Helm chart, at the head or the base. Refused (DiffError), never cut: a list as long as GitHub's compare limit (it lists the files on the first page only, at most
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
  const atHead = await treeFacts(gh, repo, head); const atBase = await treeFacts(gh, repo, base);
  const links = new Set([...atHead.links, ...atBase.links]); const charts = [...atHead.charts, ...atBase.charts];
  const inChart = (p: string) => { const l = p.toLowerCase(); return charts.some((d) => d === '' || l.startsWith(`${d}/`)); };
  return out.map((f) => ({ ...f, link: pathsOf(f).some((p) => links.has(p)), chart: pathsOf(f).some(inChart) }));
}

// Paths and globs are put in NFC once, first, and every check reads that form. NFC can make a name longer (U+0958 becomes two code
// units, U+FB2C three), so the caps are checked after it. A path too long to check, a segment over NAME_MAX or the whole over
// DIFF_PATH_MAX_CHARS, counts as irreversible, and is matched cut to the caps; cut changes no other path, since both read one form.
const nfc = (s: string) => s.normalize('NFC');
const tooLong = (p: string) => p.length > DIFF_PATH_MAX_CHARS || p.split('/').some((s) => s.length > DIFF_SEGMENT_MAX_CHARS);
const cut = (p: string) => p.split('/').map((s) => s.slice(0, DIFF_SEGMENT_MAX_CHARS)).join('/').slice(0, DIFF_PATH_MAX_CHARS);

// The glob matcher, our own in place of path.matchesGlob, so one match costs a bounded time whatever the PR names its files (Node's
// minimatch backtracks through every placement of ** once a section stops at a dot segment: 63 s for one file with six **).
// Dynamic programming, never backtracking. Braces expand first (at most REPO_GLOB_MAX_EXPANSIONS patterns). A pattern and a path are
// lists of segments: `**` takes zero or more whole segments (one or more at the end, as in minimatch, so `a/**` does not take `a`);
// any other segment takes one path segment, through a table over its tokens (a literal, `?`, `*` or a class) and that segment's
// characters. Each class is built once, with its glob, into a regular-expression character class, so testing one character costs
// about one step whatever the class's length. One pattern costs at most (pattern segments + 1) x (path segments + 1) cells plus, for
// each segment cell, tokens x characters such steps: at the caps under 128 x 512 + 65 x 257, about 82,000 (a lower-cased spelling can
// be up to twice as long). No case is exponential.
// Dots: in strict mode (dot false) a wildcard or class at a segment's start, or a `**`, does not take a leading dot, as in minimatch;
// an explicit dot, or a one-character class such as [.], does. It serves whatever would ask for less: the docs and dependency kinds,
// and whether a moved test still sits in the test paths. Wide mode (dot true) takes a leading dot like any other character, for
// whatever asks for more: the irreversible set, the risk fields, tests removed and the queue's UI flag. Case counts the same on every
// platform, as the matcher does not ask the platform (path.matchesGlob ignored case in wildcard segments on macOS); the wide match
// adds the lower-case spellings itself.
type Token = null | ((ch: string) => boolean); // null is `*`
interface Wild { tokens: Token[]; dotFirst: boolean } // a segment with wildcards; dotFirst: it starts with an explicit dot
type Segment = string | Wild; // `**`, a literal segment, or a segment with wildcards
// A class, parsed once into a regular-expression character class. A range out of order takes nothing, and a class left with nothing
// takes nothing even when negated, as in minimatch.
function classOf(body: string): (ch: string) => boolean {
  const not = body[0] === '!' || body[0] === '^'; const b = not ? body.slice(1) : body;
  const esc = (c: string) => c.replace(/[\\\]^-]/, '\\$&');
  let set = '';
  for (let i = 0; i < b.length; i++) {
    if (b[i + 1] === '-' && i + 2 < b.length) { if (b[i]! <= b[i + 2]!) set += `${esc(b[i]!)}-${esc(b[i + 2]!)}`; i += 2; } else set += esc(b[i]!);
  }
  if (set === '') return () => false;
  const re = new RegExp(`[${not ? '^' : ''}${set}]`);
  return (ch) => re.test(ch);
}
function segmentOf(s: string): Segment {
  if (s === '**' || !/[*?[]/.test(s)) return s;
  const tokens: Token[] = []; let dotFirst = false;
  const literal = (c: string) => { if (tokens.length === 0) dotFirst = c === '.'; tokens.push((ch) => ch === c); };
  for (let i = 0; i < s.length; i++) {
    const c = s[i]!; const end = c === '[' ? s.indexOf(']', i + 2) : -1; // a ] first in a class is one of its characters
    if (c === '*') { if (tokens.at(-1) !== null) tokens.push(null); } else if (c === '?') tokens.push(() => true);
    else if (end > 0) {
      const body = s.slice(i + 1, end); const one = /^([^!^])(?:-\1)?$/.exec(body); // a class of one character is that character, as in minimatch
      if (one) literal(one[1]!); else tokens.push(classOf(body));
      i = end;
    } else literal(c);
  }
  return { tokens, dotFirst };
}
function segmentHit(tokens: Token[], s: string): boolean {
  if (!tokens.includes(null)) return tokens.length === s.length && tokens.every((t, k) => t !== null && t(s[k]!)); // no star: one character each
  let row = new Uint8Array(s.length + 1); row[0] = 1; // row[k]: the tokens so far take the first k characters
  for (const t of tokens) {
    const next = new Uint8Array(s.length + 1); let any = 0;
    if (t === null) for (let k = 0; k <= s.length; k++) { any |= row[k]!; next[k] = any; }
    else for (let k = 0; k < s.length; k++) if (row[k] && t(s[k]!)) { next[k + 1] = 1; any = 1; }
    if (!any) return false;
    row = next;
  }
  return row[s.length] === 1;
}
function patternHit(segments: Segment[], parts: string[], tables: Memo['tables'], dot: boolean): boolean {
  const fixed = segments.filter((s) => s !== '**').length + (segments.at(-1) === '**' ? 1 : 0); // each takes one path segment, a final ** one or more
  if (segments.includes('**') ? fixed > parts.length : fixed !== parts.length) return false;
  const hidden = (j: number) => !dot && parts[j]!.startsWith('.'); // a leading dot, which strict mode's wildcards and ** do not take
  let reach = new Uint8Array(parts.length + 1); reach[0] = 1; // reach[j]: the segments so far take the first j path segments
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i]!; const next = new Uint8Array(parts.length + 1); let any = 0;
    if (seg === '**') {
      const last = i === segments.length - 1; let carry = 0; // carry: a start k <= j from which ** can take the path segments k to j - 1
      for (let j = 0; j <= parts.length; j++) {
        const before = carry; carry |= reach[j]!; next[j] = last ? before : carry; any |= next[j]!;
        if (j < parts.length && hidden(j)) carry = 0;
      }
    } else {
      for (let j = 0; j < parts.length; j++) {
        if (reach[j] && (typeof seg === 'string' ? seg === parts[j] : (seg.dotFirst || !hidden(j)) && once(tables, seg.tokens, parts[j]!))) { next[j + 1] = 1; any = 1; }
      }
    }
    if (!any) return false;
    reach = next;
  }
  return reach[parts.length] === 1;
}
// A glob segment's table against a path segment, once per classify call: the patterns braces expand to share most of their segments.
function once(tables: Memo['tables'], tokens: Token[], part: string): boolean {
  let parts = tables.get(tokens); if (parts === undefined) tables.set(tokens, (parts = new Map()));
  let hit = parts.get(part); if (hit === undefined) parts.set(part, (hit = segmentHit(tokens, part)));
  return hit;
}

// One match per path form, glob and mode in a classify call: a rename, the strict match inside the wide one, the kind's own checks
// and a glob listed under two keys would otherwise ask for the same one again. hits has one map per mode. tables needs none: it holds
// a segment's tokens against a path segment, which the mode cannot change, since the mode's dot rule is applied before it is read.
// Each glob's patterns, and each segment, compile once.
interface Memo {
  hits: [strict: Map<string, Map<string, boolean>>, wide: Map<string, Map<string, boolean>>];
  patterns: Map<string, Segment[][]>; segments: Map<string, Segment>; tables: Map<Token[], Map<string, boolean>>;
}
const newMemo = (): Memo => ({ hits: [new Map(), new Map()], patterns: new Map(), segments: new Map(), tables: new Map() });
// An object, so a test can count the calls.
export const globMatcher = {
  match(path: string, glob: string, dot = false, memo: Memo = newMemo()): boolean {
    const segmentOnce = (s: string) => { let seg = memo.segments.get(s); if (seg === undefined) memo.segments.set(s, (seg = segmentOf(s))); return seg; };
    let patterns = memo.patterns.get(glob);
    if (patterns === undefined) memo.patterns.set(glob, (patterns = expand(glob).map((p) => p.split('/').map(segmentOnce))));
    const parts = path.split('/');
    return patterns.some((segments) => patternHit(segments, parts, memo.tables, dot));
  },
};
function globHit(memo: Memo, form: string, glob: string, dot: boolean): boolean {
  const byGlob = memo.hits[dot ? 1 : 0];
  let forms = byGlob.get(glob); if (forms === undefined) byGlob.set(glob, (forms = new Map()));
  let hit = forms.get(form); if (hit === undefined) forms.set(form, (hit = globMatcher.match(form, glob, dot, memo)));
  return hit;
}
const strictly = (memo: Memo, p: string, globs: string[], dot: boolean) => globs.some((g) => globHit(memo, p, g, dot));

// The strict match: the path as GitHub lists it, case and all, in NFC, with minimatch's dot rule unless dot is true. `*.md` matches
// only the top level.
export const matches = (path: string, globs: string[], dot = false): boolean => strictly(newMemo(), cut(nfc(path)), globs.map(nfc), dot);
// A path too long to check, as classify counts it ("a file path too long to check").
export const pathTooLong = (path: string): boolean => tooLong(nfc(path));

// The wide match the irreversible set and the risk use, for a path and globs already in NFC. It always covers the strict match, and
// adds every spelling that could be the protected path: any case, \ as a separator, . and .. resolved (and not), and the path as a
// folder, so a submodule or a symlink standing where a protected folder goes counts. A dot file needs no spelling of its own: wide
// mode's wildcards take a leading dot. Matching more only asks the owner more often.
function touches(memo: Memo, p: string, globs: string[]): boolean {
  if (strictly(memo, p, globs, true)) return true;
  const l = p.toLowerCase().replaceAll('\\', '/');
  const n = posix.normalize(l).replace(/^(?:\.{1,2}\/|\/)+/, '');
  const forms = [...new Set([l, n, `${n}/x`])];
  return globs.some((g) => { const lower = g.toLowerCase(); return forms.some((form) => globHit(memo, form, lower, true)); });
}

export type RiskField = 'migration' | 'repo_file' | 'auth' | 'dependency' | 'ui' | 'tests_changed' | 'tests_removed';
// path_unreadable: a path too long to check. unchecked: a file classify had no time left for (CLASSIFY_BUDGET_MS).
export type Irreversible = 'migration' | 'repo_file' | 'permissions_and_auth_settings' | 'ci_and_deploy' | 'secrets' | 'instruction_files' | 'links_and_submodules'
  | 'path_unreadable' | 'unchecked';
export interface Classification { kind: ChangeKind; risk: RiskField[]; irreversible: Irreversible[]; ui: boolean; testsRemoved: string[]; why: string[] }
const RISKS: RiskField[] = ['migration', 'repo_file', 'auth', 'dependency', 'ui', 'tests_changed', 'tests_removed'];
const IRREVERSIBLE: Irreversible[] = ['migration', 'repo_file', 'permissions_and_auth_settings', 'ci_and_deploy', 'secrets', 'instruction_files', 'links_and_submodules',
  'path_unreadable', 'unchecked'];
const RISK_OF: Partial<Record<Irreversible, RiskField>> = { migration: 'migration', repo_file: 'repo_file', permissions_and_auth_settings: 'auth' };
const REASON: Record<Irreversible, string> = {
  migration: 'a migration', repo_file: 'the .dulystaff folder', permissions_and_auth_settings: 'permission and auth settings',
  ci_and_deploy: 'CI or deploy settings', secrets: 'a file that may hold secrets', instruction_files: 'the instruction files agents read', links_and_submodules: 'a symlink or a submodule',
  path_unreadable: 'a file path too long to check', unchecked: 'too many files or patterns to check in time',
};
const VERB = { added: 'adds', modified: 'changes', removed: 'removes', renamed: 'moves' } as const;
// A file's paths: its path and, for a rename, its old path. A rule that reaches either reaches the file.
const pathsOf = (f: DiffFile) => (f.previousPath === null ? [f.path] : [f.path, f.previousPath]);

// kind: behaviour for no files at all, or any file too long to check or left unchecked, whatever the plan says. Otherwise docs when
// every path matches paths.docs, dependency when every path matches the manifests or lockfiles (a path git cannot store, with an empty,
// . or .. segment, matches neither), refactor when the plan says so, and behaviour otherwise. why: one line per irreversible file.
// The budget is checked between files: once CLASSIFY_BUDGET_MS is spent, each file left counts as irreversible.
export function classify(files: DiffFile[], rf: RepoFile, refactor: boolean, clock: Clock = { now: () => performance.now() }): Classification {
  const start = clock.now(); const memo = newMemo();
  const norm = (globs: string[]) => globs.map(nfc);
  const docsGlobs = norm(rf.paths.docs); const deps = norm([...rf.paths.manifests, ...rf.paths.lockfiles]); const ui = norm(rf.paths.ui); const tests = norm(rf.paths.tests);
  const globsOf: Record<Exclude<Irreversible, 'links_and_submodules' | 'path_unreadable' | 'unchecked'>, string[]> = { // the built-ins are ASCII, so NFC already
    ...BUILT_IN_IRREVERSIBLE, migration: norm(rf.paths.migrations), permissions_and_auth_settings: norm([...rf.paths.auth, ...BUILT_IN_IRREVERSIBLE.permissions_and_auth_settings]),
  };
  let docs = true; let dependency = true; let whole = files.length > 0; // whole: some files, each read in full and checked
  const risk = new Set<RiskField>(); const irreversible = new Set<Irreversible>(); const testsRemoved: string[] = []; const why: string[] = [];
  for (const f of files) {
    const line = f.status === 'renamed' && f.previousPath !== null ? `moves ${f.previousPath} to ${f.path}` : `${VERB[f.status]} ${f.path}`;
    if (clock.now() - start > CLASSIFY_BUDGET_MS) { whole = false; irreversible.add('unchecked'); why.push(`${line}: ${REASON.unchecked}`); continue; }
    const normal = pathsOf(f).map(nfc); const unreadable = normal.some(tooLong); const paths = normal.map(cut);
    whole &&= !unreadable;
    docs &&= paths.every((p) => pathOk(p) && strictly(memo, p, docsGlobs, false));
    dependency &&= paths.every((p) => pathOk(p) && strictly(memo, p, deps, false));
    const hit = (globs: string[]) => paths.some((p) => touches(memo, p, globs));
    const on = IRREVERSIBLE.filter((i) => (i === 'links_and_submodules' ? f.link : i === 'path_unreadable' ? unreadable : i === 'unchecked' ? false
      : i === 'ci_and_deploy' ? f.chart || hit(globsOf[i]) : hit(globsOf[i])));
    for (const i of on) { irreversible.add(i); const r = RISK_OF[i]; if (r) risk.add(r); }
    if (hit(deps)) risk.add('dependency');
    if (hit(ui)) risk.add('ui');
    if (hit(tests)) risk.add('tests_changed');
    // A test removed, or moved where the test paths (strictly) do not reach, is a test gone: 0 is the path, 1 the old path.
    const gone = f.status === 'removed' ? 0 : f.status === 'renamed' && paths.length === 2 && !strictly(memo, paths[0]!, tests, false) ? 1 : -1;
    if (gone >= 0 && touches(memo, paths[gone]!, tests)) testsRemoved.push(pathsOf(f)[gone]!);
    if (on.length > 0) why.push(`${line}: ${on.map((i) => REASON[i]).join('; ')}`);
  }
  if (testsRemoved.length > 0) risk.add('tests_removed');
  const kind: ChangeKind = !whole ? 'behaviour' : docs ? 'docs' : dependency ? 'dependency' : refactor ? 'refactor' : 'behaviour';
  return { kind, risk: RISKS.filter((r) => risk.has(r)), irreversible: IRREVERSIBLE.filter((i) => irreversible.has(i)), ui: risk.has('ui'), testsRemoved, why };
}

// What the code checks are told of a change: its kind, and its changed files under the test paths that still exist at the head (a removed
// file is not one). The wide match, so no changed test is left out for the spelling of its path. A diff that cannot be read in full throws (DiffError).
export async function changeOf(gh: GitHub, repo: string, base: Sha, head: Sha, rf: RepoFile, refactor: boolean): Promise<{ kind: ChangeKind; tests: string[] }> {
  const files = await diffFiles(gh, repo, base, head);
  return { kind: classify(files, rf, refactor).kind, tests: files.filter((f) => f.status !== 'removed' && matches(f.path, rf.paths.tests, true)).map((f) => f.path) };
}

// A weakened gate (docs/design.md, "A weakened gate"), read from each file's patch: one line per flag, in the order the diff shows them.
// The matching is plain on purpose: a flag asks for your Face ID and never blocks, so a false alarm costs one approval. Files under the docs
// paths describe gates and hold none.
// shortcut: a file GitHub sends no patch for (binary, or a large diff) is not read; read its contents if a gate ever hides there.
// shortcut: a required test step that ran no tests is not flagged, as CI's check runs do not say how many tests ran; the runner's code
// checks can count them once it is built.
const SUPPRESSION = /eslint-disable|@ts-(?:ignore|expect-error|nocheck)|biome-ignore|#\s*noqa\b|#\s*type:\s*ignore|pylint:\s*disable|\/\/\s*nolint\b|rubocop:\s*disable|@SuppressWarnings|"(?:strict|noImplicitAny|strictNullChecks)"\s*:\s*false/g;
const ESLINT_OFF = /["']off["']/g; // a rule switched off, in a file whose name says eslint
const BYPASS = /\[(?:skip ci|ci skip|no ci|skip actions|actions skip)\]|--no-verify\b|continue-on-error:\s*true/gi;
const NUMBER = /([A-Za-z_][\w-]*)["']?\s*[:=(]\s*["']?(\d+(?:\.\d+)?)/g; // a name and its number: timeout: 5000, fail_under = 80, setTimeout(5000)
const LARGER_IS_WEAKER = /timeout|retr(?:y|ies)|attempts/i;
const SMALLER_IS_WEAKER = /threshold|coverage|fail[_-]?under|^(?:branches|functions|lines|statements)$/i;
const SNAPSHOT = /\.snap(?:shot)?$/; // Jest's and Vitest's __snapshots__/x.test.ts.snap, node:test's x.test.js.snapshot: named for the test that owns it
const baseName = (p: string) => p.slice(p.lastIndexOf('/') + 1);

export function weakenedGates(files: DiffFile[], rf: RepoFile): string[] {
  const out = new Set<string>();
  const owners = new Set(files.filter((f) => !SNAPSHOT.test(f.path)).map((f) => baseName(f.path)));
  for (const f of files) {
    if (matches(f.path, rf.paths.docs)) continue;
    const flag = (what: string) => out.add(`${f.path}: ${what}`);
    if (SNAPSHOT.test(f.path) && f.status !== 'removed' && !owners.has(baseName(f.path).replace(SNAPSHOT, ''))) flag('rewrites a snapshot, and no test that owns it changed');
    const lines = (f.patch ?? '').split('\n');
    const was = new Map<string, number>(); // each name's number on a removed line
    for (const l of lines) if (l.startsWith('-')) for (const [, name, n] of l.matchAll(NUMBER)) was.set(name!, Number(n));
    for (const l of lines.filter((x) => x.startsWith('+'))) {
      for (const [m] of l.matchAll(SUPPRESSION)) flag(`switches off a lint or type check (${m})`);
      if (/eslint/i.test(baseName(f.path))) for (const [m] of l.matchAll(ESLINT_OFF)) flag(`switches off a lint or type check (${m})`);
      for (const [m] of l.matchAll(BYPASS)) flag(`adds a way past the checks (${m})`);
      for (const [, name, n] of l.matchAll(NUMBER)) {
        const before = was.get(name!); const now = Number(n);
        if (before !== undefined && LARGER_IS_WEAKER.test(name!) && now > before) flag(`raises ${name} from ${before} to ${now}`);
        if (before !== undefined && SMALLER_IS_WEAKER.test(name!) && now < before) flag(`lowers ${name} from ${before} to ${now}`);
      }
    }
  }
  return [...out];
}
