// The sender, against a stand-in server on this machine that plays Cloudflare Access and the control plane.
import { afterEach, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  OWN_SESSION_GONE_MS, REPORTED_BODY_MAX, REPORTED_COMMITS_MAX, REPORTED_FILES_MAX, REPORTED_PATH, REPORTED_SUBAGENTS_MAX, REPORTED_TEXT_MAX,
  type ReportedAction, type ReportedSession, type ReportedSummary,
} from '@dulystaff/contract';
import { BACKOFF_FIRST_MS, BACKOFF_MAX_MS, KEYCHAIN_SERVICE, SNAPSHOT_MIN_MS } from '../src/constants.ts';
import { readSecret } from '../src/keychain.ts';
import { sendOnce } from '../src/sender.ts';
import { appendLine, journalFile, lockHolder, readConfig, takeLock, writeItem, type JournalLine, type ReporterConfig } from '../src/spool.ts';
import { fakeSecurity, LOOPBACK, readAllFiles, standIn, tempHome } from './helpers.ts';

const S = randomUUID();
const CLIENT_ID = 'a1b2c3d4e5.access';
const SECRET = ['s3', 'cr', 'et', 'Pw', '42', 'Kq7'.repeat(4)].join(''); // built from parts at run time
const DEVICE = "Alex's Mac";
const T0 = Date.parse('2026-12-11T09:00:00.000Z');
const MINUTE = 60_000;
const iso = (ms: number) => new Date(ms).toISOString();

let dir: string, clock: number, n: number;
let server: Awaited<ReturnType<typeof standIn>>;
let o: Parameters<typeof sendOnce>[0];
beforeEach(async () => {
  ({ dir } = tempHome());
  server = await standIn();
  clock = T0;
  n = 0;
  o = { dir, config: { url: server.url, clientId: CLIENT_ID, device: DEVICE }, secret: async () => SECRET, fetch, now: () => clock };
});
afterEach(() => server.close());

const action = (a: Partial<ReportedAction> = {}): ReportedAction => ({ type: 'action', id: randomUUID(), at: iso(T0 + n++), session: S, folder: 'larch-site',
  repo: 'alex/larch-site', kind: 'push', command: 'git push origin fix-footer', target: null, subagent: null, ...a });
const outNames = () => (existsSync(join(dir, 'out')) ? readdirSync(join(dir, 'out')).filter((f) => f.endsWith('.json')) : []);
const rejected = () => (existsSync(join(dir, 'rejected')) ? readdirSync(join(dir, 'rejected')) : []);
const lastError = () => JSON.parse(readFileSync(join(dir, 'last-error.json'), 'utf8')) as { at: string; status: number | null; message: string };
const ids = (k: number) => server.seen[k]!.body.items.map((i) => i.id);
const sent = () => server.seen.flatMap((s) => s.body.items);
const START: Partial<JournalLine> = { ev: 'start', root: '/code/larch-site', folder: 'larch-site', repo: 'alex/larch-site' };
const log = (ms: number, line: Partial<JournalLine>) => appendLine(journalFile(dir, S), { at: iso(T0 + ms), ev: 'tool', ...line } as JournalLine);
const drain = async () => { while ((await sendOnce(o)) === 'sent'); };

test('a push reaches the server as one action, with the client ID and the secret in their headers', async () => {
  const push = action();
  writeItem(dir, push);
  assert.equal(await sendOnce(o), 'sent');
  assert.deepEqual(server.last().headers, { 'cf-access-client-id': CLIENT_ID, 'cf-access-client-secret': SECRET });
  assert.deepEqual(server.last().body, { v: 1, device: DEVICE, items: [push] });
  assert.equal((server.last().body.items[0] as ReportedAction).kind, 'push');
  assert.deepEqual(outNames(), []);
  assert.equal(await sendOnce(o), 'empty');
  assert.equal(server.seen.length, 1);
});

