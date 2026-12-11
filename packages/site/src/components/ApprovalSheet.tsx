import type { DecisionCard } from '@dulystaff/contract';
import { useEffect, useId, useRef, useState, useSyncExternalStore } from 'react';
import { ApiError } from '../api';
import { ADD_WAITS, httpsOnly, keyCodeLine, OTHER_PAGE, passkeyLabel } from '../format';
import { approveWithPasskey, type PasskeyOutcome } from '../passkey';
import { useApp } from '../store';
import { ChecksList, ChecksPill } from './Evidence';
import { Icon } from './Icons';
import { failed, Sheet } from './Sheet';

type Said = { text: string; alert?: boolean };

// The cards whose Face ID prompt is open. It lives outside the component: the owner can close the sheet mid-prompt, and a new
// sheet for the same card must not start a second prompt, which would cancel the first.
const prompting = new Set<number>();
const watchers = new Set<() => void>();
function setPrompting(id: number, on: boolean) {
  if (on) prompting.add(id); else prompting.delete(id);
  for (const watcher of [...watchers]) watcher();
}
const watch = (watcher: () => void) => { watchers.add(watcher); return () => void watchers.delete(watcher); };
// For tests: a test that fails mid-prompt must not leave its card busy for the tests after it.
export function resetPrompting() {
  prompting.clear();
  for (const watcher of [...watchers]) watcher();
}

// What the owner sees before Face ID: what will happen, why it waits, each signal, the risk, the cost and the undo.
// The Face ID button comes last, so the evidence is read first. There is no Reject: "Not now" leaves the card as it is.
// A card that adds a passkey shows the key code the device made (kept in the store by the page that started it) to compare with the
// title's, or says the passkey was made elsewhere, wherever the sheet is opened from.
export function ApprovalSheet({ decision, onClose, onApproved }: { decision?: DecisionCard; onClose(): void; onApproved(): void }) {
  const { api, reloadToday, startedAdd, setStartedAdd } = useApp();
  const titleId = useId();
  const [said, setSaid] = useState<Said>();
  const [approved, setApproved] = useState(false);
  const promptOpen = useSyncExternalStore(watch, () => decision !== undefined && prompting.has(decision.id));
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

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
  const links = decision.links.flatMap((l) => { const href = httpsOnly(l.url); return href ? [{ label: l.label, href }] : []; });
  const where = [
    decision.repo && `Repo ${decision.repo}`,
    decision.pr !== null ? `PR #${decision.pr}` : decision.taskId !== null && `Task #${decision.taskId}`,
    head && `head ${head}`,
  ].filter(Boolean).join(', ');

  // A new passkey waits 10 minutes, and its card closes with its session. Approving late is refused (422, or 409 when the card is gone):
  // for that card the way on is a new start, not another look at evidence.
  const adds = decision.passkeyChange === 'add';
  const note = adds ? (startedAdd?.id === id ? keyCodeLine(startedAdd.keyCode) : OTHER_PAGE) : undefined;
  const lateAdd: Said | undefined = adds
    ? { text: 'This new passkey waited too long, or your approval was not accepted. Nothing was approved. Close this card and start again with Add a passkey.', alert: true }
    : undefined;
  const outcomes: Record<Exclude<PasskeyOutcome, 'done'>, Said> = {
    cancelled: { text: `${label[0]!.toUpperCase()}${label.slice(1)} was cancelled. Nothing was approved.` },
    stale: lateAdd ?? { text: 'This card changed after a new push. Read the evidence again.', alert: true },
    unsupported: { text: 'This browser cannot use passkeys. Open the site in Safari or Chrome on your phone.', alert: true },
  };

  async function approve() {
    if (prompting.has(id) || approved) return;
    setPrompting(id, true); // the button is busy from here on, in every sheet for this card
    setSaid(undefined);
    let outcome: PasskeyOutcome | undefined;
    try {
      outcome = await approveWithPasskey(api, id);
    } catch (e) {
      // A refusal means nothing was approved; a lost answer may hide an approval, so `failed` sends the owner to Today.
      setSaid(lateAdd && e instanceof ApiError && e.status === 422 ? lateAdd : { text: failed(e, 'Nothing was approved.'), alert: true });
    }
    if (outcome === 'done') {
      setApproved(true); // stays disabled: the card is closing
      if (adds && startedAdd?.id === id) setStartedAdd(undefined); // the code is used up
      // The approved state must not depend on the caller, and the flag clears even if the reload rejects (the store reports its own load errors).
      void reloadToday().finally(() => setPrompting(id, false)).catch(() => {});
      if (mounted.current) {
        try {
          onApproved();
        } catch (e) {
          console.error(e); // the caller's bug, not a failed approval
        }
      }
      return;
    }
    if (outcome === undefined || outcome === 'stale') void reloadToday(); // a 423 or a 401 changes what the whole site shows
    if (outcome) setSaid(outcomes[outcome]);
    setPrompting(id, false);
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
            <button className="btn pri" aria-disabled={promptOpen || approved || undefined} onClick={approve}><Icon name="face" />Approve with {label}</button>
            <button className="btn quiet" onClick={onClose}>Not now</button>
          </div>
          <p className="fine">{adds ? ADD_WAITS : 'No deadline. If you do nothing, nothing happens.'}</p>
        </>
      }
    >
      <header>
        {where && <p className="fine">{where}</p>}
        <h2 id={titleId}>{decision.title}</h2>
        <p className="acts">
          <ChecksPill evidence={decision.evidence} />
          {decision.undo && <span className="st line">{decision.undo}</span>}
          {decision.cost && <span className="st line">{decision.cost}</span>}
        </p>
      </header>
      {note && <p className="note" role="status">{note}</p>}
      {decision.why && (
        <section>
          <h3 className="lbl">Why it waits for you</h3>
          <p>{decision.why}</p>
        </section>
      )}
      {decision.evidence.length > 0 && (
        <section>
          <h3 className="lbl">Evidence pack{head && <> <span className="lbl-x">for head {head}</span></>}</h3>
          <ChecksList evidence={decision.evidence} />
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
