// The GitHub App's page: where the owner makes the agent's GitHub App (path A), with GitHub's manifest flow. The control plane writes
// the manifest; the page posts it to GitHub in a real form, as GitHub's docs show it, with the state in the action's query. GitHub makes
// the App and sends the owner back here with ?code=...&state=..., which the page sends once to the control plane and takes out of the
// address. The App's key is traded on the machine and never reaches the browser. Then the agent restarts with the App, and the owner
// installs it on GitHub.
import { GITHUB_APP_SETUP_MS, paths, type AppMade, type AppManifestForm } from '@dulystaff/contract';
import { useEffect, useId, useRef, useState } from 'react';
import { ApiError } from '../api';
import { agentName, httpsOnly } from '../format';
import { navigate, useRoute } from '../routes';
import { useApp } from '../store';

const BAD_ORG = 'GitHub names an organization with letters, digits and hyphens. Check the name.';

export function GitHubApp() {
  const route = useRoute();
  // Kept from the first address: the page takes the code and state out of it, and stays the page that sent them (App keeps it mounted).
  const [back, setBack] = useState(() => (route.name === 'github_app' && route.code !== undefined ? { code: route.code, state: route.state } : undefined));
  return back ? <Back {...back} again={() => setBack(undefined)} /> : <Make />;
}

// Before GitHub: who owns the App, then the form that posts its manifest there.
function Make() {
  const { api, today } = useApp();
  const name = agentName(today);
  const [owner, setOwner] = useState<'account' | 'org'>('account');
  const [org, setOrg] = useState('');
  const [loaded, setLoaded] = useState<{ org: string | null; form: AppManifestForm }>();
  const [loading, setLoading] = useState(false);
  const [failed, setFailed] = useState<ApiError>();
  const newest = useRef(0);
  const orgId = useId();

  async function load(forOrg: string | null) {
    const mine = ++newest.current;
    setLoaded(undefined); setFailed(undefined); setLoading(true);
    try {
      const form = await api.appForm(forOrg);
      if (mine === newest.current) setLoaded({ org: forOrg, form });
    } catch (e) {
      if (mine === newest.current) setFailed(e instanceof ApiError ? e : new ApiError('server', 0));
    } finally {
      if (mine === newest.current) setLoading(false);
    }
  }
  useEffect(() => { void load(null); }, []); // once, for your account

  // The form goes out only for what is chosen now: an organization's name changed since its form loaded needs its own.
  const wanted = owner === 'account' ? null : org.trim();
  const form = loaded && loaded.org === wanted ? loaded.form : undefined;

  return (
    <main className="page narrow">
      <header className="hello">
        <h1>{`Make ${name}'s GitHub App`}</h1>
        <p className="fine">{`The App is ${name}'s own identity on GitHub.`}</p>
      </header>
      <ol className="steps">
        <li>Choose who owns the App: your account, or an organization.</li>
        <li>Create it on GitHub. The settings are filled in for you.</li>
        <li>{`Install it on the repos ${name} may work on.`}</li>
      </ol>
      <div className="opt-grid" role="radiogroup" aria-label="Who owns the App">
        {(['account', 'org'] as const).map((o) => (
          <div className="opt" key={o}>
            <input type="radio" id={`${orgId}${o}`} name={`${orgId}owner`} checked={owner === o}
              onChange={() => { setOwner(o); if (o === 'account' && loaded?.org !== null) void load(null); }} />
            <div><label className="opt-h" htmlFor={`${orgId}${o}`}>{o === 'account' ? 'Your account' : 'An organization'}</label></div>
          </div>
        ))}
      </div>
      {owner === 'org' && (
        <form className="sec" onSubmit={(e) => { e.preventDefault(); if (org.trim()) void load(org.trim()); }}>
          <label className="lbl" htmlFor={orgId}>Organization name</label>
          <input id={orgId} type="text" autoComplete="off" spellCheck={false} value={org} onChange={(e) => setOrg(e.target.value)} />
          <div className="acts"><button type="submit" className="btn" disabled={!org.trim()}>Use this organization</button></div>
        </form>
      )}
      {loading && <p className="fine" role="status">Loading the form.</p>}
      {/* A 409 is the control plane saying there is nothing to make here, in its own words: the App is made, or a file is in the way. */}
      {failed?.status === 409 && failed.text ? <p className="note" role="status">{failed.text}</p>
        : failed && <p className="note" role="alert">{failed.status === 400 ? BAD_ORG : 'The form could not be loaded. Try again.'}</p>}
      {form && (
        <form method="post" action={`${form.action}?state=${encodeURIComponent(form.state)}`} className="sec">
          <input type="hidden" name="manifest" value={form.manifest} />
          <div className="acts"><button type="submit" className="btn pri">Create the App on GitHub</button></div>
        </form>
      )}
    </main>
  );
}

