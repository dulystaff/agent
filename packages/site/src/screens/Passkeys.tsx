// Passkeys: see, add and remove the passkeys that sign in and approve. Adding or removing one is Face ID on a card first,
// then the change. Only one prompt may be open at a time, because a second one cancels the first.
import type { PasskeyView } from '@dulystaff/contract';
import { useCallback, useEffect, useRef, useState } from 'react';
import { ApiError } from '../api';
import { ApprovalSheet } from '../components/ApprovalSheet';
import { failed } from '../components/Sheet';
import { clock, minutesAgo, passkeyLabel } from '../format';
import { registerPasskey } from '../passkey';
import { useApp } from '../store';
import { madeError, notDone, type Said } from './passkeyLines';

// The card the owner is signing: for a new passkey (with the name to give it) or for removing one.
type Card = { id: number } & ({ kind: 'add'; name: string } | { kind: 'remove'; passkey: PasskeyView });

const STALE: Said = { text: 'This took too long, or the card changed. No passkey was made. Start again with Add a passkey.', alert: true };
// A 401 means the session is gone and a 423 means the site is locked down: both change what the whole site shows.
const changesTheSite = (error: unknown) => error instanceof ApiError && (error.kind === 'signed-out' || error.status === 423);

function removeError(error: unknown): Said {
  const refused = error instanceof ApiError && error.kind === 'refused' && error.status !== 423; // what the page itself does not allow
  return { text: refused ? 'This passkey could not be removed. If it is your last one, add another first.' : failed(error, 'Nothing was removed.'), alert: true };
}

export function Passkeys() {
  const { api, today, reloadToday } = useApp();
  const [list, setList] = useState<PasskeyView[]>();
  const [loadFailed, setLoadFailed] = useState(false);
  const [name, setName] = useState('');
  const [busy, setBusy] = useState(false); // a call or a prompt is pending; the buttons stay off until it ends
  const [card, setCard] = useState<Card>();
  const [retry, setRetry] = useState<{ name: string; decisionId: number }>(); // a cancelled prompt after Face ID: the approval is still good
  const [said, setSaid] = useState<Said>();
  const latest = useRef(0);

  // Only the newest load lands. The list is the server's, so every change ends by loading it again.
  const load = useCallback(async () => {
    const mine = ++latest.current;
    try {
      const next = await api.passkeys();
      if (mine !== latest.current) return undefined;
      setList(next);
      setLoadFailed(false);
      return next;
    } catch (e) {
      if (mine === latest.current) setLoadFailed(true);
      if (changesTheSite(e)) void reloadToday();
      return undefined;
    }
  }, [api, reloadToday]);
  useEffect(() => void load(), [load]);

  function begin() {
    setBusy(true);
    setSaid(undefined);
    setRetry(undefined);
  }
  function fail(line: Said, error?: unknown) {
    setSaid(line);
    if (changesTheSite(error)) void reloadToday();
    setBusy(false);
    void load();
  }

  // Without `decisionId` the server opens a Face ID card. With the approved card's id it takes the passkey, within 2 minutes.
  async function add(newName: string, decisionId?: number) {
    begin();
    try {
      const result = await registerPasskey(api, decisionId === undefined ? { name: newName } : { name: newName, decisionId });
      if (typeof result === 'object') {
        await reloadToday(); // the card arrives in Today.waiting
        setCard({ id: result.decisionId, kind: 'add', name: newName });
        return; // still busy: the card is open
      }
      if (result === 'done') {
        setName('');
        setSaid({ text: 'Passkey added.' });
        setBusy(false);
        void load();
      } else if (result === 'stale') {
        void reloadToday();
        fail(STALE);
      } else if (result === 'cancelled' && decisionId !== undefined) {
        setRetry({ name: newName, decisionId });
        fail({ text: `${notDone(result).text} You can try again within 2 minutes.` });
      } else {
        fail(notDone(result));
      }
    } catch (e) {
      fail(madeError(e), e);
    }
  }

  async function remove(passkey: PasskeyView) {
    begin();
    try {
      const { decisionId } = await api.removePasskey(passkey.id);
      await reloadToday();
      setCard({ id: decisionId, kind: 'remove', passkey });
    } catch (e) {
      fail(removeError(e), e);
    }
  }

  async function approved(c: Card) {
    setCard(undefined);
    if (c.kind === 'add') return add(c.name, c.id);
    const next = await load();
    if (next && !next.some((k) => k.id === c.passkey.id)) setSaid({ text: `Removed ${c.passkey.name}.` }); // claim it only when the list agrees
    setBusy(false);
  }

  async function signOut() {
    try {
      await api.signOut();
    } catch (e) {
      if (!(e instanceof ApiError && e.kind === 'signed-out')) return setSaid({ text: failed(e, 'You are still signed in.'), alert: true });
    }
    await reloadToday();
  }

  const now = new Date();
  const asked = name.trim();
  const label = passkeyLabel(navigator.userAgent, navigator.maxTouchPoints);

  return (
    <main className="page narrow pk">
      <header className="hello">
        <h1>Passkeys</h1>
        <p className="fine">Keep at least two: one on your phone, one on another device or a security key.</p>
      </header>

      {loadFailed && (
        <p className="note" role="alert">Could not load your passkeys. <button type="button" className="btn sm" onClick={() => void load()}>Try again</button></p>
      )}
      {list && (
        <ul className="ruled" aria-label="Your passkeys">
          {list.map((k) => (
            <li key={k.id} className="prow">
              <div>
                <b>{k.name}</b>
                <span className="fine">{`added ${clock(k.addedAt, now)}`}</span>
                <span className="fine">{k.lastUsedAt ? `last used ${minutesAgo(k.lastUsedAt, now)}` : 'Never used'}</span>
              </div>
              <button type="button" className="btn sm danger" aria-label={`Remove ${k.name}`} disabled={busy || list.length < 2} onClick={() => void remove(k)}>Remove</button>
            </li>
          ))}
        </ul>
      )}
      {list?.length === 1 && <p className="fine">Add another passkey before you remove this one.</p>}

      {said && <p className={said.alert ? 'note' : 'fine'} role={said.alert ? 'alert' : 'status'}>{said.text}</p>}
      {retry && (
        <div className="acts"><button type="button" className="btn" disabled={busy} onClick={() => void add(retry.name, retry.decisionId)}>Try again</button></div>
      )}

      <form className="sec" onSubmit={(e) => { e.preventDefault(); if (!busy && asked) void add(asked); }}>
        <label>Name this passkey
          <input type="text" name="name" autoComplete="off" value={name} disabled={busy} onChange={(e) => setName(e.target.value)} />
        </label>
        <div className="acts"><button type="submit" className="btn pri" disabled={busy || !asked}>Add a passkey</button></div>
        <p className="fine">{`Adding or removing a passkey needs ${label} first.`}</p>
      </form>

      <div className="acts"><button type="button" className="btn quiet" onClick={() => void signOut()}>Sign out</button></div>

      {card && (
        <ApprovalSheet
          decision={today?.waiting.find((d) => d.id === card.id)}
          onClose={() => { setCard(undefined); setBusy(false); }}
          onApproved={() => void approved(card)}
        />
      )}
    </main>
  );
}
