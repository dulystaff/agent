// The GitHub App's page: where the owner makes the agent's GitHub App (path A), with GitHub's manifest flow. The control plane writes
// the manifest; the page posts it to GitHub in a real form, as GitHub's docs show it, with the state in the action's query. GitHub makes
// the App and sends the owner back here with ?code=...&state=..., which the page sends once to the control plane. The App's key is
// traded on the machine and never reaches the browser. Then the agent restarts with the App, and the owner installs it on GitHub.
import { paths, type AppMade, type AppManifestForm } from '@dulystaff/contract';
import { useEffect, useId, useRef, useState } from 'react';
import { ApiError, type ApiErrorKind } from '../api';
import { Link } from '../components/Link';
import { agentName, httpsOnly } from '../format';
import { useRoute } from '../routes';
import { useApp } from '../store';

const BAD_ORG = 'GitHub names an organization with letters, digits and hyphens. Check the name.';

export function GitHubApp() {
  const route = useRoute();
  return route.name === 'github_app' && route.code !== undefined ? <Back code={route.code} state={route.state ?? ''} /> : <Make />;
}

// Before GitHub: who owns the App, then the form that posts its manifest there.
function Make() {
  const { api, today } = useApp();
  const name = agentName(today);
  const [owner, setOwner] = useState<'account' | 'org'>('account');
  const [org, setOrg] = useState('');
  const [loaded, setLoaded] = useState<{ org: string | null; form: AppManifestForm }>();
  const [loading, setLoading] = useState(false);
  const [failed, setFailed] = useState<number>(); // the status of a form that did not load: 0 with no answer
  const newest = useRef(0);
  const orgId = useId();

  async function load(forOrg: string | null) {
    const mine = ++newest.current;
    setLoaded(undefined); setFailed(undefined); setLoading(true);
    try {
      const form = await api.appForm(forOrg);
      if (mine === newest.current) setLoaded({ org: forOrg, form });
    } catch (e) {
      if (mine === newest.current) setFailed(e instanceof ApiError ? e.status : 0);
    } finally {
      if (mine === newest.current) setLoading(false);
    }
  }
  useEffect(() => { void load(null); }, []); // once, for your account

  // The form goes out only for what is chosen now: an organization's name changed since its form loaded needs its own.
  const wanted = owner === 'account' ? null : org.trim();
  const form = loaded && loaded.org === wanted ? loaded.form : undefined;
  const problem = failed === undefined ? undefined : failed === 409 ? `${agentName(today, 'start')} already has a GitHub identity. There is nothing to make.`
    : failed === 400 ? BAD_ORG : 'The form could not be loaded. Try again.';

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
      {problem && <p className="note" role="alert">{problem}</p>}
      {form && (
        <form method="post" action={`${form.action}?state=${encodeURIComponent(form.state)}`} className="sec">
          <input type="hidden" name="manifest" value={form.manifest} />
          <div className="acts"><button type="submit" className="btn pri">Create the App on GitHub</button></div>
        </form>
      )}
    </main>
  );
}

// Back from GitHub: the code and state go to the control plane once, and the answer is the App's install link.
function Back({ code, state }: { code: string; state: string }) {
  const { api, today } = useApp();
  const name = agentName(today);
  const [made, setMade] = useState<AppMade>();
  const [failed, setFailed] = useState<ApiErrorKind>();
  const sent = useRef(false); // the code works once: a second post would only be refused

  useEffect(() => {
    if (sent.current) return;
    sent.current = true;
    api.finishApp({ code, state }).then(setMade, (e: unknown) => setFailed(e instanceof ApiError ? e.kind : 'server'));
  }, [api, code, state]);

  const cause = failed === 'down' ? 'The machine did not answer.'
    : failed === 'refused' || failed === 'stale' ? `GitHub sent you back more than 15 minutes after you started, the page was opened twice, or ${name} already has an App.`
    : 'GitHub did not answer, or something went wrong on the machine.';
  const problem = failed && `${cause} GitHub made the App, but ${name} cannot use it. Delete it in your GitHub settings, then start again.`;

  const install = httpsOnly(made?.installUrl);
  const line = `Install it on the repos ${name} may work on`;
  return (
    <main className="page narrow">
      <header className="hello"><h1>{`${agentName(today, 'start')}'s GitHub App`}</h1></header>
      {!made && !problem && <p className="fine" role="status">Saving the App on the machine.</p>}
      {made && (
        <section className="sec">
          <p role="status">The App is made.</p>
          <p>{install ? <a href={install} target="_blank" rel="noopener noreferrer">{line}</a> : `${line}.`}</p>
          <p className="fine">{`${agentName(today, 'start')} restarts to use the App.`}</p>
        </section>
      )}
      {problem && (
        <section className="sec">
          <p className="note" role="alert">{problem}</p>
          <div className="acts"><Link to={paths.githubApp} className="btn">Start again</Link></div>
        </section>
      )}
    </main>
  );
}
