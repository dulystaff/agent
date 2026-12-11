import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { EXAMPLE_AGENT, stripComments, TEST_IMPORT } from '../../../tests/source-scan.ts';

const siteDir = join(import.meta.dirname, '..');
const repoDir = join(siteDir, '..', '..');

// Every file under src/ except *.test.* and src/test/, as text, and as code (the text without its comments).
const files = import.meta.glob<string>(['./**/*.{ts,tsx}', '!./**/*.test.*', '!./test/**'], { eager: true, query: '?raw', import: 'default' });
const sourceFiles = () => Object.entries(files);
const codeFiles = () => sourceFiles().map(([file, text]) => [file, stripComments(text)] as const);

const RAW_HTML_COOKIES_STORAGE = /dangerouslySetInnerHTML|innerHTML|outerHTML|insertAdjacentHTML|document\.cookie|localStorage|indexedDB/;
const STYLE_ATTRIBUTE = /\bstyle=\{/;

// A script that runs the stub or a fixture. Only a script named test* may.
const RUNS_STUB = /stub|fixtures|e2e\//i;
const stubbedNonTests = (scripts: Record<string, string>) => Object.entries(scripts).filter(([name, cmd]) => RUNS_STUB.test(cmd) && !name.startsWith('test')).map(([name]) => name);
// The root's package.json and each package's.
const manifests = () => [repoDir, ...readdirSync(join(repoDir, 'packages')).map((d) => join(repoDir, 'packages', d))].map((d) => join(d, 'package.json')).filter(existsSync);
const scriptsOf = (manifest: string) => (JSON.parse(readFileSync(manifest, 'utf8')) as { scripts?: Record<string, string> }).scripts ?? {};

it('sees the source files, so the checks below can fail', () => {
  expect(Object.keys(files)).toEqual(expect.arrayContaining(['./api.ts', './store.tsx', './components/Slip.tsx']));
  expect(Object.keys(files).filter((f) => f.includes('.test.') || f.startsWith('./test/'))).toEqual([]);
  expect(manifests().length).toBeGreaterThanOrEqual(4); // the root and the three packages
});
it('the patterns catch what they are for', () => {
  for (const bad of ['a.innerHTML = b', '<p dangerouslySetInnerHTML={x} />', 'document.cookie', 'localStorage.setItem', 'indexedDB.open'])
    expect(bad).toMatch(RAW_HTML_COOKIES_STORAGE);
  expect('<p style={{ width: 1 }} />').toMatch(STYLE_ATTRIBUTE);
  expect('<p className="x" />').not.toMatch(STYLE_ATTRIBUTE);
  // an import of test code, however it is written; a comment is not an import
  for (const bad of ["import { fixtures } from '../test/fixtures'", "import { x } from './e2e/stub'", "import '../test/setup';", "const m = import('../test/x');",
    "import { x } from '../src/test/x';", "export * from '../test';", "import x from './a/../test/x';"]) expect(stripComments(bad), bad).toMatch(TEST_IMPORT);
  for (const fine of ["import { clock } from '../format'", "import { latest } from './latest';", "// import { x } from '../test/x';"])
    expect(stripComments(fine), fine).not.toMatch(TEST_IMPORT);
  // the example agent, in a string, a template, JSX text, and after a glob; and not in a comment
  for (const bad of ["const name = today?.state.agentName ?? 'Otto';", 'const name = "Otto";', 'const a = `Otto is ${x}`;', '<p>Otto is down</p>',
    "const a=['docs/**'];\nthrow new Error('Otto cannot write');\nconst b=['**/x'];", '`${a} // Otto`', "'see // ' + 'Otto'"])
    expect(stripComments(bad), bad).toMatch(EXAMPLE_AGENT);
  for (const fine of ["// Otto's note", '/* Otto */ const a = 1;', '{/* Otto */}', "const a = ['docs/**'];"]) expect(stripComments(fine), fine).not.toMatch(EXAMPLE_AGENT);
  // a script that runs the stub or a fixture, and is not a test script
  expect(stubbedNonTests({ dev: 'node e2e/stub-server.ts 4173', seed: 'node scripts/fixtures.ts', demo: 'node e2e/serve.ts', stub: 'STUB_DEV=1 node x' })).toEqual(['dev', 'seed', 'demo', 'stub']);
  expect(stubbedNonTests({ 'test:stub': 'node e2e/stub-server.ts', test: 'vitest run', e2e: 'playwright test', build: 'vite build' })).toEqual([]);
});
it('no source file writes raw HTML, reads cookies or uses lasting storage', () => {
  for (const [file, text] of sourceFiles()) expect(text, file).not.toMatch(RAW_HTML_COOKIES_STORAGE);
});
it('no source file sets a style attribute, which the CSP refuses', () => {
  for (const [file, text] of sourceFiles()) expect(text, file).not.toMatch(STYLE_ATTRIBUTE);
});
it('no product file imports test or e2e code, or names the example agent', () => {
  for (const [file, code] of codeFiles()) {
    expect(code, file).not.toMatch(TEST_IMPORT);
    expect(code, file).not.toMatch(EXAMPLE_AGENT);
  }
});
it('no script an owner runs starts the stub or a fixture, and every one that does is a test script', () => {
  const site = scriptsOf(join(siteDir, 'package.json'));
  expect(site['dev']).toBeUndefined();
  expect(site['start']).toBeUndefined();
  expect(site['stub']).toBeUndefined();
  expect(Object.entries(site).filter(([, cmd]) => cmd.includes('stub-server')).length).toBeGreaterThan(0); // the stub is still run, by a test script
  for (const manifest of manifests()) expect(stubbedNonTests(scriptsOf(manifest)), manifest).toEqual([]);
});
it('the stub server refuses to start without DULYSTAFF_TEST=1', () => {
  const { DULYSTAFF_TEST: _, ...env } = process.env;
  const run = spawnSync(process.execPath, ['e2e/stub-server.ts', '4999'], { cwd: siteDir, env, encoding: 'utf8', timeout: 20_000 });
  expect(run.status).toBe(1);
  expect(run.stderr).toContain('The stub server is test code. It serves example data and is never part of an install.');
});
