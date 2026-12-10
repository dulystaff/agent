// Passkeys: see, add and remove the passkeys that sign in and approve. Adding is one tap: the browser makes the passkey, the
// server keeps it waiting, and Face ID on a card (with a passkey you already have) activates exactly that one. Removing is
// Face ID on a card, then the change. Only one prompt may be open at a time, because a second one cancels the first.
import type { PasskeyView } from '@dulystaff/contract';
import { useCallback, useEffect, useRef, useState } from 'react';
import { ApiError } from '../api';
import { ApprovalSheet } from '../components/ApprovalSheet';
import { failed } from '../components/Sheet';
import { clock, minutesAgo, passkeyLabel } from '../format';
import { registerPasskey } from '../passkey';
import { useApp } from '../store';
import { madeError, NAME_MAX, notDone, type Said } from './passkeyLines';

// The card the owner is signing: for the new passkey (with the name it was given, and the passkeys listed before it) or for removing one.
type Card = { id: number } & ({ kind: 'add'; name: string; had: number[] } | { kind: 'remove'; passkey: PasskeyView });

const NOT_ACCEPTED: Said = { text: 'The passkey was not accepted, or it took too long. No passkey was added. Start again with Add a passkey.', alert: true };
const ALREADY: Said = { text: 'This passkey was already added, or its card waited too long and closed. Check the list. If it is not there, start again with Add a passkey.', alert: true };
const BAD_NAME: Said = { text: 'That name was not accepted. Try another name.', alert: true };
const CLOSED: Said = { text: 'That card closed before it was approved. No passkey was added. Start again with Add a passkey.', alert: true };
// A 401 means the session is gone and a 423 means the site is locked down: both change what the whole site shows.
const changesTheSite = (error: unknown) => error instanceof ApiError && (error.kind === 'signed-out' || error.status === 423);

// The contract's answers to adding a passkey: 422 (options used, expired or not this session's), 409 (added already, or the
// card closed) and 400 (a bad name). Anything else is the common line.
function addError(error: unknown): Said {
  if (error instanceof ApiError) {
    if (error.status === 422) return NOT_ACCEPTED;
    if (error.status === 409) return ALREADY;
    if (error.status === 400) return BAD_NAME;
  }
  return madeError(error);
}

function removeError(error: unknown): Said {
  const refused = error instanceof ApiError && error.kind === 'refused' && error.status !== 423; // what the page itself does not allow
  return { text: refused ? 'This passkey could not be removed. If it is your last one, add another first.' : failed(error, 'Nothing was removed.'), alert: true };
}

export function Passkeys() {
  const { api, today, reloadToday } = useApp();
  const [list, setList] = useState<PasskeyView[]>();
  const [loadFailed, setLoadFailed] = useState(false);
  const [name, setName] = useState('');
  const [busy, setBusy] = useState(false); // a call or a prompt is pending, or a card is open; the buttons stay off until it ends
  const [card, setCard] = useState<Card>();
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
  }
  function fail(line: Said, error?: unknown) {
    setSaid(line);
    if (changesTheSite(error)) void reloadToday();
    setBusy(false);
    void load();
  }

  // One tap: the browser prompt comes first, then the server keeps the new passkey waiting and opens its Face ID card.
  async function add(newName: string) {
    begin();
    try {
      const result = await registerPasskey(api, { name: newName });
      if (typeof result === 'object') {
        await reloadToday(); // the card arrives in Today.waiting
        setCard({ id: result.decisionId, kind: 'add', name: newName, had: list?.map((k) => k.id) ?? [] });
        return; // still busy: the card is open
      }
      if (result === 'done') { // a server that made the passkey active at once
        setName('');
        setSaid({ text: 'Passkey added.' });
        setBusy(false);
        void load();
      } else {
        fail(notDone(result));
      }
    } catch (e) {
      fail(addError(e), e);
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
    const next = await load();
    // Claim a change only when the list agrees.
    if (c.kind === 'add') {
      setName('');
      if (next?.some((k) => !c.had.includes(k.id))) setSaid({ text: 'Passkey added.' });
    } else if (next && !next.some((k) => k.id === c.passkey.id)) {
      setSaid({ text: `Removed ${c.passkey.name}.` });
    }
    setBusy(false);
  }

  // Not now leaves the card on Today. A card the server closed meanwhile (it waits 10 minutes) says so, and the new passkey is gone.
  function closeCard(c: Card) {
    if (c.kind === 'add' && !today?.waiting.some((d) => d.id === c.id)) { setSaid(CLOSED); void load(); }
    setCard(undefined);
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
  // A removal waiting on Today (one left open with Not now) could remove a second passkey if the page opened another card. An add card cannot.
  const changeWaiting = today?.waiting.some((d) => d.passkeyChange === 'remove') ?? false;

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
              <button type="button" className="btn sm danger" aria-label={`Remove ${k.name}`} disabled={busy || list.length < 2 || changeWaiting} onClick={() => void remove(k)}>Remove</button>
            </li>
          ))}
        </ul>
      )}
      {list?.length === 1 && <p className="fine">Add another passkey before you remove this one.</p>}
      {changeWaiting && <p className="fine">A passkey change is already waiting for Face ID on Today. Approve it there before you remove one.</p>}

      {said && <p className={said.alert ? 'note' : 'fine'} role={said.alert ? 'alert' : 'status'}>{said.text}</p>}

      <form className="sec" onSubmit={(e) => { e.preventDefault(); if (!busy && asked) void add(asked); }}>
        <label>Name this passkey
          <input type="text" name="name" autoComplete="off" maxLength={NAME_MAX} value={name} disabled={busy} onChange={(e) => setName(e.target.value)} />
        </label>
        <div className="acts"><button type="submit" className="btn pri" disabled={busy || !asked}>Add a passkey</button></div>
        <p className="fine">{`Adding or removing a passkey needs ${label} first.`}</p>
      </form>

      <div className="acts"><button type="button" className="btn quiet" onClick={() => void signOut()}>Sign out</button></div>

      {card && (
        <ApprovalSheet
          decision={today?.waiting.find((d) => d.id === card.id)}
          onClose={() => closeCard(card)}
          onApproved={() => void approved(card)}
        />
      )}
    </main>
  );
}
