// Alerts: the outside channel for what needs the owner (docs/design.md, "Notifications"). Each open card, and each open notice, has one
// issue in the private ledger repo, so GitHub's own notifications reach the owner's phone. A card of a task shares one issue with the
// task's other cards; a later card is a comment, at most one in ALERT_COMMENT_MIN_MS. The issue closes when its cause ends.
// Every write goes through effects, so the guard decides: paused or locked down, nothing is sent (an issue needs Otto's API token, and
// Lock down allows the deploy key only), and the next call catches up. It writes no log: its text may hold words from outside.
// An alert that cannot be sent is tried again later, with a wait that doubles. If one has not gone out for ALERT_STUCK_NOTICE_MS while
// the agent runs, a notice on the site says so: the site is the channel that is left, and it is never an alert itself.
import { paths, type DecisionCard } from '@dulystaff/contract';
import type { Config } from './config.ts';
import { ALERT_COMMENT_MIN_MS, ALERT_RETRY_MAX_MS, ALERT_RETRY_MS, ALERT_STUCK_NOTICE_MS, ALERT_TEXT_MAX, ALERT_TITLE_MAX } from './constants.ts';
import type { Db } from './db.ts';
import type { Decisions } from './decisions.ts';
import { redact } from './log.ts';
import type { Notices } from './notices.ts';
import type { Clock, Effect, EffectResult, Effects } from './ports.ts';
import { quote } from './prompt.ts';

export const ALERTS_FAILING = 'alerts_failing'; // the notice kind that says alerts do not get out; it has no alert of its own

export interface AlertsDeps {
  db: Db; effects: Effects; decisions: Decisions; notices: Notices; config: Pick<Config, 'origin' | 'agentName' | 'ledgerRepo'>;
  clock?: Clock; // for the rate limit and the waits; the real clock when none is given
}
export interface Alerts {
  // Opens, comments on and closes issues until they match the open cards and notices. Call it every POLL_MS and after each card or notice
  // changes. One call runs at a time; one that comes during a run makes it go round once more.
  reconcile(): Promise<void>;
}

interface Row { key: string; issue: number; open: number; announced: number; commented_at: string | null }
interface Want { cards: DecisionCard[]; title: string; body: string } // cards: ascending by id; none for a notice
interface Stuck { since: number; fails: number; retryAt: number } // since: when it first did not go out; held: not a failure, no wait

// Text from outside goes into an issue cut, with no token or address in it. The title is one line.
const clean = (s: string, max: number): string => {
  const cps = [...redact(s, [])];
  return cps.length > max ? `${cps.slice(0, max - 3).join('')}...` : cps.join('');
};
const oneLine = (s: string, max: number): string => clean(s.replace(/\s+/g, ' ').trim(), max);

