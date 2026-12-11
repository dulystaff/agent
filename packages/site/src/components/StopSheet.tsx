import { useId, useState } from 'react';
import { useApp } from '../store';
import { Icon } from './Icons';
import { failed, Sheet } from './Sheet';

// Stopping is one tap and a confirm. The reason is optional, and the ledger keeps it.
export function StopSheet({ taskId, title, onClose }: { taskId: number; title: string; onClose(): void }) {
  const { api, reloadToday } = useApp();
  const titleId = useId();
  const reasonId = useId();
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string>();

  async function stop() {
    if (busy) return;
    setBusy(true);
    setProblem(undefined);
    try {
      const why = reason.trim();
      await api.stopTask(taskId, why ? { reason: why } : {});
      void reloadToday();
      onClose();
    } catch (e) {
      void reloadToday(); // a 423 or a 401 changes what the whole site shows
      setProblem(failed(e, 'The task was not stopped.'));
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
            <button className="btn danger" aria-disabled={busy || undefined} onClick={stop}><Icon name="stop" />Stop the task</button>
            <button className="btn quiet" onClick={onClose}>Cancel</button>
          </div>
        </>
      }
    >
      <h2 id={titleId}>Stop {title}?</h2>
      <section>
        <label className="lbl" htmlFor={reasonId}>Why? Optional. The ledger keeps it.</label>
        <textarea id={reasonId} rows={3} value={reason} onChange={(e) => setReason(e.target.value)} />
      </section>
    </Sheet>
  );
}
