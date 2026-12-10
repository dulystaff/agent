import { expect, it } from 'vitest';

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
});
it('no source file writes raw HTML, reads cookies or uses lasting storage', () => {
  for (const [file, text] of sourceFiles()) expect(text, file).not.toMatch(RAW_HTML_COOKIES_STORAGE);
});
it('no source file sets a style attribute, which the CSP refuses', () => {
  for (const [file, text] of sourceFiles()) expect(text, file).not.toMatch(STYLE_ATTRIBUTE);
});
