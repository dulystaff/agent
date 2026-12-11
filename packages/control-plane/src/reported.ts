// POST /api/reported: a batch from the owner's Mac (docs/design.md, "Your own sessions on the record"). Each action and summary becomes one
// reported receipt, once by its ID; a session snapshot updates own_sessions when it is newer. The control plane did not see any of it
// happen: it records what the Mac sent, held to the contract's rules, redacted again, and limited in rate. server.ts checks the service
// token and the body's size first. Nothing here looks at Pause or Lock down: a reported receipt writes nothing outside the machine.
import {
  REPORTED_BATCH_MAX, REPORTED_COMMITS_MAX, REPORTED_COMMIT_PATTERN, REPORTED_DEVICE_MAX, REPORTED_DEVICE_PATTERN, REPORTED_FILES_MAX, REPORTED_FILE_PATH_MAX, REPORTED_FOLDER_PATTERN,
  REPORTED_ID_PATTERN, REPORTED_KINDS, REPORTED_REPO_PATTERN, REPORTED_SESSION_PATTERN, REPORTED_SUBAGENTS_MAX, REPORTED_TEXT_MAX, STATUS,
  isReportedCount, isReportedTime, redact,
  type ErrorCode, type ReportedAction, type ReportedAnswer, type ReportedItem, type ReportedKind, type ReportedSummary,
} from '@dulystaff/contract';
import type { Bus } from './bus.ts';
import { REPORTED_BATCHES_PER_MINUTE, REPORTED_BATCH_WINDOW_MS, REPORTED_FUTURE_SKEW_MS, REPORTED_RECEIPTS_PER_HOUR, REPORTED_RECEIPT_WINDOW_MS } from './constants.ts';
import type { Control } from './control.ts';
import { afterCommit, tx, type Db } from './db.ts';
import type { Ledger, ReceiptBody } from './ledger.ts';
import type { Log } from './log.ts';
import type { Clock } from './ports.ts';

export type TakeResult = { status: 200; answer: ReportedAnswer } | { status: 400 | 409 | 429; error: ErrorCode; message: string; retryAfterS?: number };
export interface Reported { take(body: unknown): TakeResult }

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
function fault(i: unknown, latest: number): string | null {
  const type = typeOf(i);
  if (type === null || !isObj(i)) return 'type';
  for (const [field, rule] of Object.entries(RULES[type])) if (!rule(i[field])) return field;
  if (!isReportedTime(i['at']) || Date.parse(i['at']) > latest) return 'at';
  // A start after the end is refused; both are in toISOString() form, so they compare as text.
  if (type !== 'action' && !(isReportedTime(i['startedAt']) && i['startedAt'] <= i['at'])) return 'startedAt';
  return null;
}

const UNDO: Record<Exclude<ReportedKind, 'pr_merge'>, string> = {
  push: 'Revert the pushed commits yourself, or delete the branch.', pr_open: 'Close the PR.', pr_comment: 'Delete the comment.', issue_comment: 'Delete the comment.',
  issue_open: 'Close the issue.', api_write: 'Not known. Check what the call changed.', deploy: 'Not undone by a revert', message: 'Not undone by a revert',
  file_outside: 'Restore the file yourself.',
};
const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;
const listed = (label: string, items: string[], more: number) =>
  items.length + more === 0 ? [] : [`${label}: ${items.join(', ')}${more > 0 ? `${items.length > 0 ? ' and ' : ''}${more} more` : ''}`];

