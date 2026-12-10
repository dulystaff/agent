import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';

const read = (file: string) => readFileSync(new URL(file, import.meta.url), 'utf8');
const page = read('./index.html');
const text = page.replace(/<style[\s\S]*?<\/style>/g, '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');

it('is one file that loads nothing', () => {
  expect(page).not.toMatch(/<script|<link|<img|url\(|@import/i);
  expect(page).toContain(`<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'">`);
});
it('holds no data: no times, numbers of things, names or placeholders', () => {
  expect(text).not.toMatch(/\d{1,2}:\d{2}|\{\{|Otto|Alex|PR #|No\. \d/);
});
it('says what to do, in the design\'s words, and never offers SSH', () => {
  for (const line of [
    'The agent\'s machine is not answering.',
    'Check power and network.',
    'Unlock it after a restart.',
    'in the host\'s screen sharing',
    'Check the tunnel.',
    'To stop the agent from outside, revoke its GitHub token',
    'No deadline passes while it is down.',
  ]) expect(text).toContain(line);
  expect(text).not.toMatch(/\bssh\b/i);
});
// The page cannot load the app's stylesheet, so it carries a copy. This keeps the copy honest.
it('wears the app\'s tokens and mark', () => {
  const app = read('../src/app.css');
  const tokens = [...page.matchAll(/--[\w-]+:[^;}]+/g)].map((m) => m[0]);
  expect(tokens.length).toBeGreaterThan(8);
  for (const token of tokens) expect(app).toContain(token);
  const mark = [...read('../src/components/Icons.tsx').matchAll(/ d="([^"]+)"/g)].map((m) => m[1]!);
  expect(mark).toHaveLength(3);
  for (const d of mark) expect(page).toContain(d);
});
