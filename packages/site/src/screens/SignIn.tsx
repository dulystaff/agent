// Sign-in: what the site shows without a session. The mark, one heading, one button, and a line when it did not work.
// No top bar and no links: there is nothing to reach until the owner is in. An expired Cloudflare Access login is the
// shell's to show, so a refusal of that kind only has Today load again, and the shell sees it there.
import { useState } from 'react';
import { ApiError } from '../api';
import { Icon, Mark } from '../components/Icons';
import { passkeyLabel } from '../format';
import { signInWithPasskey } from '../passkey';
import { useApp } from '../store';
import { notDone, type Said } from './passkeyLines';

const NOT_ACCEPTED: Said = { text: 'Your passkey was not accepted. You are not signed in.', alert: true };
const DOWN: Said = { text: 'The machine does not answer. You are not signed in. Try again in a minute.', alert: true };
const OTHER: Said = { text: 'Something went wrong. You are not signed in. Try again.', alert: true };

// A 401 or a 422 is the server saying no to this passkey. It stays on this screen: the owner can try again.
function lineFor(error: unknown): Said {
  if (error instanceof ApiError) {
    if (error.kind === 'signed-out' || error.status === 422) return NOT_ACCEPTED;
    if (error.kind === 'down') return DOWN;
  }
  return OTHER;
}

export function SignIn() {
  const { api, reloadToday } = useApp();
  const [busy, setBusy] = useState(false); // while the prompt is open, a second one would cancel it
  const [said, setSaid] = useState<Said>();
  const label = passkeyLabel(navigator.userAgent, navigator.maxTouchPoints);

  async function signIn() {
    setBusy(true);
    setSaid(undefined);
    try {
      const outcome = await signInWithPasskey(api);
      if (outcome === 'done') {
        // The session is set; Today loads, and the shell shows it. A 401 even so means the session did not hold.
        if ((await reloadToday())?.kind === 'signed-out') setSaid(NOT_ACCEPTED);
      } else if (outcome === 'unsupported') setSaid(notDone(outcome));
      else if (outcome === 'cancelled') setSaid({ text: `${label[0]!.toUpperCase()}${label.slice(1)} was cancelled. You are not signed in.` }); // the owner's choice, not an error
      else setSaid(OTHER); // 'stale' is a card that moved, and a sign-in has no card
    } catch (e) {
      setSaid(lineFor(e));
      if (e instanceof ApiError && e.kind === 'access') void reloadToday();
    }
    setBusy(false);
  }

  return (
    <main className="page narrow pk">
      <div className="mark"><Mark /></div>
      <h1>Sign in</h1>
      <div className="acts">
        <button type="button" className="btn pri" disabled={busy} onClick={() => void signIn()}><Icon name="face" />Sign in with {label}</button>
      </div>
      {said && <p className={said.alert ? 'note' : 'fine'} role={said.alert ? 'alert' : 'status'}>{said.text}</p>}
    </main>
  );
}