// The receipt an action or a summary becomes. The site adds the repo after `what`, so `what` names the folder only when there is no repo.
function receiptOf(i: ReportedAction | ReportedSummary, device: string): ReceiptBody {
  const who = `Your session ${i.session.slice(0, 8)} on ${device}`;
  const seen = `Reported by your Mac at ${i.at}. Dulystaff did not see it happen.`;
  const common = { decidedBy: 'owner' as const, repo: i.repo, agent: null, model: null, charter: null, base: null, head: null, reported: { device, session: i.session } };
  if (i.type === 'action') return { ...common,
    what: i.kind === 'file_outside' ? i.command : `Ran ${i.command}`, // a file outside is already said in words: "Wrote ~/notes/plan.md"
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

export function createReported(deps: { db: Db; ledger: Ledger; bus: Bus; clock: Clock; log: Log; control: Pick<Control, 'recordBroken'> }): Reported {
  const { db, ledger, bus, clock, log } = deps;
  const batches = windowOf(REPORTED_BATCHES_PER_MINUTE, REPORTED_BATCH_WINDOW_MS, clock);
  const receipts = windowOf(REPORTED_RECEIPTS_PER_HOUR, REPORTED_RECEIPT_WINDOW_MS, clock);
  const written = db.prepare('SELECT 1 FROM reported_ids WHERE id = ?');
  const remember = db.prepare('INSERT INTO reported_ids (id, seq) VALUES (?, ?)'); // only after `written` found none, in the same transaction
  // Only a newer `at` replaces a row: a lost or repeated snapshot does no harm. Both are in toISOString() form, so they compare as text.
  const upsert = db.prepare(`INSERT INTO own_sessions (id, device, folder, repo, started_at, last_at, state, subagents) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET device = excluded.device, folder = excluded.folder, repo = excluded.repo, started_at = excluded.started_at,
    last_at = excluded.last_at, state = excluded.state, subagents = excluded.subagents WHERE excluded.last_at > own_sessions.last_at`);
  // Every text in an item, through the one redact again: the hook removed what it knew, and this machine removes it once more.
  const scrub = <T>(v: T): T => JSON.parse(JSON.stringify(v, (_k, x: unknown) => (typeof x === 'string' ? redact(x) : x))) as T;

  return {
    take(body) {
      if (!isObj(body) || body['v'] !== 1 || !is(REPORTED_DEVICE_PATTERN)(body['device']) || !Array.isArray(body['items']) || body['items'].length > REPORTED_BATCH_MAX)
        return { status: STATUS.badRequest, error: 'bad_request', message: ENVELOPE };
      if (deps.control.recordBroken()) return { status: STATUS.refused, error: 'refused', message: BROKEN };
      const items: unknown[] = body['items'];
      // At most the receipts this batch could write; a batch with only snapshots writes none, so it is never held back for them.
      const wait = Math.max(batches.wait(1), receipts.wait(items.filter((i) => typeOf(i) === 'action' || typeOf(i) === 'summary').length));
      if (wait > 0) return { status: TOO_MANY, error: 'refused', message: LATER(wait), retryAfterS: wait };
      batches.add(1);

      const latest = clock.now() + REPORTED_FUTURE_SKEW_MS;
      const good: ReportedItem[] = [];
      for (const i of items) {
        const why = fault(i, latest);
        if (why === null) good.push(i as ReportedItem);
        else log.warn('reported: an item was dropped', { type: typeOf(i) ?? 'unknown', why }); // never the item: it is the Mac's text
      }
      const device = redact(body['device'] as string);
      let wrote = 0;
      tx(db, () => {
        const changed = new Set<string>();
        for (const raw of good) {
          const i = scrub(raw);
          if (i.type === 'session') {
            const subagents = JSON.stringify(i.subagents.map(({ id, type }) => ({ id, type }))); // the two fields, nothing else the Mac added
            if (upsert.run(i.session, device, i.folder, i.repo, i.startedAt, i.at, i.state, subagents).changes > 0 && !changed.has(i.session)) {
              changed.add(i.session);
              afterCommit(db, () => bus.publish('own_session', { id: i.session }));
            }
          } else if (written.get(i.id) === undefined) { // sent before: counted as accepted, and written once only
            remember.run(i.id, ledger.append({ task: null, kind: 'reported', status: 'done', settles: null, body: receiptOf(i, device) }));
            wrote++;
          }
        }
      });
      receipts.add(wrote); // what was written, not what was sent: a batch sent again costs nothing
      return { status: 200, answer: { accepted: good.length, dropped: items.length - good.length } };
    },
  };
}
