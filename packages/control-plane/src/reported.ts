// POST /api/reported: a batch from the owner's Mac (docs/design.md, "Your own sessions on the record"). Each action and summary becomes one
// reported receipt, once by its ID; a session snapshot updates own_sessions when it is newer. The control plane did not see any of it
// happen: it records what the Mac sent, held to the contract's rules, redacted again, and limited in rate. server.ts checks the service
// token and the body's size first. Nothing here looks at Pause or Lock down: a reported receipt writes nothing outside the machine.
import {
  OWN_SESSION_GONE_MS, OWN_SESSION_QUIET_MS, REPORTED_BATCH_MAX, REPORTED_COMMITS_MAX, REPORTED_COMMIT_PATTERN, REPORTED_DEVICE_MAX, REPORTED_DEVICE_PATTERN, REPORTED_FILES_MAX,
  REPORTED_FILE_PATH_MAX, REPORTED_FOLDER_MAX, REPORTED_FOLDER_PATTERN, REPORTED_ID_PATTERN, REPORTED_KINDS, REPORTED_REPO_PATTERN, REPORTED_SESSION_PATTERN, REPORTED_SUBAGENTS_MAX, REPORTED_TEXT_MAX, STATUS,
  isReportedCount, isReportedTime, redact,
  type ErrorCode, type OwnSessionView, type OwnSubagent, type ReportedAction, type ReportedAnswer, type ReportedItem, type ReportedKind, type ReportedSession, type ReportedSummary,
} from '@dulystaff/contract';
import type { Bus } from './bus.ts';
import {
  OWN_SESSIONS_MAX, REPORTED_BATCHES_PER_MINUTE, REPORTED_BATCH_WINDOW_MS, REPORTED_EARLIEST, REPORTED_FUTURE_SKEW_MS, REPORTED_HOUR_WINDOW_MS, REPORTED_RECEIPTS_PER_HOUR,
  REPORTED_SESSIONS_PER_HOUR,
} from './constants.ts';
import type { Control } from './control.ts';
import { afterCommit, tx, type Db } from './db.ts';
import type { StatementSync } from 'node:sqlite';
import type { Ledger, ReceiptBody } from './ledger.ts';
import type { Log } from './log.ts';
import type { Clock } from './ports.ts';

export type TakeResult = { status: 200; answer: ReportedAnswer } | { status: 400 | 409 | 429; error: ErrorCode; message: string; retryAfterS?: number };
// ownSessions: what Today lists, newest activity first. A session that has ended or been silent for OWN_SESSION_GONE_MS is left out by the
// read itself, as a prune sends no event; a working one silent for OWN_SESSION_QUIET_MS is quiet, as the site also shows it between loads.
export interface Reported { take(body: unknown): TakeResult; ownSessions(): OwnSessionView[] }

const TOO_MANY = 429; // not in the contract's STATUS: only the Mac gets it, never the site
const ENVELOPE = `A batch is { v: 1, device, items }: a device name of 1 to ${REPORTED_DEVICE_MAX} characters with no control characters, `
  + `and at most ${REPORTED_BATCH_MAX} items.`;
const BROKEN = "The record on the agent's machine does not verify. Your Mac keeps this batch.";
const LATER = (s: number) => `Too many reports in a short time. Your Mac keeps this batch and sends it again in ${s} seconds.`;

type Obj = Record<string, unknown>;
type Rule = (v: unknown) => boolean;
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);
const is = (re: RegExp): Rule => (v) => typeof v === 'string' && re.test(v); // a pattern's test() would take a list or a number as text
const upTo = (max: number): Rule => (v) => typeof v === 'string' && v.length > 0 && v.length <= max;
const orNull = (rule: Rule): Rule => (v) => v === null || rule(v);
const listOf = (max: number, rule: Rule): Rule => (v) => Array.isArray(v) && v.length <= max && v.every(rule);
const oneOf = (list: readonly string[]): Rule => (v) => typeof v === 'string' && list.includes(v);

// Every field of each type, by the contract's rules. `at` and `startedAt` are checked in fault(), as they need the clock.
const BASE: Record<string, Rule> = { id: is(REPORTED_ID_PATTERN), session: is(REPORTED_SESSION_PATTERN), folder: is(REPORTED_FOLDER_PATTERN),
  repo: orNull(is(REPORTED_REPO_PATTERN)) };
