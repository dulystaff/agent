import { afterEach, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join, posix } from 'node:path';
import { loadConfig } from '../src/config.ts';
import {
  CLASSIFY_BUDGET_MS, DIFF_PATH_MAX_CHARS, DIFF_SEGMENT_MAX_CHARS, GITHUB_COMPARE_FILES_MAX, GITHUB_MAX_PAGES, REPO_FILE_MAX_PATTERNS, REPO_GLOB_MAX_BRACES, REPO_GLOB_MAX_CHARS,
} from '../src/constants.ts';
import { createGitHub, GitHubError, WrongCredential, type GitHub } from '../src/github.ts';
import { createLog } from '../src/log.ts';
import {
  BUILT_IN_IRREVERSIBLE, classify, DiffError, diffFiles, matches, parseRepoFile, readRepoFile, RepoFileError,
  type DiffFile, type Irreversible, type PathKey, type RepoFile,
} from '../src/repo-file.ts';
import { fakeClock } from './helpers/clock.ts';
import { configFixture } from './helpers/config.ts';
import { startFakeGitHub, type FakeFile, type FakeGitHub } from './helpers/fake-github.ts';

const fixture = readFileSync(new URL('./fixtures/repo.yaml', import.meta.url), 'utf8');
const BASE = 'b'.repeat(40), HEAD = 'c'.repeat(40), OTHER = 'd'.repeat(40);
const KEYS: PathKey[] = ['tests', 'docs', 'ui', 'manifests', 'lockfiles', 'migrations', 'auth'];

// Small edits of the fixture's text, one line at a time.
const drop = (text: string, key: string) => text.split('\n').filter((l) => !l.trimStart().startsWith(`${key}:`)).join('\n');
const add = (text: string, line: string) => `${text.trimEnd()}\n${line}\n`;
const set = (text: string, key: string, value: string) => text.split('\n').map((l) => (l.startsWith(`${key}:`) ? `${key}: ${value}` : l)).join('\n');
const withPaths = (value: string) => `${fixture.split('\npaths:')[0]}\npaths: ${value}\n`; // the fixture with its whole paths block replaced
const withMigrations = (glob: string) => fixture.replace('["migrations/**"]', JSON.stringify([glob]));

const rf = parseRepoFile(fixture);
const EMPTY: Record<PathKey, string[]> = { tests: [], docs: [], ui: [], manifests: [], lockfiles: [], migrations: [], auth: [] };
const bare: RepoFile = { ...rf, paths: EMPTY }; // a repo file that protects nothing of its own
const only = (key: PathKey, glob: string): RepoFile => ({ ...rf, paths: { ...EMPTY, [key]: [glob] } });
const f = (path: string, status: DiffFile['status'] = 'modified', link = false, chart = false): DiffFile => ({ path, status, previousPath: null, link, chart });
const moved = (from: string, to: string): DiffFile => ({ path: to, status: 'renamed', previousPath: from, link: false, chart: false });

let fake: FakeGitHub, gh: GitHub;
beforeEach(async () => {
  fake = await startFakeGitHub({ clock: fakeClock() });
  fake.addRepo('alex/site'); fake.addRepo('alex/other'); fake.addRepo('larch-org/shop');
  fake.setTree('alex/site', BASE, []); fake.setTree('alex/site', HEAD, []); // no symlink or submodule unless a test says so
  const c = configFixture();
  const raw = structuredClone(c.valid) as unknown as { github: Record<string, unknown> };
  raw.github['apiUrl'] = fake.url;
  raw.github['app'] = { appId: fake.appId, privateKeyFile: fake.appKeyFile };
  raw.github['tokens'] = [{ owner: 'alex', kind: 'classic', file: c.alexTokenFile }, { owner: 'larch-org', kind: 'fine_grained', file: c.tokenFile }];
  writeFileSync(c.alexTokenFile, `${fake.ottoToken('alex')}\n`); writeFileSync(c.tokenFile, `${fake.ottoToken('larch-org')}\n`);
  gh = createGitHub({
    config: loadConfig(c.write(raw)), clock: fakeClock(), guard: { allows: () => true }, log: createLog(join(c.dir, 'agent.log'), () => gh.secrets()),
    onRevoked: async () => {}, onAppSuspended: () => {},
  });
});
afterEach(async () => { await fake.close(); });

// --- parsing ---

test('the design example parses, every field in place', () => {
  const want: RepoFile = {
    test: 'npm test', newTests: 'npm test -- {files}', docsBuild: 'npm run docs', preview: 'npm run preview', designTokens: 'web/tokens.css',
    paths: { tests: ['test/**'], docs: ['docs/**', '*.md'], ui: ['web/**'], manifests: ['package.json'], lockfiles: ['package-lock.json'],
      migrations: ['migrations/**'], auth: ['src/auth/**'] },
  };
  assert.deepEqual(rf, want);
});

test('test and every one of the seven path keys are required; an empty list is allowed', () => {
  for (const k of KEYS) assert.throws(() => parseRepoFile(drop(fixture, k)), new RegExp(`paths\\.${k} is required`), k);
  assert.throws(() => parseRepoFile(drop(fixture, 'test')), (e: unknown) => e instanceof RepoFileError && /\btest is required/.test(e.message));
  assert.throws(() => parseRepoFile(withPaths('{}')), /paths\.tests is required/);
  assert.throws(() => parseRepoFile(drop(withPaths(''), 'paths')), /\bpaths is required/);
  assert.deepEqual(parseRepoFile(fixture.replace('migrations: ["migrations/**"]', 'migrations: []')).paths.migrations, []);
});

test('the optional commands may be left out, and are null then', () => {
  let text = fixture; for (const k of ['new_tests', 'docs_build', 'preview', 'design_tokens']) text = drop(text, k);
  const r = parseRepoFile(text);
  assert.deepEqual([r.newTests, r.docsBuild, r.preview, r.designTokens], [null, null, null, null]);
});

test('an unknown key is refused, at the top and under paths', () => {
  assert.throws(() => parseRepoFile(add(fixture, '  migration: ["db/**"]')), /unknown key paths\.migration\b/);
  assert.throws(() => parseRepoFile(`merge: do\n${fixture}`), /unknown key merge\b/); // policy never lives in the repo file
  assert.throws(() => parseRepoFile(`__proto__: x\ntoString: y\n${fixture}`), (e: unknown) => e instanceof RepoFileError && e.problems.length === 2);
});

test('new_tests must name {files}', () => assert.throws(() => parseRepoFile(set(fixture, 'new_tests', 'npm test')), /\{files\}/));

test('every problem is listed at once', () => {
  const text = add(set(drop(fixture, 'test'), 'new_tests', 'npm test'), '  migration: ["db/**"]');
  assert.throws(() => parseRepoFile(text), (e: unknown) => e instanceof RepoFileError && e.problems.length === 3
    && /test is required/.test(e.message) && /\{files\}/.test(e.message) && /unknown key paths\.migration/.test(e.message));
});

test('a file that is not a mapping, not YAML, or holds the wrong types is refused', () => {
  for (const text of ['', '- a\n- b\n', 'test: [\n', `${fixture}test: again\n`]) assert.throws(() => parseRepoFile(text), RepoFileError, JSON.stringify(text));
  assert.throws(() => parseRepoFile(set(fixture, 'test', '42')), /test must be/);
  assert.throws(() => parseRepoFile(set(fixture, 'test', '""')), /test must be/);
  assert.throws(() => parseRepoFile(withPaths('["a"]')), /paths must be a mapping/);
  assert.throws(() => parseRepoFile(fixture.replace('["migrations/**"]', '"migrations/**"')), /paths\.migrations must be a list/);
  assert.throws(() => parseRepoFile(fixture.replace('["migrations/**"]', '[1]')), /paths\.migrations must be a list/);
});

test('a glob that could never match a path from the repo root is refused, so a protected path cannot be switched off by a typo', () => {
  for (const g of ['./migrations/**', '/migrations/**', 'db/../migrations/**', 'db/./x', '']) assert.throws(() => parseRepoFile(withMigrations(g)), /paths\.migrations/, g);
});

