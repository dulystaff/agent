// The sender (docs/design.md, "Your own sessions on the record"). It sums up the sessions that ended, then posts the outgoing items oldest
// first and a snapshot of each session that changed, in batches, to the control plane. One runs at a time, detached from the hook.
// Nothing is deleted before a 200 says it was taken, and an item keeps its ID, so one sent again is written once.
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import {
  OWN_SESSION_GONE_MS, REPORTED_BATCH_MAX, REPORTED_BODY_MAX, REPORTED_COMMITS_MAX, REPORTED_COUNT_MAX, REPORTED_FILES_MAX, REPORTED_PATH, REPORTED_SESSION_PATTERN,
  REPORTED_SUBAGENTS_MAX, isReportedTime, type OwnSubagent, type ReportedItem, type ReportedSession, type ReportedSummary,
} from '@dulystaff/contract';
import {
  BACKOFF_FIRST_MS, BACKOFF_MAX_MS, END_SETTLE_MS, KEEP_MS, SEND_TIMEOUT_MS, SENDER_LINGER_MS, SENDER_POLL_MS, SNAPSHOT_MIN_MS,
} from './constants.ts';
import { readSecret } from './keychain.ts';
import { cleanFolder, readConfig, releaseLock, supportDir, takeLock, touchLock, UNNAMED, writeItem, type JournalLine, type ReporterConfig } from './spool.ts';

export interface SendOptions { dir: string; config: ReporterConfig; secret(): Promise<string>; fetch: typeof fetch; now(): number }

// What last-error.json says, in plain words. Every one but a 400 and a 413 keeps every item.
const KEEPS = 'Your Mac keeps every item and sends it again later.';
const SAID = {
  noAnswer: `The control plane did not answer. ${KEEPS}`,
  noSecret: `The service token's secret could not be read from the Keychain. ${KEEPS} Run the installer again to store it.`,
  noConfig: 'The reporter has no valid config in reporter.json. Run the installer.',
  refused: 'The control plane refused a batch as malformed. Its items are in the rejected folder.',
  halved: 'A batch was too large for the control plane. Your Mac sends smaller ones.',
  tooLarge: 'An item was too large to send. It is in the rejected folder.',
  unreadable: 'An outgoing item could not be read. It is in the rejected folder.',
  status: (s: number) => (s === 403 ? `Cloudflare Access or the control plane refused the service token. Check the token in Cloudflare and in the Keychain. ${KEEPS}`
    : s === 404 ? `The control plane has no reported section in its config yet. ${KEEPS}`
    : s === 409 ? `The record on the agent's machine does not verify. ${KEEPS}`
    : s >= 300 && s < 400 ? `Cloudflare Access sent the request to its sign-in page, so it did not take the service token. ${KEEPS}`
    : `The control plane answered ${s}. ${KEEPS}`),
  later: (s: number) => `Too many reports in a short time. Your Mac waits ${s} seconds, then sends again.`,
};

// backoff.json: when the next send may go, the last wait, and how many items a batch may hold now (fewer after a 413).
interface Backoff { until: number; wait: number; max: number }
const NONE: Backoff = { until: 0, wait: 0, max: REPORTED_BATCH_MAX };
// A session's mark: the bytes of its journal the last snapshot sent covered, when it went, whether it said ended, and whether the journal
// was summed up but could not be moved.
interface Mark { size: number; at: number; ended: boolean; summed?: boolean }
interface Due { item: ReportedSession; session: string; size: number }
interface Batch { body: string; count: number; files: string[]; due: Due[] }

const iso = (ms: number) => new Date(ms).toISOString();
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const readJson = (file: string): unknown => { try { return JSON.parse(readFileSync(file, 'utf8')); } catch { return null; } };
const list = (folder: string, ending: string) => { try { return readdirSync(folder).filter((n) => n.endsWith(ending)).sort(); } catch { return []; } };
const markFile = (dir: string, session: string) => join(dir, 'marks', `${session}.json`);
const AT_ONCE = new Set<JournalLine['ev']>(['start', 'stop', 'end', 'sub_start', 'sub_stop']); // a snapshot goes at once after one of these
const EVENTS = new Set<unknown>(['start', 'prompt', 'tool', 'stop', 'sub_start', 'sub_stop', 'end']);

