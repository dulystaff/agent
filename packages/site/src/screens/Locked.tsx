// Locked: what the site shows while locked down. Today as it was, read-only, under the one thing that does anything.
// Release is Face ID: it opens the release card, and the owner approves that card in the same sheet as any other.
// No top bar and no links, so Release is the only button, the only flag and the only way off this screen.
import { useId, useState } from 'react';
import { ApprovalSheet } from '../components/ApprovalSheet';
import { Icon, Mark } from '../components/Icons';
import { failed } from '../components/Sheet';
import { Slip } from '../components/Slip';
import { passkeyLabel } from '../format';
import { useApp } from '../store';
import { Today } from './Today';

export function Locked() {
  const { api, today, reloadToday } = useApp();
  const name = today?.state.agentName ?? 'Otto';
  const label = passkeyLabel(navigator.userAgent, navigator.maxTouchPoints);
  const titleId = useId();
  const [busy, setBusy] = useState(false); // the release card is being opened
  const [opened, setOpened] = useState<number>(); // the release card, while its sheet is open
  const [problem, setProblem] = useState<string>();

  async function release() {
    if (busy) return;
    setBusy(true);
    setProblem(undefined);
    try {
      const { decisionId } = await api.release();
      await reloadToday(); // the card comes from Today, so Today must hold it before the sheet opens
      setOpened(decisionId);
    } catch (e) {
      void reloadToday(); // a 401 changes what the whole site shows
      setProblem(failed(e, 'Release did not happen.'));
    }
    setBusy(false);
  }

  return (
    <>
      <section className="page lock pk" aria-labelledby={titleId}>
        <div className="mark"><Mark /></div>
        <h1 id={titleId}>Locked down.</h1>
        <Slip tone="heavy" stub={<b>Locked down</b>}>
          <h2>{`${name} runs nothing.`}</h2>
          <p>{`Every session stopped. ${name} does not poll GitHub and uses no token except the key for the ledger copy.`}</p>
          <div className="acts">
            <span className="flag">Sign here</span>
            {/* aria-disabled, not disabled: a disabled button drops keyboard focus, so the sheet could not give it back */}
            <button type="button" className="btn pri" aria-disabled={busy || undefined} onClick={() => void release()}><Icon name="face" />Release with {label}</button>
          </div>
          {problem && <p className="note" role="alert">{problem}</p>}
          <p className="fine">{`No deadline. After release ${name} stays paused until you tap Resume.`}</p>
        </Slip>
      </section>
      <Today readOnly />
      {opened !== undefined && (
        <ApprovalSheet decision={today?.waiting.find((d) => d.id === opened)} onClose={() => setOpened(undefined)} onApproved={() => setOpened(undefined)} />
      )}
    </>
  );
}