test('a glob that could take too long to match is refused: too long, too many braces or expansions, a range, an extglob, or too many stars', () => {
  const t = Date.now();
  const refused = [
    'a'.repeat(REPO_GLOB_MAX_CHARS + 1), '{a,b}'.repeat(16), // 16 brace pairs took 17.5 s to match
    `{a,b}${'{c}'.repeat(REPO_GLOB_MAX_BRACES)}`, // one group too many, though it expands to 2 patterns
    `{${'abcdefghijklmnopqrstuvwxyz'.slice(0, 9).split('').join(',')}}`.repeat(3), // 3 groups, but 729 patterns
    '{a,b,c,d,e,f,g,h,i}/{j,k}', // 18 patterns, two over the cap
    '{a,b}{c,d}{e,f}{g,{h,i}}', // 5 groups, and 24 patterns (counted as 32: a nested group counts twice)
    `{x,{${'abcdefghijklmnopq'.split('').join(',')}}}`, // 2 groups and 39 characters: only the pattern count refuses it (18, counted as 34)
    'x{1..100000}', '{1..1000}{1..1000}', '{a..z}', 'src/{a,{1..3}}', // a range took 25.7 s for one file
    'src/@(a|b)', 'src/?(a)', 'src/*(a)', 'src/+(a|aa)b', 'src/!(a)', '@(a|a)'.repeat(4), // @(a|a) 21 times: about 29 s for 299 files
    '*a*b*', 'x/*a*a*/y',
  ];
  for (const g of refused) assert.throws(() => parseRepoFile(withMigrations(g)), /paths\.migrations/, g);
  assert.ok(Date.now() - t < 1_000); // the parser refuses them without matching
  const kept = ['a'.repeat(REPO_GLOB_MAX_CHARS), '{src,lib}/**/*.{test,spec}.{ts,js}', '{a,b}/{c,d}/{e,f}/{g,h}', `{${'abcdefghijklmnop'.split('').join(',')}}/**`,
    '*.test.*', '**/x/**', 'a..b/c', 'src/(a)', 'docs/[a-z]?.md'];
  for (const g of kept) assert.deepEqual(parseRepoFile(withMigrations(g)).paths.migrations, [g], g);
});

test('repo-file globs follow a small grammar, so one match costs a bounded time; anything else is refused with the rule it breaks (review round 4)', () => {
  const t = Date.now();
  const refused: [string, RegExp][] = [
    // a brace alternative holding a / joined counted segments into one matched segment: 4 such globs took 15.7 s for one file
    ['*a*{,/}*b*', /close it in its segment/], ['{*a*,x/}*b*', /close it in its segment/], ['*a*{,/}*b*{,/}*c*', /close it in its segment/],
    ['*a*{,/}*b*{,/}*c*{,/}*d*', /close it in its segment/], ['**/*a*{,/}*b*{,/}*c*{,/}*d*', /close it in its segment/],
    ['*a*{,/}*b*{,/}*c*{,/}*d*{,/}*e*', /close it in its segment/], ['*a*{,/}*b*{,/}*c*{,/}*d*{,/}*X*', /close it in its segment/],
    ['*{,/}*{,/}*x', /close it in its segment/], ['*{,/}*{,/}*{,/}*x', /close it in its segment/], ['*{,/}*{,/}*{,/}*{,/}*x', /close it in its segment/],
    // an alternative holds plain text and ? only
    ['a{b*,c}', /alternative/], ['*a*{b*,c}', /alternative/], ['{a,**}/x', /alternative/], ['{a,{b,c}}', /alternative/], ['{a,[bc]}', /alternative/],
    ['src/{a,b', /\{ with no \}/], ['src/a}', /\} with no \{/],
    // a class lists characters and ranges, with no nesting
    ['src/[[:alpha:]]', /class/], ['src/[]x', /class/], ['src/[ab', /\[ with no \]/], ['src/ab]', /\] with no \[/],
    ['src\\auth/**', /backslash/], ['migrations//x', /empty segment/], ['migrations/', /empty segment/],
    ['*a*b*', /stars/], ['x/*a*a*/y', /stars/], ['***', /stars/],
  ];
  for (const [g, why] of refused) {
    assert.throws(() => parseRepoFile(withMigrations(g)), (e: unknown) => e instanceof RepoFileError && /paths\.migrations/.test(e.message) && why.test(e.message), g);
  }
  assert.ok(Date.now() - t < 1_000); // refused without matching
  const kept = ['{a,b}/x', 'docs/{intro,guide?}.md', 'a{,.local}', '[!.]x/**', 'src/[a-z_]*.ts', '**', '**/a**', '*,x', 'a(b)/**', '#x', '!x'];
  for (const g of kept) assert.deepEqual(parseRepoFile(withMigrations(g)).paths.migrations, [g], g);
  for (const g of Object.values(BUILT_IN_IRREVERSIBLE).flat()) parseRepoFile(withMigrations(g)); // the built-ins fit the grammar too
});

test('the repo file as a whole expands to at most REPO_FILE_MAX_PATTERNS patterns: 64 is kept, 65 is refused', () => {
  const others = KEYS.filter((k) => k !== 'migrations').reduce((n, k) => n + rf.paths[k].length, 0); // the fixture's other globs, one pattern each
  const migrations = (n: number) => [...Array.from({ length: n - 16 }, (_, i) => `m${i}/**`), `{${'abcdefghijklmnop'.split('').join(',')}}/**`]; // the brace counts 16
  const at = (total: number) => fixture.replace('["migrations/**"]', JSON.stringify(migrations(total - others)));
  assert.equal(REPO_FILE_MAX_PATTERNS, 64);
  assert.equal(parseRepoFile(at(64)).paths.migrations.length, 64 - others - 15);
  assert.throws(() => parseRepoFile(at(65)), (e: unknown) => e instanceof RepoFileError && e.problems.length === 1 && /\b65 patterns/.test(e.message) && /\b64\b/.test(e.message));
});

test('the worst globs accepted, with the built-ins, classify 299 hostile renamed paths quickly, every file checked (measured about 0.3 s; 1 s is the budget)', () => {
  const worst = ['**/*{A,B,C,D,E,F,G,H,I,J,K,L,M,N,O,P}*/**/*.A*/**/.B*/**/*.SQL', '**/*{A,B}*/**/*{E,F}*/**/*{I,J}*/**/*{K,L}*/**/*.SQL'];
  for (const g of worst) parseRepoFile(withMigrations(g)); // both are accepted
  const seg = (i: number) => `.A${'a'.repeat(40)}\\.${'E'.repeat(8)}a${i}`;
  const path = (i: number) => { let p = seg(i); for (let k = 1; `${p}/${seg(i + k)}/.Ix.K.sQl`.length <= DIFF_PATH_MAX_CHARS; k++) p += `/${seg(i + k)}`; return `${p}/.Ix.K.sQl`; };
  const hostile = Array.from({ length: 299 }, (_, i): DiffFile => ({ path: path(i), status: 'renamed', previousPath: path(i + 1_000).toUpperCase(), link: false, chart: false }));
  const t = Date.now();
  const c = classify(hostile, { ...rf, paths: Object.fromEntries(KEYS.map((k) => [k, worst])) as Record<PathKey, string[]> }, false);
  assert.ok(Date.now() - t < 3_000, `${Date.now() - t} ms`); // generous for a slow CI machine; a range alone took 25.7 s for one file
  assert.ok(!c.irreversible.includes('unchecked'), `${c.why.filter((w) => w.endsWith('in time')).length} files left unchecked`);
});

test('the worst repo file the grammar accepts costs one file a bounded time, and a diff of 299 such files ends within the budget plus one file (review round 4)', () => {
  // 64 two-star patterns that never match, against one-segment names at the 255 cap, dotted and in upper case so each wide spelling is a full match
  const repoFile = (glob: (i: number) => string) => parseRepoFile(withPaths(`\n${KEYS.map((k, j) => `  ${k}: ${JSON.stringify(Array.from({ length: 64 }, (_, i) => glob(i)).filter((_, i) => i % 7 === j))}`).join('\n')}`));
  const name = (i: number) => `.${'A'.repeat(250)}${String(i).padStart(4, '0')}`;
  const file = (i: number) => moved(name(2 * i), name(2 * i + 1));
  for (const glob of [(i: number) => `.*a*X${i}`, (i: number) => `.*a*X${i}/**`]) {
    const r = repoFile(glob);
    const t = performance.now(); classify([file(9_000)], r, false); const ms = performance.now() - t;
    assert.ok(ms < 500, `${glob(0)}: ${ms} ms for one file`); // measured 47 to 61 ms on each pattern's first run, 9 to 15 ms after; the old grammar let one take 15.7 s
  }
  const r = repoFile((i) => `.*a*X${i}/**`);
  const t = performance.now(); const c = classify(Array.from({ length: 299 }, (_, i) => file(i)), r, false); const ms = performance.now() - t;
  assert.ok(ms < CLASSIFY_BUDGET_MS + 500, `${ms} ms for 299 files`); // the budget is checked between files, so it overruns by one file at most
  const unchecked = c.why.filter((w) => w.endsWith('in time')).length; // about 190 here: such a diff asks for the owner's Face ID
  assert.deepEqual(c.irreversible, unchecked > 0 ? ['unchecked'] : []); assert.equal(c.why.length, unchecked); assert.equal(c.kind, 'behaviour');
});

