// One decision card as a page: where a notification link lands. A question shows its lines, its options with each one's whole
// instruction, its default and its deadline, and an instruction to edit before you answer. An approval or
// a plan OK is drawn as its card. A card that is not waiting says so and offers no answer. Locked down, the page is read-only.
import type { DecisionCard as Decision } from '@dulystaff/contract';
import { Fragment, useEffect, useId, useRef, useState } from 'react';
import { ApiError } from '../api';
import { DeadlineLines, DecisionCard, foldedLine, Lines, optionLines, readOnlyNote, ref } from '../components/DecisionCard';
import { Link } from '../components/Link';
import { failed } from '../components/Sheet';
import { Slip } from '../components/Slip';
import { agentName, clock, httpsOnly } from '../format';
import { href } from '../routes';
import { useApp } from '../store';

// A tap question with its form. The instruction in the box is the chosen option's own until you edit it; `note` is undefined until then,
// so an unedited answer sends no instruction and the server uses the option's. The state lives here, so lock down and release keep your edit.
export function Question({ d, locked, onDecided }: { d: Decision; locked: boolean; onDecided(line: string): void }) {
  const { api, today, reloadToday } = useApp();
  const name = agentName(today);
  const first = agentName(today, 'start'); // where the name starts a sentence or a line
  const [pick, setPick] = useState<string>();
  const [note, setNote] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string>();
  const group = useId();
  const noteId = useId();
  const hintId = useId();

  // Read again from the card at each render: after a reload that drops the option you picked, the recommended one takes its place.
  const chosen = d.options.find((o) => o.id === pick) ?? d.options.find((o) => o.recommended) ?? d.options[0];
  const readOnly = locked || !chosen;
  // `shown` is the option the page last showed as chosen. Only a tap moves it. When the card moves the choice (the option you picked is gone,
  // or the recommended one changed), an edit written for the old option would go out for the new one, so the edit is dropped and the page says so.
  const [shown, setShown] = useState(chosen?.id);
  const [moved, setMoved] = useState<string>();
  if (chosen?.id !== shown) {
    setShown(chosen?.id);
    setPick(undefined); // a pick that is gone must not come back if the card offers it again
    setNote(undefined);
    if (shown !== undefined) setMoved(note === undefined ? 'The options changed.' : 'The options changed, so your edit was cleared.');
  }
  const text = note ?? chosen?.instruction ?? '';
  const blank = text.trim() === ''; // the server refuses an edited instruction with nothing in it

  async function answer(choice: string) {
    if (busy) return;
    setBusy(true);
    setProblem(undefined);
    try {
      await api.answer(d.id, { nonce: d.nonce, head: d.head, choice, ...(note === undefined ? {} : { instruction: note }) });
    } catch (e) {
      void reloadToday(); // a 409 means the card moved; a 423 or a 401 changes what the whole site shows
      setProblem(e instanceof ApiError && e.kind === 'stale' ? 'This card changed. Read it again.' : failed(e, 'The answer was not sent.'));
      setBusy(false);
      return;
    }
    onDecided(foldedLine(d, choice)); // this form is gone from here on
    void reloadToday();
  }

  const sources = d.links.flatMap((l) => { const url = httpsOnly(l.url); return url ? [{ ...l, url }] : []; });
  return (
    <Slip tone="wait" stub={<><b>{ref(d)}</b><span>{`asked ${clock(d.openedAt)}`}</span></>}>
      <h1>{d.title}</h1>
      <div className="msg">
        <span className="who">{`${first}, ${clock(d.openedAt)}`}</span>
        {d.why && <p>{d.why}</p>}
        {sources.length > 0 && (
          <p className="fine">
            Source: {sources.map((l, i) => (
              <Fragment key={i}>{i > 0 && ', '}<a href={l.url} target="_blank" rel="noopener noreferrer">{l.label}</a></Fragment>
            ))}
          </p>
        )}
      </div>

      {readOnly ? (
        <>
          <Lines lines={[...d.lines, ...optionLines(d)]} />
          {locked && <p className="fine">{readOnlyNote(first)}</p>}
        </>
      ) : (
        <>
          <Lines lines={d.lines} />
          <div className="opt-grid" role="radiogroup" aria-label="Your options">
            {d.options.map((o, i) => (
              <div className="opt" key={o.id}>
                <input type="radio" id={`${group}${i}`} name={group} value={o.id} checked={o.id === chosen.id} aria-describedby={`${group}${i}i`}
                  onChange={() => { setPick(o.id); setShown(o.id); setMoved(undefined); }} />
                <div>
                  <label className="opt-h" htmlFor={`${group}${i}`}>{`${o.id}: ${o.label}`}{o.recommended && <span className="st">recommended</span>}</label>
                  <p id={`${group}${i}i`}>{o.instruction}</p>
                </div>
              </div>
            ))}
          </div>
          <div className="sec">
            <label className="lbl" htmlFor={noteId}>{`What ${name} will do. Edit it before you answer`}</label>
            <textarea id={noteId} rows={3} value={text} aria-describedby={blank ? hintId : undefined} onChange={(e) => { setNote(e.target.value); setMoved(undefined); }} />
          </div>
          <div className="acts">
            <button type="button" className="btn pri" disabled={blank} aria-disabled={busy || undefined} onClick={() => void answer(chosen.id)}>{`Use ${chosen.id}`}</button>
            <Link to={href.today} className="btn quiet">Not now</Link>
          </div>
          {blank && <p className="fine" id={hintId}>{`Write what ${name} should do.`}</p>}
        </>
      )}
      {moved && <p className="note" role="status">{moved}</p>}
      {problem && <p className="note" role="alert">{problem}</p>}
      <DeadlineLines decision={d} />
    </Slip>
  );
}

export function QuestionPage({ id }: { id: number }) {
  const { today, error, reloadToday } = useApp();
  const [done, setDone] = useState<{ id: number; line: string }>(); // the line the card became; it outlives the card, which leaves Today
  const folded = useRef<HTMLParagraphElement>(null);
  const line = done?.id === id ? done.line : undefined;
  useEffect(() => { if (line !== undefined) folded.current?.focus(); }, [line]); // the button that was pressed has gone: focus goes to what replaced it

  const d = today?.waiting.find((x) => x.id === id);
  const back = (className: string) => <Link to={href.today} className={className}>Back to Today</Link>;

  let body;
  if (line !== undefined) {
    body = (
      <>
        <p className="folded you print m-ok" tabIndex={-1} ref={folded}>{line}</p>
        <div className="acts">{back('btn')}</div>
      </>
    );
  } else if (!today) {
    body = error
      ? <p className="note" role="alert">Could not load this card. <button type="button" className="btn" onClick={() => void reloadToday()}>Try again</button></p>
      : <p className="calm" role="status">Loading this card.</p>;
  } else if (!d) {
    body = (
      <>
        <p className="calm">This card has closed. Its answer is in the ledger.</p>
        <div className="acts">{back('btn')}</div>
      </>
    );
  } else {
    body = (
      <>
        {back('btn quiet back')}
        {d.kind === 'question'
          ? <Question key={d.id} d={d} locked={today.state.lockedDown} onDecided={(l) => setDone({ id, line: l })} />
          : <DecisionCard key={d.id} decision={d} onDecided={(l) => setDone({ id, line: l })} />}
      </>
    );
  }
  return <main className="page mid">{body}</main>;
}
