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

// One line on the tape. What the server sends is text: a receipt never becomes markup.
export function ReceiptRow({ receipt: r, readOnly }: { receipt: ReceiptView; readOnly?: boolean }) {
  const { today } = useApp();
  const whatId = useId();
  // The receipt that reversed this one is the later one that settles it. A reversal always lands the same day or later.
  const by = today?.doneToday.find((x) => x.status === 'reverted' && x.settles === r.seq)?.seq;
  const label = `Reversed by No. ${by}`;
  const stamp = by === undefined ? <span className="stamp">Reversed</span>
    : readOnly ? <span className="stamp">{label}</span>
    : <Link to={href.ledger(by)} className="stamp">{label}</Link>;

  return (
    <div className={['t-row', r.decidedBy === 'owner' && 'you', r.reverted && 'rev'].filter(Boolean).join(' ')}>
      <div>
        <span className="t-no">{`No. ${r.seq} ${clock(r.at)}`}</span>
        <b id={whatId}>{r.repo ? `${r.what} ${r.repo}` : r.what}</b>
        {r.reverted
          ? stamp
          : <><span>{r.whoDecided}</span><span>{r.undoable && r.cost ? r.cost : r.undo}</span></>}
      </div>
      {r.undoable && !r.reverted && !readOnly && <UndoButton receipt={r} describedBy={whatId} />}
    </div>
  );
}
