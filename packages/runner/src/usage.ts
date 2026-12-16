// Plan usage (docs/design.md, "Your Claude plan and Anthropic's terms"): the readings the managed status line logs, sent on to the control
// plane, and each step's plan share and budget. The source is the status line's log until spike S4 decides (open point 14); only readUsage
// knows its format. The runner reads this one file and nothing else for it, and never the Claude login.
import fs from 'node:fs'; // the default import, so a test can watch the one call that names a path
import type { Window } from '@dulystaff/contract/runner';
import type { Clock } from './clock.ts';
import { NO_USAGE_NOTICE_MS, USAGE_POLL_MS, USAGE_READ_MAX_BYTES } from './constants.ts';
import type { Link } from './link.ts';
import type { Log } from './log.ts';

export interface Reading { weekly: Window; fiveHour: Window | null }

const round6 = (n: number) => Math.round(n * 1e6) / 1e6; // below the status line's own precision; it also keeps 0.42 - 0.40 from missing 0.02 by a float
const MAX_EPOCH_S = 253_402_300_799; // 9999-12-31T23:59:59Z: the last time the contract's ISO check takes

// A window as the status line gives it: percent used and the reset in epoch seconds. A value above 100 counts as 100, a full window, as the
// contract drops a share over 1 and a skipped line would make no hold. A negative value, a string, a missing field or a time out of range is
// null: never taken as 0.
function windowOf(w: unknown): Window | null {
  if (typeof w !== 'object' || w === null) return null;
  const { used_percentage: percent, resets_at: reset } = w as Record<string, unknown>;
  if (typeof percent !== 'number' || !(percent >= 0) || typeof reset !== 'number' || !(reset >= 0 && reset <= MAX_EPOCH_S)) return null;
  return { used: round6(Math.min(percent / 100, 1)), resetsAt: new Date(reset * 1000).toISOString() };
}

// One line of the log: a reading, 'none' when it carries no weekly window (a session's first status line comes before any answer, and a
// login with no limits never has one), or 'bad' when it holds something it cannot read.
function readingOf(line: string): Reading | 'none' | 'bad' {
  let v: unknown;
  try { v = JSON.parse(line); } catch { return 'bad'; }
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return 'bad';
  const limits = (v as Record<string, unknown>)['rate_limits'];
  if (typeof limits !== 'object' || limits === null) return 'none';
  const { seven_day: week, five_hour: five } = limits as Record<string, unknown>;
  if (week === undefined || week === null) return 'none';
  const weekly = windowOf(week);
  const fiveHour = five === undefined || five === null ? null : windowOf(five);
  return weekly === null || (fiveHour === null && five !== undefined && five !== null) ? 'bad' : { weekly, fiveHour };
}

// The whole lines of the log from byte `from`, at most USAGE_READ_MAX_BYTES of it; `next` is where to go on. A line still being written
// waits for its newline, and one longer than a read is dropped whole, counted in `skipped` like every line it cannot read. A log shorter
// than `from` has been replaced and is read from its start; one that is not there has nothing, is `empty` like one of no bytes, and is
// read from its start when it comes back. It throws when the log is there and cannot be read, so the caller can say so.
export function readUsage(file: string, from: number): { readings: Reading[]; next: number; skipped: number; empty: boolean } {
  let fd: number;
  try { fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK); } // non-blocking: a pipe put there would block a plain open for ever
  catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return { readings: [], next: 0, skipped: 0, empty: true };
    throw e;
  }
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) throw Object.assign(new Error('the usage log is not a file'), { code: 'ENOTFILE' });
    const start = stat.size < from ? 0 : from;
    const buf = Buffer.alloc(Math.min(stat.size - start, USAGE_READ_MAX_BYTES));
    const got = fs.readSync(fd, buf, 0, buf.length, start);
    let end = buf.subarray(0, got).lastIndexOf(0x0a) + 1;
    let skipped = 0;
    if (end === 0 && got === USAGE_READ_MAX_BYTES) { end = got; skipped = 1; } // no end of line in a whole read
    const readings: Reading[] = [];
    if (skipped === 0) {
      for (const line of buf.subarray(0, end).toString('utf8').split('\n')) {
        if (line.trim() === '') continue;
        const r = readingOf(line);
        if (r === 'bad') skipped++; else if (r !== 'none') readings.push(r);
      }
    }
    return { readings, next: start + end, skipped, empty: stat.size === 0 };
  } finally { fs.closeSync(fd); }
}

// The window of a line against the highest reading `cur` of the latest window so far, and the rise it makes (null for a first reading, from
// which nothing can be counted). A line from a later window starts it, with no rise; a line from an earlier one, or one no higher, is from
// a session that has not seen the newest answer and changes nothing.
function higher(cur: Window | null, w: Window): [Window, number | null] {
  if (cur === null) return [w, null];
  const later = Date.parse(w.resetsAt) - Date.parse(cur.resetsAt);
  if (later > 0) return [w, 0];
  return later < 0 || w.used <= cur.used ? [cur, 0] : [w, round6(w.used - cur.used)];
}

// A window at 100 percent holds new sessions until its reset: this is the control plane's own test for it.
export const atLimit = (r: Reading, now: number): boolean => [r.weekly, r.fiveHour].some((w) => w !== null && w.used >= 1 && now < Date.parse(w.resetsAt));

const UNREADABLE = "The plan usage log can't be read, so new sessions wait.";
const MISSING = `Plan usage is not being read: no reading came in ${NO_USAGE_NOTICE_MS / 60_000} minutes of sessions. The plan-share budgets can't be enforced until one does. Sessions still start.`;

