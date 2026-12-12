import { useId, useState } from 'react';
import { agentName } from '../format';
import { useApp } from '../store';
import { Icon } from './Icons';
import { failed, Sheet } from './Sheet';

// Locking is one tap after this confirm. Release is Face ID, so the copy says what each side of that costs.
export function LockSheet({ onClose }: { onClose(): void }) {
  const { api, today, reloadToday } = useApp();
  const name = agentName(today);
  const first = agentName(today, 'start'); // where the name starts a sentence
  const titleId = useId();
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string>();

  async function lock() {
    if (busy) return;
    setBusy(true);
    setProblem(undefined);
    try {
      await api.lockdown();
      void reloadToday(); // every session has ended, so the shell shows sign-in
      onClose();
    } catch (e) {
      void reloadToday();
      setProblem(failed(e, 'Lock down did not happen.'));
      setBusy(false);
    }
  }

  return (
    <Sheet
      labelledBy={titleId}
      onClose={onClose}
      footer={
        <>
          {problem && <p className="note" role="alert">{problem}</p>}
          <div className="acts">
            <button className="btn danger" aria-disabled={busy || undefined} onClick={lock}><Icon name="lock" />Lock down</button>
            <button className="btn quiet" onClick={onClose}>Cancel</button>
          </div>
        </>
      }
    >
      <h2 id={titleId}>Lock down now?</h2>
      <p>Every session stops. {first} stops polling GitHub and uses no token except the key for the ledger copy. Every browser signed in to this site is signed out, this one too.</p>
      <p>Locking is one tap. Release needs Face ID, and leaves {name} paused.</p>
    </Sheet>
  );
}