test('the answer is lost: the same IDs are sent again', async () => {
  const push = action();
  writeItem(dir, push);
  server.answer('drop');
  assert.equal(await sendOnce(o), 'later');
  assert.equal(outNames().length, 1);
  assert.equal(lastError().status, null);
  clock += BACKOFF_FIRST_MS;
  assert.equal(await sendOnce(o), 'sent');
  assert.deepEqual([ids(0), ids(1)], [[push.id], [push.id]]);
});

test('the server down for a while: nothing is lost, and it all goes in order', async () => {
  const all = Array.from({ length: 250 }, () => { const a = action(); writeItem(dir, a); return a.id; });
  server.answer({ status: 503 }, { status: 503 }, { status: 503 });
  for (const wait of [BACKOFF_FIRST_MS, 2 * BACKOFF_FIRST_MS, 4 * BACKOFF_FIRST_MS]) {
    const before = server.seen.length;
    assert.equal(await sendOnce(o), 'later');
    assert.equal(lastError().status, 503);
    clock += wait - 1;
    assert.equal(await sendOnce(o), 'later', 'still waiting: nothing is sent');
    assert.equal(server.seen.length, before + 1);
    clock += 1;
  }
  assert.equal(outNames().length, 250);
  assert.deepEqual([await sendOnce(o), await sendOnce(o), await sendOnce(o), await sendOnce(o)], ['sent', 'sent', 'sent', 'empty']);
  assert.deepEqual(server.seen.slice(3).map((s) => s.body.items.length), [100, 100, 50]);
  assert.deepEqual(server.seen.slice(3).flatMap((s) => s.body.items.map((i) => i.id)), all);
});

test('the wait doubles from 5 seconds and stops at 30 minutes', async () => {
  writeItem(dir, action());
  const waits: number[] = [];
  for (let k = 0, wait = BACKOFF_FIRST_MS; k < 12; k++, wait = Math.min(2 * wait, BACKOFF_MAX_MS)) {
    server.answer({ status: 502 });
    assert.equal(await sendOnce(o), 'later');
    clock += wait - 1;
    assert.equal(await sendOnce(o), 'later');
    clock += 1;
    waits.push(wait);
  }
  assert.equal(server.seen.length, 12);
  assert.equal(waits.at(-1), BACKOFF_MAX_MS);
  assert.equal(await sendOnce(o), 'sent');
});

test('429 waits for Retry-After; 403 keeps everything and says why in last-error.json', async () => {
  writeItem(dir, action());
  server.answer({ status: 429, headers: { 'retry-after': '7' }, body: { error: 'refused', message: 'Too many reports in a short time.', retryAfterS: 7 } });
  assert.equal(await sendOnce(o), 'later');
  clock += 6_999;
  assert.equal(await sendOnce(o), 'later');
  assert.equal(server.seen.length, 1);
  clock += 1;
  server.answer({ status: 403, body: { error: 'forbidden', message: 'Forbidden.' } });
  assert.equal(await sendOnce(o), 'later');
  assert.equal(server.seen.length, 2);
  assert.equal(outNames().length, 1);
  const e = lastError();
  assert.deepEqual([Object.keys(e).sort(), e.at, e.status], [['at', 'message', 'status'], iso(clock), 403]);
  assert.match(e.message, /service token/);
  // A redirect, to Access's sign-in page, is not followed: the item stays.
  clock += BACKOFF_FIRST_MS;
  server.answer({ status: 302, headers: { location: 'https://alex.cloudflareaccess.com/cdn-cgi/access/login' } });
  assert.equal(await sendOnce(o), 'later');
  assert.deepEqual([server.seen.length, outNames().length, lastError().status], [3, 1, 302]);
});

test('a 400 moves the batch to rejected/ and goes on', async () => {
  const bad = action();
  writeItem(dir, bad);
  server.answer({ status: 400, body: { error: 'bad_request', message: 'A batch is { v: 1, device, items }.' } });
  assert.equal(await sendOnce(o), 'sent');
  assert.deepEqual([outNames(), rejected().length, lastError().status], [[], 1, 400]);
  assert.ok(rejected()[0]!.includes(bad.id));
  const next = action();
  writeItem(dir, next);
  assert.equal(await sendOnce(o), 'sent');
  assert.deepEqual(ids(1), [next.id]);
});

