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
import { keyCodeFailed, keyFailed, LEFT_ON_DEVICE, leftOnDevice, madeError, NAME_MAX, notDone, withDeviceCode, type Said } from './passkeyLines';

// The card the owner is signing: for the add this tab started (kept in the store) or for removing a passkey.
type Card = { id: number } & ({ kind: 'add' } | { kind: 'remove'; passkey: PasskeyView });

const NOT_ACCEPTED: Said = { text: 'The passkey was not accepted, or it took too long. No passkey was added. Start again with Add a passkey.', alert: true };
const TAKEN: Said = { text: 'That name is already taken. Pick another name.', alert: true };
// The server also refuses a key code it has offered on an add card before (a fresh passkey makes a new code), so the cause list includes it.
const ALREADY = 'Nothing was added. This passkey is already added, its name is taken, another passkey is waiting for approval, or a passkey with this key code was offered before. Check the list and Today, then start again with Add a passkey: your device makes a new passkey each time.';
// The passkey the device just made has its own key code, and the card that waits has the code it was shown with: the two never match, so
// the owner is never asked to compare them. The owner approves that card only if they started it, by the code they saw then.
const WAITING_ELSEWHERE: Said = { text: 'It was not added: another passkey is already waiting for approval. Approve that one only if you started it and its code matches the code shown when you started it. If you did not start it, use Lock down, which drops it.', alert: true };
const TODAY_DOWN: Said = { text: 'Your passkey was made and is waiting for approval, but Today could not be loaded, so its card cannot be shown yet. Try Review the card in a moment.', alert: true };
const REMOVE_TODAY_DOWN: Said = { text: 'The card to remove this passkey is open, but Today could not be loaded, so it cannot be shown yet. Find it on Today in a moment.', alert: true };
const REVIEW_DOWN: Said = { text: 'Today could not be loaded, so the card cannot be shown. Try again in a moment.', alert: true };
const BAD_NAME: Said = { text: 'That name was not accepted. Try another name.', alert: true };
const CLOSED: Said = { text: 'That card closed or ran out of time, and your list shows no new passkey. Start again with Add a passkey.', alert: true };
const NOT_LISTED: Said = { text: 'Your approval was accepted, but the new passkey is not in the list. Reload the page to check before you try again.' };
// This tab started the add, so its card can be reviewed here.
const WAITING_HERE = 'A passkey is already waiting for approval. Review its card, or wait until it expires.';
// A 401 means the session is gone and a 423 means the site is locked down: both change what the whole site shows.
const changesTheSite = (error: unknown) => error instanceof ApiError && (error.kind === 'signed-out' || error.status === 423);

// The server folds names with NFKC and lower case (a fullwidth letter is the plain one); so does the page.
const same = (a: string, b: string) => a.normalize('NFKC').toLowerCase() === b.normalize('NFKC').toLowerCase();
// A new row proves the add only when it carries the name that was asked for: another session may add a passkey meanwhile.
const arrived = (list: PasskeyView[], started: StartedAdd) => list.some((k) => !started.had.includes(k.id) && same(k.name, started.name));

// The contract's answers to adding a passkey: 422 (options used, expired or not this session's), 409 and 400 (a bad name).
// A 409 is "a passkey waits already", "the name is taken", "added already" or "this key code was offered before", and it does not
// say which, so the page tells them apart by what it knows: the name is in the list, or an add card waits on Today. The name comes
// first: it is the one the owner can fix. The caller puts the key code the device made in front (withDeviceCode).
function addError(error: unknown, name: string, waiting: boolean, list: PasskeyView[] | undefined): Said {
  if (keyCodeFailed(error)) return keyFailed('Start again with Add a passkey.');
  if (error instanceof ApiError) {
    if (error.status === 422) return NOT_ACCEPTED;
    if (error.status === 400) return BAD_NAME;
    if (error.status === 409) {
      if (list?.some((k) => same(k.name, name))) return TAKEN;
      return waiting ? WAITING_ELSEWHERE : { text: ALREADY, alert: true };
    }
  }
  return madeError(error);
}