export interface UsageNow { newest: Reading | null; readable: boolean }
export interface Usage {
  start(stepId: number, maxPlanShare: number): void;
  end(stepId: number): number | null; // the step's plan share, null when no reading could say
  check(): UsageNow; // reads the log now; sends a newer reading; readable is false while the log cannot be read, so no session may start
  close(): void;
}
export interface UsageDeps {
  file: string; send: Link['send']; running(): number[]; stop(stepId: number, outcome: 'over_budget'): void; clock: Clock; log: Log;
}

interface Step { max: number; share: number; known: boolean; stopped: boolean }

export function createUsage(deps: UsageDeps): Usage {
  const { log } = deps;
  const steps = new Map<number, Step>();
  let since = new Set<number>(); // the sessions that ran since the last reading: those running at it, and any that started after
  let offset = 0; // where the log has been read to
  // The highest reading of each plan window's latest reset. Every session's status line appends to the log, each with the limits of its own
  // last answer, so the lines go up and down: only a rise above this counts, and this is what is sent and what the plan limit is judged by.
  let week: Window | null = null; let five: Window | null = null;
  let newest: Reading | null = null; let sent: Reading | null = null;
  let broken: 'read' | 'lines' | null = null; // why the log cannot be read, while it cannot
  // Session time since the last reading, as of the last check, and whether the notice that none comes is out.
  let quiet = 0; let quietAt = deps.clock.now(); let missing = false;

  // Says so once per outage, in the log and in one notice, so Alex sees why nothing starts. The next reading sent clears the notice.
  function breaks(why: 'read' | 'lines', fields: Record<string, string | number>) {
    if (broken === null) {
      log.warn('plan usage cannot be read, so no session starts', { why, ...fields });
      deps.send({ type: 'notice', kind: 'usage_unreadable', key: 'usage', text: UNREADABLE });
    }
    broken = why;
  }
  const same = (a: Reading | null, b: Reading | null) => JSON.stringify(a) === JSON.stringify(b);

  // A line's rise over the highest weekly reading (a reset, a fall or a stale line is none) goes in equal parts to the sessions that ran
  // since the last reading; a step then at its budget is stopped, once. The share is rounded where it is compared: 0.42 - 0.40 split in
  // two must reach 0.01.
  function take(r: Reading) {
    const [w, rise] = higher(week, r.weekly);
    week = w;
    if (r.fiveHour !== null) five = higher(five, r.fiveHour)[0];
    if (rise !== null) {
      for (const id of since) {
        const s = steps.get(id);
        if (s) { s.share += rise / since.size; s.known = true; }
      }
    }
    newest = { weekly: week, fiveHour: five }; since = new Set(deps.running());
    for (const [id, s] of steps) if (!s.stopped && round6(s.share) >= s.max) { s.stopped = true; deps.stop(id, 'over_budget'); }
  }

  function check(): UsageNow {
    let skipped = 0; let any = false; let empty = false;
    for (;;) {
      let r: ReturnType<typeof readUsage>;
      try { r = readUsage(deps.file, offset); } catch (e) { breaks('read', { code: (e as NodeJS.ErrnoException).code ?? 'unknown' }); return { newest, readable: false }; }
      empty = r.empty;
      if (r.next === offset) break;
      offset = r.next; skipped += r.skipped; any ||= r.readings.length > 0;
      r.readings.forEach(take);
    }
    // The log was read. It stays unreadable only while all that came of it is lines it cannot read: a reading, no fault now, or a log that
    // is gone or empty (no usage yet, as at the start) clears it. Nothing can start without it, so no reading would ever come to clear it.
    let recovered = false;
    if (any || broken === 'read' || (broken === 'lines' && empty)) {
      if (broken !== null) { log.info('plan usage can be read again'); recovered = true; }
      broken = null;
    } else if (skipped > 0) breaks('lines', { skipped });
    // A missing log is no usage yet, so sessions start. But sessions that run NO_USAGE_NOTICE_MS with no reading mean the status line is not
    // logging: one notice, as the budgets cannot hold. A reading ends it, and is sent even when equal to the last, since it clears the notice.
    const now = deps.clock.now();
    if (any) { recovered ||= missing; quiet = 0; missing = false; } else if (deps.running().length > 0) quiet += now - quietAt;
    quietAt = now;
    if (!missing && quiet >= NO_USAGE_NOTICE_MS) {
      missing = true;
      log.warn('no plan usage reading while sessions run', { minutes: Math.round(quiet / 60_000) });
      deps.send({ type: 'notice', kind: 'usage_missing', key: 'usage', text: MISSING });
    }
    // A reading that ends an outage is sent even when equal to the last: the control plane clears the notice on a reading.
    if (newest !== null && ((any && !same(newest, sent)) || recovered)) { sent = newest; deps.send({ type: 'usage', weekly: newest.weekly, fiveHour: newest.fiveHour }); }
    return { newest, readable: broken === null };
  }

  const stopPolling = deps.clock.every(USAGE_POLL_MS, check);
  return {
    start(stepId, maxPlanShare) { steps.set(stepId, { max: maxPlanShare, share: 0, known: false, stopped: false }); since.add(stepId); },
    end(stepId) {
      const s = steps.get(stepId);
      steps.delete(stepId);
      return s?.known ? round6(s.share) : null;
    },
    check,
    close: stopPolling,
  };
}
