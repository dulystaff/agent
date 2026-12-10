// A repo's .dulystaff/repo.yaml, and the files of a change. Together they give the kind of change, its risk fields and the irreversible
// set (docs/design.md, "Repos in v0.1" and "Evidence by kind of change"). Every doubt fails safe:
//   the repo file is read at the base commit, never the head, so a change cannot rewrite the rules it is judged by;
//   a diff that cannot be read in full is refused, never classified as smaller;
//   the irreversible set and the risk match any spelling of a protected path, while a kind other than behaviour needs a strict match.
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
export const BUILT_IN_IRREVERSIBLE: Record<'repo_file' | 'permissions_and_auth_settings' | 'ci_and_deploy' | 'secrets', string[]> = {
  repo_file: ['.dulystaff/**'], // the whole folder, not only repo.yaml: it moves the paths the policy reads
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
    '**/Pulumi.yaml', '**/Pulumi.*.yaml', '**/cdk.json', '**/buildspec.yml', '**/appspec.yml', // Pulumi, AWS CDK, CodeBuild and CodeDeploy (not app.yaml: too generic)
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
// The patterns a glob's braces expand to, as brace expansion does it: a group with no comma, or right after $, stays text. The
// grammar below has no nested braces.
const expand = (g: string): string[] => g.split(/(\{[^{}]*\})/).reduce<string[]>((out, part, i, all) => {
  const alts = i % 2 === 1 && part.includes(',') && !all[i - 1]!.endsWith('$') ? part.slice(1, -1).split(',') : [part];
  return out.flatMap((o) => alts.map((a) => o + a));
}, ['']);

// The glob grammar of a repo file. A glob outside it is refused, naming the rule; a glob inside it means the same to the matcher
// below as to path.matchesGlob, except that wildcards take a leading dot.
//   glob    = segment *("/" segment)        from the repo root: no leading /, and no empty, . or .. segment (GitHub lists none)
//   segment = "**" | 1*part                 at most REPO_GLOB_MAX_STARS "*" in a segment, counted after the braces expand
//   part    = literal | "?" | "*" | class | braces
//   class   = "[" ["!" | "^"] 1*(char | char "-" char) "]"   closed in its segment; no "[", "{" or "}" inside
//   braces  = "{" alt *("," alt) "}"        closed in its segment; an alternative is text and "?" only: no "/", "*", class or braces;
//                                           a group with no comma, or right after $, is text, as brace expansion leaves it
//   literal = any character but \ * ? [ ] { }      ("(" right after @ ? * + ! is refused too: it would be an extglob)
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
  if (/[@?*+!]\(/.test(g)) return 'has an extglob, @( ), ?( ), *( ), +( ) or !( ), which the matcher does not take';
  for (const s of g.split('/')) { const why = segmentProblem(s); if (why !== null) return why; }
  if (count(g, /\{/g) > REPO_GLOB_MAX_BRACES) return `has more than ${REPO_GLOB_MAX_BRACES} brace groups`;
  if (expansions(g) > REPO_GLOB_MAX_EXPANSIONS) return `expands to more than ${REPO_GLOB_MAX_EXPANSIONS} patterns`;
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
// chart: either path is under a folder whose tree, at the head or at the base, holds a Chart.yaml (a Helm chart).
export interface DiffFile { path: string; status: 'added' | 'modified' | 'removed' | 'renamed'; previousPath: string | null; link: boolean; chart: boolean }
// GitHub's statuses: a copy is a new file; a mode change, or an entry listed as unchanged, is a change. Any other status is refused.
const STATUS = new Map<string, DiffFile['status']>([
  ['added', 'added'], ['modified', 'modified'], ['removed', 'removed'], ['renamed', 'renamed'], ['copied', 'added'], ['changed', 'modified'], ['unchanged', 'modified'],
]);
// A path as git stores it: no empty, . or .. segment (git refuses those, so GitHub never lists one). A path too long to check is
// read, and classify counts it as irreversible.
const pathOk = (p: unknown): p is string => typeof p === 'string' && p !== '' && !/(^|\/)\.{0,2}(\/|$)/.test(p);
function toDiffFile(f: unknown): DiffFile {
  const m = isMap(f) ? f : {} as Record<string, unknown>;
  const path = m['filename']; const status = typeof m['status'] === 'string' ? STATUS.get(m['status']) : undefined; const prev = m['previous_filename'] ?? null;
  if (!pathOk(path) || status === undefined || (prev !== null && !pathOk(prev)) || (status === 'renamed' && prev === null)) {
    throw new DiffError(`GitHub listed a changed file it did not describe in full: ${JSON.stringify(f)?.slice(0, 200)}`);
  }
  return { path, status, previousPath: prev as string | null, link: false, chart: false };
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
// characters. One pattern costs at most (pattern segments + 1) x (path segments + 1) cells plus, for each segment cell, tokens x
// characters: at the caps under 128 x 512 + 65 x 257, about 82,000 steps (a lower-cased spelling can be up to twice as long). No case
// is exponential. Unlike minimatch, `*`, `?` and `**` take a leading dot like any other character: that matches more, never less,
// which fails safe for the irreversible set. Case counts the same on every platform, as the matcher does not ask the platform
// (path.matchesGlob ignored case in wildcard segments on macOS); the wide match adds the lower-case spellings itself.
type Token = null | ((ch: string) => boolean); // null is `*`
type Segment = string | Token[]; // `**`, a literal segment, or tokens
function classOf(body: string): (ch: string) => boolean {
  const not = body[0] === '!' || body[0] === '^'; const b = not ? body.slice(1) : body;
  const has = (ch: string) => {
    for (let i = 0; i < b.length; i++) {
      if (b[i + 1] === '-' && i + 2 < b.length) { if (b[i]! <= ch && ch <= b[i + 2]!) return true; i += 2; } else if (b[i] === ch) return true;
    }
    return false;
  };
  return not ? (ch) => b !== '' && !has(ch) : has;
}
function segmentOf(s: string): Segment {
  if (s === '**' || !/[*?[]/.test(s)) return s;
  const tokens: Token[] = [];
  for (let i = 0; i < s.length; i++) {
    const c = s[i]!; const end = c === '[' ? s.indexOf(']', i + 2) : -1; // a ] first in a class is one of its characters
    if (c === '*') { if (tokens.at(-1) !== null) tokens.push(null); } else if (c === '?') tokens.push(() => true);
    else if (end > 0) { tokens.push(classOf(s.slice(i + 1, end))); i = end; } else tokens.push((ch) => ch === c);
  }
  return tokens;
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
function patternHit(segments: Segment[], parts: string[], seen: Memo['segmentHits']): boolean {
  const fixed = segments.filter((s) => s !== '**').length + (segments.at(-1) === '**' ? 1 : 0); // each takes one path segment, a final ** one or more
  if (segments.includes('**') ? fixed > parts.length : fixed !== parts.length) return false;
  let reach = new Uint8Array(parts.length + 1); reach[0] = 1; // reach[j]: the segments so far take the first j path segments
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i]!; const next = new Uint8Array(parts.length + 1); let any = 0;
    if (seg === '**') {
      const last = i === segments.length - 1;
      for (let j = 0; j <= parts.length; j++) { const before = any; any |= reach[j]!; next[j] = last ? before : any; }
    } else {
      for (let j = 0; j < parts.length; j++) if (reach[j] && (typeof seg === 'string' ? seg === parts[j] : once(seen, seg, parts[j]!))) { next[j + 1] = 1; any = 1; }
    }
    if (!any) return false;
    reach = next;
  }
  return reach[parts.length] === 1;
}
// A glob segment against a path segment, once per classify call: the patterns braces expand to share most of their segments.
function once(seen: Memo['segmentHits'], seg: Token[], part: string): boolean {
  let parts = seen.get(seg); if (parts === undefined) seen.set(seg, (parts = new Map()));
  let hit = parts.get(part); if (hit === undefined) parts.set(part, (hit = segmentHit(seg, part)));
  return hit;
}

// One match per pair of path form and glob in a classify call: a rename, the strict match inside the wide one, the kind's own checks
// and a glob listed under two keys would otherwise ask for the same pair again. Each glob's patterns, and each segment, compile once.
interface Memo {
  hits: Map<string, Map<string, boolean>>; patterns: Map<string, Segment[][]>; segments: Map<string, Segment>; segmentHits: Map<Token[], Map<string, boolean>>;
}
const newMemo = (): Memo => ({ hits: new Map(), patterns: new Map(), segments: new Map(), segmentHits: new Map() });
// An object, so a test can count the calls.
export const globMatcher = {
  match(path: string, glob: string, memo: Memo = newMemo()): boolean {
    const segmentOnce = (s: string) => { let seg = memo.segments.get(s); if (seg === undefined) memo.segments.set(s, (seg = segmentOf(s))); return seg; };
    let patterns = memo.patterns.get(glob);
    if (patterns === undefined) memo.patterns.set(glob, (patterns = expand(glob).map((p) => p.split('/').map(segmentOnce))));
    const parts = path.split('/');
    return patterns.some((segments) => patternHit(segments, parts, memo.segmentHits));
  },
};
function globHit(memo: Memo, form: string, glob: string): boolean {
  let forms = memo.hits.get(glob); if (forms === undefined) memo.hits.set(glob, (forms = new Map()));
  let hit = forms.get(form); if (hit === undefined) forms.set(form, (hit = globMatcher.match(form, glob, memo)));
  return hit;
}
const strictly = (memo: Memo, p: string, globs: string[]) => globs.some((g) => globHit(memo, p, g));

// The strict match the kind uses: the path as GitHub lists it, case and all, in NFC. `*.md` matches only the top level.
export const matches = (path: string, globs: string[]): boolean => strictly(newMemo(), cut(nfc(path)), globs.map(nfc));

// The wide match the irreversible set and the risk use, for a path and globs already in NFC. It always covers the strict match, and
// adds every spelling that could be the protected path: any case, \ as a separator, . and .. resolved (and not), and the path as a
// folder, so a submodule or a symlink standing where a protected folder goes counts. A dot file needs no spelling of its own, since the
// matcher's wildcards take a leading dot. Matching more only asks the owner more often.
function touches(memo: Memo, p: string, globs: string[]): boolean {
  if (strictly(memo, p, globs)) return true;
  const l = p.toLowerCase().replaceAll('\\', '/');
  const n = posix.normalize(l).replace(/^(?:\.{1,2}\/|\/)+/, '');
  const forms = [...new Set([l, n, `${n}/x`])];
  return globs.some((g) => { const lower = g.toLowerCase(); return forms.some((form) => globHit(memo, form, lower)); });
}

export type RiskField = 'migration' | 'repo_file' | 'auth' | 'dependency' | 'ui' | 'tests_changed' | 'tests_removed';
// path_unreadable: a path too long to check. unchecked: a file classify had no time left for (CLASSIFY_BUDGET_MS).
export type Irreversible = 'migration' | 'repo_file' | 'permissions_and_auth_settings' | 'ci_and_deploy' | 'secrets' | 'links_and_submodules' | 'path_unreadable' | 'unchecked';
export interface Classification { kind: ChangeKind; risk: RiskField[]; irreversible: Irreversible[]; ui: boolean; testsRemoved: string[]; why: string[] }
const RISKS: RiskField[] = ['migration', 'repo_file', 'auth', 'dependency', 'ui', 'tests_changed', 'tests_removed'];
const IRREVERSIBLE: Irreversible[] = ['migration', 'repo_file', 'permissions_and_auth_settings', 'ci_and_deploy', 'secrets', 'links_and_submodules', 'path_unreadable', 'unchecked'];
const RISK_OF: Partial<Record<Irreversible, RiskField>> = { migration: 'migration', repo_file: 'repo_file', permissions_and_auth_settings: 'auth' };
const REASON: Record<Irreversible, string> = {
  migration: 'a migration', repo_file: 'the .dulystaff folder', permissions_and_auth_settings: 'permission and auth settings',
  ci_and_deploy: 'CI or deploy settings', secrets: 'a file that may hold secrets', links_and_submodules: 'a symlink or a submodule',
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
    docs &&= paths.every((p) => pathOk(p) && strictly(memo, p, docsGlobs));
    dependency &&= paths.every((p) => pathOk(p) && strictly(memo, p, deps));
    const hit = (globs: string[]) => paths.some((p) => touches(memo, p, globs));
    const on = IRREVERSIBLE.filter((i) => (i === 'links_and_submodules' ? f.link : i === 'path_unreadable' ? unreadable : i === 'unchecked' ? false
      : i === 'ci_and_deploy' ? f.chart || hit(globsOf[i]) : hit(globsOf[i])));
    for (const i of on) { irreversible.add(i); const r = RISK_OF[i]; if (r) risk.add(r); }
    if (hit(deps)) risk.add('dependency');
    if (hit(ui)) risk.add('ui');
    if (hit(tests)) risk.add('tests_changed');
    // A test removed, or moved where the test paths (strictly) do not reach, is a test gone: 0 is the path, 1 the old path.
    const gone = f.status === 'removed' ? 0 : f.status === 'renamed' && paths.length === 2 && !strictly(memo, paths[0]!, tests) ? 1 : -1;
    if (gone >= 0 && touches(memo, paths[gone]!, tests)) testsRemoved.push(pathsOf(f)[gone]!);
    if (on.length > 0) why.push(`${line}: ${on.map((i) => REASON[i]).join('; ')}`);
  }
  if (testsRemoved.length > 0) risk.add('tests_removed');
  const kind: ChangeKind = !whole ? 'behaviour' : docs ? 'docs' : dependency ? 'dependency' : refactor ? 'refactor' : 'behaviour';
  return { kind, risk: RISKS.filter((r) => risk.has(r)), irreversible: IRREVERSIBLE.filter((i) => irreversible.has(i)), ui: risk.has('ui'), testsRemoved, why };
}
