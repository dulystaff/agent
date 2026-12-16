import type { Agent, DecidedBy, LedgerQuery, ReceiptStatus, ReceiptView, RefusalView } from '@dulystaff/contract';
import type { Bus } from './bus.ts';
import { canonical, sha256hex } from './canonical.ts';
import { LEDGER_PAGE_DEFAULT, LEDGER_PAGE_MAX } from './constants.ts';
import { afterCommit, tx, type Db } from './db.ts';
import type { Clock } from './ports.ts';

// `reported`: a receipt the owner's Mac sent. Never undoable, never the agent's.
export type EntryKind = 'effect' | 'decision' | 'owner' | 'step' | 'system' | 'reported';

// What a receipt says. `undo` is `Revert: PR #<n>` (the merged PR a revert undoes), `Not undone by a revert` or `Nothing to undo`.
// `data` is for the code that reads the ledger back; the site never sees it.
export interface ReceiptBody {
  what: string; whoDecided: string; decidedBy: DecidedBy; repo: string | null; agent: Agent | null; evidence: string[]; cost: string | null;
  undo: string; model: string | null; charter: string | null; base: string | null; head: string | null; data?: Record<string, unknown>;
  reported?: { device: string; session: string }; // kind `reported` only: the Mac that sent it, and your session's ID
  restarted?: true; // a restarted session's step ended, or its task has a pushed commit from one: append adds it to every later entry of the task
}

// A row of `receipts`, as stored: `body` is the JSON text.
export interface ReceiptRow {
  seq: number; at: string; task: number | null; kind: EntryKind; status: ReceiptStatus; settles: number | null; body: string; prev_hash: string; hash: string;
}

export interface Entry { task: number | null; kind: EntryKind; status: ReceiptStatus; settles: number | null; body: ReceiptBody }

export interface Ledger {
  append(e: Entry): number;
  get(seq: number): ReceiptRow | undefined;
  page(q: LedgerQuery): ReceiptRow[]; // newest first
  rowsAfter(seq: number): ReceiptRow[]; // oldest first
  unsettled(): ReceiptRow[]; // intended effects that no entry settles yet, oldest first
  verify(): { ok: true } | { ok: false; seq: number }; // the whole chain
  // The entries after `mark` (all of them when null), chained from its hash. ok: the new mark is the last entry checked.
  verifyAfter(mark: Mark | null): { ok: true; mark: Mark } | { ok: false; seq: number };
  lineOf(row: ReceiptRow): string;
  toView(row: ReceiptRow): ReceiptView;
}
export interface Mark { seq: number; hash: string } // an entry, and its hash, up to which the chain verified

// The ledger_broken notice, key 'chain'. Control and the ledger copy raise it with these words, so there is only ever one. When the copy
// off the machine is what disagrees, control raises it under the same key in the copy's words (control.ts).
export const RECORD_BROKEN = (seq: number): string => `The record on this machine no longer verifies, from entry ${seq}.`;

const ZEROS = '0'.repeat(64);

// The fields a hash covers, in the fixed JSON form. `body` is the parsed body, so the stored text can be any spelling of it.
const hashOf = (r: Pick<ReceiptRow, 'seq' | 'at' | 'task' | 'kind' | 'status' | 'settles' | 'prev_hash'>, body: unknown): string =>
  sha256hex(r.prev_hash + '\n' + canonical({ seq: r.seq, at: r.at, task: r.task, kind: r.kind, status: r.status, settles: r.settles, body }));

