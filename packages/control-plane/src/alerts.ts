// Alerts: the outside channel for what needs the owner (docs/design.md, "Notifications"). Each open card, and each open notice, has one
// issue in the private ledger repo, so GitHub's own notifications reach the owner's phone. The cause of an alert is a task (all its
// cards), a card with no task, or a notice's kind and key. A later card, or a notice that comes back, is a comment on the open issue, at
// most one in ALERT_COMMENT_MIN_MS. The issue closes once its cause has been gone for ALERT_CLOSE_GRACE_MS, so a cause that comes and goes
// keeps one issue. At most ALERT_OPENS_PER_HOUR new issues go out in a rolling hour; the rest wait, and a notice on the site says how many.
//
// Every write goes through effects, so the guard decides: paused or locked down, nothing is sent (an issue needs Otto's API token, and
// Lock down allows the deploy key only), and the next call catches up. It writes no log: its text may hold words from outside.
//
// An alert that cannot be sent is tried again later, with a wait that doubles. If one has not gone out for ALERT_STUCK_NOTICE_MS while the
// agent runs, a notice on the site says so: the site is the channel that is left, and it is never an alert itself. A write with no clear
// answer (a 5xx, a dropped connection) is not sent again while GitHub may have it: effects reads GitHub back, and holds it until
// SETTLE_SINCE_SLACK_MS has passed. So an issue that is not sure to have gone out can wait an hour; the notice after ten minutes is the signal.
// The row keeps the intended receipt's number from before the write, so a write that landed is found later and never repeated.
import { paths } from '@dulystaff/contract';
import type { Config } from './config.ts';
import { ALERT_BODY_MAX, ALERT_CLOSE_GRACE_MS, ALERT_COMMENT_MIN_MS, ALERT_NOTICE_OPENS_PER_HOUR, ALERT_OPENS_PER_HOUR, ALERT_OPENS_WINDOW_MS, ALERT_RETRY_MAX_MS,
  ALERT_RETRY_MS, ALERT_STUCK_NOTICE_MS, ALERT_TEXT_MAX, ALERT_TITLE_MAX } from './constants.ts';
import type { Db } from './db.ts';
import type { Decisions } from './decisions.ts';
import { neutralize } from './effects.ts';
import { redact } from './log.ts';
import type { Notices } from './notices.ts';
import type { Clock, Effect, EffectResult, Effects } from './ports.ts';
import { quote } from './prompt.ts';

export const ALERTS_FAILING = 'alerts_failing'; // notice kinds that are the site's own word about alerts; neither has an alert of its own
export const ALERTS_WAITING = 'alerts_waiting';
const OWN_NOTICES = new Set([ALERTS_FAILING, ALERTS_WAITING]);
const RESERVE = 200; // characters of ALERT_BODY_MAX kept for "and N more" and the receipt's marker
const OPEN_WHAT = 'Alert: open an issue in the ledger repo for '; // the receipt's words for an open, and then the alert's key: how a notice's opens are counted

export interface AlertsDeps {
  db: Db; effects: Effects; decisions: Decisions; notices: Notices; config: Pick<Config, 'origin' | 'agentName' | 'ledgerRepo'>;
  clock?: Clock; // for the rate limits and the waits; the real clock when none is given
  secrets: () => string[]; // required: what the log redacts too (gh.secrets()), on top of anything shaped like a token, a key or an address
}
export interface Alerts {
  // Opens, comments on and closes issues until they match the open cards and notices. Call it every POLL_MS, after each card or notice
  // changes and after a resume. One call runs at a time; one that comes during a run makes it go round once more.
  reconcile(): Promise<void>;
}

interface Row { key: string; issue: number | null; open: number; announced: number; commented_at: string | null; gone_at: string | null;
  failing_since: string | null; pending: number | null; pending_kind: 'open' | 'comment' | null; pending_announced: number }
interface Item { id: number; text: string; link: string } // a card, or a notice; text comes from outside
interface Want { notice: boolean; items: Item[]; title: string } // items: ascending by id

