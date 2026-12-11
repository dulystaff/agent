import { after, afterEach, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { TERMS_DIFF_LINES, TERMS_FETCH_TIMEOUT_MS, TERMS_LINE_CHARS, TERMS_MAX_BYTES, TERMS_MAX_REDIRECTS } from '../src/constants.ts';
import { getState } from '../src/db.ts';
import { createNotices } from '../src/notices.ts';
import type { Guard, GuardAction } from '../src/ports.ts';
import { createTermsWatch, pageText } from '../src/terms.ts';
import { tempDb } from './helpers/db.ts';

// The pages live at made-up https addresses. `stubFetch` sends each request to a local stub server (no network), keeping the path.
const HOST = 'https://terms.example.com';
const URL_A = `${HOST}/consumer-terms`;
const URL_B = `${HOST}/aup`;

interface Page { html: string; status: number; hits: number; location?: string }
const pages = new Map<string, Page>();
const page = (path: string, html = '<p>Old rule.</p>'): Page => { const p: Page = { html, status: 200, hits: 0 }; pages.set(path, p); return p; };

let server: Server;
let port = 0;
before(async () => {
  server = createServer((req, res) => {
    const p = pages.get(req.url ?? '');
    if (!p) { res.statusCode = 404; res.end('not found'); return; }
    p.hits++;
    if (p.location) { res.statusCode = 302; res.setHeader('location', p.location); res.end(); return; }
    res.statusCode = p.status;
    res.end(p.html);
  });
  await new Promise<void>((ok) => server.listen(0, 'localhost', ok));
  port = (server.address() as AddressInfo).port;
});
after(() => { server.close(); });
afterEach(() => { pages.clear(); });

const asked: GuardAction[] = [];
function setup(urls: string[] = [URL_A], opts: { fetch?: typeof fetch; guard?: Guard } = {}) {
  const db = tempDb();
  const notices = createNotices(db, () => {});
  const calls: string[] = [];
  const stubFetch: typeof fetch = (input, init) => {
    calls.push(String(input));
    return fetch(String(input).replace(/^https:\/\/[^/]+/, `http://localhost:${port}`), init);
  };
  const state = { locked: false };
  asked.length = 0;
  const guard: Guard = opts.guard ?? { allows: (a) => { asked.push(a); return !state.locked; } };
  const watch = createTermsWatch({ db, config: { termsPages: urls }, notices, guard, fetch: opts.fetch ?? stubFetch });
  return { db, notices, watch, state, calls };
}

// pageText
test('pageText drops scripts, styles, comments and tags, breaks lines at block tags, collapses spaces and drops empty lines', () => {
  const html = '<html><head><style>p { color: red }</style><script>var build = "build-1";</script></head><body><!-- a > b: Hidden rule. -->'
    + '<h1>The   Terms</h1><p>First  rule.<br>Second rule.</p><ul><li>One</li><li>Two <b>bold</b>face</li></ul><div>   </div></body></html>';
  assert.deepEqual(pageText(html), ['The Terms', 'First rule.', 'Second rule.', 'One', 'Two boldface']);
});

test('pageText of a script-only page is empty', () => {
  assert.deepEqual(pageText('<script>x()</script><style>a{}</style>'), []);
});

// the five tests of the brief
test('the first fetch stores a copy and gives no notice', async () => {
  const p = page('/consumer-terms', '<p>Old rule.</p><p>Second rule.</p>');
  const { watch, notices, db } = setup();
  await watch.run();
  assert.equal(p.hits, 1);
  assert.equal(notices.open().length, 0);
  const saved = getState<{ hash: string; lines: string[] }>(db, `terms:${URL_A}`)!;
  assert.deepEqual(saved.lines, ['Old rule.', 'Second rule.']);
  assert.match(saved.hash, /^[0-9a-f]{64}$/);
  assert.deepEqual(Object.keys(saved).sort(), ['hash', 'lines']); // the hash and the lines, nothing else
});

test('an unchanged page gives no notice, even when only its scripts changed', async () => {
  const p = page('/consumer-terms', '<script>var v = "build-1";</script><p>Old rule.</p>');
  const { watch, notices } = setup();
  await watch.run();
  p.html = p.html.replace('build-1', 'build-2');
  await watch.run();
  assert.equal(p.hits, 2);
  assert.equal(notices.open().length, 0);
});

test('a changed page gives one notice with the change', async () => {
  const p = page('/consumer-terms');
  const { watch, notices } = setup();
  await watch.run();
  p.html = p.html.replace('<p>Old rule.</p>', '<p>New rule.</p>');
  await watch.run();
  await watch.run();
  const n = notices.open();
  assert.equal(n.length, 1);
  assert.equal(n[0]!.kind, 'terms_changed');
  assert.equal(n[0]!.link, URL_A); // says which page, and links to it
  assert.match(n[0]!.text, new RegExp(URL_A.replaceAll('.', '\\.')));
  assert.match(n[0]!.text, /Added: New rule\./);
  assert.match(n[0]!.text, /Removed: Old rule\./);
});

test('a failed fetch gives a notice, not silence', async () => {
  const p = page('/consumer-terms');
  p.status = 500;
  const { watch, notices } = setup();
  await watch.run();
  const n = notices.open();
  assert.equal(n.length, 1);
  assert.equal(n[0]!.kind, 'terms_fetch_failed');
  assert.equal(n[0]!.link, URL_A);
  assert.match(n[0]!.text, /500/);
});

test('nothing is fetched while locked down', async () => {
  const p = page('/consumer-terms');
  const { watch, notices, state, db, calls } = setup();
  state.locked = true;
  await watch.run();
  assert.equal(p.hits, 0);
  assert.equal(calls.length, 0);
  assert.equal(notices.open().length, 0);
  assert.equal(getState(db, `terms:${URL_A}`), null);
});

// the guard
test('the guard is asked for terms_fetch before each page, and a refusal in the middle stops the pages after it', async () => {
  const a = page('/consumer-terms'); const b = page('/aup');
  const seen: number[] = [];
  const guard: Guard = { allows: (action) => { seen.push(a.hits); return action === 'terms_fetch' && seen.length < 2; } };
  const { watch, notices, db } = setup([URL_A, URL_B], { guard });
  await watch.run();
  assert.deepEqual(seen, [0, 1]); // asked for the first page before it was fetched, and again for the second after the first
  assert.equal(a.hits, 1);
  assert.equal(b.hits, 0);
  assert.notEqual(getState(db, `terms:${URL_A}`), null);
  assert.equal(getState(db, `terms:${URL_B}`), null);
  assert.equal(notices.open().length, 0);
});

test('the guard is asked for terms_fetch and nothing else', async () => {
  page('/consumer-terms'); page('/aup');
  const { watch } = setup([URL_A, URL_B]);
  await watch.run();
  assert.deepEqual(asked, ['terms_fetch', 'terms_fetch']);
});

// changes
test('a change gives its added and removed lines, at most TERMS_DIFF_LINES of each, and says how many more', async () => {
  const lines = (prefix: string, n: number) => Array.from({ length: n }, (_, i) => `<p>${prefix} ${i}.</p>`).join('');
  const p = page('/consumer-terms', lines('Old', 25) + '<p>Kept.</p>');
  const { watch, notices } = setup();
  await watch.run();
  p.html = lines('New', 25) + '<p>Kept.</p>';
  await watch.run();
  const text = notices.open()[0]!.text;
  assert.equal([...text.matchAll(/^Added: /gm)].length, TERMS_DIFF_LINES + 1); // the 20 lines and the count line
  assert.equal([...text.matchAll(/^Removed: /gm)].length, TERMS_DIFF_LINES + 1);
  assert.match(text, /Added: New 0\./);
  assert.doesNotMatch(text, /New 20\./);
  assert.match(text, /Added: and 5 more/);
  assert.match(text, /Removed: and 5 more/);
  assert.doesNotMatch(text, /Kept\./);
});

test('a change that only moves lines still gives a notice', async () => {
  const p = page('/consumer-terms', '<p>One.</p><p>Two.</p>');
  const { watch, notices } = setup();
  await watch.run();
  p.html = '<p>Two.</p><p>One.</p>';
  await watch.run();
  assert.equal(notices.open().length, 1);
  assert.match(notices.open()[0]!.text, /order/);
});

test('the notice stays until it is dismissed, and the same change does not come back after it', async () => {
  const p = page('/consumer-terms');
  const { watch, notices } = setup();
  await watch.run();
  p.html = '<p>New rule.</p>';
  await watch.run();
  await watch.run();
  assert.equal(notices.open().length, 1);
  notices.dismiss(notices.open()[0]!.id);
  await watch.run();
  assert.equal(notices.open().length, 0);
});

test('a second change while the first notice is still open replaces it, so the owner reads the latest change', async () => {
  const p = page('/consumer-terms');
  const { watch, notices } = setup();
  await watch.run();
  p.html = '<p>New rule.</p>';
  await watch.run();
  p.html = '<p>Newer rule.</p>';
  await watch.run();
  const n = notices.open();
  assert.equal(n.length, 1);
  assert.match(n[0]!.text, /Added: Newer rule\./);
  assert.match(n[0]!.text, /Removed: New rule\./);
});

test('two pages are two notices, and a page that did not change gives none', async () => {
  const a = page('/consumer-terms'); const b = page('/aup', '<p>Usage.</p>'); page('/changelog', '<p>Log.</p>');
  const { watch, notices } = setup([URL_A, URL_B, `${HOST}/changelog`]);
  await watch.run();
  a.html = '<p>New rule.</p>';
  b.html = '<p>Usage changed.</p>';
  await watch.run();
  assert.deepEqual(notices.open().map((n) => n.link).sort(), [URL_A, URL_B].sort()); // the changelog is not among them
});

test('a listed line is cut at TERMS_LINE_CHARS, so a long paragraph does not fill the notice', async () => {
  const p = page('/consumer-terms', '<p>Old.</p>');
  const { watch, notices } = setup();
  await watch.run();
  p.html = `<p>${'x'.repeat(TERMS_LINE_CHARS + 50)}</p>`;
  await watch.run();
  const added = notices.open()[0]!.text.split('\n').find((l) => l.startsWith('Added: '))!;
  assert.equal(added, `Added: ${'x'.repeat(TERMS_LINE_CHARS)}...`);
});

// failures
test('a failed fetch is not a change: the saved copy stays, and the same page afterwards gives no change notice', async () => {
  const p = page('/consumer-terms');
  const { watch, notices, db } = setup();
  await watch.run();
  const before = getState(db, `terms:${URL_A}`);
  p.status = 503; p.html = '<p>Service unavailable.</p>';
  await watch.run();
  assert.deepEqual(getState(db, `terms:${URL_A}`), before);
  assert.deepEqual(notices.open().map((n) => n.kind), ['terms_fetch_failed']);
  p.status = 200; p.html = '<p>Old rule.</p>';
  await watch.run();
  assert.deepEqual(notices.open(), []); // the failure notice is cleared by the next good fetch, and nothing changed
});

test('a failure notice stays one notice over repeated failures', async () => {
  const p = page('/consumer-terms'); p.status = 500;
  const { watch, notices } = setup();
  await watch.run(); await watch.run(); await watch.run();
  assert.equal(notices.open().length, 1);
});

test('a first fetch that fails stores nothing, so the first good fetch is the baseline and gives no change notice', async () => {
  const p = page('/consumer-terms'); p.status = 500;
  const { watch, notices, db } = setup();
  await watch.run();
  assert.equal(getState(db, `terms:${URL_A}`), null);
  p.status = 200;
  await watch.run();
  assert.deepEqual(notices.open(), []);
  assert.notEqual(getState(db, `terms:${URL_A}`), null);
});

test('a network error gives a failure notice that carries no text from the error', async () => {
  const failing: typeof fetch = () => Promise.reject(new Error('connect ECONNREFUSED internal-host:443 secret-token-text'));
  const { watch, notices } = setup([URL_A], { fetch: failing });
  await watch.run();
  const n = notices.open();
  assert.deepEqual(n.map((x) => x.kind), ['terms_fetch_failed']);
  assert.doesNotMatch(n[0]!.text, /ECONNREFUSED|secret-token-text|internal-host/);
});

test('a page with no text is a failed fetch, not a change that removes every line', async () => {
  const p = page('/consumer-terms');
  const { watch, notices, db } = setup();
  await watch.run();
  const before = getState(db, `terms:${URL_A}`);
  p.html = '<html><body><script>app()</script></body></html>';
  await watch.run();
  assert.deepEqual(notices.open().map((n) => n.kind), ['terms_fetch_failed']);
  assert.deepEqual(getState(db, `terms:${URL_A}`), before);
});

test('one page failing does not stop the pages after it', async () => {
  const a = page('/consumer-terms'); a.status = 500;
  const b = page('/aup');
  const { watch, db } = setup([URL_A, URL_B]);
  await watch.run();
  assert.equal(b.hits, 1);
  assert.notEqual(getState(db, `terms:${URL_B}`), null);
});

test('a fetch that does not answer in TERMS_FETCH_TIMEOUT_MS fails, and not before', { timeout: 5_000 }, async (t) => { // the mock clock, so a slow timer fails this test and does not hang it
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let seen: AbortSignal | null | undefined;
  const hanging: typeof fetch = (_url, init) => new Promise((_ok, fail) => {
    seen = init?.signal;
    init?.signal?.addEventListener('abort', () => fail(init.signal!.reason));
  });
  const { watch, notices } = setup([URL_A], { fetch: hanging });
  const run = watch.run();
  await new Promise((ok) => setImmediate(ok));
  t.mock.timers.tick(TERMS_FETCH_TIMEOUT_MS - 1);
  assert.equal(seen?.aborted, false);
  t.mock.timers.tick(1);
  await run;
  assert.equal(seen?.aborted, true);
  assert.deepEqual(notices.open().map((n) => n.kind), ['terms_fetch_failed']);
  assert.match(notices.open()[0]!.text, new RegExp(`${TERMS_FETCH_TIMEOUT_MS / 1000} seconds`));
});

// https only
test('a page that is not https is never requested, and gives a failure notice', async () => {
  const p = page('/consumer-terms');
  const { watch, notices, calls } = setup(['http://terms.example.com/consumer-terms']);
  await watch.run();
  assert.equal(p.hits, 0);
  assert.equal(calls.length, 0);
  assert.deepEqual(notices.open().map((n) => n.kind), ['terms_fetch_failed']);
  assert.match(notices.open()[0]!.text, /https/);
});

test('a redirect over https is followed', async () => {
  const moved = page('/consumer-terms'); moved.location = `${HOST}/new-terms`;
  const target = page('/new-terms', '<p>Rule.</p>');
  const { watch, notices, db } = setup();
  await watch.run();
  assert.equal(target.hits, 1);
  assert.deepEqual(notices.open(), []);
  assert.deepEqual(getState<{ lines: string[] }>(db, `terms:${URL_A}`)!.lines, ['Rule.']);
});

test('a redirect to http is not followed', async () => {
  const moved = page('/consumer-terms'); moved.location = 'http://terms.example.com/plain';
  const plain = page('/plain', '<p>Plain.</p>');
  const { watch, notices, calls, db } = setup();
  await watch.run();
  assert.equal(plain.hits, 0);
  assert.deepEqual(calls, [URL_A]); // the http address was never requested
  assert.deepEqual(notices.open().map((n) => n.kind), ['terms_fetch_failed']);
  assert.equal(getState(db, `terms:${URL_A}`), null);
});

test('more than TERMS_MAX_REDIRECTS redirects fail', async () => {
  for (let i = 0; i <= TERMS_MAX_REDIRECTS; i++) { const p = page(i === 0 ? '/consumer-terms' : `/hop-${i}`); p.location = `${HOST}/hop-${i + 1}`; }
  page(`/hop-${TERMS_MAX_REDIRECTS + 1}`, '<p>Too far.</p>');
  const { watch, notices, db } = setup();
  await watch.run();
  assert.deepEqual(notices.open().map((n) => n.kind), ['terms_fetch_failed']);
  assert.equal(getState(db, `terms:${URL_A}`), null);
});

// fix round 1
const chain = (redirects: number, last = '<p>Rule.</p>') => { // /consumer-terms, then `redirects` redirects, then a page
  for (let i = 0; i < redirects; i++) { const p = page(i === 0 ? '/consumer-terms' : `/hop-${i}`); p.location = `${HOST}/hop-${i + 1}`; }
  return page(redirects === 0 ? '/consumer-terms' : `/hop-${redirects}`, last);
};

test('a chain of exactly TERMS_MAX_REDIRECTS redirects is followed to its page', async () => {
  const last = chain(TERMS_MAX_REDIRECTS);
  const { watch, notices, db } = setup();
  await watch.run();
  assert.equal(last.hits, 1);
  assert.deepEqual(notices.open(), []);
  assert.deepEqual(getState<{ lines: string[] }>(db, `terms:${URL_A}`)!.lines, ['Rule.']);
});

test('the guard is asked before every request of a redirect chain, not once per page', async () => {
  chain(2);
  const { watch, calls } = setup();
  await watch.run();
  assert.equal(calls.length, 3);
  assert.deepEqual(asked, ['terms_fetch', 'terms_fetch', 'terms_fetch']);
});

test('a guard that refuses the second request of a chain stops there: the target is never requested, and nothing is said or saved', async () => {
  const target = chain(1);
  let asks = 0;
  const guard: Guard = { allows: () => ++asks < 2 }; // allows the first request, refuses the second
  const { watch, notices, db, calls } = setup([URL_A], { guard });
  await watch.run();
  assert.equal(target.hits, 0);
  assert.deepEqual(calls, [URL_A]);
  assert.deepEqual(notices.open(), []);
  assert.equal(getState(db, `terms:${URL_A}`), null);
});

test('a body of exactly TERMS_MAX_BYTES is read, and one byte more fails', async () => {
  const lead = '<p>Rule.</p>';
  const p = page('/consumer-terms', lead + ' '.repeat(TERMS_MAX_BYTES - lead.length));
  const { watch, notices, db } = setup();
  await watch.run();
  assert.deepEqual(notices.open(), []);
  assert.deepEqual(getState<{ lines: string[] }>(db, `terms:${URL_A}`)!.lines, ['Rule.']);
  p.html += ' ';
  await watch.run();
  assert.deepEqual(notices.open().map((n) => n.kind), ['terms_fetch_failed']);
  assert.match(notices.open()[0]!.text, /too large/);
});

test('a body that never ends fails as too large, the stream is cancelled, and nothing is stored', async () => {
  let pulled = 0; let cancelled = false;
  const chunk = new Uint8Array(64 * 1024).fill(97);
  const endless: typeof fetch = async () => new Response(new ReadableStream({
    pull(c) { pulled++; c.enqueue(chunk); },
    cancel() { cancelled = true; },
  }), { status: 200 });
  const { watch, notices, db } = setup([URL_A], { fetch: endless });
  await watch.run();
  assert.equal(cancelled, true);
  assert.ok(pulled <= TERMS_MAX_BYTES / chunk.length + 3, `read ${pulled} chunks`); // it stopped near the cap, not at the end of the stream
  assert.deepEqual(notices.open().map((n) => n.kind), ['terms_fetch_failed']);
  assert.match(notices.open()[0]!.text, /too large/);
  assert.equal(getState(db, `terms:${URL_A}`), null);
});

test('text with many "<" and no ">" is read in linear time', () => {
  for (const html of ['<'.repeat(100_000), '<p '.repeat(50_000), '<br '.repeat(50_000)]) {
    const t0 = performance.now();
    pageText(html);
    const ms = performance.now() - t0;
    assert.ok(ms < 250, `${html.slice(0, 4)}... took ${Math.round(ms)} ms`);
  }
});

test('hard-wrapped HTML source does not split a paragraph: a re-wrap is the same text', () => {
  const a = '<p>The quick brown fox\njumps over the lazy\ndog today.</p><p>Second\nrule.</p>';
  const b = '<p>The quick brown\nfox jumps over the lazy dog\ntoday.</p><p>Second rule.</p>';
  assert.deepEqual(pageText(a), ['The quick brown fox jumps over the lazy dog today.', 'Second rule.']);
  assert.deepEqual(pageText(a), pageText(b));
});

test('a re-wrapped page gives no notice, and a one-word edit shows as the whole line added and removed', async () => {
  const p = page('/consumer-terms', '<p>The quick brown fox\njumps over the lazy\ndog today.</p>');
  const { watch, notices } = setup();
  await watch.run();
  p.html = '<p>The quick brown\nfox jumps over the lazy dog\ntoday.</p>';
  await watch.run();
  assert.deepEqual(notices.open(), []);
  p.html = '<p>The quick brown\ncat jumps over the lazy dog\ntoday.</p>';
  await watch.run();
  const text = notices.open()[0]!.text;
  assert.match(text, /Added: The quick brown cat jumps over the lazy dog today\./);
  assert.match(text, /Removed: The quick brown fox jumps over the lazy dog today\./);
});

test('a refusal skips only the page it was asked for: the next page is asked again', async () => {
  const a = page('/consumer-terms'); const b = page('/aup'); const c = page('/changelog', '<p>Log.</p>');
  let asks = 0;
  const guard: Guard = { allows: () => ++asks !== 2 }; // refuses the second ask only
  const { watch, db } = setup([URL_A, URL_B, `${HOST}/changelog`], { guard });
  await watch.run();
  assert.deepEqual([a.hits, b.hits, c.hits], [1, 0, 1]);
  assert.equal(getState(db, `terms:${URL_B}`), null);
  assert.notEqual(getState(db, `terms:${HOST}/changelog`), null);
});

test('spaces each side of a removed inline tag are one space', () => {
  assert.deepEqual(pageText('<p>one <b> two</b></p>'), ['one two']);
});