export async function sendOnce(o: SendOptions): Promise<'empty' | 'sent' | 'later'> {
  const now = o.now();
  const b = readBackoff(o.dir);
  if (now < b.until && b.until - now <= BACKOFF_MAX_MS) return 'later'; // a wait further ahead is a clock that moved back
  const batch = pack(o, b.max, sessions(o.dir, now));
  if (batch.count === 0) return 'empty';
  let secret: string;
  try {
    secret = await o.secret();
  } catch {
    return fail(o, b, null, SAID.noSecret);
  }
  let res: Response;
  try {
    res = await o.fetch(`${o.config.url.replace(/\/+$/, '')}${REPORTED_PATH}`, { method: 'POST', redirect: 'manual', signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
      headers: { 'content-type': 'application/json', 'cf-access-client-id': o.config.clientId, 'cf-access-client-secret': secret }, body: batch.body });
    await res.arrayBuffer();
  } catch {
    return fail(o, b, null, SAID.noAnswer); // no answer, or one cut off: the batch may have been written, and its IDs make sending it again safe
  }
  if (res.status === 200) {
    settle(o, batch, null);
    rmSync(join(o.dir, 'backoff.json'), { force: true });
    return 'sent';
  }
  if (res.status === 400 || (res.status === 413 && batch.count === 1)) { // the batch is refused as it is: set it aside and go on
    settle(o, batch, join(o.dir, 'rejected'));
    lastError(o, res.status, res.status === 400 ? SAID.refused : SAID.tooLarge);
    return 'sent';
  }
  if (res.status === 413) {
    writeBackoff(o.dir, { ...b, max: Math.ceil(batch.count / 2) });
    lastError(o, 413, SAID.halved);
    return 'later';
  }
  if (res.status === 429) {
    const after = Number(res.headers.get('retry-after'));
    const wait = after > 0 ? Math.min(after * 1000, BACKOFF_MAX_MS) : BACKOFF_FIRST_MS;
    writeBackoff(o.dir, { ...b, until: now + wait });
    lastError(o, 429, SAID.later(Math.ceil(wait / 1000)));
    return 'later';
  }
  return fail(o, b, res.status, SAID.status(res.status));
}

// Waits, from BACKOFF_FIRST_MS, doubling to BACKOFF_MAX_MS, and says why.
function fail(o: SendOptions, b: Backoff, status: number | null, message: string): 'later' {
  const wait = b.wait === 0 ? BACKOFF_FIRST_MS : Math.min(2 * b.wait, BACKOFF_MAX_MS);
  writeBackoff(o.dir, { ...b, until: o.now() + wait, wait });
  lastError(o, status, message);
  return 'later';
}

function readBackoff(dir: string): Backoff {
  const b = readJson(join(dir, 'backoff.json')) as Backoff | null;
  const fine = b !== null && Number.isFinite(b.until) && Number.isFinite(b.wait) && Number.isInteger(b.max) && b.max >= 1 && b.max <= REPORTED_BATCH_MAX;
  return fine ? b : NONE;
}
const writeBackoff = (dir: string, b: Backoff) => writeFileSync(join(dir, 'backoff.json'), JSON.stringify(b), { mode: 0o600 });
function lastError(o: Pick<SendOptions, 'dir' | 'now'>, status: number | null, message: string): void {
  try {
    writeFileSync(join(o.dir, 'last-error.json'), JSON.stringify({ at: iso(o.now()), status, message }), { mode: 0o600 });
  } catch {
    // only a note: sending goes on without it
  }
}

// Older hooks allowed format characters in both queued items and journal snapshots. Clean the name before counting bytes.
function itemJson(item: unknown): string {
  if (!isObj(item) || typeof item['folder'] !== 'string') return JSON.stringify(item);
  return JSON.stringify({ ...item, folder: cleanFolder(item['folder']) });
}

