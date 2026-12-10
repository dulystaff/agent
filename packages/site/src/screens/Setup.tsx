// Setup: the one-time page behind the link the installer gives the owner. It makes the first passkey on this device.
// The link is /setup#token=<token> and the route hands over the bare token. It goes to registerPasskey and nowhere else:
// it is not shown, not logged and not kept, and Sign in replaces the address so the used link is not in the history either.
// The owner has no session here, so no line sends them to Today.
import { useState } from 'react';
import { ApiError } from '../api';
import { Mark } from '../components/Icons';
import { passkeyLabel } from '../format';
import { registerPasskey } from '../passkey';
import { navigate } from '../routes';
import { useApp } from '../store';
import { deviceMade, keyCodeFailed, keyFailed, LEFT_ON_DEVICE, leftOnDevice, madeError, NAME_MAX, notDone, type Said } from './passkeyLines';

// The contract answers a used or expired link with 422 (a failed proof), and the server may use any other refusal too.
// The page cannot tell them from a passkey that failed its check, so the line owns up to both.
const EXPIRED: Said = { text: 'This link has expired or has been used, or your passkey was not accepted. Run the admin command on the machine for a new link.', alert: true };
const DOWN: Said = { text: 'The machine did not answer. Try again in a minute.', alert: true };
const OTHER: Said = { text: 'Something went wrong. No passkey was made. Try again.', alert: true };

// A 409 on a link: a passkey already waits for approval (a link cannot add one then), or this name is taken. The server answers it inside
// the transaction that would use the link up, so the link still works. The owner can only wait, change the name, or Lock down from a
// passkey they already have; the machine has an admin command for a new link, and no command to lock down.
const waitingLine = (error: unknown): Said => ({
  text: `${deviceMade(error)}It was not added, and this link still works. A passkey is already waiting for approval, so this link cannot add one now, or this name is taken. `
    + 'A waiting passkey runs out within 10 minutes: try again with this same link then, or use another name. If the link has expired by then, run the admin command on the machine for a new link. '
    + 'If this keeps happening, someone else may be adding passkeys: sign in with a passkey you already have and use Lock down, which drops a waiting one.',
  alert: true,
});

function lineFor(error: unknown): Said {
  if (keyCodeFailed(error)) return keyFailed('Try again with the same link.');
  if (error instanceof Error && error.name === 'InvalidStateError') return madeError(error);
  if (error instanceof ApiError) {
    if (error.status === 423) return madeError(error); // locked down
    if (error.status === 409) return waitingLine(error);
    if (error.kind === 'stale' || error.kind === 'refused') return EXPIRED;
    if (error.kind === 'down' || error.kind === 'server') return DOWN;
  }
  return OTHER;
}

export function Setup({ token }: { token: string }) {
  const { api } = useApp();
  const [name, setName] = useState('');
  const [busy, setBusy] = useState(false); // while the prompt is open, a second one would cancel it
  const [made, setMade] = useState(false);
  const [said, setSaid] = useState<Said>();
  const [left, setLeft] = useState(false); // the failure came after the ceremony: the device may hold a passkey the site never saw
  const label = passkeyLabel(navigator.userAgent, navigator.maxTouchPoints);
  const asked = name.trim();

  async function make() {
    setBusy(true);
    setSaid(undefined);
    setLeft(false);
    try {
      const result = await registerPasskey(api, { name: asked, setupToken: token });
      if (result === 'done') return setMade(true);
      // A setup link makes the passkey at once. A card to approve means the server did not take the link; a 409 is thrown, and lineFor says EXPIRED.
      setSaid(typeof result === 'object' ? EXPIRED : notDone(result));
    } catch (e) {
      setSaid(lineFor(e));
      setLeft(leftOnDevice(e));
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
            <input type="text" name="name" autoComplete="off" maxLength={NAME_MAX} value={name} disabled={busy} onChange={(e) => setName(e.target.value)} />
          </label>
          {said && <p className={said.alert ? 'note' : 'fine'} role={said.alert ? 'alert' : 'status'}>{said.text}</p>}
          {left && <p className="fine">{LEFT_ON_DEVICE}</p>}
          <div className="acts"><button type="submit" className="btn pri" disabled={busy || !asked}>Make a passkey with {label}</button></div>
        </form>
      )}
    </main>
  );
}