export function createAlerts(deps: AlertsDeps): Alerts {
  const { db, effects, decisions, notices, config } = deps;
  // Node runs this file without checking types, so a start that leaves `secrets` out is stopped here, not at the first issue.
  if (typeof deps.secrets !== 'function') throw new Error('createAlerts needs secrets: pass the same list the log redacts, so no secret goes into an issue');
  const clock = deps.clock ?? { now: Date.now };
  const repo = config.ledgerRepo.fullName;
  const agent = config.agentName;
  const iso = () => new Date(clock.now()).toISOString();
  const backoff = new Map<string, { fails: number; retryAt: number }>(); // in memory: a restart tries again at once, and that is one try

  // Text from outside goes into an issue with no token, key, address or known secret in it, and cut. A title is one line, with no control,
  // format or bidirectional character, and its cut leaves room for effects to put a zero-width space after every character.
  const clean = (s: string, max: number): string => {
    const cps = [...redact(s, deps.secrets())];
    return cps.length > max ? `${cps.slice(0, max - 3).join('')}...` : cps.join('');
  };
  const oneLine = (s: string, max: number): string => clean(s.replace(/\s+/g, ' ').replace(/[\p{Cc}\p{Cf}]/gu, '').replace(/\s+/g, ' ').trim(), max);

  const q = {
    all: db.prepare('SELECT * FROM alerts'),
    notices: db.prepare('SELECT id, kind, key, text FROM notices WHERE cleared_at IS NULL ORDER BY id'), // notices.open() has no key, and a notice is keyed by it
    stub: db.prepare('INSERT OR IGNORE INTO alerts (key, open) VALUES (?, 0)'),
    drop: db.prepare('DELETE FROM alerts WHERE key = ?'),
    settled: db.prepare('SELECT status, body FROM receipts WHERE settles = ? LIMIT 1'),
    pendOpen: db.prepare("UPDATE alerts SET pending = ?, pending_kind = 'open', pending_announced = ? WHERE key = ?"),
    pendComment: db.prepare("UPDATE alerts SET pending = ?, pending_kind = 'comment', pending_announced = ?, commented_at = ? WHERE key = ?"), // the attempt counts for the rate limit
    unpend: db.prepare('UPDATE alerts SET pending = NULL, pending_kind = NULL WHERE key = ?'),
    // A key that comes back after its issue closed gets a new issue: the row keeps the new one.
    opened: db.prepare('UPDATE alerts SET issue = ?, open = 1, announced = ?, commented_at = NULL, gone_at = NULL, failing_since = NULL, pending = NULL, pending_kind = NULL WHERE key = ?'),
    commented: db.prepare('UPDATE alerts SET announced = MAX(announced, ?), commented_at = COALESCE(?, commented_at), failing_since = NULL, pending = NULL, pending_kind = NULL WHERE key = ?'),
    closed: db.prepare('UPDATE alerts SET open = 0, gone_at = NULL, failing_since = NULL WHERE key = ?'),
    gone: db.prepare('UPDATE alerts SET gone_at = ? WHERE key = ?'),
    back: db.prepare('UPDATE alerts SET gone_at = NULL WHERE key = ?'),
    failing: db.prepare('UPDATE alerts SET failing_since = COALESCE(failing_since, ?) WHERE key = ?'),
    fine: db.prepare('UPDATE alerts SET failing_since = NULL WHERE key = ?'),
    fineAll: db.prepare('UPDATE alerts SET failing_since = NULL WHERE failing_since IS NOT NULL'),
    late: db.prepare('SELECT 1 FROM alerts WHERE failing_since IS NOT NULL AND failing_since <= ? LIMIT 1'),
    // Issues opened in the ledger repo since a time: done receipts of an open_issue effect there.
    recent: db.prepare(`SELECT count(*) AS n FROM receipts WHERE at > ? AND kind = 'effect' AND status = 'done'
      AND json_extract(body, '$.data.effect.kind') = 'open_issue' AND json_extract(body, '$.repo') = ?`),
    // The same for notices alone: an open's receipt says which alert it was for, in `what`.
    recentNotices: db.prepare(`SELECT count(*) AS n FROM receipts WHERE at > ? AND kind = 'effect' AND status = 'done'
      AND json_extract(body, '$.data.effect.kind') = 'open_issue' AND json_extract(body, '$.repo') = ? AND json_extract(body, '$.what') LIKE ?`),
    inFlight: db.prepare("SELECT count(*) AS n FROM alerts WHERE pending_kind = 'open'"),
    inFlightNotices: db.prepare("SELECT count(*) AS n FROM alerts WHERE pending_kind = 'open' AND key LIKE 'notice:%'"),
  };

  // The cards and notices that should have an issue now, by alert key.
  function wanted(): Map<string, Want> {
    const out = new Map<string, Want>();
    for (const c of decisions.openCards()) {
      const key = c.taskId === null ? `decision:${c.id}` : `task:${c.taskId}`;
      const w = out.get(key) ?? { notice: false, items: [], title: '' };
      w.items.push({ id: c.id, text: c.title, link: `${config.origin}${paths.decision(c.id)}` });
      out.set(key, w);
    }
    for (const w of out.values()) {
      const t = oneLine(w.items[0]!.text, ALERT_TITLE_MAX);
      w.title = oneLine(t === '' ? `${agent} needs you` : `${agent} needs you: ${t}`, ALERT_TITLE_MAX);
    }
    for (const r of q.notices.all() as unknown as { id: number; kind: string; key: string; text: string }[]) {
      if (OWN_NOTICES.has(r.kind)) continue;
      out.set(`notice:${r.kind}:${r.key}`, { notice: true, items: [{ id: r.id, text: r.text, link: `${config.origin}${paths.today}` }],
        title: oneLine(r.text, ALERT_TITLE_MAX) || `${agent} has a notice` });
    }
    return out;
  }

  // The items, newest first, each with its link and its words quoted, until the body would pass ALERT_BODY_MAX as effects will send it
  // (neutralized: a run of @ doubles). The rest are counted.
  function listing(items: Item[], head: string): string {
    const newest = [...items].sort((a, b) => b.id - a.id);
    const out = [head];
    let total = neutralize(head).length;
    for (const [i, it] of newest.entries()) {
      const chunk = `${it.link}\n\n${quote(clean(it.text, ALERT_TEXT_MAX))}`;
      const size = neutralize(chunk).length + 2;
      if (i > 0 && total + size > ALERT_BODY_MAX - RESERVE) { out.push(`and ${newest.length - i} more`); break; }
      out.push(chunk); total += size;
    }
    return out.join('\n\n');
  }

  // An open or a comment that was written down as intended settled while this was not looking (a 5xx that did land, a crash). Done: the
  // row takes what the receipt says. Failed or unknown: it is sent again (an unknown one may be a second issue, never a lost alert).
  // Nothing settling it yet: it waits.
  function adopt(r: Row): void {
    const s = q.settled.get(r.pending!) as { status: string; body: string } | undefined;
    if (!s) return;
    if (s.status !== 'done') { q.unpend.run(r.key); return; }
    backoff.delete(r.key); // it went out after all: the wait for the try that seemed to fail is over
    if (r.pending_kind === 'comment') { q.commented.run(r.pending_announced, null, r.key); return; } // even on an issue that has closed since
    const number = (JSON.parse(s.body) as { data?: { result?: { number?: number } } }).data?.result?.number;
    if (Number.isSafeInteger(number)) q.opened.run(number!, r.pending_announced, r.key);
    else q.unpend.run(r.key); // shortcut: a done open that names no issue is sent again, as a failed one; GitHub always names it
  }

  async function pass(): Promise<void> {
    const want = wanted();
    const at = iso();
    const read = () => q.all.all() as unknown as Row[];

    // What needs no GitHub call: a row for each wanted cause, what has settled since, when a cause went or came back, what is not owed.
    for (const key of want.keys()) q.stub.run(key);
    for (const r of read()) if (r.pending !== null) adopt(r);
    const owedClose = (r: Row) => r.open === 1 && r.gone_at !== null && clock.now() - Date.parse(r.gone_at) >= ALERT_CLOSE_GRACE_MS;
    for (const r of read()) {
      if (want.has(r.key)) { if (r.gone_at !== null) q.back.run(r.key); continue; }
      if (r.issue === null && r.pending === null) { q.drop.run(r.key); backoff.delete(r.key); continue; } // never sent, and no one needs it now
      if (r.open === 1 && r.gone_at === null) { q.gone.run(at, r.key); r.gone_at = at; }
      if (r.failing_since !== null && !owedClose(r)) q.fine.run(r.key); // its cause is gone: nothing is owed until a close is due
    }
    const rows = new Map(read().map((r) => [r.key, r]));
    const run = { halted: false, stopped: false };
    const ready = (key: string) => clock.now() >= (backoff.get(key)?.retryAt ?? 0);

    // One effect for one alert. Anything but done is a miss for that alert only, and never stops the others. Paused or locked down: nothing
    // can go, the pass ends, and it is not a miss. A rate limit hold ends the pass too, but it does count: the alert is late.
    async function send(key: string, effect: Effect, what: string, undo: string, onIntended?: (seq: number) => void): Promise<EffectResult | null> {
      let r: EffectResult | null = null;
      try { r = await effects.perform(effect, { taskId: null, what, undo }, onIntended); } catch { /* a miss below */ }
      if (r?.status === 'done') { backoff.delete(key); q.fine.run(key); return r; }
      if (r?.status === 'held' && (r.reason === 'paused' || r.reason === 'locked_down')) { run.halted = true; return r; }
      q.failing.run(iso(), key);
      if (r && r.status !== 'held') q.unpend.run(key); // refused, asks or failed: it settled, and is sent again later
      if (r?.status === 'held' && r.reason === 'rate_limited') { run.stopped = true; return r; }
      const b = backoff.get(key) ?? { fails: 0, retryAt: 0 };
      b.fails++; b.retryAt = clock.now() + Math.min(ALERT_RETRY_MS * 2 ** (b.fails - 1), ALERT_RETRY_MAX_MS);
      backoff.set(key, b); // a failure, and a write with no clear answer, wait the same
      return r;
    }
    const miss = (key: string) => { q.failing.run(iso(), key); backoff.set(key, { fails: 1, retryAt: clock.now() + ALERT_RETRY_MS }); };

    // New issues: the cap, less what went out in the last hour and what may have. Notices have a share of it, so a burst of them leaves
    // the rest for cards.
    const since = new Date(clock.now() - ALERT_OPENS_WINDOW_MS).toISOString();
    const count = (s: { get(...a: (string | number)[]): unknown }, ...a: string[]) => Number((s.get(...a) as { n: number }).n);
    let budget = ALERT_OPENS_PER_HOUR - count(q.recent, since, repo) - count(q.inFlight);
    let noticeBudget = ALERT_NOTICE_OPENS_PER_HOUR - count(q.recentNotices, since, repo, `${OPEN_WHAT}notice:%`) - count(q.inFlightNotices);
    let waiting = 0;

    for (const [key, w] of want) {
      if (run.halted || run.stopped) break;
      const r = rows.get(key)!;
      // Sent, and GitHub has not said yet: not sent again. A comment on an issue that has closed since does not hold up a new issue.
      if (r.pending !== null && !(r.open === 0 && r.pending_kind === 'comment')) { q.failing.run(at, key); continue; }
      const newest = Math.max(...w.items.map((i) => i.id));
      if (r.open !== 1) {
        if (!ready(key)) continue;
        if (budget <= 0 || (w.notice && noticeBudget <= 0)) { waiting++; continue; }
        const head = w.notice ? `${agent} raised a notice on the site. Open Today to see it.`
          : `${agent} needs you on the site. Open ${w.items.length === 1 ? 'the card' : 'a card'} to see what it asks.`;
        const res = await send(key, { kind: 'open_issue', repo, title: w.title, body: listing(w.items, head) },
          `${OPEN_WHAT}${key}`, 'Close the issue', (seq) => { q.pendOpen.run(seq, newest, key); });
        if (res?.status === 'done') {
          if (res.data.number === undefined) { q.unpend.run(key); miss(key); } else q.opened.run(res.data.number, newest, key); // GitHub always names it
        }
        if (res?.status === 'done' || res?.status === 'held') { budget--; if (w.notice) noticeBudget--; }
        continue;
      }
      const fresh = w.items.filter((i) => i.id > r.announced);
      const last = r.commented_at === null ? null : Date.parse(r.commented_at);
      if (fresh.length === 0 || (last !== null && clock.now() - last < ALERT_COMMENT_MIN_MS) || !ready(key)) continue;
      const tried = iso();
      const head = w.notice ? `${agent} raised this notice again, at ${tried}.`
        : `${agent} has ${fresh.length === 1 ? 'another card' : `${fresh.length} more cards`} waiting for you, at ${tried}.`;
      const res = await send(key, { kind: 'comment', repo, issue: r.issue!, body: listing(fresh, head) },
        `Alert: add a comment to the issue in the ledger repo for ${key}`, 'Not undone by a revert', (seq) => { q.pendComment.run(seq, newest, tried, key); });
      if (res?.status === 'done') q.commented.run(newest, tried, key);
    }
    for (const r of rows.values()) {
      if (run.halted || run.stopped) break;
      if (want.has(r.key) || !owedClose(r) || !ready(r.key)) continue;
      const res = await send(r.key, { kind: 'close_issue', repo, issue: r.issue! }, `Alert: close the issue in the ledger repo for ${r.key}`, 'Open the issue again');
      // An issue that answers 404 or 410 is gone, which is as good as closed. The status effects names decides; the words of the error
      // are the fallback for a failure that names none.
      const gone = res?.status === 'failed' && (res.httpStatus !== undefined ? res.httpStatus === 404 || res.httpStatus === 410 : /\banswered (404|410)\b/.test(res.error));
      if (res?.status === 'done' || gone) { q.closed.run(r.key); backoff.delete(r.key); }
    }

    if (run.halted) { q.fineAll.run(); backoff.clear(); return; } // paused or locked down: the time does not count, and what waits tries again at the resume
    if (q.late.get(new Date(clock.now() - ALERT_STUCK_NOTICE_MS).toISOString())) {
      notices.raise(ALERTS_FAILING, 'ledger', `${agent} could not send an alert to your ledger repo for ${Math.round(ALERT_STUCK_NOTICE_MS / 60_000)} minutes, so a card or a notice may be waiting with no GitHub notification. ${agent} keeps trying. Today shows what needs you.`);
    } else notices.clear(ALERTS_FAILING, 'ledger');
    if (run.stopped) return; // the count of what waits for the cap is not whole
    const text = waiting === 0 ? null : `${waiting} ${waiting === 1 ? 'alert is' : 'alerts are'} waiting to go out. ${agent} opens at most ${ALERT_OPENS_PER_HOUR} new issues an hour in your ledger repo. Today shows what needs you.`;
    const shown = notices.open().find((n) => n.kind === ALERTS_WAITING)?.text ?? null;
    if (shown !== text) { notices.clear(ALERTS_WAITING, 'ledger'); if (text !== null) notices.raise(ALERTS_WAITING, 'ledger', text); }
  }

  let flight: Promise<void> | null = null;
  let again = false;
  return {
    reconcile() {
      if (flight) { again = true; return flight; }
      flight = (async () => { do { again = false; await pass(); } while (again); })().finally(() => { flight = null; });
      return flight;
    },
  };
}