const RULES: Record<ReportedItem['type'], Record<string, Rule>> = {
  action: { ...BASE, kind: oneOf(REPORTED_KINDS), command: upTo(REPORTED_TEXT_MAX), target: orNull(upTo(REPORTED_FILE_PATH_MAX)), subagent: orNull(upTo(REPORTED_TEXT_MAX)) },
  summary: { ...BASE, ended: oneOf(['session_end', 'no_end_seen']), toolCalls: isReportedCount, reads: isReportedCount, edits: isReportedCount,
    files: listOf(REPORTED_FILES_MAX, upTo(REPORTED_FILE_PATH_MAX)), moreFiles: isReportedCount,
    commits: listOf(REPORTED_COMMITS_MAX, is(REPORTED_COMMIT_PATTERN)), moreCommits: isReportedCount },
  session: { ...BASE, state: oneOf(['working', 'idle', 'ended']),
    subagents: listOf(REPORTED_SUBAGENTS_MAX, (s) => isObj(s) && upTo(REPORTED_TEXT_MAX)(s['id']) && upTo(REPORTED_TEXT_MAX)(s['type'])) },
};
const typeOf = (i: unknown) => (isObj(i) && typeof i['type'] === 'string' && Object.hasOwn(RULES, i['type']) ? i['type'] as ReportedItem['type'] : null);

// The first field of an item that breaks its rule, or null when it keeps every one. `latest`: the latest time an item may carry.
// Times are in toISOString() form once isReportedTime passes, so they compare as text.
function fault(i: unknown, latest: number): string | null {
  const type = typeOf(i);
  if (type === null || !isObj(i)) return 'type';
  for (const [field, rule] of Object.entries(RULES[type])) if (!rule(i[field])) return field;
  if (!isReportedTime(i['at']) || i['at'] < REPORTED_EARLIEST || Date.parse(i['at']) > latest) return 'at';
  if (type !== 'action' && !(isReportedTime(i['startedAt']) && i['startedAt'] >= REPORTED_EARLIEST && i['startedAt'] <= i['at'])) return 'startedAt';
  // The session and the repo are kept as sent, as names. One that redact would change holds a secret, so the item is refused.
  if (redact(i['session'] as string) !== i['session']) return 'session';
  if (i['repo'] !== null && redact(i['repo'] as string) !== i['repo']) return 'repo';
  return null;
}

// Cut to `max` UTF-16 units, as the contract's limits count, and one fewer when the cut would split a character in two.
const cut = (s: string, max: number) => (s.length <= max ? s : s.slice(0, /[\uD800-\uDBFF]/.test(s[max - 1]!) ? max - 1 : max));
// A free text, through the one redact again (the hook removed what it knew; this machine removes it once more), then cut to its limit,
// as [redacted] can be longer than what it hides.
const text = (s: string, max: number) => cut(redact(s), max);
// The item as it is written: built from its known fields only, so a field it does not know is never read, however deep it goes.
// The free texts are redacted; the ID, session, repo, times and commits keep their checked form.
function clean(i: ReportedItem): ReportedItem {
  const base = { id: i.id, at: i.at, session: i.session, folder: text(i.folder, REPORTED_FOLDER_MAX), repo: i.repo };
  if (i.type === 'action') return { ...base, type: i.type, kind: i.kind, command: text(i.command, REPORTED_TEXT_MAX),
    target: i.target === null ? null : text(i.target, REPORTED_FILE_PATH_MAX), subagent: i.subagent === null ? null : text(i.subagent, REPORTED_TEXT_MAX) };
  if (i.type === 'summary') return { ...base, type: i.type, startedAt: i.startedAt, ended: i.ended, toolCalls: i.toolCalls, reads: i.reads, edits: i.edits,
    files: i.files.map((f) => text(f, REPORTED_FILE_PATH_MAX)), moreFiles: i.moreFiles, commits: [...i.commits], moreCommits: i.moreCommits };
  return { ...base, type: i.type, startedAt: i.startedAt, state: i.state,
    subagents: i.subagents.map((a) => ({ id: text(a.id, REPORTED_TEXT_MAX), type: text(a.type, REPORTED_TEXT_MAX) })) };
}

const UNDO: Record<Exclude<ReportedKind, 'pr_merge'>, string> = {
  push: 'Revert the pushed commits yourself, or delete the branch.', pr_open: 'Close the PR.', pr_comment: 'Delete the comment.', issue_comment: 'Delete the comment.',
  issue_open: 'Close the issue.', api_write: 'Not known. Check what the call changed.', deploy: 'Not undone by a revert', message: 'Not undone by a revert',
  file_outside: 'Restore the file yourself.',
};
const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;
const listed = (label: string, items: string[], more: number) =>
  items.length + more === 0 ? [] : [`${label}: ${items.join(', ')}${more > 0 ? `${items.length > 0 ? ' and ' : ''}${more} more` : ''}`];