export function createAlerts(deps: AlertsDeps): Alerts {
  const { db, effects, decisions, notices, config } = deps;
  const clock = deps.clock ?? { now: Date.now };
  const repo = config.ledgerRepo.fullName;
  const agent = config.agentName;
  const stuck = new Map<string, Stuck>(); // by alert key; in memory, so a restart tries again at once
  const all = db.prepare('SELECT * FROM alerts');
  // A key that comes back after its issue closed gets a new issue: the row keeps the new one.
  const opened = db.prepare(`INSERT INTO alerts (key, issue, open, announced, commented_at) VALUES (?, ?, 1, ?, NULL)
    ON CONFLICT(key) DO UPDATE SET issue = excluded.issue, open = 1, announced = excluded.announced, commented_at = NULL`);
  const commented = db.prepare('UPDATE alerts SET announced = ?, commented_at = ? WHERE key = ?');
  const closed = db.prepare('UPDATE alerts SET open = 0 WHERE key = ?');

  const link = (c: DecisionCard) => `${config.origin}${paths.decision(c.id)}`;
  const named = (cards: DecisionCard[]) => cards.map((c) => `${link(c)}\n\n${quote(clean(c.title, ALERT_TEXT_MAX))}`).join('\n\n');

  // What should have an issue now: one per task with an open card, one per open card with no task, one per open notice.
  function wanted(): Map<string, Want> {
    const out = new Map<string, Want>();
    for (const c of decisions.openCards()) {
      const key = c.taskId === null ? `decision:${c.id}` : `task:${c.taskId}`;
      const w = out.get(key) ?? { cards: [], title: '', body: '' };
      w.cards.push(c);
      out.set(key, w);
    }
    for (const w of out.values()) {
      const t = oneLine(w.cards[0]!.title, ALERT_TITLE_MAX);
      w.title = `${agent} needs you${t === '' ? '' : `: ${t}`}`;
      w.body = `${agent} needs you on the site. Open ${w.cards.length === 1 ? 'the card' : 'a card'} to see what it asks.\n\n${named(w.cards)}`;
    }
    for (const n of notices.open()) {
      if (n.kind === ALERTS_FAILING) continue;
      out.set(`notice:${n.id}`, { cards: [], title: oneLine(n.text, ALERT_TITLE_MAX) || `${agent} has a notice`,
        body: `${agent} raised a notice on the site. Open Today to see it.\n\n${config.origin}${paths.today}\n\n${quote(clean(n.text, ALERT_TEXT_MAX))}` });
    }
    return out;
  }

  async function pass(): Promise<void> {
    const rows = new Map((all.all() as unknown as Row[]).map((r) => [r.key, r]));
    const want = wanted();
    for (const key of stuck.keys()) if (!want.has(key) && rows.get(key)?.open !== 1) stuck.delete(key); // its cause ended: nothing is stuck
    const run = { halted: false };

    // An alert that did not go out. A failure waits, twice as long each time; a hold (an uncertain write that effects will not repeat)
    // is tried again at the next call, which costs nothing.
    const miss = (key: string, failed: boolean) => {
      const s = stuck.get(key) ?? { since: clock.now(), fails: 0, retryAt: 0 };
      if (failed) { s.fails++; s.retryAt = clock.now() + Math.min(ALERT_RETRY_MS * 2 ** (s.fails - 1), ALERT_RETRY_MAX_MS); }
      stuck.set(key, s);
    };
    // One effect for one alert: its result when it is done. Anything else is a miss, and never stops the other alerts. Paused, locked
    // down or rate limited is not a miss: nothing can go, and the next call after the guard opens catches up.
    async function step(key: string, effect: Effect, what: string, undo: string): Promise<Extract<EffectResult, { status: 'done' }> | null> {
      if (clock.now() < (stuck.get(key)?.retryAt ?? 0)) return null;
      let r: EffectResult | null = null;
      try { r = await effects.perform(effect, { taskId: null, what, undo }); } catch { /* counts as a failure below */ }
      if (r?.status === 'done') { stuck.delete(key); return r; }
      if (r?.status === 'held' && (r.reason === 'paused' || r.reason === 'locked_down' || r.reason === 'rate_limited')) { run.halted = true; return null; }
      miss(key, r?.status !== 'held');
      return null;
    }

    // Opens and comments first, then closes. Every effect has taskId null, which effects never answers from an old receipt: the same
    // words may need to go out twice, for a card that comes back after its issue closed.
    for (const [key, w] of want) {
      if (run.halted) break;
      const row = rows.get(key);
      if (row?.open !== 1) {
        const r = await step(key, { kind: 'open_issue', repo, title: w.title, body: w.body }, `Alert: open an issue in the ledger repo for ${key}`, 'Close the issue');
        if (!r) continue;
        if (r.data.number === undefined) miss(key, true); // done, but no issue number to keep: tried again, never silently lost
        else opened.run(key, r.data.number, Math.max(0, ...w.cards.map((c) => c.id)));
        continue;
      }
      const fresh = w.cards.filter((c) => c.id > row.announced);
      const last = row.commented_at === null ? null : Date.parse(row.commented_at);
      if (fresh.length === 0 || (last !== null && clock.now() - last < ALERT_COMMENT_MIN_MS)) continue;
      const at = new Date(clock.now()).toISOString();
      const body = `${agent} has ${fresh.length === 1 ? 'another card' : `${fresh.length} more cards`} waiting for you, at ${at}.\n\n${named(fresh)}`;
      const r = await step(key, { kind: 'comment', repo, issue: row.issue, body }, `Alert: add a comment to the issue in the ledger repo for ${key}`, 'Not undone by a revert');
      if (r) commented.run(Math.max(...fresh.map((c) => c.id)), at, key);
    }
    for (const row of rows.values()) {
      if (run.halted) break;
      if (row.open !== 1 || want.has(row.key)) continue;
      const r = await step(row.key, { kind: 'close_issue', repo, issue: row.issue }, `Alert: close the issue in the ledger repo for ${row.key}`, 'Open the issue again');
      if (r) closed.run(row.key);
    }

    if (run.halted) { stuck.clear(); return; } // paused or locked down: what was stuck starts again at the resume, and the notice stays as it is
    const late = [...stuck.values()].some((s) => clock.now() - s.since >= ALERT_STUCK_NOTICE_MS);
    if (late) notices.raise(ALERTS_FAILING, 'ledger', `${agent} could not send an alert to your ledger repo for ${Math.round(ALERT_STUCK_NOTICE_MS / 60_000)} minutes, so a card or a notice may be waiting with no GitHub notification. ${agent} keeps trying. Today shows what needs you.`);
    else notices.clear(ALERTS_FAILING, 'ledger');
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