// A batch: the outgoing items oldest first, then the snapshots due, while both the count and the body's bytes fit. An item that could
// never fit is set aside.
function pack(o: SendOptions, max: number, due: Due[]): Batch {
  const head = `${JSON.stringify({ v: 1, device: o.config.device }).slice(0, -1)},"items":[`; // the body is head, the items with commas, then ]}
  const parts: string[] = [];
  let bytes = Buffer.byteLength(head) + 2;
  const add = (json: string) => {
    const more = Buffer.byteLength(json) + (parts.length > 0 ? 1 : 0);
    if (parts.length >= max || bytes + more > REPORTED_BODY_MAX) return false;
    parts.push(json);
    bytes += more;
    return true;
  };
  const out = join(o.dir, 'out');
  const files: string[] = [];
  for (const name of list(out, '.json')) {
    const item = readJson(join(out, name));
    const json = itemJson(item);
    if (!isObj(item) || Buffer.byteLength(head) + 2 + Buffer.byteLength(json) > REPORTED_BODY_MAX) {
      setAside(o, name, isObj(item) ? SAID.tooLarge : SAID.unreadable);
      continue;
    }
    if (!add(json)) break;
    files.push(name);
  }
  const sent: Due[] = [];
  for (const d of due) {
    if (!add(itemJson(d.item))) break;
    sent.push(d);
  }
  return { body: `${head}${parts.join(',')}]}`, count: parts.length, files, due: sent };
}

function setAside(o: SendOptions, name: string, message: string): void {
  mkdirSync(join(o.dir, 'rejected'), { recursive: true, mode: 0o700 });
  move(join(o.dir, 'out', name), join(o.dir, 'rejected', name));
  lastError(o, null, message);
}
const move = (from: string, to: string) => { try { renameSync(from, to); } catch { /* gone already: another sender took it */ } };

// After an answer: the batch's files are deleted, or moved to `to`, and its snapshots' marks move on.
function settle(o: SendOptions, batch: Batch, to: string | null): void {
  if (to !== null) mkdirSync(to, { recursive: true, mode: 0o700 });
  for (const name of batch.files) {
    if (to === null) rmSync(join(o.dir, 'out', name), { force: true });
    else move(join(o.dir, 'out', name), join(to, name));
  }
  for (const d of batch.due) writeMark(o.dir, d.session, { size: d.size, at: o.now(), ended: d.item.state === 'ended' });
}

// Reads each journal that changed or went silent. One that ended, or had no line for OWN_SESSION_GONE_MS, is summed up; the others give
// the snapshots due: at once after a start, stop, end or subagent line, otherwise at most one per SNAPSHOT_MIN_MS.
// shortcut: silence is read from the journal's mtime, so that an unchanged journal is not read at each look; read its last line if a
// copied or touched journal shows up.
function sessions(dir: string, now: number): Due[] {
  const due: Due[] = [];
  for (const name of list(join(dir, 'journal'), '.jsonl')) {
    const session = name.slice(0, -'.jsonl'.length);
    if (!REPORTED_SESSION_PATTERN.test(session)) continue; // the hook names every journal so; another file is not one
    try {
      const d = look(dir, session, join(dir, 'journal', name), now);
      if (d !== null) due.push(d);
    } catch {
      // moved by another sender, or unreadable now: the next look sees it
    }
  }
  return due;
}

function look(dir: string, session: string, file: string, now: number): Due | null {
  const mark = readMark(dir, session);
  if (mark?.summed) { // summed up already, but journal/ could not be written: only try again to move it
    if (retire(dir, file)) rmSync(markFile(dir, session), { force: true });
    return null;
  }
  const st = statSync(file);
  const gone = st.mtimeMs <= now - OWN_SESSION_GONE_MS;
  const settled = st.mtimeMs <= now - END_SETTLE_MS;
  if (!gone && st.size === mark?.size && !(mark.ended && settled)) return null; // nothing new, and nothing to finish
  const all = readFileSync(file);
  const buf = all.subarray(0, all.lastIndexOf(10) + 1); // whole lines only: a hook may be writing the last one
  const lines = parse(buf);
  const ended = lines.findLastIndex((l) => l.ev === 'end') > lines.findLastIndex((l) => l.ev === 'start'); // a start after the end resumed it
  // An ended journal waits until it has been still for END_SETTLE_MS, so an async line that lands after the SessionEnd goes into it
  // rather than into a journal of its own. Meanwhile its snapshots, which say ended, go as for any other.
  if ((ended && settled) || gone) {
    finish(dir, session, file, buf, lines, ended, buf.length !== mark?.size, now);
    return null;
  }
  if (lines.length === 0 || buf.length === mark?.size) return null;
  const fresh = mark === null || mark.size > buf.length ? lines : parse(buf.subarray(mark.size));
  if (mark !== null && now - mark.at < SNAPSHOT_MIN_MS && !fresh.some((l) => AT_ONCE.has(l.ev))) return null;
  return { item: snapshot(session, lines), session, size: buf.length };
}

