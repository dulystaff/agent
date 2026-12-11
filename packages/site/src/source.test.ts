import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';

const siteDir = join(import.meta.dirname, '..');
const packageScripts = () => (JSON.parse(readFileSync(join(siteDir, 'package.json'), 'utf8')) as { scripts: Record<string, string> }).scripts;
const TEST_OR_E2E_IMPORT = /from ['"][./]*(test|e2e)\//;
const EXAMPLE_AGENT = /['"]Otto['"]/;

// Every file under src/ except *.test.* and src/test/.
const files = import.meta.glob<string>(['./**/*.{ts,tsx}', '!./**/*.test.*', '!./test/**'], { eager: true, query: '?raw', import: 'default' });
const sourceFiles = () => Object.entries(files);

const RAW_HTML_COOKIES_STORAGE = /dangerouslySetInnerHTML|innerHTML|outerHTML|insertAdjacentHTML|document\.cookie|localStorage|indexedDB/;
const STYLE_ATTRIBUTE = /\bstyle=\{/;

it('sees the source files, so the checks below can fail', () => {
  expect(Object.keys(files)).toEqual(expect.arrayContaining(['./api.ts', './store.tsx', './components/Slip.tsx']));
  expect(Object.keys(files).filter((f) => f.includes('.test.') || f.startsWith('./test/'))).toEqual([]);
});
it('the patterns catch what they are for', () => {
  for (const bad of ['a.innerHTML = b', '<p dangerouslySetInnerHTML={x} />', 'document.cookie', 'localStorage.setItem', 'indexedDB.open'])
    expect(bad).toMatch(RAW_HTML_COOKIES_STORAGE);
  expect('<p style={{ width: 1 }} />').toMatch(STYLE_ATTRIBUTE);
  expect('<p className="x" />').not.toMatch(STYLE_ATTRIBUTE);
  for (const bad of ["import { fixtures } from '../test/fixtures'", "import { x } from './e2e/stub'"]) expect(bad).toMatch(TEST_OR_E2E_IMPORT);
  for (const bad of ["const name = today?.state.agentName ?? 'Otto';", 'const name = "Otto";']) expect(bad).toMatch(EXAMPLE_AGENT);
  expect("import { clock } from '../format'").not.toMatch(TEST_OR_E2E_IMPORT);
});
it('no source file writes raw HTML, reads cookies or uses lasting storage', () => {
  for (const [file, text] of sourceFiles()) expect(text, file).not.toMatch(RAW_HTML_COOKIES_STORAGE);
});
it('no source file sets a style attribute, which the CSP refuses', () => {
  for (const [file, text] of sourceFiles()) expect(text, file).not.toMatch(STYLE_ATTRIBUTE);
});
it('no product file imports test or e2e code, or names the example agent', () => {
  for (const [file, text] of sourceFiles()) {
    expect(text, file).not.toMatch(TEST_OR_E2E_IMPORT);
    expect(text, file).not.toMatch(EXAMPLE_AGENT);
  }
});
it('no script an owner runs starts the stub, and every one that does is a test script', () => {
  const scripts = packageScripts();
  expect(scripts['dev']).toBeUndefined();
  expect(scripts['start']).toBeUndefined();
  expect(scripts['stub']).toBeUndefined();
  const stubbed = Object.entries(scripts).filter(([, cmd]) => cmd.includes('stub-server'));
  expect(stubbed.length).toBeGreaterThan(0); // the stub is still run, by a test script
  for (const [name] of stubbed) expect(name.startsWith('test')).toBe(true);
});
it('the stub server refuses to start without DULYSTAFF_TEST=1', () => {
  const { DULYSTAFF_TEST: _, ...env } = process.env;
  const run = spawnSync(process.execPath, ['e2e/stub-server.ts', '4999'], { cwd: siteDir, env, encoding: 'utf8', timeout: 20_000 });
  expect(run.status).toBe(1);
  expect(run.stderr).toContain('The stub server is test code. It serves example data and is never part of an install.');
});
