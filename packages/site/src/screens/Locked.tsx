// Locked: what the site shows while locked down. Today as it was, read-only, under the one thing that does anything.
// Release is Face ID: it opens the release card, and the owner approves that card in the same sheet as any other.
// No top bar and no links, so Release is the only button, the only flag and the only way off this screen.
import { useId, useState } from 'react';
import { ApprovalSheet } from '../components/ApprovalSheet';
import { Icon, Mark } from '../components/Icons';
import { failed } from '../components/Sheet';
import { Slip } from '../components/Slip';
import { agentName, passkeyLabel } from '../format';
import { useApp } from '../store';
import { Today } from './Today';

export function Locked() {
  const { api, today, reloadToday } = useApp();
  const name = agentName(today);
  const first = agentName(today, 'start'); // where the name starts a sentence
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
      // The card comes from Today, so Today must hold it before the sheet opens; a sheet would say "This card has closed" about a card that waits.
      if (await reloadToday()) setProblem('The release card is open, but Today could not be loaded, so it cannot be shown yet. Tap Release again in a moment.');
      else setOpened(decisionId);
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
          <h2>{`${first} runs nothing.`}</h2>
          <p>{`Every session stopped. ${first} does not poll GitHub and uses no token except the key for the ledger copy.`}</p>
          <div className="acts">
            <span className="flag">Sign here</span>
            {/* aria-disabled, not disabled: a disabled button drops keyboard focus, so the sheet could not give it back */}
            <button type="button" className="btn pri" aria-disabled={busy || undefined} onClick={() => void release()}><Icon name="face" />Release with {label}</button>
          </div>
          {problem && <p className="note" role="alert">{problem}</p>}
          <p className="fine">{today?.state.pauseReason === 'ledger_broken'
            ? today.state.ledgerBroken === 'copy'
              ? `No deadline. After release ${name} stays paused: the copy off the machine disagrees with the record, so Resume works only once the copy is checked and the control plane restarted.`
              : `No deadline. After release ${name} stays paused: the record on this machine does not verify, so Resume works only once it is repaired and the control plane restarted.`
            : `No deadline. After release ${name} stays paused until you tap Resume.`}</p>
        </Slip>
      </section>
      <Today readOnly />
      {opened !== undefined && (
        <ApprovalSheet decision={today?.waiting.find((d) => d.id === opened)} onClose={() => setOpened(undefined)} onApproved={() => setOpened(undefined)} />
      )}
    </>
  );
}