// --- matching ---

test('*.md matches only the top level', () => {
  assert.equal(matches('README.md', ['*.md']), true); assert.equal(matches('src/a.md', ['*.md']), false);
  assert.equal(matches('docs/a/b.md', ['docs/**']), true);
});

// --- the kind ---

test('kinds', () => {
  assert.equal(classify([f('docs/a.md'), f('README.md')], rf, false).kind, 'docs');
  assert.equal(classify([f('package.json'), f('package-lock.json')], rf, false).kind, 'dependency');
  assert.equal(classify([f('src/a.ts')], rf, true).kind, 'refactor');
  assert.equal(classify([f('docs/a.md'), f('src/a.ts')], rf, false).kind, 'behaviour');
  assert.equal(classify([f('package.json'), f('src/a.ts')], rf, false).kind, 'behaviour');
});

test('the kind fails safe: no files, a rename from outside, or a path the strict match does not take is a behaviour change', () => {
  assert.equal(classify([], rf, false).kind, 'behaviour'); // never "docs" because nothing failed to match
  assert.equal(classify([moved('src/a.ts', 'docs/a.md')], rf, false).kind, 'behaviour');
  assert.equal(classify([moved('src/a.ts', 'package.json')], rf, false).kind, 'behaviour');
  // (a wildcard segment ignores case on macOS, where matchesGlob passes nocase for magic segments, so README.MD is not a case here)
  for (const p of ['Docs/a.md', './docs/a.md', 'docs/../src/a.ts', 'PACKAGE.json']) assert.equal(classify([f(p)], rf, false).kind, 'behaviour', p);
});

// --- the irreversible set and the risk ---

test('every file under the migration paths is irreversible', () => {
  const c = classify([f('migrations/0042_drop_legacy_token.sql', 'added')], rf, false);
  assert.deepEqual(c.irreversible, ['migration']); assert.deepEqual(c.risk, ['migration']);
  assert.deepEqual(c.why, ['adds migrations/0042_drop_legacy_token.sql: a migration']);
  assert.deepEqual(classify([f('migrations/a/b/old.sql', 'removed')], rf, false).why, ['removes migrations/a/b/old.sql: a migration']);
});

test('a rename out of the migration or auth paths still counts', () => {
  const mig = classify([moved('migrations/0042.sql', 'archive/0042.sql')], rf, false);
  assert.ok(mig.irreversible.includes('migration'));
  assert.deepEqual(mig.why, ['moves migrations/0042.sql to archive/0042.sql: a migration']);
  const auth = classify([moved('src/auth/login.ts', 'src/old/login.ts')], rf, false);
  assert.ok(auth.irreversible.includes('permissions_and_auth_settings')); assert.deepEqual(auth.risk, ['auth']);
  assert.ok(classify([moved('src/old/login.ts', 'src/auth/login.ts')], rf, false).irreversible.includes('permissions_and_auth_settings'));
});

test('a change to .dulystaff/repo.yaml, or anything else in .dulystaff, is irreversible, whatever the change', () => {
  for (const file of [f('.dulystaff/repo.yaml'), f('.dulystaff/repo.yaml', 'removed'), f('.dulystaff/repo.yaml', 'added'), moved('.dulystaff/repo.yaml', 'old.yaml'),
    f('.dulystaff/repo.yaml.bak', 'added'), f('.dulystaff/notes/x.md', 'added')]) {
    const c = classify([file], bare, false);
    assert.deepEqual(c.irreversible, ['repo_file'], file.path); assert.ok(c.risk.includes('repo_file'));
  }
  assert.deepEqual(classify([f('.dulystaff/repo.yaml')], rf, false).why, ['changes .dulystaff/repo.yaml: the .dulystaff folder']);
});

test('one file in several protected sets is one line naming each', () => {
  const both: RepoFile = { ...rf, paths: { ...rf.paths, auth: ['migrations/auth/**'] } };
  const c = classify([f('migrations/auth/0001_roles.sql', 'added')], both, false);
  assert.deepEqual(c.irreversible, ['migration', 'permissions_and_auth_settings']);
  assert.deepEqual(c.why, ['adds migrations/auth/0001_roles.sql: a migration; permission and auth settings']);
});

test('path matching for the irreversible set is not fooled by case, by ./ or .. segments, by a backslash, or by a dot file', () => {
  const tricks: [string, Irreversible][] = [
    ['Migrations/0042.sql', 'migration'], ['MIGRATIONS/0042.SQL', 'migration'], ['./migrations/0042.sql', 'migration'],
    ['src/../migrations/0042.sql', 'migration'], ['migrations/../src/a.ts', 'migration'], ['/migrations/0042.sql', 'migration'],
    ['migrations//0042.sql', 'migration'], ['migrations\\0042.sql', 'migration'], ['migrations/.0042.sql', 'migration'],
    ['migrations/.hidden/0042.sql', 'migration'], ['SRC/Auth/login.ts', 'permissions_and_auth_settings'], ['src/auth/.htaccess', 'permissions_and_auth_settings'],
    ['.Dulystaff/Repo.yaml', 'repo_file'], ['./.dulystaff/repo.yaml', 'repo_file'], ['x/../.dulystaff/repo.yaml', 'repo_file'],
  ];
  for (const [path, which] of tricks) assert.deepEqual(classify([f(path)], rf, false).irreversible, [which], path);
  const upper: RepoFile = { ...rf, paths: { ...rf.paths, auth: ['src/Auth/**'] } }; // the glob's case does not matter either
  assert.deepEqual(classify([f('src/auth/login.ts')], upper, false).irreversible, ['permissions_and_auth_settings']);
  // case and a dot after a brace together: neither the strict match nor the dot stand-in alone takes these
  assert.deepEqual(classify([f('MIGRATIONS/0042.SQL')], only('migrations', 'migrations/*{.sql,.js}'), false).irreversible, ['migration']);
  assert.deepEqual(classify([f('Config/App.TOML')], only('migrations', 'config/app{.json,.yml}'), false).irreversible, []);
});

test('the wide match always covers the strict one: brace, extglob, class and escaped globs included', () => {
  const globs = ['migrations/**', 'migrations/*{.sql,.js}', 'src/auth/*{.ts,.js}', '.env{,.local}', 'config/secrets{.json,.yml}', 'db/schema{.sql,.rb}',
    'src/[.]env', 'src/\\.env', 'src/@(.env|x)', '{.github,ci}/**', 'db/*.sql', '**/migrations/**', 'src/auth/**/*.{ts,js}', 'src/auth/**/*@(.ts|.js)', '*.md',
    'docs/?.md'];
  const paths = ['migrations/0042.sql', 'migrations/0042.js', 'src/auth/login.ts', '.env.local', '.env', 'config/secrets.json', 'db/schema.sql', 'src/.env',
    'src/x', '.github/workflows/x.yml', 'ci/a.yml', 'db/x.sql', 'a/.b/migrations/x.sql', 'src/auth/a/b.js', 'README.md', 'src/auth/login.rb',
    'docs/İ.md']; // a capital dotted I: one character, and two once lower-cased, so only the strict match takes it for `?`
  let strict = 0;
  for (const g of globs) {
    for (const p of paths) {
      if (!matches(p, [g])) continue;
      strict += 1;
      assert.ok(classify([f(p)], only('migrations', g), false).irreversible.includes('migration'), `${p} vs ${g}`);
    }
  }
  assert.ok(strict >= 20, `only ${strict} strict matches in the table`);
});

