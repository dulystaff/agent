import type { ReceiptView } from '@dulystaff/contract';
import { useId, useState } from 'react';
import { clock } from '../format';
import { href } from '../routes';
import { useApp } from '../store';
import { Link } from './Link';
import { failed } from './Sheet';

// Undo on a receipt: one tap opens a revert. The button then gives way to a line, so a second tap cannot open a second revert.
// Its own piece so the Ledger can use it too.
export function UndoButton({ receipt, describedBy }: { receipt: ReceiptView; describedBy?: string }) {
  const { api, reloadToday } = useApp();
  const [state, setState] = useState<'idle' | 'busy' | 'done'>('idle');
  const [problem, setProblem] = useState<string>();

  async function undo() {
    setState('busy');
    setProblem(undefined);
    try {
      await api.undo(receipt.seq);
    } catch (e) {
      void reloadToday(); // a 423 or a 401 changes what the whole site shows
      setProblem(failed(e, 'Undo did not go through.'));
      setState('idle');
      return;
    }
    setState('done');
    void reloadToday();
  }

  return (
    <>
      {state === 'done'
        ? <p className="fine">Revert opened.</p>
        : <button type="button" className="btn sm" disabled={state === 'busy'} aria-describedby={describedBy} onClick={() => void undo()}>Undo</button>}
      {problem && <p className="fine" role="alert">{problem}</p>}
    </>
  );
}

// What an entry that is not done says, so a failed or unknown action never looks done. Red is a failure; dashed is still under way.
const STATUS: Partial<Record<ReceiptView['status'], [string, string]>> = {
  failed: ['Failed', 'st bad'], unknown: ['Outcome not known', 'st line'], intended: ['Not settled yet', 'st live'],
};
export function StatusMark({ status }: { status: ReceiptView['status'] }) {
  const s = STATUS[status];
  return s ? <span className={s[1]}>{s[0]}</span> : null;
}

// One line on the tape. What the server sends is text: a receipt never becomes markup.
// A receipt your Mac reported is never undone from here: its undo line is yours to act on.
export const canUndo = (r: ReceiptView) => r.undoable && !r.reverted && !r.reported;

export function ReceiptRow({ receipt: r, readOnly }: { receipt: ReceiptView; readOnly?: boolean }) {
  const whatId = useId();
  const by = r.revertedBy;
  const label = `Reversed by No. ${by}`;
  const stamp = by === null ? <span className="stamp">Reversed</span>
    : readOnly ? <span className="stamp">{label}</span>
    : <Link to={href.ledger(by)} className="stamp">{label}</Link>;

  return (
    <div className={['t-row', r.decidedBy === 'owner' && 'you', r.reverted && 'rev'].filter(Boolean).join(' ')}>
      <div>
        <span className="t-no">{`No. ${r.seq} ${clock(r.at)}`}</span>
        <b id={whatId}>{r.repo ? `${r.what} · ${r.repo}` : r.what}</b>
        <StatusMark status={r.status} />
        {r.restarted && <span className="st">restarted</span>}
        {r.reported && <span className="mark">Reported by your Mac</span>}
        {/* The cost where there is an Undo; a reported summary's minutes and tool calls (the only reported entry with a cost, and never
            undoable); otherwise the undo line. */}
        {r.reverted
          ? stamp
          : <><span>{r.whoDecided}</span><span>{(canUndo(r) || (r.reported && !r.undoable)) && r.cost ? r.cost : r.undo}</span></>}
      </div>
      {canUndo(r) && !readOnly && <UndoButton receipt={r} describedBy={whatId} />}
    </div>
  );
}
