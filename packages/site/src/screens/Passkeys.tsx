// Passkeys: see, add and remove the passkeys that sign in and approve. Adding is one tap: the browser makes the passkey, the
// server keeps it waiting, and Face ID on a card (with a passkey you already have) activates exactly that one. Removing is
// Face ID on a card, then the change. Only one prompt may be open at a time, because a second one cancels the first.
import type { PasskeyView } from '@dulystaff/contract';
import { useCallback, useEffect, useRef, useState } from 'react';
import { ApiError } from '../api';
import { ApprovalSheet } from '../components/ApprovalSheet';
import { failed } from '../components/Sheet';
import { clock, keyCodeLine, minutesAgo, passkeyLabel } from '../format';
import { registerPasskey } from '../passkey';
import { useApp, type StartedAdd } from '../store';
import { madeError, NAME_MAX, notDone, type Said } from './passkeyLines';

// The card the owner is signing: for the add this tab started (kept in the store) or for removing a passkey.
type Card = { id: number } & ({ kind: 'add' } | { kind: 'remove'; passkey: PasskeyView });

const NOT_ACCEPTED: Said = { text: 'The passkey was not accepted, or it took too long. No passkey was added. Start again with Add a passkey.', alert: true };
const TAKEN: Said = { text: 'That name is already taken. Pick another name.', alert: true };
const ALREADY = 'Nothing was added. This passkey is already added, its name is taken, or another passkey is waiting for approval. Check the list and Today, then start again with Add a passkey.';
const BAD_NAME: Said = { text: 'That name was not accepted. Try another name.', alert: true };
const CLOSED: Said = { text: 'That card closed or ran out of time, and your list shows no new passkey. Start again with Add a passkey.', alert: true };
const NOT_LISTED: Said = { text: 'Your approval was accepted, but the new passkey is not in the list. Reload the page to check before you try again.' };
const KEY_FAILED: Said = { text: 'Your device made the passkey, but its key code could not be worked out, so nothing was sent. Start again with Add a passkey.', alert: true };
// This tab started the add, so its card can be reviewed here. A 409 from an add this tab did not start points to Today instead, with the code to match.
const WAITING_HERE = 'A passkey is already waiting for approval. Review its card, or wait until it expires.';
const LEFT_ON_DEVICE = "Your device may keep a passkey this site never saw. You can delete it in your device's passkey settings.";
// A 401 means the session is gone and a 423 means the site is locked down: both change what the whole site shows.
const changesTheSite = (error: unknown) => error instanceof ApiError && (error.kind === 'signed-out' || error.status === 423);

// The server compares names in NFC and lower case; so does the page.
const same = (a: string, b: string) => a.normalize('NFC').toLowerCase() === b.normalize('NFC').toLowerCase();
// A new row proves the add only when it carries the name that was asked for: another session may add a passkey meanwhile.
const arrived = (list: PasskeyView[], started: StartedAdd) => list.some((k) => !started.had.includes(k.id) && same(k.name, started.name));

// An error that came after the ceremony: the device made the passkey, so registerPasskey kept its key code on the error (or, when the
// code could not be worked out, named it). Such a passkey may stay on the device without the site ever seeing it.
const keyCodeOf = (error: unknown): string | undefined => (error instanceof Error && 'keyCode' in error && typeof error.keyCode === 'string' ? error.keyCode : undefined);
const keyCodeFailed = (error: unknown) => error instanceof Error && error.name === 'KeyCodeError';
const leftOnDevice = (error: unknown) => keyCodeOf(error) !== undefined || keyCodeFailed(error);

// The contract's answers to adding a passkey: 422 (options used, expired or not this session's), 409 and 400 (a bad name).
// A 409 is "a passkey waits already", "the name is taken" or "added already", and it does not say which, so the page tells them
// apart by what it knows: the name is in the list, or an add card waits on Today. The name comes first: it is the one the owner can fix.
// A waiting card the page did not start gets the key code the device made, to match against that card's. Anything else is the common line.
function addError(error: unknown, name: string, waiting: boolean, list: PasskeyView[] | undefined): Said {
  if (keyCodeFailed(error)) return KEY_FAILED;
  if (error instanceof ApiError) {
    if (error.status === 422) return NOT_ACCEPTED;
    if (error.status === 400) return BAD_NAME;
    if (error.status === 409) {
      if (list?.some((k) => same(k.name, name))) return TAKEN;
      const code = keyCodeOf(error);
      const made = code ? `Your device just made a passkey with key code ${code}. ` : '';
      if (waiting) return { text: `${made}A passkey is already waiting for approval. Approve it only if you started it and its key code matches this one. If the codes differ, you did not start it: use Lock down, which drops it. Signing out drops only a passkey you started on this device.`, alert: true };
      return { text: `${made}${ALREADY}`, alert: true };
    }
  }
  return madeError(error);
}