test('a path that is a protected folder itself counts, so a submodule or a symlink in its place does too', () => {
  assert.ok(classify([f('src/auth', 'added')], rf, false).irreversible.includes('permissions_and_auth_settings'));
  assert.ok(classify([f('migrations', 'added')], rf, false).irreversible.includes('migration')); // a repo with no tracked migration yet
  assert.ok(classify([moved('migrations', 'db')], rf, false).irreversible.includes('migration'));
  assert.ok(classify([f('.github', 'added')], bare, false).irreversible.includes('ci_and_deploy'));
});

test('a path that only looks like a protected one in its basename is not in the irreversible set', () => {
  for (const path of ['test/fixtures/.dulystaff/repo.yaml', 'docs/repo.yaml', 'src/migrations/0042.sql', 'db/0042_migrations.sql', 'src/auth.ts', 'docs/src/auth/login.md',
    'docs/github/ci.md', 'src/keyboard.ts', 'src/env.ts', 'src/components/charts/Bar.tsx', 'web/charts/line.ts']) { // a UI charts folder is not Helm
    const c = classify([f(path)], rf, false);
    assert.deepEqual(c.irreversible, [], path); assert.deepEqual(c.why, [], path);
  }
});

test('Helm charts count wherever they sit: every path of the review\'s probe', () => {
  const want: [string, Irreversible[]][] = [
    ['deploy/helm/api/templates/deployment.yaml', ['ci_and_deploy']], ['deploy/helm/api/templates/_helpers.tpl', ['ci_and_deploy']],
    ['infra/charts/api/templates/rbac.yaml', ['ci_and_deploy']], ['ops/charts/web/templates/secret.yaml', ['ci_and_deploy', 'secrets']],
    ['deploy/helm/api/values.yaml', ['ci_and_deploy']], ['deploy/helm/api/values.prod.yaml', ['ci_and_deploy']], ['deploy/helm/api/values/prod.yaml', ['ci_and_deploy']],
    ['deploy/helm/api/crds/x.yaml', ['ci_and_deploy']], ['deploy/helm/api/charts/redis-1.2.3.tgz', ['ci_and_deploy']], ['.helm/templates/deployment.yaml', ['ci_and_deploy']],
    ['helm/api/templates/deployment.yaml', ['ci_and_deploy']], ['charts/api/templates/deployment.yaml', ['ci_and_deploy']], ['Charts/api/templates/x.yaml', ['ci_and_deploy']],
    ['deploy/k8s/x.yaml', ['ci_and_deploy']], ['deploy/kustomize/overlays/prod/kustomization.yaml', ['ci_and_deploy']],
    ['src/helm/icon.svg', ['ci_and_deploy']], // a folder named helm counts: UI folders by that name are rare
    ['services/api/.helm/templates/deployment.yaml', ['ci_and_deploy']], ['infra/charts/api/values/prod.yaml', ['ci_and_deploy']], // review round 4
    // nothing in these paths says Helm or deploy; a Chart.yaml in their tree would still make them count (see diffFiles)
    ['manifests/deployment.yaml', []], ['deploy/kustomize/base/deployment.yaml', []], ['helmfile.yaml', []], ['deploy/helmfile.d/10-api.yaml', []],
    ['src/components/charts/Bar.tsx', []],
  ];
  for (const [path, which] of want) assert.deepEqual(classify([f(path)], bare, false).irreversible, which, path);
});

test('a file under a folder whose tree holds a Chart.yaml counts as CI or deploy settings', () => {
  const c = classify([f('ops/web/templates/x.yaml', 'modified', false, true), f('src/a.ts')], bare, false);
  assert.deepEqual(c.irreversible, ['ci_and_deploy']); assert.deepEqual(c.why, ['changes ops/web/templates/x.yaml: CI or deploy settings']);
});

test('a path too long to check counts as irreversible, its kind is behaviour, and it is matched only cut at the caps', () => {
  const longSeg = `docs/${'a'.repeat(DIFF_SEGMENT_MAX_CHARS - 2)}.md`; // a segment of 256 characters
  const longPath = Array.from({ length: 6 }, () => 'b'.repeat(100)).join('/'); // 605 characters, each segment fine
  const c = classify([f(longSeg, 'added'), f(longPath)], bare, false);
  assert.deepEqual(c.irreversible, ['path_unreadable']);
  assert.deepEqual(c.why, [`adds ${longSeg}: a file path too long to check`, `changes ${longPath}: a file path too long to check`]);
  assert.equal(classify([f(longSeg)], rf, false).kind, 'behaviour'); // never docs, though docs/** would take it
  assert.deepEqual(classify([moved(`migrations/${'m'.repeat(300)}.sql`, 'a.sql')], rf, false).irreversible, ['migration', 'path_unreadable']); // still matched, cut
  const fits = [`docs/${'a'.repeat(DIFF_SEGMENT_MAX_CHARS - 3)}.md`, `${'c'.repeat(255)}/${'d'.repeat(DIFF_PATH_MAX_CHARS - 258)}/e`]; // a 255 segment; 512 in all
  assert.deepEqual(fits.map((p) => [p.length, Math.max(...p.split('/').map((s) => s.length))]), [[260, 255], [512, 255]]);
  for (const p of fits) assert.deepEqual(classify([f(p)], rf, false).irreversible, [], p);
  assert.equal(classify([f(fits[0]!)], rf, false).kind, 'docs');
});

test('classify stops matching once CLASSIFY_BUDGET_MS is spent: each file not yet checked counts as irreversible, and the kind is behaviour', () => {
  assert.equal(CLASSIFY_BUDGET_MS, 1_000);
  let t = -400; const jumps = { now: () => (t += 400) }; // 0 at the start, then 400, 800, 1200 before each file: the third finds it spent
  const files = [f('docs/a.md'), f('docs/b.md'), f('docs/c.md'), f('migrations/0042.sql', 'added')];
  const c = classify(files, rf, false, jumps);
  assert.equal(c.kind, 'behaviour'); assert.deepEqual(c.irreversible, ['unchecked']);
  assert.deepEqual(c.why, ['changes docs/c.md: too many files or patterns to check in time', 'adds migrations/0042.sql: too many files or patterns to check in time']);
  const all = classify(files.slice(0, 3), rf, false, { now: () => 0 }); // with time to spare the same files are docs, and nothing is irreversible
  assert.equal(all.kind, 'docs'); assert.deepEqual(all.irreversible, []);
  // a dependency change that runs out of time is a behaviour change too
  t = -400;
  const deps = classify([f('package.json'), f('package-lock.json'), f('package.json', 'added')], rf, false, jumps);
  assert.equal(deps.kind, 'behaviour'); assert.deepEqual(deps.why, ['adds package.json: too many files or patterns to check in time']);
  assert.equal(classify([f('package.json'), f('package-lock.json'), f('package.json', 'added')], rf, false, { now: () => 0 }).kind, 'dependency');
});

test('a clock that lands exactly on CLASSIFY_BUDGET_MS still checks the file: the budget is spent only past it', () => {
  let calls = 0; const onTheBudget = { now: () => (calls++ === 0 ? 0 : CLASSIFY_BUDGET_MS) };
  const c = classify([f('docs/a.md'), f('migrations/0042.sql', 'added')], rf, false, onTheBudget);
  assert.deepEqual(c.irreversible, ['migration']); assert.deepEqual(c.why, ['adds migrations/0042.sql: a migration']);
});

test('a path too long to check is never a dependency change, even where the dependency paths would take it', () => {
  const long = `deps/${'a'.repeat(DIFF_SEGMENT_MAX_CHARS + 1)}`;
  const c = classify([f(long)], only('manifests', 'deps/**'), false);
  assert.equal(c.kind, 'behaviour'); assert.deepEqual(c.irreversible, ['path_unreadable']); assert.ok(c.risk.includes('dependency'));
  assert.equal(classify([f('deps/a')], only('manifests', 'deps/**'), false).kind, 'dependency'); // the same paths, short, are a dependency change
});

// --- one Unicode form, first ---

const QA = 'क़', SHIN = 'שּׁ'; // NFC makes QA two code units, and SHIN WITH DAGESH AND SHIN DOT three
const nfcLen = (p: string) => [p.normalize('NFC').length, Math.max(...p.normalize('NFC').split('/').map((s) => s.length))];