test('batches are packed by bytes as well as by count, and each body fits the control plane\'s limit', async () => {
  const wide = '\u0001'.repeat(REPORTED_TEXT_MAX); // six bytes each in JSON
  const all = Array.from({ length: 100 }, () => { const a = action({ command: wide }); writeItem(dir, a); return a.id; });
  await drain();
  assert.ok(server.seen.length > 1, String(server.seen.length));
  assert.ok(server.seen.every((s) => s.bytes <= REPORTED_BODY_MAX));
  assert.deepEqual(sent().map((i) => i.id), all);
});

test('an item too large for any batch moves to rejected/, says so in last-error.json, and the queue goes on', async () => {
  writeItem(dir, action({ command: 'x'.repeat(REPORTED_BODY_MAX) }));
  const next = action();
  writeItem(dir, next);
  assert.equal(await sendOnce(o), 'sent');
  assert.deepEqual([ids(0), rejected().length, outNames()], [[next.id], 1, []]);
  assert.match(lastError().message, /too large/);
});

test('a 413 never stalls the queue: the batch is halved, and an item alone that gets one moves to rejected/', async () => {
  const a = action(), b = action();
  writeItem(dir, a);
  writeItem(dir, b);
  server.answer({ status: 413 }, { status: 200, body: { accepted: 1, dropped: 0 } }, { status: 413 });
  assert.equal(await sendOnce(o), 'later');
  await drain();
  assert.deepEqual(server.seen.map((s) => s.body.items.map((i) => i.id)), [[a.id, b.id], [a.id], [b.id]]);
  assert.deepEqual([outNames(), rejected().length], [[], 1]);
  assert.ok(rejected()[0]!.includes(b.id));
});

test('a SessionEnd gives a summary: minutes, tool calls, reads, edits, files changed and commits', async () => {
  const files = Array.from({ length: REPORTED_FILES_MAX + 5 }, (_, k) => `src/f${k}.ts`);
  const commits = Array.from({ length: REPORTED_COMMITS_MAX + 2 }, (_, k) => (0x1000000 + k).toString(16));
  log(0, START);
  for (let k = 0; k < 3; k++) log(MINUTE, { count: 'read' });
  for (const file of [...files, files[0]!]) log(2 * MINUTE, { count: 'edit', file });
  for (const commit of [...commits, commits[0]!]) log(3 * MINUTE, { count: 'other', commit });
  log(40 * MINUTE, { ev: 'stop' });
  log(47 * MINUTE, { ev: 'end' });
  clock = T0 + 48 * MINUTE;
  assert.equal(await sendOnce(o), 'sent');
  const [summary, last] = server.last().body.items as [ReportedSummary, ReportedSession];
  assert.equal(server.last().body.items.length, 2);
  assert.deepEqual({ ...summary, id: '' }, { type: 'summary', id: '', at: iso(T0 + 47 * MINUTE), session: S, folder: 'larch-site', repo: 'alex/larch-site',
    startedAt: iso(T0), ended: 'session_end', toolCalls: 3 + files.length + 1 + commits.length + 1, reads: 3, edits: files.length + 1,
    files: files.slice(0, REPORTED_FILES_MAX), moreFiles: 5, commits: commits.slice(0, REPORTED_COMMITS_MAX), moreCommits: 2 });
  assert.deepEqual([last.type, last.state, last.at], ['session', 'ended', iso(T0 + 47 * MINUTE)]);
  assert.deepEqual([readdirSync(join(dir, 'journal')), readdirSync(join(dir, 'done'))], [[], [`${S}.jsonl`]]);
  assert.equal(await sendOnce(o), 'empty');
});

