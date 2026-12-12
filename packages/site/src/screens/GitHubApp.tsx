// The GitHub App's page: where the owner makes the agent's GitHub App (path A), with GitHub's manifest flow. The control plane writes
// the manifest; the page posts it to GitHub in a real form, as GitHub's docs show it, with the state in the action's query. GitHub makes
// the App and sends the owner back here with ?code=...&state=..., which the page sends once to the control plane, after the owner
// approves it with Face ID, and takes out of the address. The App's key is traded on the machine and never reaches the browser. Then the
// agent restarts with the App, and the owner installs it on GitHub.
import { APP_OTHER_ACCOUNT, APP_SETUP_EXPIRED, GITHUB_APP_SETUP_MS, paths, type AppMade, type AppManifestForm } from '@dulystaff/contract';
import { useEffect, useId, useRef, useState } from 'react';
import { ApiError } from '../api';
import { Icon } from '../components/Icons';
import { failed as failLine } from '../components/Sheet';
import { agentName, clock, httpsOnly, passkeyLabel } from '../format';
import { finishAppWithPasskey } from '../passkey';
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

// Back from GitHub: on load the page asks the control plane for a challenge, which opens no prompt. Its answer says what the setup is
// for, so the page can say it; refused, it says what happened instead (the App made, say, when this page is reloaded after the machine
// did not answer). Nothing is signed or saved until the owner approves with Face ID, which signs a fresh challenge bound to this setup's
// state. Then the code goes to the control plane once, and the answer is the App and its install link. Not now sends nothing: the code
// and state stay good until the state expires. Face ID that is cancelled or refused saves nothing and keeps the code for another try.
// Anyone can make a return address, and a reload of this page after the App was made gets a refusal, so before any advice to delete the
// App the page asks for a form: refused, it shows the control plane's words; a form means nothing was saved. A form replaces the state,
// so it is asked only once the code cannot be used. The code and state leave the address once the control plane has answered, but not
// when the sign-in or Access ended (the shell takes over) or nothing answered: a reload then brings the same step back.
type Failure = 'no_state' | 'expired' | 'bad' | 'server' | 'other_account' | 'down' | 'sign_in'; // down: the machine did not answer, so the App may be saved
const CAUSE: Record<Exclude<Failure, 'other_account' | 'down' | 'sign_in'>, string> = {
  no_state: 'The address GitHub sent you back to has no state, so it was not sent.',
  expired: `GitHub sent you back more than ${GITHUB_APP_SETUP_MS / 60_000} minutes after you started, or this page was opened twice.`,
  bad: 'The address GitHub sent you back to could not be used.',
  server: 'GitHub did not answer, gave an App other than the one asked for, or something failed on the machine.',
};