function removeError(error: unknown): Said {
  const refused = error instanceof ApiError && error.kind === 'refused' && error.status !== 423; // what the page itself does not allow
  return { text: refused ? 'This passkey could not be removed. If it is your last one, add another first.' : failed(error, 'Nothing was removed.'), alert: true };
}

export function Passkeys() {
  const { api, today, reloadToday, startedAdd: started, setStartedAdd: setStarted } = useApp();
  const [list, setList] = useState<PasskeyView[]>();
  const [loadFailed, setLoadFailed] = useState(false);
  const [name, setName] = useState('');
  const [busy, setBusy] = useState(false); // a call or a prompt is pending, or a card is open; the buttons stay off until it ends
  const [card, setCard] = useState<Card>();
  const [said, setSaid] = useState<Said>();
  const [left, setLeft] = useState(false); // the last failure came after the ceremony: the device may hold a passkey the site never saw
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
  // ended). Only the list can say which, and only a new row with the asked name counts as added. Add is on again.
  useEffect(() => {
    if (!started || card || !today || waiting) return;
    setStarted(undefined);
    void load().then((next) => {
      if (!next) return;
      const added = arrived(next, started);
      if (added) setName('');
      setSaid(added ? { text: 'Passkey added.' } : CLOSED);
    });
  }, [today, started, card, waiting, load, setStarted]);

  function begin() {
    setBusy(true);
    setSaid(undefined);
    setLeft(false);
  }
  function fail(line: Said, error?: unknown) {
    setSaid(line);
    if (changesTheSite(error)) void reloadToday();
    setBusy(false);
    void load();
  }

  // One tap: the browser prompt comes first, then the server keeps the new passkey waiting and opens its Face ID card.
  async function add(newName: string, known: PasskeyView[]) { // the list is there: without it nothing could prove the passkey was added
    begin();
    try {
      const result = await registerPasskey(api, { name: newName });
      if (typeof result === 'object') {
        await reloadToday(); // the card arrives in Today.waiting
        setStarted({ id: result.decisionId, name: newName, had: known.map((k) => k.id), keyCode: result.keyCode });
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
      setLeft(leftOnDevice(e));
      fail(addError(e, newName, today?.waiting.some((d) => d.passkeyChange === 'add') ?? false, known), e);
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
    // Claim a change only when the list agrees; when it cannot be loaded the page says that, and claims nothing.
    if (c.kind === 'add') {
      if (started && next) {
        if (arrived(next, started)) { setName(''); setSaid({ text: 'Passkey added.' }); } else setSaid(NOT_LISTED);
      }
    } else if (next && !next.some((k) => k.id === c.passkey.id)) {
      setSaid({ text: `Removed ${c.passkey.name}.` });
    }
    setBusy(false);
  }

  // Not now leaves the card on Today. If it is gone from Today, the effect above looks at the list and says what happened.
  function closeCard() {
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
      {changeWaiting && <p className="fine">A passkey change is already waiting for Face ID on Today. Approve it there only if you started it, then remove a passkey.</p>}

      {said && <p className={said.alert ? 'note' : 'fine'} role={said.alert ? 'alert' : 'status'}>{said.text}</p>}
      {waiting && (
        <>
          {/* The sheet shows this line as the live one while it is open; announcing it twice would read it twice. */}
          <p className="note" role={card ? undefined : 'status'}>{keyCodeLine(waiting.keyCode)}</p>
          <p className="fine">{WAITING_HERE}</p>
          <div className="acts"><button type="button" className="btn" disabled={busy} onClick={() => { setBusy(true); setSaid(undefined); setCard({ id: waiting.id, kind: 'add' }); }}>Review the card</button></div>
        </>
      )}
      {left && <p className="fine">{LEFT_ON_DEVICE}</p>}

      <form className="sec" onSubmit={(e) => { e.preventDefault(); if (!busy && asked && !waiting && list) void add(asked, list); }}>
        <label>Name this passkey
          <input type="text" name="name" autoComplete="off" maxLength={NAME_MAX} value={name} disabled={busy} onChange={(e) => setName(e.target.value)} />
        </label>
        <div className="acts"><button type="submit" className="btn pri" disabled={busy || !asked || !!waiting || !list}>Add a passkey</button></div>
        <p className="fine">{`Adding or removing a passkey needs ${label} first.`}</p>
      </form>

      <div className="acts"><button type="button" className="btn quiet" onClick={() => void signOut()}>Sign out</button></div>

      {card && (
        <ApprovalSheet
          decision={today?.waiting.find((d) => d.id === card.id)}
          onClose={closeCard}
          onApproved={() => void approved(card)}
        />
      )}
    </main>
  );
}
