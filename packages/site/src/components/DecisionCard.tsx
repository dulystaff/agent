import type { AgentState, CardLine, DecisionCard as Decision } from '@dulystaff/contract';
import { useId, useState } from 'react';
import { ApiError } from '../api';
import { ADD_WAITS, agentName, clock, passkeyLabel } from '../format';
import { href } from '../routes';
import { useApp } from '../store';
import { ApprovalSheet } from './ApprovalSheet';
import { Icon } from './Icons';
import { Link } from './Link';
import { failed } from './Sheet';
import { Slip } from './Slip';

// Why no deadline runs. Lock down comes first: it pauses too.
export const haltedWord = (state?: AgentState) => (state?.lockedDown ? 'locked down' : state?.paused ? 'paused' : undefined);

// The line Today and the question page show while the site is locked down: what is on screen is the last thing the site knew.
export const readOnlyNote = (name: string) => `Read-only. ${name} does not poll GitHub while locked down, so this may be out of date.`;

export const ref = (d: Decision) => (d.taskId === null ? 'Decision' : `#${d.taskId}`);
const answerName = (d: Decision, choice: string) => (d.kind === 'plan_ok' ? 'Start' : choice);

// What a decided card becomes where it stood. `choice` is the option answered; none means a Face ID approval. The question page uses it too.
export function foldedLine(d: Decision, choice?: string): string {
  const at = clock(new Date().toISOString());
  if (choice === undefined) return `${ref(d)} approved. Decided by you, ${passkeyLabel(navigator.userAgent, navigator.maxTouchPoints)}, ${at}.`;
  return `${ref(d)} answered: ${answerName(d, choice)}. Decided by you, a tap, ${at}.`;
}

// A card's lines, each title then its text whole, with its line breaks kept. A question's options are lines too: the label, then the
// instruction a tap sends, which can say more than the label does. Never folded or cut: a planted line could sit below a fold.
export const optionLines = (d: Decision): CardLine[] => d.options.map((o) => ({ title: `${o.id}: ${o.label}`, text: o.instruction }));
export function Lines({ lines }: { lines: CardLine[] }) {
  if (lines.length === 0) return null;
  return <dl className="lines">{lines.map((l, i) => <div key={i}><dt>{l.title}</dt><dd><p>{l.text}</p></dd></div>)}</dl>;
}

// The deadline of a card, or that it has none. While paused or locked down no deadline runs: the server moves `at` later, so the site never counts time itself.
// A question's default shows with how to undo it; an approval or a plan OK says that nothing happens by itself.
export function DeadlineLines({ decision: d }: { decision: Decision }) {
  const { today } = useApp();
  const name = agentName(today);
  const halted = haltedWord(today?.state);
  const deadline = d.deadline ?? undefined;
  if (!deadline && d.passkeyChange === 'add') return <p className="fine">{ADD_WAITS}</p>; // a new passkey waits 10 minutes
  if (!deadline) return <p className="fine">{d.kind === 'plan_ok' ? 'No deadline. If you do nothing, nothing starts.' : 'No deadline. If you do nothing, nothing happens.'}</p>;
  return (
    <>
      <p>{halted ? `The deadline waits while ${name} is ${halted}.` : `If you do not answer, ${name} uses ${answerName(d, deadline.optionId)} at ${clock(deadline.at)}.`}</p>
      <p className="fine">{deadline.undo}</p>
    </>
  );
}

// A card that waits for the owner: a question or a plan OK answers in place with a tap; a Face ID card opens its sheet.
// Read-only (locked down) draws the same card with nothing to press and nothing to follow.
export function DecisionCard({ decision: d, onDecided, readOnly: asked }: { decision: Decision; onDecided?(line: string): void; readOnly?: boolean }) {
  const { api, today, reloadToday } = useApp();
  const readOnly = asked || today?.state.lockedDown; // locked down: only Release does anything, however the card was drawn
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string>();
  const [sheet, setSheet] = useState(false);
  if (readOnly && sheet) setSheet(false); // a sheet open at lock down closes before anything is drawn, and stays closed on release
  const titleId = useId(); // the buttons are described by it: "Use A" on three cards needs telling apart

  const faceId = d.proof === 'face_id';
  const plan = d.kind === 'plan_ok';
  const live = today ? today.waiting.find((x) => x.id === d.id) : d; // the sheet shows the card as Today has it now, so a new push is not approved blind
  const target = readOnly || faceId ? undefined : plan ? (d.taskId === null ? undefined : href.task(d.taskId)) : href.decision(d.id);
  const answers = plan ? d.options.slice(0, 1) : [...d.options].sort((a, b) => Number(b.recommended) - Number(a.recommended)); // the recommended answer first

  async function answer(choice: string) {
    if (busy) return;
    setBusy(true);
    setProblem(undefined);
    try {
      await api.answer(d.id, { nonce: d.nonce, head: d.head, choice });
    } catch (e) {
      void reloadToday(); // a 409 means the card moved; a 423 or a 401 changes what the whole site shows
      setProblem(e instanceof ApiError && e.kind === 'stale' ? 'This card changed. Read it again.' : failed(e, 'The answer was not sent.'));
      setBusy(false);
      return;
    }
    onDecided?.(foldedLine(d, choice)); // the line first, so it is there when the card leaves Today
    void reloadToday().finally(() => setBusy(false)); // the card leaves with the reload; if it does not, it can be answered again
  }

  const when = d.kind === 'question' ? 'asked' : plan ? 'plan ready' : 'waiting since';
  return (
    <Slip tone="wait" stub={<><b>{ref(d)}</b>{d.repo && <span>{d.repo}</span>}<span>{`${when} ${clock(d.openedAt)}`}</span></>}>
      <h2 id={titleId}>{target ? <Link to={target}>{d.title}</Link> : d.title}</h2>
      {d.why && <p>{d.why}</p>}
      <Lines lines={plan ? d.lines : [...d.lines, ...optionLines(d)]} />
      {!readOnly && (
        <div className="acts">
          {faceId && <span className="flag">Sign here</span>}
          {faceId && (
            <button type="button" className="btn pri" aria-describedby={titleId} onClick={() => setSheet(true)}>
              <Icon name="face" />Approve with {passkeyLabel(navigator.userAgent, navigator.maxTouchPoints)}
            </button>
          )}
          {answers.map((o) => (
            <button key={o.id} type="button" className={plan || o.recommended ? 'btn pri' : 'btn'} aria-disabled={busy || undefined} aria-describedby={titleId} onClick={() => void answer(o.id)}>
              {plan ? 'Start' : `Use ${o.id}`}
            </button>
          ))}
          {target && <Link to={target} className="btn quiet">{plan ? 'Read the plan' : 'Details, or edit first'}</Link>}
        </div>
      )}
      {problem && <p className="note" role="alert">{problem}</p>}
      <DeadlineLines decision={d} />
      {sheet && <ApprovalSheet decision={live} onClose={() => setSheet(false)} onApproved={() => { setSheet(false); onDecided?.(foldedLine(d)); }} />}
    </Slip>
  );
}