function removeError(error: unknown): Said {
  const refused = error instanceof ApiError && error.kind === 'refused' && error.status !== 423; // what the page itself does not allow
  return { text: refused ? 'This passkey could not be removed. If it is your last one, add another first.' : failed(error, 'Nothing was removed.'), alert: true };
}

export function Passkeys() {
  const { api, today, error, reloadToday, startedAdd: started, setStartedAdd: setStarted } = useApp();
  const [list, setList] = useState<PasskeyView[]>();
  const [loadFailed, setLoadFailed] = useState(false);
  const [name, setName] = useState('');
  const [busy, setBusy] = useState(false); // a call or a prompt is pending, or a card is open; the buttons stay off until it ends
  const [card, setCard] = useState<Card>();
  const [said, setSaid] = useState<Said>();
  const [left, setLeft] = useState(false); // the last failure came after the ceremony: the device may hold a passkey the site never saw
  const latest = useRef(0);
  // The card still waits while Today shows it, and while Today cannot be loaded: only a load that works and shows it gone says it closed.
  const waiting = started && (error || today?.waiting.some((d) => d.id === started.id)) ? started : undefined;
  const h1 = useRef<HTMLHeadingElement>(null);
  const status = useRef<HTMLParagraphElement>(null);
  const refocus = useRef(false);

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

  // A sheet puts focus back on what opened it. When that is gone or off (Review leaves with the card; Add and Remove are off while a
  // call runs), focus is nowhere: the status line takes it, or the heading until a status line comes.
  useEffect(() => {
    if (card) { refocus.current = true; return; }
    if (!refocus.current) return;
    const at = document.activeElement;
    if (at && at !== document.body && at !== h1.current && document.body.contains(at)) { refocus.current = false; return; }
    (status.current ?? h1.current)?.focus();
    if (status.current) refocus.current = false;
  }, [card, said]);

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
        const todayError = await reloadToday(); // the card arrives in Today.waiting
        setStarted({ id: result.decisionId, name: newName, had: known.map((k) => k.id), keyCode: result.keyCode }); // kept, whatever Today says
        if (todayError) { setBusy(false); setSaid(TODAY_DOWN); return; } // a sheet would say "This card has closed" about a card that waits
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
      fail(withDeviceCode(e, addError(e, newName, today?.waiting.some((d) => d.passkeyChange === 'add') ?? false, known)), e);
    }
  }

  async function remove(passkey: PasskeyView) {
    begin();
    try {
      const { decisionId } = await api.removePasskey(passkey.id);
      if (await reloadToday()) { setBusy(false); setSaid(REMOVE_TODAY_DOWN); return; } // a sheet would say "This card has closed" about a card that waits
      setCard({ id: decisionId, kind: 'remove', passkey });
    } catch (e) {
      fail(removeError(e), e);
    }
  }

  // Today that could not be loaded may be hiding the card, so it is loaded again first; the sheet then shows the card as it is.
  async function review(id: number) {
    if (busy) return;
    setBusy(true);
    setSaid(undefined);
    if (error && (await reloadToday())) { setBusy(false); setSaid(REVIEW_DOWN); return; }
    setCard({ id, kind: 'add' });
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
        <h1 ref={h1} tabIndex={-1}>Passkeys</h1>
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

      {said && <p ref={status} tabIndex={-1} className={said.alert ? 'note' : 'fine'} role={said.alert ? 'alert' : 'status'}>{said.text}</p>}
      {waiting && (
        <>
          {/* The sheet shows this line as the live one while it is open; announcing it twice would read it twice. */}
          <p className="note" role={card ? undefined : 'status'}>{keyCodeLine(waiting.keyCode)}</p>
          <p className="fine">{WAITING_HERE}</p>
          <div className="acts"><button type="button" className="btn" aria-disabled={busy || undefined} onClick={() => void review(waiting.id)}>Review the card</button></div>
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
