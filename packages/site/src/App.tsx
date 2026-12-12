// The shell: which screen the owner sees. The gates come first, in order: no session (sign-in, or the setup link for the
// first passkey), an Access login that ended, nothing loaded yet, lock down. Past them: the top bar, a banner while the
// machine does not answer, and the page.
import { Component, useEffect, useRef, useState, type ReactNode } from 'react';
import { Mark } from './components/Icons';
import { Link } from './components/Link';
import { TopBar } from './components/TopBar';
import { connectEvents } from './events';
import { clock } from './format';
import { href, navigate, useRoute, type Route } from './routes';
import { GitHubApp } from './screens/GitHubApp';
import { Ledger } from './screens/Ledger';
import { Locked } from './screens/Locked';
import { Passkeys } from './screens/Passkeys';
import { QuestionPage } from './screens/QuestionPage';
import { Setup } from './screens/Setup';
import { SignIn } from './screens/SignIn';
import { TaskPage } from './screens/TaskPage';
import { Today } from './screens/Today';
import { useApp } from './store';

const ACCESS_RELOAD = 'dulystaff.accessReload'; // the site's one sessionStorage key: when this tab last reloaded for Access
const ACCESS_RELOAD_MS = 30_000;
const RETRY_MS = [2_000, 4_000, 8_000, 16_000, 30_000]; // Today again while nothing has loaded and Otto is down; the last repeats
// What the tab says before the agent's name. Today is the agent's name alone.
const PLACE: Record<Route['name'], string> = {
  today: '', ledger: 'Ledger', task: 'Task', decision: 'Decision', passkeys: 'Passkeys', setup: 'Passkeys', github_app: 'GitHub App', missing: 'No such page',
};
const reloadPage = () => location.reload();

// Whether to reload for Access now. The time is kept first, so a reload Access refuses again is not repeated within 30 s.
// Storage that is off counts as a reload just made: the line shows, and nothing can loop.
function mayReloadForAccess(): boolean {
  try {
    const age = Date.now() - Number(sessionStorage.getItem(ACCESS_RELOAD));
    if (age >= 0 && age < ACCESS_RELOAD_MS) return false;
    sessionStorage.setItem(ACCESS_RELOAD, String(Date.now()));
    return true;
  } catch {
    return false;
  }
}

// A page that throws shows this in its place. The top bar stays above it, so Pause and Lock down keep working. A move to another page
// draws a new boundary, which tries again.
class PageBoundary extends Component<{ children: ReactNode }, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError() { return { failed: true }; }
  render() {
    if (!this.state.failed) return this.props.children;
    return (
      <main className="page narrow">
        <h1>This page could not be shown.</h1>
        <p>Something on it went wrong. Pause and Lock down above still work.</p>
        <div className="acts"><Link to={href.today} className="btn">Go to Today</Link></div>
      </main>
    );
  }
}

export function screenFor(route: Route): ReactNode {
  switch (route.name) {
    case 'today': return <Today />;
    case 'ledger': return <Ledger seq={route.seq} />;
    case 'task': return <TaskPage id={route.id} />;
    case 'decision': return <QuestionPage id={route.id} />;
    case 'passkeys': return <Passkeys />;
    case 'github_app': return <GitHubApp />;
    case 'setup': return null; // signed in, the shell moves on to Passkeys
    case 'missing': return (
      <main className="page narrow">
        <h1>No such page.</h1>
        <div className="acts"><Link to={href.today} className="btn">Go to Today</Link></div>
      </main>
    );
  }
}

