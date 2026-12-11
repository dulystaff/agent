// The copy of the ledger off the machine: `ledger.jsonl` in the private ledger repo, one `ledger.lineOf(row)` per line. The copy is only
// ever added to: where it disagrees with the local ledger, nothing is written, a notice is raised, and neither side is changed. At the
// check, main also pauses for an entry that disagrees (seq above 0), as for a broken record.
//
// What shows that the copy was changed is the remote's history, not anything kept here. The database and the deploy key belong to one
// user, so one actor can change both: cut the copy back and cut the ledger to match, delete the copy, or rewrite lines and re-hash the
// local chain. Each of those is a commit that took lines out of `ledger.jsonl`, and the history keeps it. Our writer only ever adds a
// commit on top of the tip, so main is a straight line: a merge in it is a disagreement in itself (a merge -s ours hides a cut from a
// first-parent log, and is pushed as an ordinary fast-forward). A ref that git could take for main (a tag called main, say) is a
// disagreement too. A run reads the history on its first push, again after a push that did not land, and on every check, and a copy
// with a merge, such a commit or such a ref is not pushed over.
// Limit: a forced push that rewrites the history takes this evidence with it. Only blocking force pushes on the ledger repo's main
// stops that, and GitHub Free does not offer that for a private personal repo.
import { RECORD_BROKEN, type Ledger, type ReceiptRow } from './ledger.ts';
import type { LedgerRepo } from './ledger-repo.ts';
import type { Notices } from './notices.ts';
import type { Clock } from './ports.ts';

const FILE = 'ledger.jsonl';
type Bad = { seq: number; why: string };
export type CopyCheck = { ok: true } | { ok: false; seq: number; why: string };
export interface LedgerCopy {
  // Adds the entries the copy lacks. Returns without a change when the remote cannot be reached or refuses (the next call tries again).
  push(): Promise<void>;
  // The whole copy against the local ledger, the history of the copy, then the local chain. Entries not pushed yet are fine.
  // Rejects when the copy or its history cannot be read. seq is 0 when no single entry is meant (a commit took lines out of the copy).
  // `chain`: a check of the local chain made just before, which is used instead of a second one.
  check(chain?: { ok: true } | { ok: false; seq: number }): Promise<CopyCheck>;
  // When the first push failed that no good push has followed, in this run; null when the copy is not behind. A refusal by a guard
  // counts, a disagreement does not (it raises its own notice). The startup task raises a notice after LEDGER_BEHIND_NOTICE_MS.
  behindSince(): string | null;
}

export function createLedgerCopy(deps: { ledger: Ledger; repo: LedgerRepo; notices: Notices; clock?: Clock }): LedgerCopy {
  const { ledger, repo, notices } = deps;
  const clock = deps.clock ?? { now: Date.now };
  let behind: string | null = null;
  let historyRead = false; // this run has read the history of the copy, and no commit in it took lines out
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
    return null;
  };
  const cutBy = (h: { removed: string[]; merges: string[]; decoys: string[] }): Bad | null =>
    h.merges[0] !== undefined ? { seq: 0, why: `commit ${h.merges[0].slice(0, 7)} is a merge, and the ledger repo's main only ever has a straight line of commits` }
      : h.removed[0] !== undefined ? { seq: 0, why: `commit ${h.removed[0].slice(0, 7)} took lines out of the copy` }
        : h.decoys[0] !== undefined ? { seq: 0, why: `the ref ${h.decoys[0]} could stand in for the branch main` } : null;
  const raise = (b: Bad): Bad => {
    notices.raise('ledger_copy_differs', 'copy', b.seq > 0
      ? `The ledger copy in your ledger repo and the ledger on this machine disagree at entry ${b.seq}: ${b.why}. Neither was changed.`
      : `The ledger repo was changed after the copy was written: ${b.why}. Nothing was pushed over it.`);
    return b;
  };
  const failed = () => { behind ??= new Date(clock.now()).toISOString(); };
  // Reads the history of the copy. False when it cannot be read now, or shows a change (the notice is raised, and each push reads the
  // history again until it is clean, so the copy stays refused).
  const clean = async (): Promise<boolean> => {
    const found = await repo.history(FILE);
    if (found === null) { failed(); return false; }
    const cut = cutBy(found);
    if (cut) { raise(cut); return false; }
    return historyRead = true;
  };

  return {
    async push() {
      if (!historyRead && !(await clean())) return;
      const r: { bad: Bad | null } = { bad: null };
      const done = await repo.write((read): Record<string, string> => {
        const copy = read(FILE) ?? '';
        r.bad = disagree(copy, false);
        if (r.bad) return {};
        const rows = ledger.rowsAfter(copy.split('\n').length - 1); // the lines in the copy: it ends in a newline, or is empty
        const lines = rows.map(lineOf);
        const cut = lines.indexOf(null);
        if (cut >= 0) { r.bad = { seq: rows[cut]!.seq, why: 'the local entry cannot be read' }; return {}; }
        return rows.length === 0 ? {} : { [FILE]: copy + lines.map((l) => l + '\n').join('') };
      }, 'Ledger: new entries'); // the message names no entry and holds no text of one: a body goes in the file only
      if (r.bad) raise(r.bad);
      else if (done) behind = null;
      else { // a write that did not land may have met a ref that stands in for main: the history says, now and not at a later push
        failed();
        historyRead = false;
        await clean();
      }
    },
    async check(chain) {
      const bad = disagree((await repo.read(FILE)) ?? '', true);
      if (bad) return { ok: false, ...raise(bad) };
      const found = await repo.history(FILE);
      if (found === null) throw new Error('ledger copy: the history of the copy cannot be read now');
      const cut = cutBy(found);
      if (cut) return { ok: false, ...raise(cut) };
      historyRead = true;
      notices.clear('ledger_copy_differs', 'copy');
      const v = chain ?? ledger.verify();
      if (!v.ok) {
        notices.raise('ledger_broken', 'chain', RECORD_BROKEN(v.seq));
        return { ok: false, seq: v.seq, why: 'the chain does not verify' };
      }
      notices.clear('ledger_broken', 'chain');
      return { ok: true };
    },
    behindSince: () => behind,
  };
}
