// The shell: which screen the owner sees. The gates come first, in order: a setup link, no session, an Access login that
// ended, nothing loaded yet, lock down. Past them: the top bar, a banner while the machine does not answer, and the page.
import { useEffect, useState, type ReactNode } from 'react';
import { Mark } from './components/Icons';
import { Link } from './components/Link';
import { TopBar } from './components/TopBar';
import { connectEvents } from './events';
import { clock } from './format';
import { href, useRoute, type Route } from './routes';
import { Ledger } from './screens/Ledger';
import { Locked } from './screens/Locked';
import { NewTask } from './screens/NewTask';
import { Passkeys } from './screens/Passkeys';
import { QuestionPage } from './screens/QuestionPage';
import { Setup } from './screens/Setup';
import { SignIn } from './screens/SignIn';
import { TaskPage } from './screens/TaskPage';
import { Today } from './screens/Today';
import { useApp } from './store';

const ACCESS_RELOAD = 'dulystaff.accessReload'; // the site's one sessionStorage key: when this tab last reloaded for Access
const ACCESS_RELOAD_MS = 30_000;
// What the tab says before the agent's name. Today is the agent's name alone.
const PLACE: Record<Route['name'], string> = {
  today: '', new: 'New task', ledger: 'Ledger', task: 'Task', decision: 'Decision', passkeys: 'Passkeys', setup: 'Make a passkey', missing: 'No such page',
};
const reloadPage = () => location.reload();

// A reload less than 30 s ago that Access refused again: one more would only loop.
function reloadedForAccess(): boolean {
  const age = Date.now() - Number(sessionStorage.getItem(ACCESS_RELOAD));
  return age >= 0 && age < ACCESS_RELOAD_MS;
}

export function screenFor(route: Route): ReactNode {
  switch (route.name) {
    case 'today': return <Today />;
    case 'new': return <NewTask />;
    case 'ledger': return <Ledger seq={route.seq} />;
    case 'task': return <TaskPage id={route.id} />;
    case 'decision': return <QuestionPage id={route.id} />;
    case 'passkeys': return <Passkeys />;
    case 'setup': return <Setup token={route.token} />;
    case 'missing': return (
      <main className="page narrow">
        <h1>No such page.</h1>
        <div className="acts"><Link to={href.today} className="btn">Go to Today</Link></div>
      </main>
    );
  }
}

export function App({ reload = reloadPage }: { reload?: () => void }) {
  const { today, error, stream, publish, setStream, reloadToday } = useApp();
  const route = useRoute();
  const down = error?.kind === 'down' || stream === 'down';
  const [downSince, setDownSince] = useState<string>();
  if (down && !downSince) setDownSince(new Date().toISOString());
  if (!down && downSince) setDownSince(undefined);

  useEffect(() => {
    const close = connectEvents({ onEvent: publish, onStatus: setStream });
    // The watch for a stream that died without a word: a page that comes back into view asks again.
    const wake = () => { if (document.visibilityState === 'visible') void reloadToday(); };
    document.addEventListener('visibilitychange', wake);
    return () => {
      close();
      document.removeEventListener('visibilitychange', wake);
    };
  }, [publish, setStream, reloadToday]);

  // An ended Access login: a reload goes through the Access login page again. The time is kept first, so it happens once.
  useEffect(() => {
    if (error?.kind !== 'access' || reloadedForAccess()) return;
    sessionStorage.setItem(ACCESS_RELOAD, String(Date.now()));
    reload();
  }, [error, reload]);

  const name = today?.state.agentName;
  const banner = downSince && (
    <p className="note banner" role="status">{`${name ?? 'The agent'} is not answering since ${clock(downSince)}. Trying again.`}</p>
  );

  let place = PLACE[route.name];
  let shown: ReactNode;
  if (route.name === 'setup') shown = screenFor(route);
  else if (error?.kind === 'signed-out') [place, shown] = ['Sign in', <SignIn />];
  else if (error?.kind === 'access') {
    place = 'Sign in to Access';
    shown = reloadedForAccess() && (
      <main className="page narrow pk">
        <div className="mark"><Mark /></div>
        <h1>Sign in to Access</h1>
        <p>Cloudflare Access did not let this browser in. Open the site again to sign in to Access.</p>
      </main>
    );
  } else if (!today) shown = error?.kind === 'down' ? <main className="page">{banner}</main> : error && <Today />; // Today has the Try again
  else if (today.state.lockedDown) [place, shown] = ['Locked down', <Locked />];
  else shown = <><TopBar />{banner}{screenFor(route)}</>;

  useEffect(() => {
    document.title = place ? `${place}, ${name ?? 'Dulystaff'}` : name ?? 'Dulystaff';
  }, [place, name]);

  return shown;
}