test('a path is put in NFC once, first, and every check reads that form: a name NFC makes longer cannot slip past the caps (review round 4)', () => {
  assert.deepEqual([QA.normalize('NFC').length, SHIN.normalize('NFC').length], [2, 3]);
  const S = SHIN.repeat(250);
  const probes: [string, Irreversible[]][] = [
    [`certs/${QA.repeat(200)}.pem`, ['path_unreadable']], [`${S}/${S}/Dockerfile`, ['path_unreadable']], [`${S}/${S}/main.tf`, ['path_unreadable']],
    [`${S}/${S}/.env`, ['path_unreadable']], [`${SHIN.repeat(200)}/${SHIN.repeat(200)}/.env`, ['path_unreadable']],
    [`${S}/Dockerfile`, ['ci_and_deploy', 'path_unreadable']], // cut at the caps after NFC, the name still fits and is matched
    [`${QA.repeat(126)}.md.ts`, ['path_unreadable']],
  ];
  for (const [path, want] of probes) {
    assert.ok(path.length <= DIFF_PATH_MAX_CHARS && Math.max(...path.split('/').map((s) => s.length)) <= DIFF_SEGMENT_MAX_CHARS, `${path.length}: raw, it fits the caps`);
    const [whole, seg] = nfcLen(path);
    assert.ok(whole! > DIFF_PATH_MAX_CHARS || seg! > DIFF_SEGMENT_MAX_CHARS, 'in NFC it does not');
    for (const file of [f(path, 'added'), moved(path, 'a.txt'), moved('a.txt', path)]) {
      const c = classify([file], rf, false);
      assert.deepEqual(c.irreversible, want, `${file.status} ${path.slice(-12)}`); assert.equal(c.kind, 'behaviour');
    }
  }
  assert.equal(classify([f(`${QA.repeat(126)}.md.ts`)], rf, false).kind, 'behaviour'); // never docs by *.md: the name was cut to end in .md
  // at the caps in NFC a path is matched in full; one code unit over, it is flagged
  assert.deepEqual(nfcLen(`certs/${QA.repeat(125)}.pem`), [260, 254]);
  assert.deepEqual(classify([f(`certs/${QA.repeat(125)}.pem`)], rf, false).irreversible, ['secrets']);
  assert.deepEqual(classify([f(`certs/${QA.repeat(126)}.pem`)], rf, false).irreversible, ['path_unreadable']);
});

test('a name NFC makes longer, before a protected folder, is matched in full within the caps and flagged past them', () => {
  const mig = only('migrations', '**/migrations/**'), auth = only('auth', '**/auth/**');
  assert.deepEqual(classify([f(`${QA.repeat(120)}/migrations/0042.sql`, 'added')], mig, false).irreversible, ['migration']);
  assert.deepEqual(classify([f(`${QA.repeat(127)}/auth/login.ts`)], auth, false).irreversible, ['permissions_and_auth_settings']); // a 254 segment
  assert.deepEqual(classify([f(`${QA.repeat(128)}/auth/login.ts`)], auth, false).irreversible, ['permissions_and_auth_settings', 'path_unreadable']); // 256
  const near = `${SHIN.repeat(170)}/${SHIN}/migrations/0042.sql`; // 192 raw; in NFC a 510 segment, cut to 255, and the folder still fits
  assert.deepEqual([near.length, ...nfcLen(near)], [192, 534, 510]);
  assert.deepEqual(classify([f(near, 'added')], mig, false).irreversible, ['migration', 'path_unreadable']);
  const far = `${SHIN.repeat(100)}/${SHIN.repeat(100)}/migrations/0042.sql`; // two segments cut to 255 fill the 512: the folder falls past the cut
  assert.deepEqual([far.length, ...nfcLen(far)], [221, 621, 300]);
  assert.deepEqual(classify([f(far, 'added')], mig, false).irreversible, ['path_unreadable']);
  assert.deepEqual(classify([moved(far, 'archive/0042.sql')], mig, false).irreversible, ['path_unreadable']);
  const farAuth = `${SHIN.repeat(85)}/${SHIN.repeat(85)}/auth/login.ts`; // segments of 255 in NFC fit; the whole, 525, does not
  assert.deepEqual([farAuth.length, ...nfcLen(farAuth)], [185, 525, 255]);
  assert.deepEqual(classify([f(farAuth)], auth, false).irreversible, ['path_unreadable']);
});

test('no path form and glob pair is matched twice in one classify call', (t) => {
  const real = posix.matchesGlob; const seen = new Map<string, number>();
  t.mock.method(posix, 'matchesGlob', (p: string, g: string) => { const k = JSON.stringify([p, g]); seen.set(k, (seen.get(k) ?? 0) + 1); return real(p, g); });
  const both: RepoFile = { ...rf, paths: { ...rf.paths, ui: ['test/**', 'web/**'], docs: ['docs/**', '*.md', 'package.json'] } }; // one glob under two keys
  classify([moved('test/a.test.ts', 'Old/A.test.ts'), f('package.json'), f('package.json', 'removed'), f('test/b.test.ts', 'removed'), moved('docs/A.md', 'docs/a.md')],
    both, false, { now: () => 0 });
  const twice = [...seen].filter(([, n]) => n > 1).map(([k]) => k);
  assert.ok(seen.size > 50, `${seen.size} pairs`); assert.deepEqual(twice, []);
});


test('an ordinary repo file and an ordinary diff classify fully, well inside the budget', () => {
  const ordinary = Array.from({ length: 299 }, (_, i) => f(`packages/app/src/feature${i % 17}/module${i}/component${i}.tsx`));
  const t = performance.now();
  assert.ok(!classify(ordinary, rf, false).irreversible.includes('unchecked'));
  assert.ok(performance.now() - t < CLASSIFY_BUDGET_MS / 2, `${performance.now() - t} ms`);
});

test('paths and globs are compared in one Unicode form (NFC)', () => {
  const nfc = 'src/authé'.normalize('NFC'), nfd = nfc.normalize('NFD');
  assert.notEqual(nfc, nfd);
  assert.ok(classify([f(`${nfd}/x.ts`)], only('auth', `${nfc}/**`), false).irreversible.includes('permissions_and_auth_settings'));
  assert.ok(classify([f(`${nfc}/x.ts`)], only('auth', `${nfd}/**`), false).irreversible.includes('permissions_and_auth_settings'));
  assert.equal(classify([f(`${nfd}/a.md`)], only('docs', `${nfc}/**`), false).kind, 'docs');
  assert.equal(matches(`${nfd}/a.md`, [`${nfc}/**`]), true); assert.equal(matches(`${nfc}/a.md`, [`${nfd}/**`]), true); // the exported strict match too
  // another case and another Unicode form together: only the wide match, in NFC, takes it
  assert.ok(classify([f(`${nfd.toUpperCase()}/x.ts`)], only('auth', `${nfc}/**`), false).irreversible.includes('permissions_and_auth_settings'));
  assert.ok(classify([f(`${nfc.toUpperCase()}/x.ts`)], only('auth', `${nfd}/**`), false).irreversible.includes('permissions_and_auth_settings'));
});