export function App({ reload = reloadPage }: { reload?: () => void }) {
  const { today, error, stream, publish, setStream, streamClosed, reloadToday, reloadSoon } = useApp();
  const route = useRoute();
  const signedOut = error?.kind === 'signed-out';
  const accessFailed = error?.kind === 'access';
  const down = error?.kind === 'down' || stream === 'down';
  const [downSince, setDownSince] = useState<string>();
  if (down && !downSince) setDownSince(new Date().toISOString());
  if (!down && downSince) setDownSince(undefined);
  const [accessLine, setAccessLine] = useState(false); // the reload for Access was not made: say why instead
  if (!accessFailed && accessLine) setAccessLine(false);
  // The stream needs a session and Access. Opened before them it only collects 401s, and its retries keep the site down.
  const live = today !== undefined && !signedOut && !accessFailed;

  useEffect(() => {
    if (!live) return;
    const close = connectEvents({ onEvent: publish, onStatus: setStream });
    return () => {
      close();
      streamClosed(); // no stream, so nothing is down: a 'down' from before must not show after the next sign-in
    };
  }, [live, publish, setStream, streamClosed]);

  // Otto down at the first load: no stream yet, so the shell itself tries again, more slowly each time.
  const retrying = !today && error?.kind === 'down';
  const tries = useRef(0);
  useEffect(() => {
    if (!retrying) {
      tries.current = 0;
      return;
    }
    const timer = setTimeout(() => {
      tries.current++;
      void reloadToday(); // a failure is a new error, which runs this again with the next wait
    }, RETRY_MS[Math.min(tries.current, RETRY_MS.length - 1)]);
    return () => clearTimeout(timer);
  }, [retrying, error, reloadToday]);

  // Signed in, a setup link is spent: Passkeys is where another passkey is added, and the token leaves the address and history.
  useEffect(() => {
    if (live && route.name === 'setup') navigate(href.passkeys, { replace: true });
  }, [live, route.name]);

  useEffect(() => {
    // The watch for a stream that died without a word: a page that comes back into view asks again.
    const wake = () => { if (document.visibilityState === 'visible') reloadSoon(); };
    document.addEventListener('visibilitychange', wake);
    return () => document.removeEventListener('visibilitychange', wake);
  }, [reloadSoon]);

  // An ended Access login: a reload goes through the Access login page again. Decided once for each failure.
  useEffect(() => {
    if (error?.kind !== 'access') return;
    if (mayReloadForAccess()) reload();
    else setAccessLine(true);
  }, [error, reload]);

  const name = today?.state.agentName;
  // A kept Today whose reload failed for another reason than the machine not answering: what it shows may be out of date.
  const stale = today !== undefined && error !== undefined && error.kind !== 'down' && !signedOut && !accessFailed;
  // Always in the tree, so what arrives in it is heard; empty while the machine answers.
  const banner = (
    <section aria-label="Connection">
      <p className="note banner" role="status">{downSince && `${name ?? 'The agent'} is not answering since ${clock(downSince)}. Trying again.`}</p>
      {stale && (
        <p className="note banner" role="alert">
          <span>Could not refresh Today. What you see may be out of date.</span>{' '}
          <button type="button" className="btn" onClick={() => void reloadToday()}>Try again</button>
        </p>
      )}
    </section>
  );

  let place = PLACE[route.name];
  let shown: ReactNode;
  if (signedOut) [place, shown] = route.name === 'setup' ? ['Make a passkey', <Setup token={route.token} />] : ['Sign in', <SignIn />];
  else if (accessFailed) {
    place = 'Sign in to Access';
    shown = accessLine && (
      <main className="page narrow pk">
        <div className="mark"><Mark /></div>
        <h1>Sign in to Access</h1>
        <p>Cloudflare Access did not let this browser in. Open the site again to sign in to Access.</p>
      </main>
    );
  } else if (!today) shown = error && <>{banner}<Today /></>; // Today says it could not load, with Try again
  else if (today.state.lockedDown) [place, shown] = ['Locked down', <Locked />];
  // The GitHub App's page takes the code and state out of the address once it has them, and stays the same page.
  else shown = <><TopBar />{banner}<PageBoundary key={route.name === 'github_app' ? route.name : JSON.stringify(route)}>{screenFor(route)}</PageBoundary></>;

  const title = place ? `${place}, ${name ?? 'Dulystaff'}` : name ?? 'Dulystaff';
  useEffect(() => { document.title = title; }, [title]);

  // A move to another page: focus goes to its heading (or the page, while it loads), and the page is said aloud. The first load moves nothing.
  const [announced, setAnnounced] = useState('');
  const firstRoute = useRef(true);
  useEffect(() => {
    if (firstRoute.current) { firstRoute.current = false; return; }
    const target = document.querySelector<HTMLElement>('main h1') ?? document.querySelector<HTMLElement>('main');
    if (target) {
      if (!target.hasAttribute('tabindex')) target.tabIndex = -1;
      target.focus({ preventScroll: true });
    }
    setAnnounced(document.title);
  }, [route]);

  return <>{shown}<p className="vh" role="status" data-announce="">{announced}</p></>;
}
