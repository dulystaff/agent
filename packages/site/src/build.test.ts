// The page the browser gets is the built one, so the policy and the deep links are checked there.
import { SITE_CSP } from '@dulystaff/contract';
import { build } from 'vite';
import { expect, it } from 'vitest';

it('the built page loads only /assets/ files by absolute path, so /tasks/13 works, and has nothing inline for the policy to refuse', async () => {
  const out = await build({ root: `${import.meta.dirname}/..`, logLevel: 'silent', build: { write: false } }); // jsdom's URL cannot resolve a file: URL
  const files = (Array.isArray(out) ? out : [out]).flatMap((o) => ('output' in o ? o.output : []));
  const text = (name: string) => {
    const f = files.find((x) => x.fileName === name);
    if (!f) throw new Error(`the build has no ${name}`);
    return f.type === 'asset' ? String(f.source) : f.code;
  };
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