test('built-in irreversible paths apply whatever the repo file says, and each glob in the list is needed', () => {
  const samples: Record<string, string> = {
    '.dulystaff/**': '.dulystaff/notes.md',
    '.github/**': '.github/workflows/ci.yml', '**/Dockerfile': 'services/api/Dockerfile', '**/Dockerfile.*': 'Dockerfile.prod',
    '**/docker-compose*': 'docker-compose.override.yml', '**/compose.yaml': 'compose.yaml', '**/compose.yml': 'deploy/compose.yml', '**/*.tf': 'infra/main.tf',
    '**/*.tfvars': 'infra/prod.tfvars', '**/fly.toml': 'fly.toml', '**/vercel.json': 'web/vercel.json', '**/netlify.toml': 'netlify.toml',
    '**/k8s/**': 'deploy/k8s/app.yaml', '**/Chart.yaml': 'deploy/app/Chart.yaml', '**/Chart.lock': 'deploy/app/Chart.lock', '**/values.yaml': 'deploy/app/values.yaml',
    '**/values-*.yaml': 'deploy/app/values-prod.yaml', '**/helm/**': 'deploy/helm/api/templates/deployment.yaml', 'charts/**': 'charts/redis-1.2.3.tgz',
    '**/charts/*/templates/**': 'infra/charts/api/templates/rbac.yaml', '**/charts/*/crds/**': 'ops/charts/web/crds/crd.yaml',
    '**/charts/*/values*.yaml': 'infra/charts/api/values.prod.yaml', '**/.helm/**': 'services/api/.helm/templates/deployment.yaml',
    '**/charts/*/values/**': 'infra/charts/api/values/prod.yaml', '**/kustomization.yml': 'deploy/kustomization.yml', '**/Kustomization': 'deploy/Kustomization',
    '.woodpecker.yaml': '.woodpecker.yaml', '**/firebase.json': 'firebase.json', '**/sa-key*.json': 'gcp/sa-key-prod.json',
    'CODEOWNERS': 'CODEOWNERS', 'docs/CODEOWNERS': 'docs/CODEOWNERS', '.gitlab-ci.yml': '.gitlab-ci.yml', '.circleci/**': '.circleci/config.yml',
    '.buildkite/**': '.buildkite/pipeline.yml', '**/Jenkinsfile': 'ci/Jenkinsfile', 'azure-pipelines.yml': 'azure-pipelines.yml', '**/cloudbuild.yaml': 'deploy/cloudbuild.yaml',
    '**/Containerfile': 'Containerfile', '**/kubernetes/**': 'kubernetes/deploy.yaml', '**/wrangler.toml': 'wrangler.toml',
    '**/serverless.yml': 'serverless.yml',
    '**/serverless.yaml': 'serverless.yaml', '.travis.yml': '.travis.yml', 'bitbucket-pipelines.yml': 'bitbucket-pipelines.yml', '.drone.yml': '.drone.yml',
    '.woodpecker.yml': '.woodpecker.yml', '.woodpecker/**': '.woodpecker/build.yml', '**/Jenkinsfile.*': 'ci/Jenkinsfile.release', '**/*.Dockerfile': 'docker/api.Dockerfile',
    '**/Dockerfile-*': 'Dockerfile-dev', '**/Procfile': 'Procfile', '**/render.yaml': 'render.yaml', '**/railway.json': 'railway.json', '**/railway.toml': 'web/railway.toml',
    '**/skaffold.yaml': 'skaffold.yaml', '**/kustomization.yaml': 'deploy/overlays/prod/kustomization.yaml', '**/*.tf.json': 'infra/main.tf.json',
    '**/terragrunt.hcl': 'infra/live/terragrunt.hcl',
    '**/firestore.rules': 'firestore.rules', '**/storage.rules': 'firebase/storage.rules', '**/database.rules.json': 'database.rules.json',
    '**/*.env': 'config/production.env', '**/*.tfstate': 'terraform.tfstate', '**/*.tfstate.*': 'infra/terraform.tfstate.backup', '**/.npmrc': '.npmrc',
    '**/.netrc': 'home/.netrc', '**/.pypirc': '.pypirc', '**/id_ecdsa*': 'keys/id_ecdsa', '**/id_dsa*': 'keys/id_dsa.pub', '**/*.p8': 'ios/AuthKey_ABC123.p8',
    '**/*.jks': 'android/upload.jks', '**/*.keystore': 'android/app/release.keystore', '**/kubeconfig*': 'kubeconfig.yaml', '**/.htpasswd': 'web/.htpasswd',
    '**/.kube/config': 'home/.kube/config', '**/.docker/config.json': '.docker/config.json', '**/.dev.vars': '.dev.vars',
    '**/service-account*.json': 'gcp/service-account-prod.json', '**/*.asc': 'keys/release.asc', '**/*.gpg': 'keys/backup.gpg',
    '**/.env*': '.env.production', '**/*.pem': 'certs/server.pem', '**/*.key': 'certs/server.key', '**/*.p12': 'signing/app.p12', '**/*.pfx': 'signing/app.pfx',
    '**/id_rsa*': 'keys/id_rsa.pub', '**/id_ed25519*': 'id_ed25519', '**/*credentials*': 'gcp-credentials.json', '**/*credentials*/**': 'aws_credentials/config',
    '**/*secret*': 'config/client_secret.json', '**/*secret*/**': 'secrets/app.json',
  };
  const all = Object.entries(BUILT_IN_IRREVERSIBLE).flatMap(([which, globs]) => globs.map((g) => [g, which as Irreversible, globs] as const));
  assert.deepEqual(Object.keys(samples).sort(), all.map(([g]) => g).sort()); // a glob added to the list needs a sample here
  for (const [g, which, globs] of all) {
    const path = samples[g]!;
    assert.ok(matches(path, [g]) && !globs.some((o) => o !== g && matches(path, [o])), `${path} is a sample for ${g} alone`);
    for (const r of [rf, bare, { ...rf, paths: { ...rf.paths, docs: ['**'] } }]) assert.ok(classify([f(path)], r, false).irreversible.includes(which), `${path} ${which}`);
  }
  const docs = classify([f('docs/secrets.md')], rf, false); // the kind still comes from the repo file
  assert.equal(docs.kind, 'docs'); assert.deepEqual(docs.irreversible, ['secrets']);
  assert.deepEqual(classify([f('.github/workflows/ci.yml'), f('certs/server.pem', 'added')], bare, false).why,
    ['changes .github/workflows/ci.yml: CI or deploy settings', 'adds certs/server.pem: a file that may hold secrets']);
});

test('the risk fields and ui come from the paths', () => {
  const c = classify([f('package-lock.json'), f('web/app.css'), f('test/a.test.ts')], rf, false);
  assert.deepEqual(c.risk, ['dependency', 'ui', 'tests_changed']); assert.equal(c.ui, true); assert.deepEqual(c.irreversible, []);
  assert.equal(classify([f('src/a.ts')], rf, false).ui, false); assert.deepEqual(classify([f('src/a.ts')], rf, false).risk, []);
  assert.equal(classify([moved('web/a.css', 'src/a.css')], rf, false).ui, true);
});

test('a removed test file is listed', () => {
  const c = classify([{ path: 'test/a.test.ts', status: 'removed', previousPath: null, link: false, chart: false }], rf, false);
  assert.deepEqual(c.testsRemoved, ['test/a.test.ts']); assert.deepEqual(c.risk, ['tests_changed', 'tests_removed']);
});

test('a test moved out of the test paths is listed as removed; one moved within them is not', () => {
  assert.deepEqual(classify([moved('test/a.test.ts', 'old/a.test.ts')], rf, false).testsRemoved, ['test/a.test.ts']);
  assert.deepEqual(classify([moved('test/a.test.ts', 'Test/a.test.ts')], rf, false).testsRemoved, ['test/a.test.ts']); // another dir on Linux
  const within = classify([moved('test/a.test.ts', 'test/unit/a.test.ts')], rf, false);
  assert.deepEqual(within.testsRemoved, []); assert.ok(!within.risk.includes('tests_removed'));
  assert.deepEqual(classify([f('test/a.test.ts')], rf, false).testsRemoved, []);
  const other = classify([f('src/a.ts', 'removed'), moved('src/b.ts', 'lib/b.ts')], rf, false); // files outside the test paths
  assert.deepEqual(other.testsRemoved, []); assert.deepEqual(other.risk, []);
});

test('a file marked as a symlink or a submodule is irreversible, whatever its path', () => {
  const c = classify([f('src/a.ts', 'modified', true), f('web/logo', 'added', true)], rf, false);
  assert.deepEqual(c.irreversible, ['links_and_submodules']);
  assert.deepEqual(c.why, ['changes src/a.ts: a symlink or a submodule', 'adds web/logo: a symlink or a submodule']);
});

// --- reading from GitHub ---

test('the repo file is read at the base commit', async () => {
  fake.setContents('alex/site', BASE, '.dulystaff/repo.yaml', fixture);
  fake.setContents('alex/site', HEAD, '.dulystaff/repo.yaml', drop(fixture, 'migrations'));
  assert.deepEqual((await readRepoFile(gh, 'alex/site', BASE)).paths.migrations, ['migrations/**']);
  assert.match(fake.calls.at(-1)!.path, new RegExp(`ref=${BASE}`));
  assert.equal(fake.calls.at(-1)!.credential, 'otto');
});

test('no repo file at the base commit is an error', async () => {
  await assert.rejects(readRepoFile(gh, 'alex/site', OTHER), (e: unknown) => e instanceof RepoFileError && e.message.includes(OTHER));
});

