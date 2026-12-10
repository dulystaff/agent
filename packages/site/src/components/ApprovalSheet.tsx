import type { DecisionCard, Signal } from '@dulystaff/contract';
import { useId, useState } from 'react';
import { httpsOnly, passkeyLabel } from '../format';
import { approveWithPasskey, type PasskeyOutcome } from '../passkey';
import { useApp } from '../store';
import { Icon } from './Icons';
import { failed, Sheet } from './Sheet';

const MARK: Record<Signal, string> = { pass: 'm-ok', fail: '', pending: 'm-run', skipped: 'm-todo' };
type Said = { text: string; alert?: boolean };

// What the owner sees before Face ID: what will happen, why it waits, each signal, the risk, the cost and the undo.
// The Face ID button comes last, so the evidence is read first. There is no Reject: "Not now" leaves the card as it is.
export function ApprovalSheet({ decision, onClose, onApproved }: { decision?: DecisionCard; onClose(): void; onApproved(): void }) {
  const { api, reloadToday } = useApp();
  const titleId = useId();
  const [pending, setPending] = useState(false); // a Face ID prompt is open: a second one would cancel the first
  const [said, setSaid] = useState<Said>();

  if (!decision) {
    return (
      <Sheet labelledBy={titleId} onClose={onClose} footer={<div className="acts"><button className="btn" onClick={onClose}>Close</button></div>}>
        <h2 id={titleId}>This card has closed.</h2>
      </Sheet>
    );
  }

  const { id } = decision;
  const label = passkeyLabel(navigator.userAgent, navigator.maxTouchPoints);
  const head = decision.head?.slice(0, 7);
  const passes = decision.evidence.filter((s) => s.result === 'pass').length;
  const links = decision.links.flatMap((l) => { const href = httpsOnly(l.url); return href ? [{ label: l.label, href }] : []; });
  const where = [decision.taskId !== null && `Task #${decision.taskId}`, head && `head ${head}`].filter(Boolean).join(', ');

  const outcomes: Record<Exclude<PasskeyOutcome, 'done'>, Said> = {
    cancelled: { text: `${label[0]!.toUpperCase()}${label.slice(1)} was cancelled. Nothing was approved.` },
    stale: { text: 'This card changed after a new push. Read the evidence again.', alert: true },
    unsupported: { text: 'This browser cannot use passkeys. Open the site in Safari or Chrome on your phone.', alert: true },
  };

  async function approve() {
    setPending(true);
    setSaid(undefined);
    try {
      const outcome = await approveWithPasskey(api, id);
      if (outcome === 'done') return onApproved(); // stays disabled: the card is closing
      if (outcome === 'stale') void reloadToday(); // the card the owner reads next is the new one
      setSaid(outcomes[outcome]);
    } catch (e) {
      void reloadToday(); // a 423 or a 401 changes what the whole site shows
      setSaid({ text: failed(e, 'Nothing was approved.'), alert: true });
    }
    setPending(false);
  }

  return (
    <Sheet
      labelledBy={titleId}
      onClose={onClose}
      footer={
        <>
          {said && <p className={said.alert ? 'note' : 'fine'} role={said.alert ? 'alert' : 'status'}>{said.text}</p>}
          <div className="acts">
            <span className="flag">Sign here</span>
            <button className="btn pri" disabled={pending} onClick={approve}><Icon name="face" />Approve with {label}</button>
            <button className="btn quiet" onClick={onClose}>Not now</button>
          </div>
          <p className="fine">No deadline. If you do nothing, nothing happens.</p>
        </>
      }
    >
      <header>
        {where && <p className="fine">{where}</p>}
        <h2 id={titleId}>{decision.title}</h2>
        <p className="acts">
          {decision.evidence.length > 0 && <span className={passes === decision.evidence.length ? 'st m-ok' : 'st bad'}>{passes} of {decision.evidence.length} checks pass</span>}
          {decision.undo && <span className="st line">{decision.undo}</span>}
          {decision.cost && <span className="st line">{decision.cost}</span>}
        </p>
      </header>
      {decision.why && (
        <section>
          <h3 className="lbl">Why it waits for you</h3>
          <p>{decision.why}</p>
        </section>
      )}
      {decision.evidence.length > 0 && (
        <section>
          <h3 className="lbl">Evidence pack{head && <> <span className="lbl-x">for head {head}</span></>}</h3>
          <ul className="checks">
            {decision.evidence.map((s) => (
              <li key={s.name}>
                <b>{s.name}</b>
                <span className={MARK[s.result]}>{s.result === 'fail' && <Icon name="fail" />}{s.result}</span>
                {s.detail && <small>{s.detail}</small>}
              </li>
            ))}
          </ul>
        </section>
      )}
      {decision.risk.length > 0 && (
        <section>
          <h3 className="lbl">Risk, read from the diff</h3>
          <ul className="mono">{decision.risk.map((r) => <li key={r}>{r}</li>)}</ul>
        </section>
      )}
      {head && <p className="fine">This approval is for head {head} only. A new push asks again.</p>}
      {decision.githubReviewNeeded && <p className="note">GitHub also wants your review of this PR. Approving here does not replace it.</p>}
      {links.length > 0 && (
        <p className="acts">{links.map((l) => <a key={l.href} href={l.href} target="_blank" rel="noopener noreferrer">{l.label}</a>)}</p>
      )}
    </Sheet>
  );
}
