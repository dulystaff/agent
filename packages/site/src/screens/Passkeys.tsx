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

// The add this page started, while its card waits on Today: the card's number, the passkeys listed before it, and the new
// passkey's key code. One waiting add per session is all the server takes, so this turns Add off.
type Started = { id: number; had: number[]; keyCode: string };
// The card the owner is signing: for that new passkey or for removing one.
type Card = { id: number } & ({ kind: 'add' } | { kind: 'remove'; passkey: PasskeyView });

const NOT_ACCEPTED: Said = { text: 'The passkey was not accepted, or it took too long. No passkey was added. Start again with Add a passkey.', alert: true };
const WAITING: Said = { text: 'A passkey is already waiting for approval. Approve it on Today, or wait until it expires.', alert: true };
const TAKEN: Said = { text: 'That name is already taken. Pick another name.', alert: true };
const ALREADY: Said = { text: 'Nothing was added. This passkey is already added, its name is taken, or another passkey is waiting for approval. Check the list and Today, then start again with Add a passkey.', alert: true };
const BAD_NAME: Said = { text: 'That name was not accepted. Try another name.', alert: true };
const CLOSED: Said = { text: 'That card closed before it was approved. No passkey was added. Start again with Add a passkey.', alert: true };
const keyLine = (code: string) => `Your new passkey's key code is ${code}. Approve the card only if it shows the same code.`;
// A 401 means the session is gone and a 423 means the site is locked down: both change what the whole site shows.
const changesTheSite = (error: unknown) => error instanceof ApiError && (error.kind === 'signed-out' || error.status === 423);

// The contract's answers to adding a passkey: 422 (options used, expired or not this session's), 409 and 400 (a bad name).
// A 409 is "already added", "a passkey waits already" or "the name is taken", and it does not say which, so the page tells them
// apart by what it knows: a waiting add card on Today, or a passkey of that name in the list. Anything else is the common line.
function addError(error: unknown, name: string, waiting: boolean, list: PasskeyView[] | undefined): Said {
  if (error instanceof ApiError) {
    if (error.status === 422) return NOT_ACCEPTED;
    if (error.status === 400) return BAD_NAME;
    if (error.status === 409) {
      if (waiting) return WAITING;
      return list?.some((k) => k.name.toLowerCase() === name.toLowerCase()) ? TAKEN : ALREADY;
    }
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
  const [started, setStarted] = useState<Started>();
  const [said, setSaid] = useState<Said>();
  const latest = useRef(0);
  const waiting = started && today?.waiting.some((d) => d.id === started.id) ? started : undefined; // its card is still on Today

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

  // The card left Today while no sheet is open: approved on another device, or closed by the server (10 minutes, or its session
  // ended). The list says which, and Add is on again.
  useEffect(() => {
    if (!started || card || !today || waiting) return;
    setStarted(undefined);
    void load().then((next) => {
      if (!next) return;
      const added = next.some((k) => !started.had.includes(k.id));
      if (added) setName('');
      setSaid(added ? { text: 'Passkey added.' } : CLOSED);
    });
  }, [today, started, card, waiting, load]);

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
        setStarted({ id: result.decisionId, had: list?.map((k) => k.id) ?? [], keyCode: result.keyCode });
        setCard({ id: result.decisionId, kind: 'add' });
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
      fail(addError(e, newName, today?.waiting.some((d) => d.passkeyChange === 'add') ?? false, list), e);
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
    setStarted(undefined);
    const next = await load();
    // Claim a change only when the list agrees.
    if (c.kind === 'add') {
      setName('');
      if (started && next?.some((k) => !started.had.includes(k.id))) setSaid({ text: 'Passkey added.' });
    } else if (next && !next.some((k) => k.id === c.passkey.id)) {
      setSaid({ text: `Removed ${c.passkey.name}.` });
    }
    setBusy(false);
  }

  // Not now leaves the card on Today. A card the server closed meanwhile (it waits 10 minutes) says so, and the new passkey is gone.
  function closeCard(c: Card) {
    if (c.kind === 'add' && !today?.waiting.some((d) => d.id === c.id)) { setStarted(undefined); setSaid(CLOSED); void load(); }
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
      {waiting && (
        <>
          <p className="note" role="status">{keyLine(waiting.keyCode)}</p>
          <p className="fine">{WAITING.text}</p>
        </>
      )}

      <form className="sec" onSubmit={(e) => { e.preventDefault(); if (!busy && asked && !waiting) void add(asked); }}>
        <label>Name this passkey
          <input type="text" name="name" autoComplete="off" maxLength={NAME_MAX} value={name} disabled={busy} onChange={(e) => setName(e.target.value)} />
        </label>
        <div className="acts"><button type="submit" className="btn pri" disabled={busy || !asked || !!waiting}>Add a passkey</button></div>
        <p className="fine">{`Adding or removing a passkey needs ${label} first.`}</p>
      </form>

      <div className="acts"><button type="button" className="btn quiet" onClick={() => void signOut()}>Sign out</button></div>

      {card && (
        <ApprovalSheet
          decision={today?.waiting.find((d) => d.id === card.id)}
          note={card.kind === 'add' && started ? keyLine(started.keyCode) : undefined}
          onClose={() => closeCard(card)}
          onApproved={() => void approved(card)}
        />
      )}
    </main>
  );
}