// Back from GitHub: the code and state go to the control plane once, and the answer is the App and its install link. Anyone can make
// a return address, and a reload of this page after the App was made gets a refusal, so before any advice to delete the App the page
// asks for a form: refused, it shows the control plane's words; a form means nothing was saved. The code and state leave the address
// once the control plane has answered, but not when the sign-in or Access ended (the shell takes over) or nothing answered: a reload
// then sends them again.
type Failure = 'no_state' | 'expired' | 'bad' | 'server' | 'down' | 'sign_in'; // down: the machine did not answer, so the App may be saved
const CAUSE: Record<Exclude<Failure, 'down' | 'sign_in'>, string> = {
  no_state: 'The address GitHub sent you back to has no state, so it was not sent.',
  expired: `GitHub sent you back more than ${GITHUB_APP_SETUP_MS / 60_000} minutes after you started, or this page was opened twice.`,
  bad: 'The address GitHub sent you back to could not be used.',
  server: 'GitHub did not answer, gave an App other than the one asked for, or something failed on the machine.',
};

function Back({ code, state, again }: { code: string; state?: string; again(): void }) {
  const { api, today, reloadToday } = useApp();
  const name = agentName(today);
  const [made, setMade] = useState<AppMade>();
  const [saved, setSaved] = useState<string>(); // the control plane's words: the App is made, or a file is in the way
  const [failed, setFailed] = useState<Failure>();
  const sent = useRef(false); // the code works once: a second post would only be refused

  useEffect(() => {
    if (sent.current) return;
    sent.current = true;
    const answered = () => navigate(paths.githubApp, { replace: true }); // the code and state leave the address and the history
    const ended = (e: unknown) => e instanceof ApiError && (e.kind === 'signed-out' || e.kind === 'access');
    // A sign-in or Access that ended: Today loaded again sets the store's error, which brings sign-in or a reload for Access. If Today
    // loads after all, the page stays, and says what to do.
    const signIn = async () => { if (!(await reloadToday())) setFailed('sign_in'); };
    const unless = async (failure: Failure) => {
      answered();
      try { await api.appForm(null); setFailed(failure); } catch (f) {
        if (ended(f)) void signIn();
        else if (f instanceof ApiError && f.status === 409 && f.text) setSaved(f.text); else setFailed('down');
      }
    };
    if (!state) return void unless('no_state');
    api.finishApp({ code, state }).then((m) => { answered(); setMade(m); }, (e: unknown) => {
      const error = e instanceof ApiError ? e : new ApiError('server', 0);
      if (ended(error)) return void signIn(); // the address keeps the code, so a reload sends it again
      if (error.kind === 'down') return setFailed('down');
      void unless(error.status === 409 ? 'expired' : error.status >= 400 && error.status < 500 ? 'bad' : 'server');
    });
  }, [api, code, state, reloadToday]);

  const install = httpsOnly(made?.installUrl);
  const line = `Install it on the repos ${name} may work on`;
  return (
    <main className="page narrow">
      <header className="hello"><h1>{`${agentName(today, 'start')}'s GitHub App`}</h1></header>
      {!made && !saved && !failed && <p className="fine" role="status">Saving the App on the machine.</p>}
      {made && (
        <section className="sec">
          <p role="status">{`Made ${made.slug}, owned by ${made.owner}.`}</p>
          <p>{install ? <a href={install} target="_blank" rel="noopener noreferrer">{line}</a> : `${line}.`}</p>
          <p className="fine">{`${agentName(today, 'start')} restarts to use the App.`}</p>
        </section>
      )}
      {saved && <p className="note" role="status">{saved}</p>}
      {failed === 'down' && <p className="note" role="alert">The machine did not answer. Reload this page in a minute to see whether the App was saved.</p>}
      {failed === 'sign_in' && <p className="note" role="alert">Your sign-in was not accepted. Reload this page.</p>}
      {failed && failed !== 'down' && failed !== 'sign_in' && (
        <section className="sec">
          <p className="note" role="alert">{`${CAUSE[failed]} GitHub made the App, but ${name} cannot use it. Delete it in your GitHub settings, then start again.`}</p>
          <div className="acts"><button type="button" className="btn" onClick={again}>Start again</button></div>
        </section>
      )}
    </main>
  );
}
