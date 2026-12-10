// Setup: the one-time page behind the link the installer gives the owner. It makes the first passkey on this device.
// The link's token comes from the address (/setup#<token>). It goes to registerPasskey and nowhere else: it is not shown,
// not logged and not kept, and Sign in replaces the address so the used link is not in the history either.
import { useState } from 'react';
import { ApiError } from '../api';
import { Mark } from '../components/Icons';
import { passkeyLabel } from '../format';
import { registerPasskey } from '../passkey';
import { navigate } from '../routes';
import { useApp } from '../store';
import { madeError, notDone, type Said } from './passkeyLines';

const EXPIRED: Said = { text: 'This link has expired or has been used. Run the admin command on the machine for a new one.', alert: true };

export function Setup({ token }: { token: string }) {
  const { api } = useApp();
  const [name, setName] = useState('');
  const [busy, setBusy] = useState(false); // while the prompt is open, a second one would cancel it
  const [made, setMade] = useState(false);
  const [said, setSaid] = useState<Said>();
  const label = passkeyLabel(navigator.userAgent, navigator.maxTouchPoints);
  const asked = name.trim();
  // The contract writes the link as /setup#token=<token>, and the route hands over everything after the #.
  const setupToken = token.replace(/^token=/, '');

  async function make() {
    setBusy(true);
    setSaid(undefined);
    try {
      const result = await registerPasskey(api, { name: asked, setupToken });
      if (result === 'done') return setMade(true);
      // A setup link gets the prompt at once. A card to approve, or a moved card, means the server did not take the link.
      setSaid(typeof result === 'object' || result === 'stale' ? EXPIRED : notDone(result));
    } catch (e) {
      // A 400 or any other no from the server means the link; a lost answer, a lock down or a failed check is something else.
      const linkRefused = e instanceof ApiError && (e.kind === 'stale' || (e.kind === 'refused' && e.status !== 422 && e.status !== 423));
      setSaid(linkRefused ? EXPIRED : madeError(e));
    }
    setBusy(false);
  }

  return (
    <main className="page narrow pk">
      <div className="mark"><Mark /></div>
      <header className="hello">
        <h1>Make a passkey for this site</h1>
        <p className="fine">This link works once, for 15 minutes. Use the device you will approve with.</p>
      </header>
      {made ? (
        <section className="sec">
          <p role="status">Passkey added. Add a second one from the Passkeys page, on another device or a security key, for when this one is lost.</p>
          <div className="acts"><button type="button" className="btn pri" onClick={() => navigate('/', { replace: true })}>Sign in</button></div>
        </section>
      ) : (
        <form className="sec" onSubmit={(e) => { e.preventDefault(); if (!busy && asked) void make(); }}>
          <label>Name this passkey
            <input type="text" name="name" autoComplete="off" value={name} disabled={busy} onChange={(e) => setName(e.target.value)} />
          </label>
          {said && <p className={said.alert ? 'note' : 'fine'} role={said.alert ? 'alert' : 'status'}>{said.text}</p>}
          <div className="acts"><button type="submit" className="btn pri" disabled={busy || !asked}>Make a passkey with {label}</button></div>
        </form>
      )}
    </main>
  );
}