// The only writer of `receipts`. Never logs a body: a body may hold text from outside, and its copy goes to the ledger repo only.
export function createLedger(db: Db, bus: Bus, clock: Clock): Ledger {
  const last = db.prepare('SELECT seq, hash FROM receipts ORDER BY seq DESC LIMIT 1');
  const insert = db.prepare('INSERT INTO receipts (seq, at, task, kind, status, settles, body, prev_hash, hash) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)');
  const byseq = db.prepare('SELECT * FROM receipts WHERE seq = ?');
  const after = db.prepare('SELECT * FROM receipts WHERE seq > ? ORDER BY seq');
  const open = db.prepare(`SELECT * FROM receipts r WHERE r.kind = 'effect' AND r.status = 'intended'
    AND NOT EXISTS (SELECT 1 FROM receipts s WHERE s.settles = r.seq) ORDER BY r.seq`);
  const revertOf = db.prepare("SELECT seq FROM receipts WHERE status = 'reverted' AND settles = ? ORDER BY seq LIMIT 1");
  const merged = db.prepare('SELECT 1 FROM merges WHERE receipt = ?'); // a merge the gate wrote down, from its intended receipt
  // A revert's own merge: the gate writes is_revert from the same fact, known already when its receipt is written.
  const ofRevert = db.prepare("SELECT 1 FROM tasks WHERE id = ? AND type = 'revert'");
  const restartedTask = db.prepare('SELECT 1 FROM tasks WHERE id = ? AND restarted = 1');

  const ledger: Ledger = {
    append(e) {
      // A reported entry without its field would read as the agent's own act, and the field on any other kind would claim your Mac sent it.
      if ((e.kind === 'reported') !== (e.body.reported != null)) throw new Error('A reported entry carries its device and session, and no other entry does.');
      // A task with a commit from a restarted session marks every entry written after it, so the mark is in the hashed record.
      const marked = e.task !== null && e.body.restarted !== true && restartedTask.get(e.task) !== undefined;
      const body = canonical(marked ? { ...e.body, restarted: true } : e.body); // before the transaction: a body that cannot be hashed writes nothing
      const row = tx(db, () => {
        const prev = last.get() as { seq: number; hash: string } | undefined;
        const r = { seq: (prev?.seq ?? 0) + 1, at: new Date(clock.now()).toISOString(), task: e.task, kind: e.kind, status: e.status, settles: e.settles, prev_hash: prev?.hash ?? ZEROS };
        const hash = hashOf(r, JSON.parse(body));
        insert.run(r.seq, r.at, r.task, r.kind, r.status, r.settles, body, r.prev_hash, hash);
        return { ...r, body, hash } satisfies ReceiptRow;
      });
      afterCommit(db, () => bus.publish('receipt', ledger.toView(row))); // inside a caller's transaction: only once it commits
      return row.seq;
    },
    get: (seq) => byseq.get(seq) as ReceiptRow | undefined,
    page(q) {
      const where: string[] = []; const args: (string | number)[] = [];
      const filter = (sql: string, v: string | number | undefined) => { if (v !== undefined) { where.push(sql); args.push(v); } };
      filter('seq < ?', q.before);
      filter("json_extract(body, '$.repo') = ?", q.repo);
      if (q.agent === 'none') where.push("json_extract(body, '$.agent') IS NULL AND kind <> 'reported'"); // the agent's own acts: your Mac's are not
      else filter("json_extract(body, '$.agent') = ?", q.agent);
      filter("json_extract(body, '$.decidedBy') = ?", q.decidedBy);
      if (q.source !== undefined) where.push(q.source === 'reported' ? "kind = 'reported'" : "kind <> 'reported'"); // an unknown source fails closed
      const limit = Number.isFinite(q.limit) ? Math.min(Math.max(Math.trunc(q.limit!), 1), LEDGER_PAGE_MAX) : LEDGER_PAGE_DEFAULT;
      return db.prepare(`SELECT * FROM receipts ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY seq DESC LIMIT ?`).all(...args, limit) as unknown as ReceiptRow[];
    },
    rowsAfter: (seq) => after.all(seq) as unknown as ReceiptRow[],
    unsettled: () => open.all() as unknown as ReceiptRow[],
    verify() {
      const v = ledger.verifyAfter(null);
      return v.ok ? { ok: true } : v;
    },
    verifyAfter(mark) {
      let at: Mark = mark ?? { seq: 0, hash: ZEROS }; // a deleted entry shows as the next one's prev_hash not matching; the seq is inside the hash
      const good = (r: ReceiptRow, prev: string) => { try { return r.prev_hash === prev && r.hash === hashOf(r, JSON.parse(r.body)); } catch { return false; } }; // a body that is not JSON
      if (at.seq > 0) { // the marked entry itself: still there, still the hash the mark holds, still its own hash (a cut below it removes it)
        const m = byseq.get(at.seq) as ReceiptRow | undefined;
        if (!m || m.hash !== at.hash || !good(m, m.prev_hash)) return { ok: false, seq: at.seq };
      }
      for (const raw of after.iterate(at.seq)) {
        const r = raw as unknown as ReceiptRow;
        if (!good(r, at.hash)) return { ok: false, seq: r.seq };
        at = { seq: r.seq, hash: r.hash };
      }
      return { ok: true, mark: at };
    },
    lineOf: (r) => canonical({ seq: r.seq, at: r.at, task: r.task, kind: r.kind, status: r.status, settles: r.settles, body: JSON.parse(r.body), prev_hash: r.prev_hash, hash: r.hash }),
    toView(r) {
      const b = JSON.parse(r.body) as ReceiptBody;
      const revertedBy = (revertOf.get(r.seq)?.['seq'] as number | undefined) ?? null;
      const reverted = revertedBy !== null;
      // Done, or unknown and then confirmed by the merge gate's read back (it has a merges row): either way the merge happened.
      const happened = r.status === 'done' || (r.status === 'unknown' && r.settles !== null && merged.get(r.settles) !== undefined);
      return {
        seq: r.seq, at: r.at, taskId: r.task, repo: b.repo, agent: b.agent, status: r.status, settles: r.settles,
        what: b.what, whoDecided: b.whoDecided, decidedBy: b.decidedBy, evidence: b.evidence, cost: b.cost, undo: b.undo,
        model: b.model, charter: b.charter, base: b.base, head: b.head,
        // Only `effect` entries: a reported one (your Mac's) never. Never a revert's own merge: undoing it would bring the reverted change back as a clean revert, past asking and the watch.
        undoable: r.kind === 'effect' && happened && b.undo.startsWith('Revert:') && !reverted && (r.task === null || ofRevert.get(r.task) === undefined),
        reverted, revertedBy, reported: r.kind === 'reported' && b.reported ? { device: b.reported.device, session: b.reported.session } : null,
        restarted: b.restarted === true,
        refusal: r.kind === 'step' ? (b.data?.['refusal'] as RefusalView | undefined) ?? null : null, // the queue's refusal entries alone set it
      };
    },
  };
  return ledger;
}