function Back({ code, state, again }: { code: string; state?: string; again(): void }) {
  const { api, today, reloadToday } = useApp();
  const name = agentName(today);
  const first = agentName(today, 'start'); // where the name starts a sentence
  const label = passkeyLabel(navigator.userAgent, navigator.maxTouchPoints);
  const askId = useId();
  const [setup, setSetup] = useState<{ org: string | null; startedAt: string }>(); // what this setup is for, from the challenge on load
  const [made, setMade] = useState<AppMade>();
  const [saved, setSaved] = useState<string>(); // the control plane's words: the App is made, or a file is in the way
  const [failed, setFailed] = useState<Failure>();
  const [busy, setBusy] = useState(false); // Face ID or the post is on its way: the code works once
  const [sending, setSending] = useState(false); // Face ID was given, and the post is on its way
  const [said, setSaid] = useState<string>(); // why nothing was saved, while the code still works
  const asked = useRef(false); // the load's question is asked once, even when an effect runs twice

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
  // A refusal of the challenge or the finish. Face ID refused, or Lock down: nothing was spent, so the code still works, and no form
  // may replace its state.
  const refused = (e: unknown) => {
    const error = e instanceof ApiError ? e : new ApiError('server', 0);
    if (ended(error)) return void signIn(); // the address keeps the code, so a reload brings this step back
    if (error.kind === 'down') return setFailed('down');
    if (error.status === 422 || error.status === 423) {
      if (error.status === 423) void reloadToday(); // the shell shows the locked screen
      return setSaid(failLine(error, 'Nothing was saved.'));
    }
    void unless(error.text === APP_OTHER_ACCOUNT ? 'other_account' : error.status === 409 ? 'expired' : error.status >= 400 && error.status < 500 ? 'bad' : 'server');
  };
  // On load, a refusal in the control plane's words needs no form: its expiry words mean nothing was saved (an App made or being saved
  // is refused first, in its own words), and a form would replace the state of a setup that is live elsewhere. Start again makes one.
  const loadRefused = (e: unknown) => {
    if (!(e instanceof ApiError && e.status === 409 && e.text)) return refused(e);
    answered();
    if (e.text === APP_SETUP_EXPIRED) setFailed('expired'); else setSaved(e.text);
  };
  useEffect(() => {
    if (asked.current) return;
    asked.current = true;
    if (!state) return void unless('no_state');
    api.appChallenge(state).then(({ org, startedAt }) => setSetup({ org, startedAt }), loadRefused);
  }, []); // once, for the address the page was opened with

  async function approve() {
    if (busy || !state) return;
    setBusy(true);
    setSaid(undefined);
    let outcome: Awaited<ReturnType<typeof finishAppWithPasskey>>;
    try {
      outcome = await finishAppWithPasskey(api, { code, state }, () => setSending(true));
    } catch (e) {
      setBusy(false); setSending(false);
      return refused(e);
    }
    setBusy(false); setSending(false);
    if (typeof outcome === 'object') { answered(); setMade(outcome); return; }
    if (outcome === 'stale') return void unless('expired'); // a 409 whose words could not be read
    setSaid(outcome === 'cancelled' ? `${label[0]!.toUpperCase()}${label.slice(1)} was cancelled. Nothing was saved.`
      : 'This browser cannot use passkeys. Open the site in Safari or Chrome on your phone.');
  }

  const install = httpsOnly(made?.installUrl);
  const line = `Install it on the repos ${name} may work on`;
  const open = !made && !saved && !failed;
  return (
    <main className="page narrow">
      <header className="hello"><h1>{`${first}'s GitHub App`}</h1></header>
      {state && open && !setup && <p className="fine" role="status">Checking this setup.</p>}
      {setup && open && (
        <section className="sec" aria-labelledby={askId}>
          {/* The App's own name is known only once GitHub hands it over, after Face ID: the page claims none before. */}
          <h2 id={askId}>{`Make the App you just made on GitHub ${name}'s GitHub identity`}</h2>
          <p>{`This setup is for ${setup.org === null ? 'your own GitHub account' : `the organization ${setup.org}`}, started at ${clock(setup.startedAt)}.`}</p>
          <p>{`Approve only if you started this setup and just made the App on GitHub. ${first} then acts on GitHub as this App.`}</p>
          {said && <p className="note" role="alert">{said}</p>}
          {sending && <p className="fine" role="status">Saving the App on the machine.</p>}
          <div className="acts">
            <span className="flag">Sign here</span>
            {/* aria-disabled, not disabled: a disabled button drops keyboard focus */}
            <button type="button" className="btn pri" aria-disabled={busy || undefined} onClick={() => void approve()}><Icon name="face" />Approve with {label}</button>
            <button type="button" className="btn quiet" onClick={() => navigate(paths.today)}>Not now</button>
          </div>
          <p className="fine">{`If you do nothing, nothing is saved. This works for ${GITHUB_APP_SETUP_MS / 60_000} minutes from when you started.`}</p>
        </section>
      )}
      {made && (
        <section className="sec">
          <p role="status">{`Made ${made.slug}, owned by ${made.owner}.`}</p>
          <p>{install ? <a href={install} target="_blank" rel="noopener noreferrer">{line}</a> : `${line}.`}</p>
          <p className="fine">{`${first} restarts to use the App.`}</p>
        </section>
      )}
      {saved && <p className="note" role="status">{saved}</p>}
      {failed === 'down' && <p className="note" role="alert">The machine did not answer. Reload this page in a minute to see whether the App was saved.</p>}
      {failed === 'sign_in' && <p className="note" role="alert">Your sign-in was not accepted. Reload this page.</p>}
      {failed && failed !== 'down' && failed !== 'sign_in' && (
        <section className="sec">
          <p className="note" role="alert">{failed === 'other_account' ? APP_OTHER_ACCOUNT
            : `${CAUSE[failed]} GitHub made the App, but ${name} cannot use it. Delete it in your GitHub settings, then start again.`}</p>
          <div className="acts"><button type="button" className="btn" onClick={again}>Start again</button></div>
        </section>
      )}
    </main>
  );
}
