// The page the browser gets is the built one, so the policy and the deep links are checked there.
import { SITE_CSP } from '@dulystaff/contract';
import { build } from 'vite';
import { expect, it } from 'vitest';
import { fixtures } from './test/fixtures.ts';

// One build for both tests. jsdom's URL cannot resolve a file: URL, so the root is a path.
let built: ReturnType<typeof build> | undefined;
async function builtFiles() {
  const out = await (built ??= build({ root: `${import.meta.dirname}/..`, logLevel: 'silent', build: { write: false } }));
  const files = (Array.isArray(out) ? out : [out]).flatMap((o) => ('output' in o ? o.output : []));
  const text = (name: string) => {
    const f = files.find((x) => x.fileName === name);
    if (!f) throw new Error(`the build has no ${name}`);
    return f.type === 'asset' ? String(f.source) : f.code;
  };
  return { files, text };
}

it('the built site holds no fixture value', async () => {
  const { files, text } = await builtFiles();
  const all = files.map((f) => text(f.fileName)).join('\n');
  expect(all).toContain('/assets/'); // the scan reads the real output
  const examples = [fixtures.today.headline, fixtures.today.state.agentName, fixtures.task13.task.title, ...fixtures.repos.map((r) => r.fullName),
    ...fixtures.today.state.notices.map((n) => n.text)];
  expect(examples.length).toBeGreaterThanOrEqual(5); // a headline, a name, a title, repos and notices: an empty fixture would pass the scan for nothing
  for (const s of examples) expect(s.length).toBeGreaterThan(3);
  for (const s of examples) expect(all.includes(s), `the built site holds "${s}"`).toBe(false);
  // The example names themselves, as whole words, wherever they come from (a template, JSX text, a library): none is in what an owner gets.
  expect(all).not.toMatch(/\b(Otto|larch|Alex)\b/);
}, 30_000);

it('the built page loads only /assets/ files by absolute path, so /tasks/13 works, and has nothing inline for the policy to refuse', async () => {
  const { text } = await builtFiles();
  const page = text('index.html');
  const links = [...page.matchAll(/\s(?:src|href)="([^"]*)"/g)].map((m) => m[1]!);
  expect(links).toHaveLength(4); // the icon, the touch icon, the script and the stylesheet
  for (const link of links) {
    expect(link).toMatch(/^\/assets\/[\w.-]+$/);
    expect(() => text(link.slice(1))).not.toThrow();
  }
  expect([...page.matchAll(/<script\b[^>]*>/g)].every((m) => /\ssrc="/.test(m[0]))).toBe(true);
  expect(page).not.toMatch(/<style|\sstyle=/);
  // One policy in one place: the stub and the control plane send SITE_CSP as the header, so the meta tag must be the same words.
  expect(/http-equiv="Content-Security-Policy" content="([^"]+)"/.exec(page)?.[1]).toBe(SITE_CSP);
  const css = text(links.find((l) => l.endsWith('.css'))!.slice(1));
  expect([...css.matchAll(/url\(([^)]*)\)/g)].map((m) => m[1]).every((u) => u!.startsWith('/assets/'))).toBe(true); // no data: URLs
}, 30_000);