test('a summary made twice, after a crash or by two senders, has the same ID, so the record writes it once', async () => {
  log(0, START);
  log(MINUTE, { ev: 'end' });
  const copy = readFileSync(journalFile(dir, S));
  assert.equal(await sendOnce(o), 'sent');
  mkdirSync(join(dir, 'journal'), { recursive: true });
  writeFileSync(journalFile(dir, S), copy); // as if the move to done/ never happened
  assert.equal(await sendOnce(o), 'sent');
  const summaries = sent().filter((i) => i.type === 'summary');
  assert.deepEqual([summaries.length, summaries[0]!.id], [2, summaries[1]!.id]);
});

test('a session with no end for 12 hours gets a summary that says no end was seen', async () => {
  log(0, START);
  log(MINUTE, { count: 'read' });
  const lastAt = new Date(T0 + MINUTE);
  utimesSync(journalFile(dir, S), lastAt, lastAt);
  clock = T0 + MINUTE + OWN_SESSION_GONE_MS - 1;
  await drain();
  assert.deepEqual(sent().map((i) => i.type), ['session']);
  clock += 1;
  assert.equal(await sendOnce(o), 'sent');
  const summary = server.last().body.items[0] as ReportedSummary;
  assert.deepEqual([server.last().body.items.length, summary.type, summary.ended, summary.startedAt, summary.at, summary.toolCalls],
    [1, 'summary', 'no_end_seen', iso(T0), iso(T0 + MINUTE), 1]);
  assert.deepEqual([readdirSync(join(dir, 'journal')), readdirSync(join(dir, 'done'))], [[], [`${S}.jsonl`]]);
});

test('many tool calls give one session snapshot per 15 seconds; a start, a stop, an end or a subagent goes at once', async () => {
  const snaps = () => sent().filter((i): i is ReportedSession => i.type === 'session').map((i) => [i.state, i.at, i.subagents.map((a) => a.type)]);
  const step = async (ms: number, line?: Partial<JournalLine>) => { if (line) log(ms, line); clock = T0 + ms; return sendOnce(o); };
  assert.equal(await step(0, START), 'sent');
  const first = sent()[0] as ReportedSession;
  assert.deepEqual({ ...first, id: '' }, { type: 'session', id: '', at: iso(T0), session: S, folder: 'larch-site', repo: 'alex/larch-site', startedAt: iso(T0),
    state: 'working', subagents: [] });
  assert.equal(await step(1_000, { count: 'read' }), 'empty');
  assert.equal(await step(5_000, { count: 'edit', file: 'a.ts' }), 'empty');
  assert.equal(await step(SNAPSHOT_MIN_MS - 1), 'empty');
  assert.equal(await step(SNAPSHOT_MIN_MS), 'sent');
  assert.equal(await step(SNAPSHOT_MIN_MS + 1_000, { count: 'other' }), 'empty');
  assert.equal(await step(17_000, { ev: 'stop' }), 'sent');
  assert.equal(await step(18_000, { ev: 'sub_start', agent: { id: 'a1', type: 'Explore' } }), 'sent');
  assert.equal(await step(19_000, { ev: 'sub_stop', agent: { id: 'a1', type: 'Explore' } }), 'sent');
  assert.equal(await step(20_000, { ev: 'prompt' }), 'empty');
  assert.equal(await step(21_000, { ev: 'start', ...START }), 'sent');
  assert.equal(await step(22_000, { ev: 'end' }), 'sent');
  assert.deepEqual(snaps(), [['working', iso(T0), []], ['working', iso(T0 + 5_000), []], ['idle', iso(T0 + 17_000), []],
    ['idle', iso(T0 + 18_000), ['Explore']], ['idle', iso(T0 + 19_000), []], ['working', iso(T0 + 21_000), []], ['ended', iso(T0 + 22_000), []]]);
});