test('a repo file GitHub did not send in full, or that is not a file, is refused', async () => {
  for (const body of [{ type: 'file', encoding: 'none', content: '', path: '.dulystaff/repo.yaml' }, [{ type: 'file', name: 'repo.yaml' }], { type: 'symlink', target: 'x' }]) {
    fake.route('GET', '/repos/alex/site/contents/*path', () => ({ status: 200, body }));
    await assert.rejects(readRepoFile(gh, 'alex/site', BASE), (e: unknown) => e instanceof RepoFileError && /did not send .* in full/.test(e.message), JSON.stringify(body));
  }
  fake.route('GET', '/repos/alex/site/contents/*path', () => ({ status: 500, body: { message: 'boom' } }));
  await assert.rejects(readRepoFile(gh, 'alex/site', BASE), (e: unknown) => e instanceof GitHubError && e.status === 500); // not "no file"
});

test('a repo file that is a symlink is refused, though GitHub answers one with its target\'s content as a file', async () => {
  const content = Buffer.from(fixture).toString('base64');
  for (const body of [{ type: 'file', encoding: 'base64', content, path: 'config/elsewhere.yaml' }, { type: 'symlink', encoding: 'base64', content, path: '.dulystaff/repo.yaml' },
    { type: 'file', encoding: 'base64', content }]) {
    fake.route('GET', '/repos/alex/site/contents/*path', () => ({ status: 200, body }));
    await assert.rejects(readRepoFile(gh, 'alex/site', BASE), RepoFileError, JSON.stringify(body));
  }
  fake.route('GET', '/repos/alex/site/contents/*path', () => ({ status: 200, body: { type: 'file', encoding: 'base64', content, path: '.dulystaff/repo.yaml' } }));
  assert.deepEqual(await readRepoFile(gh, 'alex/site', BASE), rf);
});

test('a base that is not a full SHA, or a repo that is not owner/name, is refused before any call', async () => {
  for (const base of ['main', 'HEAD', 'b'.repeat(39), `${BASE}&ref=main`, BASE.toUpperCase()]) await assert.rejects(readRepoFile(gh, 'alex/site', base), RepoFileError, base);
  for (const repo of ['alex', 'alex/site/../../larch-org/shop', 'alex/site?x=1', 'alex/..', 'alex/site#x']) {
    await assert.rejects(readRepoFile(gh, repo, BASE), RepoFileError, repo);
    await assert.rejects(diffFiles(gh, repo, BASE, HEAD), DiffError, repo);
  }
  await assert.rejects(diffFiles(gh, 'alex/site', BASE, 'main'), DiffError);
  assert.equal(fake.calls.length, 0);
});

const files = (n: number, at = 0): FakeFile[] => Array.from({ length: n }, (_, i) => ({ filename: `src/f${at + i}.ts`, status: 'modified' }));
const compareCalls = () => fake.calls.filter((c) => c.path.startsWith('/repos/alex/site/compare/')).length;
const treeCalls = () => fake.calls.filter((c) => c.path.startsWith('/repos/alex/site/git/trees/')).map((c) => c.path);

test('the diff is read from the compare API, every page (GitHub pages the commits; the files come on page 1), with each file\'s status and old path', async () => {
  const list: FakeFile[] = [...files(120), { filename: 'archive/0042.sql', status: 'renamed', previous_filename: 'migrations/0042.sql' },
    { filename: 'docs/b.md', status: 'copied', previous_filename: 'docs/a.md' }, { filename: 'bin/run', status: 'changed' }, { filename: 'old.ts', status: 'removed' },
    ...files(100, 200)];
  fake.setCompare('alex/site', BASE, HEAD, list, 0, 250);
  const got = await diffFiles(gh, 'alex/site', BASE, HEAD);
  assert.equal(got.length, list.length); assert.equal(compareCalls(), 3);
  assert.deepEqual(got.slice(120, 124), [
    { path: 'archive/0042.sql', status: 'renamed', previousPath: 'migrations/0042.sql', link: false, chart: false }, { path: 'docs/b.md', status: 'added', previousPath: 'docs/a.md', link: false, chart: false },
    { path: 'bin/run', status: 'modified', previousPath: null, link: false, chart: false }, { path: 'old.ts', status: 'removed', previousPath: null, link: false, chart: false },
  ]);
  assert.equal(got.at(-1)!.path, 'src/f299.ts');
  assert.ok(classify(got, rf, false).irreversible.includes('migration'));
});

test('a later page that does list files is counted, never dropped', async () => {
  fake.route('GET', '/repos/alex/site/compare/*basehead', (req) => (req.query['page'] === '2'
    ? { status: 200, body: { files: [{ filename: 'migrations/0042.sql', status: 'added' }] } }
    : { status: 200, body: { files: files(2) }, headers: { link: `<${fake.url}/repos/alex/site/compare/${BASE}...${HEAD}?per_page=100&page=2>; rel="next"` } }));
  const got = await diffFiles(gh, 'alex/site', BASE, HEAD);
  assert.deepEqual(got.map((d) => d.path), ['src/f0.ts', 'src/f1.ts', 'migrations/0042.sql']);
});

test('more than 3,000 changed files is an error', async () => {
  fake.setCompare('alex/site', BASE, HEAD, files(3_001), 0, 40); // GitHub sends 300 of them on page 1, and says nothing of the rest
  await assert.rejects(diffFiles(gh, 'alex/site', BASE, HEAD), DiffError);
  assert.deepEqual(treeCalls(), []); // refused before anything else is read
});

test('a list as long as GitHub\'s compare limit may be cut short, so it is refused; one file fewer is read', async () => {
  assert.equal(GITHUB_COMPARE_FILES_MAX, 300);
  fake.setCompare('alex/site', BASE, HEAD, files(GITHUB_COMPARE_FILES_MAX));
  await assert.rejects(diffFiles(gh, 'alex/site', BASE, HEAD), (e: unknown) => e instanceof DiffError && /cut short/.test(e.message));
  fake.setCompare('alex/site', BASE, HEAD, files(GITHUB_COMPARE_FILES_MAX - 1));
  assert.equal((await diffFiles(gh, 'alex/site', BASE, HEAD)).length, GITHUB_COMPARE_FILES_MAX - 1);
});

test('GitHub lists the files on the first page only: later pages without a list add nothing', async () => {
  fake.route('GET', '/repos/alex/site/compare/*basehead', (req) => (req.query['page'] === '2'
    ? { status: 200, body: { commits: [] } }
    : { status: 200, body: { files: files(2) }, headers: { link: `<${fake.url}/repos/alex/site/compare/${BASE}...${HEAD}?per_page=100&page=2>; rel="next"` } }));
  assert.equal((await diffFiles(gh, 'alex/site', BASE, HEAD)).length, 2); assert.equal(compareCalls(), 2);
});

test('a diff that cannot be read in full is refused, never classified as smaller', async () => {
  const bad: unknown[] = [
    { commits: [] }, // no list of files on the first page
    { files: [{ filename: 'migrations/0042.sql', status: 'renamed' }] }, // a rename with no old path
    { files: [{ filename: 'a.ts', status: 'mystery' }] }, { files: [{ status: 'added' }] }, { files: [{ filename: '', status: 'added' }] },
    { files: [{ filename: 'a.ts', status: 'renamed', previous_filename: 7 }] }, { files: 'a.ts' },
    // a path git itself cannot store (an empty, . or .. segment), or one longer than any real repo needs: GitHub never lists one
    ...['src/../migrations/x.sql', './a.ts', 'a//b.ts', '/a.ts', 'a/', 'a/./b', '..'].map((p) => ({ files: [{ filename: p, status: 'added' }] })),
    { files: [{ filename: 'a.ts', status: 'renamed', previous_filename: 'migrations/../a.ts' }] },
  ];
  for (const body of bad) {
    fake.route('GET', '/repos/alex/site/compare/*basehead', () => ({ status: 200, body }));
    await assert.rejects(diffFiles(gh, 'alex/site', BASE, HEAD), DiffError, JSON.stringify(body));
  }
});

test('a listed path up to DIFF_PATH_MAX_CHARS long, with dot files, a backslash or any case, is read', async () => {
  const long = `src/${'a'.repeat(DIFF_PATH_MAX_CHARS - 7)}.ts`;
  assert.equal(long.length, DIFF_PATH_MAX_CHARS);
  fake.setCompare('alex/site', BASE, HEAD, [long, '.env.local', 'a\\b.ts', 'Src/.Hidden/X.TS', '...', '.a..b'].map((filename) => ({ filename, status: 'added' })));
  assert.equal((await diffFiles(gh, 'alex/site', BASE, HEAD)).length, 6);
});