function writeMark(dir: string, session: string, m: Mark): void {
  mkdirSync(join(dir, 'marks'), { recursive: true, mode: 0o700 });
  writeFileSync(markFile(dir, session), JSON.stringify(m), { mode: 0o600 });
}

function readMark(dir: string, session: string): Mark | null {
  const m = readJson(markFile(dir, session)) as Mark | null;
  return m !== null && Number.isInteger(m.size) && Number.isFinite(m.at) ? m : null;
}

function parse(buf: Buffer): JournalLine[] {
  return buf.toString('utf8').split('\n').flatMap((s) => {
    if (s === '') return [];
    const l = (() => { try { return JSON.parse(s) as unknown; } catch { return null; } })();
    return isObj(l) && isReportedTime(l['at']) && EVENTS.has(l['ev']) ? [l as JournalLine] : [];
  });
}

// The summary goes to out/, then, for a session that ended, its last snapshot when the ones sent did not cover every line; then the
// journal moves to done/. The summary's ID comes from the journal, so one made twice, after a crash or by two senders, is written once.
function finish(dir: string, session: string, file: string, buf: Buffer, lines: JournalLine[], ended: boolean, changed: boolean, now: number): void {
  if (lines.length > 0) {
    writeItem(dir, summary(session, buf, lines, ended));
    if (ended && changed) writeItem(dir, snapshot(session, lines));
  }
  // Its summary is out already, so a journal that stays must not be summed up again at the next look: one that cannot be moved or
  // deleted is noted as summed up in its mark.
  if (retire(dir, file)) rmSync(markFile(dir, session), { force: true });
  else writeMark(dir, session, { size: buf.length, at: now, ended, summed: true });
}

// Moves a journal to done/, or deletes it. False when neither works: journal/ cannot be written.
function retire(dir: string, file: string): boolean {
  try {
    mkdirSync(join(dir, 'done'), { recursive: true, mode: 0o700 });
    renameSync(file, join(dir, 'done', basename(file)));
    return true;
  } catch {
    try {
      rmSync(file, { force: true });
      return true;
    } catch {
      return false;
    }
  }
}

// What every item of a session says: the place from its start line, its first line's time, and its last line's time as `at`.
function base(session: string, lines: JournalLine[]) {
  const start = lines.find((l) => l.ev === 'start');
  const startedAt = lines[0]!.at;
  const last = lines.at(-1)!.at;
  return { id: randomUUID(), at: last > startedAt ? last : startedAt, session, folder: start?.folder ?? UNNAMED, repo: start?.repo ?? null, startedAt };
}

// Ended stays ended: an async Stop or tool line that lands after the SessionEnd does not bring the session back. Only a start line, as
// when the session is resumed, opens it again.
function snapshot(session: string, lines: JournalLine[]): ReportedSession {
  let state: ReportedSession['state'] = 'working';
  const running = new Map<string, OwnSubagent>(); // in the order they started
  for (const l of lines) {
    if (l.ev === 'sub_start') { if (l.agent) running.set(l.agent.id, l.agent); }
    else if (l.ev === 'sub_stop') { if (l.agent) running.delete(l.agent.id); }
    else if (l.ev === 'start') state = 'working';
    else if (state !== 'ended') state = l.ev === 'stop' ? 'idle' : l.ev === 'end' ? 'ended' : 'working';
  }
  return { type: 'session', ...base(session, lines), state, subagents: [...running.values()].slice(-REPORTED_SUBAGENTS_MAX) };
}