const OWN_WORDS = /^(?:Wrote|Edited) /; // a file outside, in the hook's own words: "Wrote ~/notes/plan.md". Anything else reads as a command.
const MARK = /^… and /; // an api_write that is the hook's note of what it left out: "… and 2 more outward actions not recorded"
// The receipt an action or a summary becomes. The site adds the repo after `what`, so `what` names the folder only when there is no repo.
function receiptOf(i: ReportedAction | ReportedSummary, device: string): ReceiptBody {
  const who = `Your session ${i.session.slice(0, 8)} on ${device}`;
  const seen = `Reported by your Mac at ${i.at}. Dulystaff did not see it happen.`;
  const common = { decidedBy: 'owner' as const, repo: i.repo, agent: null, model: null, charter: null, base: null, head: null, reported: { device, session: i.session } };
  if (i.type === 'action') return { ...common,
    what: (i.kind === 'file_outside' && OWN_WORDS.test(i.command)) || (i.kind === 'api_write' && MARK.test(i.command)) ? i.command : `Ran ${i.command}`,
    whoDecided: i.subagent === null ? who : `${who}, subagent ${i.subagent}`, evidence: [seen], cost: null,
    undo: i.kind === 'pr_merge' ? `Revert: open a revert of ${i.target === null ? 'the merged PR' : `PR ${i.target}`}` : UNDO[i.kind],
    data: { reportedId: i.id, kind: i.kind } };
  const minutes = Math.round((Date.parse(i.at) - Date.parse(i.startedAt)) / 60_000);
  return { ...common,
    what: `Session ended${i.repo === null ? ` in ${i.folder}` : ''}${i.ended === 'no_end_seen' ? ', no end was reported' : ''}`,
    whoDecided: who, cost: `${minutes} min, ${plural(i.toolCalls, 'tool call')}`, undo: 'Nothing to undo',
    evidence: [seen, ...listed('Files changed', i.files, i.moreFiles), ...listed('Commits', i.commits, i.moreCommits), `${plural(i.reads, 'read')}, ${plural(i.edits, 'edit')}`],
    data: { reportedId: i.id, kind: 'summary' } };
}

// A sliding window held in memory: the times of what it counted, oldest first. A restart starts it empty.
function windowOf(max: number, ms: number, clock: Clock) {
  const times: number[] = [];
  return {
    // Whole seconds until n more fit; 0 when they fit now. n is never more than max (a batch holds at most REPORTED_BATCH_MAX items).
    wait(n: number): number {
      const now = clock.now();
      while (times.length > 0 && times[0]! <= now - ms) times.shift();
      const over = times.length + n - max;
      return over <= 0 ? 0 : Math.max(1, Math.ceil((times[over - 1]! + ms - now) / 1000));
    },
    add(n: number) { for (let k = 0; k < n; k++) times.push(clock.now()); },
  };
}

// How many distinct values of `field`, on items of these types, the statement does not find yet: what a batch could add.
// Only strings are asked: an item with anything else is dropped later, and a list cannot be bound as a value.
const unseen = (items: unknown[], types: ReportedItem['type'][], field: string, seen: StatementSync) => new Set(items.flatMap((i) => {
  const v = isObj(i) && types.includes(typeOf(i)!) ? i[field] : undefined;
  return typeof v === 'string' && seen.get(v) === undefined ? [v] : [];
})).size;