test('a next page that is not this comparison is refused, and never read', async () => {
  const id = fake.state.repos['alex/site']!.id;
  for (const next of [`/repos/alex/other/compare/${BASE}...${HEAD}`, `/repos/alex/site/compare/${BASE}...${OTHER}`, '/user/repos', `/repositories/${id}/compare/${BASE}...${OTHER}`]) {
    fake.calls.length = 0;
    fake.route('GET', '/repos/alex/site/compare/*basehead', () => ({ status: 200, body: { files: files(1) }, headers: { link: `<${fake.url}${next}?page=2>; rel="next"` } }));
    await assert.rejects(diffFiles(gh, 'alex/site', BASE, HEAD), WrongCredential, next); // the client refuses it, for every list
    assert.equal(fake.calls.length, 1, next);
  }
});

test('a compare of 250 commits is read through GitHub\'s /repositories/{id} next links on its own path, and classifies', async () => {
  fake.setCompare('alex/site', BASE, HEAD, [{ filename: 'migrations/0042.sql', status: 'added' }, ...files(5)], 0, 250);
  const got = await diffFiles(gh, 'alex/site', BASE, HEAD);
  const pages = fake.calls.filter((c) => c.path.includes('/compare/')).map((c) => c.path);
  assert.deepEqual(pages, [1, 2, 3].map((n) => `/repos/alex/site/compare/${BASE}...${HEAD}?per_page=100${n === 1 ? '' : `&page=${n}`}`));
  assert.deepEqual(classify(got, rf, false).irreversible, ['migration']);
});

test('a Link that never ends stops at GITHUB_MAX_PAGES and is refused', async () => {
  let served = 0; // each link names a new page: one naming the same page again is refused at once (R10 in github.test.ts)
  fake.route('GET', '/repos/alex/site/compare/*basehead', () => ({
    status: 200, body: { files: [] }, headers: ++served > GITHUB_MAX_PAGES + 5 ? {} as Record<string, string> : { link: `<${fake.url}/repos/alex/site/compare/${BASE}...${HEAD}?page=${served + 1}>; rel="next"` },
  }));
  await assert.rejects(diffFiles(gh, 'alex/site', BASE, HEAD), (e: unknown) => e instanceof DiffError && /pages/.test(e.message));
  assert.equal(compareCalls(), GITHUB_MAX_PAGES);
});

test('a symlink or a submodule changed at the head or at the base is found from both whole trees, read once each', async () => {
  fake.setCompare('alex/site', BASE, HEAD, [{ filename: 'web/logo', status: 'added' }, { filename: 'vendor/lib', status: 'modified' }, { filename: 'docs/old', status: 'removed' },
    { filename: 'src/a.ts', status: 'modified' }, { filename: 'new/place', status: 'renamed', previous_filename: 'old/link' }, { filename: 'bin/tool', status: 'changed' }]);
  fake.setTree('alex/site', HEAD, [{ path: 'web/logo', mode: '120000' }, { path: 'vendor/lib', mode: '160000' }, { path: 'src/a.ts', mode: '100644' },
    { path: 'new/place', mode: '100644' }, { path: 'bin/tool', mode: '100755' }, { path: 'web/other', mode: '120000' }]);
  fake.setTree('alex/site', BASE, [{ path: 'docs/old', mode: '120000' }, { path: 'src/a.ts', mode: '100644' }, { path: 'old/link', mode: '120000' }, { path: 'bin/tool', mode: '100644' }]);
  const got = await diffFiles(gh, 'alex/site', BASE, HEAD);
  assert.deepEqual(got.map((d) => [d.path, d.link]), [['web/logo', true], ['vendor/lib', true], ['docs/old', true], ['src/a.ts', false], ['new/place', true], ['bin/tool', false]]);
  assert.deepEqual(treeCalls().sort(), [`/repos/alex/site/git/trees/${BASE}?recursive=1`, `/repos/alex/site/git/trees/${HEAD}?recursive=1`]);
  const c = classify(got, rf, false);
  assert.deepEqual(c.irreversible, ['links_and_submodules']);
  assert.deepEqual(c.why, ['adds web/logo: a symlink or a submodule', 'changes vendor/lib: a symlink or a submodule', 'removes docs/old: a symlink or a submodule',
    'moves old/link to new/place: a symlink or a submodule']);
});

test('a changed file under a folder holding a Chart.yaml, at the head or at the base, is marked; a charts folder with none is not', async () => {
  fake.setCompare('alex/site', BASE, HEAD, [{ filename: 'ops/web/templates/x.yaml', status: 'modified' }, { filename: 'ops/web/README.md', status: 'added' },
    { filename: 'ops/webx/a.yaml', status: 'modified' }, { filename: 'deploy/templates/a.yaml', status: 'modified' }, { filename: 'new/place.yaml', status: 'renamed', previous_filename: 'old/api/templates/a.yaml' },
    { filename: 'src/components/charts/Bar.tsx', status: 'modified' }, { filename: 'OPS/Web/b.yaml', status: 'added' }]);
  fake.setTree('alex/site', HEAD, [{ path: 'ops/web/Chart.yaml', mode: '100644' }, { path: 'Deploy/Chart.yaml', mode: '100644' }, { path: 'src/components/charts/Bar.tsx', mode: '100644' }]);
  fake.setTree('alex/site', BASE, [{ path: 'old/api/Chart.yaml', mode: '100644' }]); // a chart the change moves away
  const got = await diffFiles(gh, 'alex/site', BASE, HEAD);
  assert.deepEqual(got.map((d) => [d.path, d.chart]), [['ops/web/templates/x.yaml', true], ['ops/web/README.md', true], ['ops/webx/a.yaml', false],
    ['deploy/templates/a.yaml', true], ['new/place.yaml', true], ['src/components/charts/Bar.tsx', false], ['OPS/Web/b.yaml', true]]); // case on either side
  const c = classify(got, bare, false);
  assert.deepEqual(c.irreversible, ['ci_and_deploy']); assert.equal(c.why.length, 5); assert.ok(!c.why.some((w) => w.includes('Bar.tsx') || w.includes('webx')));
  fake.setTree('alex/site', HEAD, [{ path: 'Chart.yaml', mode: '100644' }]); // the repo is a chart: every file counts
  assert.ok((await diffFiles(gh, 'alex/site', BASE, HEAD)).every((d) => d.chart));
});

test('a listed path too long to check is read, not refused, and the file counts as irreversible', async () => {
  const long = [`src/${'a'.repeat(DIFF_SEGMENT_MAX_CHARS + 1)}.ts`, Array.from({ length: 6 }, () => 'b'.repeat(100)).join('/')];
  fake.setCompare('alex/site', BASE, HEAD, [...long.map((filename) => ({ filename, status: 'added' })), { filename: 'a.ts', status: 'renamed', previous_filename: `x/${'y'.repeat(300)}` }]);
  const got = await diffFiles(gh, 'alex/site', BASE, HEAD);
  assert.equal(got.length, 3);
  assert.deepEqual(classify(got, rf, false).irreversible, ['path_unreadable']); assert.equal(classify(got, rf, false).why.length, 3);
});

test('a tree GitHub cut short or did not describe, at the head or at the base, refuses the diff', async () => {
  fake.setCompare('alex/site', BASE, HEAD, files(3));
  fake.setTree('alex/site', HEAD, [], true);
  await assert.rejects(diffFiles(gh, 'alex/site', BASE, HEAD), (e: unknown) => e instanceof DiffError && e.message.includes(HEAD));
  fake.setTree('alex/site', HEAD, []); fake.setTree('alex/site', BASE, [{ path: 'a', mode: '100644' }], true);
  await assert.rejects(diffFiles(gh, 'alex/site', BASE, HEAD), (e: unknown) => e instanceof DiffError && e.message.includes(BASE));
  for (const body of [{ tree: [] }, { truncated: false }, { truncated: false, tree: [{ path: 'a' }] }, { truncated: false, tree: [{ path: 7, mode: '120000' }] }, []]) {
    fake.route('GET', '/repos/alex/site/git/trees/:sha', () => ({ status: 200, body }));
    await assert.rejects(diffFiles(gh, 'alex/site', BASE, HEAD), DiffError, JSON.stringify(body));
  }
  fake.route('GET', '/repos/alex/site/git/trees/:sha', () => ({ status: 404, body: { message: 'Not Found' } }));
  await assert.rejects(diffFiles(gh, 'alex/site', BASE, HEAD), (e: unknown) => e instanceof GitHubError && e.status === 404);
});