test('a snapshot lists at most 20 running subagents, the latest started', async () => {
  log(0, START);
  for (let k = 0; k < REPORTED_SUBAGENTS_MAX + 3; k++) log(k, { ev: 'sub_start', agent: { id: `a${k}`, type: `T${k}` } });
  log(100, { ev: 'sub_stop', agent: { id: 'a5', type: 'T5' } });
  await drain();
  const listed = (sent().at(-1) as ReportedSession).subagents.map((a) => a.id);
  const running = Array.from({ length: REPORTED_SUBAGENTS_MAX + 3 }, (_, k) => `a${k}`).filter((id) => id !== 'a5');
  assert.deepEqual(listed, running.slice(-REPORTED_SUBAGENTS_MAX));
});

test('the secret is read with security, and never from a file or the environment', async () => {
  const security = fakeSecurity(SECRET);
  assert.equal(await readSecret(CLIENT_ID, security.path), SECRET);
  assert.deepEqual(security.calls(), [['find-generic-password', '-s', KEYCHAIN_SERVICE, '-a', CLIENT_ID, '-w']]);
  writeItem(dir, action());
  assert.equal(await sendOnce({ ...o, secret: () => readSecret(CLIENT_ID, security.path) }), 'sent');
  assert.equal(server.last().headers['cf-access-client-secret'], SECRET);
  assert.ok(!readAllFiles(dir).includes(SECRET), 'nothing on disk holds it after a send');
  // With no secret in the Keychain, nothing is sent, the item stays, and last-error.json says why.
  const missing = fakeSecurity(SECRET, 44);
  await assert.rejects(readSecret(CLIENT_ID, missing.path));
  writeItem(dir, action());
  assert.equal(await sendOnce({ ...o, secret: () => readSecret(CLIENT_ID, missing.path) }), 'later');
  assert.deepEqual([server.seen.length, outNames().length], [1, 1]);
  assert.match(lastError().message, /Keychain/);
  assert.ok(!readAllFiles(dir).includes(SECRET));
  assert.ok(!Object.values(process.env).some((v) => v?.includes(SECRET)));
});

test('the config names the URL, the client ID and the device; a URL that would send the secret in clear, or a bad device, is refused', () => {
  const write = (c: object) => { mkdirSync(dir, { recursive: true }); writeFileSync(join(dir, 'reporter.json'), JSON.stringify(c)); };
  const good: ReporterConfig = { url: 'https://otto.example.com', clientId: CLIENT_ID, device: DEVICE };
  write(good);
  assert.deepEqual(readConfig(dir), good);
  write({ ...good, url: `http://${LOOPBACK}:8080` });
  assert.equal(readConfig(dir).url, `http://${LOOPBACK}:8080`, 'plain http only to this machine');
  for (const bad of [{ url: 'http://otto.example.com' }, { url: 'otto.example.com' }, { device: 'a\nb' }, { device: '' }, { clientId: 7 }]) {
    write({ ...good, ...bad });
    assert.throws(() => readConfig(dir), Error, JSON.stringify(bad));
  }
});

test('one sender at a time: a lock held by a live process is kept, and one whose process is gone is taken over', () => {
  mkdirSync(dir, { recursive: true });
  const lock = join(dir, 'sender.lock');
  writeFileSync(lock, String(process.pid));
  assert.deepEqual([lockHolder(dir), takeLock(dir)], [process.pid, false]);
  const gone = spawnSync(process.execPath, ['-e', '']).pid!;
  writeFileSync(lock, String(gone));
  assert.deepEqual([lockHolder(dir), takeLock(dir), readFileSync(lock, 'utf8')], [null, true, String(process.pid)]);
});

test('every request goes to the reported path, as a POST', async () => {
  writeItem(dir, action());
  const urls: string[] = [];
  const watch: typeof fetch = (input, init) => { urls.push(`${init?.method} ${String(input)} ${init?.redirect}`); return fetch(input, init); };
  assert.equal(await sendOnce({ ...o, fetch: watch, config: { ...o.config, url: `${server.url}/` } }), 'sent');
  assert.deepEqual(urls, [`POST ${server.url}${REPORTED_PATH} manual`]);
});