export function createReported(deps: { db: Db; ledger: Ledger; bus: Bus; clock: Clock; log: Log; control: Pick<Control, 'recordBroken'> }): Reported {
  const { db, ledger, bus, clock, log } = deps;
  const batches = windowOf(REPORTED_BATCHES_PER_MINUTE, REPORTED_BATCH_WINDOW_MS, clock);
  const receipts = windowOf(REPORTED_RECEIPTS_PER_HOUR, REPORTED_HOUR_WINDOW_MS, clock);
  const sessions = windowOf(REPORTED_SESSIONS_PER_HOUR, REPORTED_HOUR_WINDOW_MS, clock);
  const written = db.prepare('SELECT 1 FROM reported_ids WHERE id = ?');
  const remember = db.prepare('INSERT INTO reported_ids (id, seq) VALUES (?, ?)'); // only after `written` found none, in the same transaction
  const known = db.prepare('SELECT 1 FROM own_sessions WHERE id = ?');
  const kept = db.prepare('SELECT count(*) n FROM own_sessions');
  const prune = db.prepare('DELETE FROM own_sessions WHERE last_at < ?');
  // The prune's own cut: its `<` keeps the row at exactly 12 hours. The limit is the table's cap, so a read can never be larger than a write allows.
  const shown = db.prepare(`SELECT * FROM own_sessions WHERE state <> 'ended' AND last_at >= ? ORDER BY last_at DESC, id LIMIT ${OWN_SESSIONS_MAX}`);
  // Only a newer `at` changes a row, so a lost or repeated snapshot does no harm. The first device and the earliest start stay: a later
  // snapshot changes the state, the last activity, the repo, the folder and the subagents.
  const upsert = db.prepare(`INSERT INTO own_sessions (id, device, folder, repo, started_at, last_at, state, subagents) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET folder = excluded.folder, repo = excluded.repo, started_at = min(own_sessions.started_at, excluded.started_at),
    last_at = excluded.last_at, state = excluded.state, subagents = excluded.subagents WHERE excluded.last_at > own_sessions.last_at`);
  const dropped = (i: unknown, why: string) => log.warn('reported: an item was dropped', { type: typeOf(i) ?? 'unknown', why }); // never the item: it is the Mac's text

  return {
    ownSessions() {
      const now = clock.now();
      return shown.all(new Date(now - OWN_SESSION_GONE_MS).toISOString()).map((r) => ({ id: String(r['id']), device: String(r['device']), folder: String(r['folder']),
        repo: r['repo'] === null ? null : String(r['repo']), startedAt: String(r['started_at']), lastAt: String(r['last_at']),
        state: r['state'] === 'working' && now - Date.parse(String(r['last_at'])) >= OWN_SESSION_QUIET_MS ? 'quiet' : String(r['state']) as 'working' | 'idle',
        subagents: JSON.parse(String(r['subagents'])) as OwnSubagent[] }));
    },
    take(body) {
      if (!isObj(body) || body['v'] !== 1 || !is(REPORTED_DEVICE_PATTERN)(body['device']) || !Array.isArray(body['items']) || body['items'].length > REPORTED_BATCH_MAX)
        return { status: STATUS.badRequest, error: 'bad_request', message: ENVELOPE };
      if (deps.control.recordBroken()) return { status: STATUS.refused, error: 'refused', message: BROKEN };
      const items: unknown[] = body['items'];
      const now = clock.now();
      const nowIso = new Date(now).toISOString();
      const cutoff = new Date(now - OWN_SESSION_GONE_MS).toISOString(); // a session quiet since before this is gone: pruned, and never made again
      const recent = (i: unknown) => !(isObj(i) && typeof i['at'] === 'string' && i['at'] < cutoff);
      // Each hourly limit holds a batch by what it could add: items not written before, and recent sessions not kept yet. A batch sent
      // again, or a snapshot of a session already kept, adds nothing, so it is never held back.
      const wait = Math.max(batches.wait(1), receipts.wait(unseen(items, ['action', 'summary'], 'id', written)),
        sessions.wait(unseen(items.filter(recent), ['session'], 'session', known)));
      if (wait > 0) return { status: TOO_MANY, error: 'refused', message: LATER(wait), retryAfterS: wait };
      batches.add(1);

      const good: ReportedItem[] = [];
      for (const i of items) {
        const why = fault(i, now + REPORTED_FUTURE_SKEW_MS);
        if (why === null) good.push(i as ReportedItem); else dropped(i, why);
      }
      // One snapshot per session: the one with the latest time as sent, before a time ahead counts as now. On a tie, the first.
      const newest = new Map<string, ReportedSession>();
      for (const i of good) if (i.type === 'session' && !(newest.has(i.session) && i.at <= newest.get(i.session)!.at)) newest.set(i.session, i);
      const device = text(body['device'] as string, REPORTED_DEVICE_MAX);
      const asNow = (t: string) => (t > nowIso ? nowIso : t); // a time ahead counts as now, so a snapshot dated ahead cannot hold its row
      let refused = items.length - good.length, wrote = 0, added = 0;
      tx(db, () => {
        prune.run(cutoff);
        const changed = new Set<string>();
        for (const i of good.filter((g) => g.type !== 'session' || newest.get(g.session) === g).map(clean)) {
          if (i.type === 'session') {
            const isNew = known.get(i.session) === undefined;
            if (isNew && i.at < cutoff) continue; // older than the prune: no row, no place, no event. A kept row is changed only by a newer one
            if (isNew && Number(kept.get()!['n']) >= OWN_SESSIONS_MAX) { dropped(i, 'sessions'); refused++; continue; }
            if (upsert.run(i.session, device, i.folder, i.repo, asNow(i.startedAt), asNow(i.at), i.state, JSON.stringify(i.subagents)).changes === 0) continue;
            if (isNew) added++;
            if (!changed.has(i.session)) {
              changed.add(i.session);
              afterCommit(db, () => bus.publish('own_session', { id: i.session }));
            }
          } else if (written.get(i.id) === undefined) { // sent before: counted as accepted, and written once only
            remember.run(i.id, ledger.append({ task: null, kind: 'reported', status: 'done', settles: null, body: receiptOf(i, device) }));
            wrote++;
          }
        }
      });
      receipts.add(wrote); // what was written, not what was sent
      sessions.add(added);
      return { status: 200, answer: { accepted: items.length - refused, dropped: refused } };
    },
  };
}
