import type { Config } from './config.ts';
import { sha256hex } from './canonical.ts';
import { TERMS_DIFF_LINES, TERMS_FETCH_TIMEOUT_MS, TERMS_LINE_CHARS, TERMS_MAX_BYTES, TERMS_MAX_REDIRECTS } from './constants.ts';
import { getState, setState, type Db } from './db.ts';
import type { Log } from './log.ts';
import type { Notices } from './notices.ts';
import type { Guard } from './ports.ts';

export interface TermsDeps { db: Db; config: Pick<Config, 'termsPages'>; notices: Notices; guard: Guard; fetch?: typeof fetch; log?: Log }
interface Saved { hash: string; lines: string[] } // state `terms:<url>`

const BLOCK_TAGS = 'address|article|aside|blockquote|dd|details|dialog|div|dl|dt|fieldset|figcaption|figure|footer|form|h[1-6]|header|hr|li|main|nav|ol|p|pre|section|summary|table|tbody|td|tfoot|th|thead|tr|ul';
// `[^<>]*`, never `[^>]*`: a run of '<' with no '>' then fails at the next '<', not at the end of the text (quadratic time on a hostile page).
const BREAK = new RegExp(`</?(?:${BLOCK_TAGS})\\b[^<>]*>|<br\\b[^<>]*>`, 'gi');

// The text of a page, one entry per line: no scripts, styles, comments or tags, so a changed build id does not count as a change.
// Only a block tag or <br> ends a line: a newline in the HTML source is a space, so re-wrapping the source changes nothing.
// shortcut: HTML entities stay as written (&amp; is not turned into &), a '<' with no '>' after it is read as text, and a <pre> block is one line; fine for reading a diff, upgrade if a page needs more.
export function pageText(html: string): string[] {
  return html
    .replace(/\s+/g, ' ')
    .replace(/<!--[\s\S]*?(?:-->|$)/g, '')
    .replace(/<(script|style)\b[\s\S]*?(?:<\/\1\s*>|$)/gi, '')
    .replace(BREAK, '\n')
    .replace(/<[^<>]*>/g, '')
    .split('\n')
    .map((line) => line.replace(/\s+/g, ' ').trim())
    .filter((line) => line !== '');
}

const clip = (line: string) => (line.length > TERMS_LINE_CHARS ? `${line.slice(0, TERMS_LINE_CHARS)}...` : line);
const listed = (label: string, lines: string[]): string[] => [
  ...lines.slice(0, TERMS_DIFF_LINES).map((l) => `${label}: ${clip(l)}`),
  ...(lines.length > TERMS_DIFF_LINES ? [`${label}: and ${lines.length - TERMS_DIFF_LINES} more`] : []),
];
// shortcut: compares sets of lines, so a line moved or repeated is not named; the notice then says the lines were reordered.
function changeText(url: string, before: string[], now: string[]): string {
  const had = new Set(before); const has = new Set(now);
  const added = now.filter((l) => !had.has(l)); const removed = before.filter((l) => !has.has(l));
  const body = added.length + removed.length === 0 ? ['Its lines were reordered or repeated.'] : [...listed('Added', added), ...listed('Removed', removed)];
  return [`A watched page changed: ${url}`, ...body].join('\n');
}

// One pass over the watched pages: fetch each one the guard allows, keep a copy, and raise a notice when its text changed or it could not be read.
// The caller runs it once a day on the wall clock, not the active clock: the guard refuses a fetch while the agent is locked down, and allows one while paused.
export function createTermsWatch(deps: TermsDeps): { run(): Promise<void> } {
  const { db, config, notices, guard, log } = deps;
  const doFetch = deps.fetch ?? fetch;

  // The body as text, or null when it is over TERMS_MAX_BYTES: the stream is cancelled at the first chunk that passes the cap.
  async function bodyText(res: Response): Promise<string | null> {
    const reader = res.body?.getReader();
    if (!reader) return '';
    const chunks: Uint8Array[] = []; let size = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return new TextDecoder().decode(Buffer.concat(chunks));
      size += value.byteLength;
      if (size > TERMS_MAX_BYTES) { await reader.cancel(); return null; }
      chunks.push(value);
    }
  }

  // The lines of one page, or why it could not be read, or 'refused' when the guard said no (nothing is said or saved then). A reason is our own words:
  // nothing from the other side goes into a notice.
  async function read(url: string): Promise<{ lines: string[] } | { why: string } | 'refused'> {
    const stop = new AbortController();
    const timer = setTimeout(() => stop.abort(), TERMS_FETCH_TIMEOUT_MS);
    try {
      let at = url;
      for (let hops = 0; ; hops++) {
        if (!guard.allows('terms_fetch')) return 'refused'; // before every request, a redirect hop too
        if (new URL(at).protocol !== 'https:') return { why: 'its address is not https' }; // every hop, so a redirect to http is never requested
        const res = await doFetch(at, { signal: stop.signal, redirect: 'manual' });
        const location = res.headers.get('location');
        if (res.status >= 300 && res.status < 400 && location !== null) {
          await res.body?.cancel();
          if (hops >= TERMS_MAX_REDIRECTS) return { why: 'it redirected too many times' };
          at = new URL(location, at).href;
          continue;
        }
        if (!res.ok) { await res.body?.cancel(); return { why: `it answered ${res.status}` }; }
        const text = await bodyText(res);
        if (text === null) return { why: 'it was too large' };
        const lines = pageText(text);
        return lines.length > 0 ? { lines } : { why: 'it had no text' };
      }
    } catch (e) {
      log?.warn('terms fetch error', { url, error: (e as Error).name });
      return { why: stop.signal.aborted ? `it did not answer in ${TERMS_FETCH_TIMEOUT_MS / 1000} seconds` : 'it could not be reached' };
    } finally {
      clearTimeout(timer);
    }
  }

  return {
    async run() {
      for (const url of config.termsPages) {
        const got = await read(url);
        if (got === 'refused') continue;
        if ('why' in got) { // a failure is not a change: the saved copy stays as it was
          log?.warn('terms page not read', { url, why: got.why });
          notices.raise('terms_fetch_failed', url, `Could not read ${url}: ${got.why}. The terms watch tries again tomorrow.`, url);
          continue;
        }
        notices.clear('terms_fetch_failed', url);
        const hash = sha256hex(got.lines.join('\n'));
        const saved = getState<Saved>(db, `terms:${url}`);
        if (saved?.hash === hash) continue;
        if (saved) { // the notice first: a crash between the two repeats it, and it never goes unsaid
          notices.clear('terms_changed', url); // one still open from an earlier change: the owner reads the newest
          notices.raise('terms_changed', url, changeText(url, saved.lines, got.lines), url);
        }
        setState(db, `terms:${url}`, { hash, lines: got.lines } satisfies Saved);
      }
    },
  };
}
