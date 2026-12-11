// The top bar on every screen but sign-in and the locked one: where you are, how the agent is, and the two stops.
// Pause and Resume are one tap each. Lock down asks first. Locked down, the bar draws nothing: only Release does anything.
import { useEffect, useState } from 'react';
import { minutesAgo, percent } from '../format';
import { href, useRoute } from '../routes';
import { useApp } from '../store';
import { Icon, Mark } from './Icons';
import { Link } from './Link';
import { LockSheet } from './LockSheet';
import { failed } from './Sheet';

const PLACES = [['today', href.today, 'Today'], ['new', href.new, 'New task'], ['ledger', href.ledger(), 'Ledger']] as const;

// The time, kept fresh, so "2 min ago" does not stand still between events.
function useNow(everyMs: number): Date {
  const [now, setNow] = useState(() => new Date());
  useEffect(() => {
    const timer = setInterval(() => setNow(new Date()), everyMs);
    return () => clearInterval(timer);
  }, [everyMs]);
  return now;
}

export function TopBar() {
  const { api, today, reloadToday } = useApp();
  const route = useRoute();
  const now = useNow(30_000);
  const [busy, setBusy] = useState(false); // a Pause or Resume is on its way
  const [locking, setLocking] = useState(false); // the Lock down sheet is open
  const [problem, setProblem] = useState<string>();
  const locked = today?.state.lockedDown;
  if (locked && locking) setLocking(false); // a sheet open at lock down closes before anything is drawn, and stays closed on release
  if (locked && problem) setProblem(undefined); // a line about an earlier Pause must not come back on release
  if (!today || locked) return null;

  const { state, waiting } = today;
  const here = route.name === 'task' || route.name === 'decision' ? 'today' : route.name; // a task and a card are places under Today

  async function change(call: () => Promise<void>, notDone: string) {
    if (busy) return;
    setBusy(true);
    setProblem(undefined);
    try {
      await call();
    } catch (e) {
      setProblem(failed(e, notDone));
    }
    await reloadToday(); // also after a refusal: a 423 or a 401 changes what the whole site shows
    setBusy(false);
  }

  const places = PLACES.map(([id, to, label]) => (
    <Link key={id} to={to} current={here === id}>
      {label}
      {id === 'today' && waiting.length > 0 && <> <b className="n">{waiting.length}</b> <span className="vh">waiting</span></>}
    </Link>
  ));

  return (
    <>
      <header className="top">
        <div className="top-in">
          <Link to={href.today} className="plate" title={state.agentName}><Mark /><span>{state.agentName}</span></Link>
          {/* The live region is always there, so a pill that arrives is announced. */}
          <span className="pill" role="status">{state.paused && <span className="st line"><Icon name="pause" />Paused</span>}</span>
          <nav className="nav" aria-label="Main">{places}</nav>
          <p className="status">
            {state.planWeek
              ? <span>plan <span className="wide">week </span><b>{percent(state.planWeek.used)}</b> (pace {percent(state.planWeek.pace)})</span>
              : <span>plan <span className="wide">week </span><b>not known yet</b></span>}
            <span>sessions <b>{state.sessionsRunning} of {state.sessionCap}</b></span>
            <span>heartbeat <b>{state.heartbeatAt ? minutesAgo(state.heartbeatAt, now) : 'none yet'}</b></span>
            <Link to={href.passkeys}>Passkeys</Link>
          </p>
          <div className="kill">
            {/* aria-disabled, not disabled: a disabled button drops keyboard focus, and Resume takes Pause's place in the same element */}
            {/* A broken record has no Resume: the control plane refuses it until the record is repaired and it restarts. The line says so. */}
            {state.paused
              ? state.pauseReason !== 'ledger_broken'
                && <button type="button" className="btn sm pri" aria-disabled={busy || undefined} onClick={() => void change(() => api.resume(), 'Resume did not happen.')}>Resume</button>
              : <button type="button" className="btn sm" aria-disabled={busy || undefined} onClick={() => void change(() => api.pause(), 'Pause did not happen.')}><Icon name="pause" />Pause</button>}
            <button type="button" className="btn sm" onClick={() => setLocking(true)}><Icon name="lock" />Lock down</button>
          </div>
          {/* Its own polite live region, always there (empty, it takes no room), so the line is announced when it comes. */}
          <p className="note" aria-live="polite">{state.pauseReason === 'ledger_broken'
            ? state.ledgerBroken === 'copy' // the record verifies: only the copy off the machine disagrees with it
              ? `The copy off the machine disagrees with the record, so ${state.agentName} is paused. Check the ledger repo's copy against this machine's record, then restart the control plane.`
              : `The record on this machine does not verify, so ${state.agentName} is paused. Repair the record, then restart the control plane.`
            : state.pauseReason === 'repo_lost'
              && `${state.agentName} lost a repo it works in, so it is paused. A notice on Today names it. Give the account access again, then tap Resume.`}</p>
          {problem && <p className="note" role="alert">{problem}</p>}
        </div>
      </header>
      <nav className="tabs" aria-label="Main">{places}</nav>
      {locking && <LockSheet onClose={() => setLocking(false)} />}
    </>
  );
}
