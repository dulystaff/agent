// Today, the console: what waits for the owner, the prompt to start work, what is running (the agent's steps, then your own Claude
// Code sessions), what just happened. Locked down, the same page is read-only and has no prompt.
import { OWN_SESSION_GONE_MS, type RunningRow } from '@dulystaff/contract';
import { useEffect, useId, useRef, useState } from 'react';
import { DecisionCard, haltedWord, readOnlyNote } from '../components/DecisionCard';
import { Link } from '../components/Link';
import { NewTaskForm } from '../components/NewTaskForm';
import { OwnSessionRow } from '../components/OwnSessionRow';
import { ReceiptRow } from '../components/ReceiptRow';
import { failed } from '../components/Sheet';
import { StopSheet } from '../components/StopSheet';
import { clock, httpsOnly, longDay, percent } from '../format';
import { href } from '../routes';
import { useApp } from '../store';

const OWN_SESSION_TICK_MS = 60_000; // minutes are the finest "last active" says

export function Today({ readOnly }: { readOnly?: boolean }) {
  const { api, today, error, reloadToday, subscribe } = useApp();
  const [folded, setFolded] = useState<string[]>([]); // decided cards, as the lines they became; they stay where the cards stood
  const [last, setLast] = useState<Record<number, string>>({}); // the newest progress line of each step
  const [stopping, setStopping] = useState<RunningRow>();
  const [said, setSaid] = useState(''); // the last thing said aloud: a card that arrived after the first load, or a card just decided
  const [notDismissed, setNotDismissed] = useState<string>();
  const seen = useRef<Set<number>>(undefined);
  const waitId = useId();
  const runId = useId();
  const doneId = useId();
  const noticeId = useId();

  useEffect(() => subscribe((e) => {
    if (e.type === 'progress') setLast((l) => ({ ...l, [e.data.stepId]: `${e.data.tool} ${e.data.target}` }));
  }), [subscribe]);

  useEffect(() => {
    if (!today) return;
    const known = seen.current;
    seen.current = new Set(today.waiting.map((d) => d.id));
    const added = known ? today.waiting.filter((d) => !known.has(d.id)).map((d) => d.title) : [];
    if (added.length) setSaid(`New: ${added.join('. ')}`);
  }, [today]);
  // "last active" and Quiet change with the clock, not with the server: one timer for the page, only while one of your sessions shows.
  // A session silent for OWN_SESSION_GONE_MS is not shown, as the server's next read would not list it: a page left open agrees with it.
  const now = new Date(); // each render reads the clock; the minute tick below only asks for one
  const ownSessions = (today?.ownSessions ?? []).filter((s) => now.getTime() - Date.parse(s.lastAt) <= OWN_SESSION_GONE_MS);
  const hasOwn = ownSessions.length > 0;
  const [, tick] = useState(0);
  useEffect(() => {
    if (!hasOwn) return;
    const timer = setInterval(() => tick((n) => n + 1), OWN_SESSION_TICK_MS);
    return () => clearInterval(timer);
  }, [hasOwn]);
  const locked = readOnly || today?.state.lockedDown; // locked down: the same data, nothing to press
  if (locked && stopping) setStopping(undefined); // a sheet open at lock down closes before anything is drawn, and stays closed on release
  const Heading = locked ? 'h2' : 'h1';

  if (!today) {
    return (
      <main className="page">
        <Heading>Today</Heading>
        {error
          ? <p className="note" role="alert">Could not load Today. <button type="button" className="btn" onClick={() => void reloadToday()}>Try again</button></p>
          : <p className="calm" role="status">Loading Today.</p>}
      </main>
    );
  }

  const { state, waiting, running, doneToday } = today;
  const sessions = running.length + ownSessions.length; // Otto's steps, and your own Claude Code sessions after them
  async function dismiss(id: number) {
    setNotDismissed(undefined);
    try {
      await api.dismissNotice(id);
    } catch (e) {
      setNotDismissed(failed(e, 'The notice was not dismissed.'));
    }
    void reloadToday(); // the notice leaves with the reload; a 423 or a 401 changes what the whole site shows
  }
  const halted = haltedWord(state);
  const reversed = doneToday.filter((r) => r.reverted).length;

  return (
    <main className="page has-rail">
      <div className="col">
        <header className="hello">
          <Heading>{today.headline}</Heading>
          <p className="fine">{longDay(new Date())}</p>
          {locked && <p className="fine">{readOnlyNote(state.agentName)}</p>}
        </header>

        {state.notices.map((n) => {
          const url = httpsOnly(n.link ?? undefined);
          return (
            <p className="note" key={n.id}>
              {/* Locked down, nothing on the page leads anywhere: Release is the only way off the screen. */}
              <span id={`${noticeId}${n.id}`}>{n.text}</span>{url && !locked && <> <a href={url} target="_blank" rel="noopener noreferrer">Read it</a></>}
              {!locked && <> <button type="button" className="btn" aria-describedby={`${noticeId}${n.id}`} onClick={() => void dismiss(n.id)}>Dismiss</button></>}
            </p>
          );
        })}
        {notDismissed && <p className="note" role="alert">{notDismissed}</p>}

        {/* Out of the section, which comes and goes: a live region must be there before what it says. */}
        <p className="vh" role="status">{said}</p>
        {(waiting.length > 0 || folded.length > 0) && (
          <section className="sec waiting" aria-labelledby={waitId}>
            <h2 className="lbl" id={waitId}>Waiting on you <b className={waiting.length ? 'n' : 'n zero'}>{waiting.length}</b></h2>
            {folded.map((line, i) => <p className="folded you print m-ok" key={i}>{line}</p>)}
            {waiting.map((d) => <DecisionCard key={d.id} decision={d} readOnly={locked} onDecided={(line) => { setFolded((f) => [...f, line]); setSaid(line); }} />)}
            {waiting.length === 0 && <p className="calm">Nothing needs you.</p>}
          </section>
        )}

        {!locked && <NewTaskForm />}

        <section className="sec running" aria-labelledby={runId}>
          <h2 className="lbl" id={runId}>Running <span className="lbl-x">{`${sessions} session${sessions === 1 ? '' : 's'}`}</span></h2>
          {sessions === 0
            ? <p className="calm">{halted ? `Nothing runs while ${halted}. Each session stopped at its last commit.` : 'Nothing is running.'}</p>
            : (
              <>
              {halted && running.length === 0 && <p className="fine">{`${state.agentName} is stopped. Your own sessions are not.`}</p>}
              <div className="ruled live">
                {running.map((s) => (
                  <div className="rrow" key={s.stepId}>
                    <span className="r-who m-run">{s.step.replace('_', ' ')}</span>
                    <span className="r-cost">
                      <span>{s.minutes < 1 ? 'just started' : `${s.minutes} min`}</span>
                      {s.planShare !== null && <span>{`${percent(s.planShare)} of plan week`}</span>}
                    </span>
                    <div className="r-body">
                      <b id={`${runId}${s.stepId}`}>{locked ? s.taskTitle : <Link to={href.task(s.taskId)}>{s.taskTitle}</Link>}</b>
                      <span className="r-meta"><span>{s.repo}</span>{s.branch && <span>{s.branch}</span>}{s.restarted && <span>restarted</span>}</span>
                      {last[s.stepId] && <span className="r-last">{last[s.stepId]}<i className="caret" aria-hidden="true" /></span>}
                      {!locked && <div className="acts"><button type="button" className="btn sm" aria-describedby={`${runId}${s.stepId}`} onClick={() => setStopping(s)}>Stop</button></div>}
                    </div>
                  </div>
                ))}
                {ownSessions.map((s) => <OwnSessionRow key={s.id} session={s} now={now} />)}
              </div>
              </>
            )}
        </section>
      </div>

      <div className="col">
        <section className="sec" aria-labelledby={doneId}>
          <h2 className="lbl" id={doneId}>Done today{!locked && <Link to={href.ledger()}>All receipts</Link>}</h2>
          <div className="tape" role="log" aria-label="Done today">
            {doneToday.map((r) => <ReceiptRow key={r.seq} receipt={r} readOnly={locked} />)}
            <div className="t-row" aria-live="off"><div><span>{doneToday.length === 0 ? 'No receipts yet today.' : `${doneToday.length} receipt${doneToday.length === 1 ? '' : 's'} since midnight. ${reversed} reversed.`}</span></div></div>
          </div>
        </section>
      </div>

      {stopping && <StopSheet taskId={stopping.taskId} title={stopping.taskTitle} onClose={() => setStopping(undefined)} />}
    </main>
  );
}