function summary(session: string, buf: Buffer, lines: JournalLine[], ended: boolean): ReportedSummary {
  const tools = lines.filter((l) => l.ev === 'tool');
  const count = (n: number) => Math.min(n, REPORTED_COUNT_MAX);
  const files = [...new Set(tools.flatMap((l) => (l.file === undefined ? [] : [l.file])))];
  const commits = [...new Set(tools.flatMap((l) => (l.commit === undefined ? [] : [l.commit])))];
  const hash = createHash('sha256').update(`${session}\n`).update(buf).digest('hex');
  return { type: 'summary', ...base(session, lines), id: `${hash.slice(0, 8)}-${hash.slice(8, 12)}-${hash.slice(12, 16)}-${hash.slice(16, 20)}-${hash.slice(20, 32)}`,
    ended: ended ? 'session_end' : 'no_end_seen', toolCalls: count(tools.length), reads: count(tools.filter((l) => l.count === 'read').length),
    edits: count(tools.filter((l) => l.count === 'edit').length), files: files.slice(0, REPORTED_FILES_MAX), moreFiles: count(Math.max(0, files.length - REPORTED_FILES_MAX)),
    commits: commits.slice(0, REPORTED_COMMITS_MAX), moreCommits: count(Math.max(0, commits.length - REPORTED_COMMITS_MAX)) };
}

// What runSender uses, each with its real default; tests pass their own.
export interface SenderDeps { dir?: string; security?: string; fetch?: typeof fetch; now?(): number; linger?: number }
const SIGNALS = ['SIGTERM', 'SIGINT', 'SIGHUP'] as const;
// The names, sizes and times of what waits in out/ and journal/: a change shows that a hook wrote.
const stamp = (dir: string) => ['out', 'journal'].flatMap((f) => list(join(dir, f), '').map((n) => {
  try {
    const s = statSync(join(dir, f, n));
    return `${f}/${n}:${s.size}:${s.mtimeMs}`;
  } catch {
    return `${f}/${n}:gone`;
  }
})).join('\n');

// Run as a script: the one sender. It sends until nothing is left, looks for new work for SENDER_LINGER_MS, then exits. A signal, as at
// logout, lets go of the lock first.
export async function runSender(d: SenderDeps = {}): Promise<void> {
  const dir = d.dir ?? supportDir(homedir());
  const now = d.now ?? Date.now;
  const linger = d.linger ?? SENDER_LINGER_MS;
  let config: ReporterConfig;
  try {
    config = readConfig(dir);
  } catch {
    return lastError({ dir, now }, null, SAID.noConfig);
  }
  const o: SendOptions = { dir, config, secret: () => readSecret(config.clientId, d.security), fetch: d.fetch ?? fetch, now };
  const stop = () => { releaseLock(dir); process.exit(0); };
  for (const s of SIGNALS) process.on(s, stop);
  try {
    prune(dir);
    // A hook that writes while this sender holds the lock starts none, so before it exits, the sender looks once more for anything that
    // came after its last look, and takes the lock again for it.
    while (takeLock(dir)) {
      let seen = '';
      try {
        for (let active = now(); ;) {
          touchLock(dir);
          seen = stamp(dir);
          if ((await sendOnce(o)) === 'sent') active = now();
          else if (now() - active >= linger) break;
          else await sleep(Math.min(SENDER_POLL_MS, linger));
        }
      } finally {
        releaseLock(dir);
      }
      if (stamp(dir) === seen) return;
    }
  } finally {
    for (const s of SIGNALS) process.off(s, stop);
  }
}

// Removes what done/ and rejected/ have kept for KEEP_MS: they are for looking into, not a store.
function prune(dir: string): void {
  for (const folder of ['done', 'rejected'].map((f) => join(dir, f))) {
    for (const name of list(folder, '')) {
      try {
        if (statSync(join(folder, name)).mtimeMs < Date.now() - KEEP_MS) rmSync(join(folder, name), { force: true });
      } catch {
        // gone already
      }
    }
  }
}

if (import.meta.main) runSender().catch(() => {}).finally(() => process.exit(0));
