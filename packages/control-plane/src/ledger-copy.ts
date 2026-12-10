// The copy of the ledger off the machine: `ledger.jsonl` in the private ledger repo, one `ledger.lineOf(row)` per line. The file on the
// remote is the cursor, so nothing is kept locally to say what was pushed. The copy is only ever added to: where it disagrees with the
// local ledger, nothing is written, a notice is raised, and neither side is changed.
import type { Ledger, ReceiptRow } from './ledger.ts';
import type { LedgerRepo } from './ledger-repo.ts';
import type { Notices } from './notices.ts';

const FILE = 'ledger.jsonl';
type Bad = { seq: number; why: string };
export type CopyCheck = { ok: true } | { ok: false; seq: number; why: string };
export interface LedgerCopy {
  // Adds the entries the copy lacks. Returns without a change when the remote cannot be reached or refuses (the next call tries again).
  push(): Promise<void>;
  // The whole copy against the local ledger, then the local chain. Entries not pushed yet are fine. Rejects when the copy cannot be read.
  check(): Promise<CopyCheck>;
}

export function createLedgerCopy(deps: { ledger: Ledger; repo: LedgerRepo; notices: Notices }): LedgerCopy {
  const { ledger, repo, notices } = deps;
  // The most entries the copy has held in this run. A copy shorter than that was cut back, and is not filled in again.
  // shortcut: kept in memory, so a copy cut back while the control plane was down looks like one that is behind, and the next push fills it in; upgrade: save it in the state table.
  let held = 0;
  const lineOf = (row: ReceiptRow): string | null => { try { return ledger.lineOf(row); } catch { return null; } }; // a stored body that is not JSON

  // The first place the copy and the local ledger disagree, or null. `all`: every line; otherwise the last one only, which is enough to
  // know that new entries follow it on the same chain (each line holds the hash of the one before).
  const disagree = (copy: string, all: boolean): Bad | null => {
    const lines = copy.split('\n');
    if (lines.pop() !== '') return { seq: lines.length + 1, why: 'the copy ends in a cut-off line' };
    for (let seq = all ? 1 : Math.max(lines.length, 1); seq <= lines.length; seq++) {
      const row = ledger.get(seq);
      if (row === undefined) return { seq, why: 'the copy has an entry the ledger lacks' };
      if (lines[seq - 1] !== lineOf(row)) return { seq, why: 'differs from the copy' };
    }
    if (lines.length < held) return { seq: lines.length + 1, why: 'the copy is shorter than what was pushed' };
    held = lines.length;
    return null;
  };
  const raise = (b: Bad): Bad => {
    notices.raise('ledger_copy_differs', 'copy', `The ledger copy in your ledger repo and the ledger on this machine disagree at entry ${b.seq}: ${b.why}. Neither was changed.`);
    return b;
  };

  return {
    async push() {
      const r: { bad: Bad | null; last: number } = { bad: null, last: 0 };
      const done = await repo.write((read): Record<string, string> => {
        const copy = read(FILE) ?? '';
        r.bad = disagree(copy, false); r.last = 0;
        if (r.bad) return {};
        const rows = ledger.rowsAfter(copy.split('\n').length - 1); // the lines in the copy: it ends in a newline, or is empty
        const lines = rows.map(lineOf);
        const cut = lines.indexOf(null);
        if (cut >= 0) { r.bad = { seq: rows[cut]!.seq, why: 'the local entry cannot be read' }; return {}; }
        r.last = rows.at(-1)?.seq ?? 0;
        return rows.length === 0 ? {} : { [FILE]: copy + lines.map((l) => l + '\n').join('') };
      }, 'Ledger: new entries'); // the message names no entry and holds no text of one: a body goes in the file only
      if (r.bad) raise(r.bad);
      else if (done) held = Math.max(held, r.last);
    },
    async check() {
      const bad = disagree((await repo.read(FILE)) ?? '', true);
      if (bad) return { ok: false, ...raise(bad) };
      notices.clear('ledger_copy_differs', 'copy');
      const v = ledger.verify();
      if (!v.ok) {
        notices.raise('ledger_broken', 'chain', `The ledger on this machine no longer verifies, from entry ${v.seq}.`);
        return { ok: false, seq: v.seq, why: 'the chain does not verify' };
      }
      notices.clear('ledger_broken', 'chain');
      return { ok: true };
    },
  };
}
