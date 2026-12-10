// Passkeys: see, add and remove the passkeys that sign in and approve. Adding or removing one is Face ID on a card first,
// then the change. Only one prompt may be open at a time, because a second one cancels the first.
import type { PasskeyView } from '@dulystaff/contract';
import { useCallback, useEffect, useRef, useState } from 'react';
import { ApiError } from '../api';
import { ApprovalSheet } from '../components/ApprovalSheet';
import { failed } from '../components/Sheet';
import { clock, minutesAgo, passkeyLabel, timeOfDay } from '../format';
import { registerPasskey } from '../passkey';
import { useApp } from '../store';
import { madeError, NAME_MAX, notDone, type Said } from './passkeyLines';

// The card the owner is signing: for a new passkey (with the name to give it) or for removing one.
type Card = { id: number } & ({ kind: 'add'; name: string } | { kind: 'remove'; passkey: PasskeyView });
// An approved add card. The contract gives 2 minutes from the approval to make the passkey, whatever happens in between.
type Approval = { name: string; decisionId: number; approvedAt: number };
const APPROVAL_MS = 2 * 60_000;
const until = (a: Approval) => timeOfDay(new Date(a.approvedAt + APPROVAL_MS).toISOString());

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
  const [ready, setReady] = useState<Approval>(); // the add card is approved; the owner's tap on Make the passkey starts the prompt
  const [said, setSaid] = useState<Said>();
  const latest = useRef(0);
  const makeButton = useRef<HTMLButtonElement>(null);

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

  // The window closes 2 minutes after the approval: the button goes, and the page says to start again.
  useEffect(() => {
    if (!ready) return;
    makeButton.current?.focus(); // the next tap is the one that starts the prompt
    const timer = setTimeout(() => { setReady(undefined); setSaid(STALE); }, Math.max(0, ready.approvedAt + APPROVAL_MS - Date.now()));
    return () => clearTimeout(timer);
  }, [ready]);

  // `keep` is the approval a second call goes on with; any other call drops it.
  function begin(keep?: Approval) {
    setBusy(true);
    setSaid(undefined);
    setReady(keep);
  }
  function fail(line: Said, error?: unknown) {
    setSaid(line);
    if (changesTheSite(error)) void reloadToday();
    setBusy(false);
    void load();
  }

  // Without an approval the server opens a Face ID card. With one it takes the passkey, within 2 minutes of the approval.
  async function add(newName: string, approval?: Approval) {
    begin(approval);
    try {
      const result = await registerPasskey(api, approval ? { name: newName, decisionId: approval.decisionId } : { name: newName });
      if (typeof result === 'object') {
        await reloadToday(); // the card arrives in Today.waiting
        setCard({ id: result.decisionId, kind: 'add', name: newName });
        return; // still busy: the card is open
      }
      if (result === 'done') {
        setName('');
        setReady(undefined);
        setSaid({ text: 'Passkey added.' });
        setBusy(false);
        void load();
      } else if (result === 'stale') {
        setReady(undefined);
        void reloadToday();
        fail(STALE);
      } else if (result === 'cancelled' && approval) {
        // The window runs from the approval, so the owner is told when it ends and not "2 minutes from now".
        if (Date.now() < approval.approvedAt + APPROVAL_MS) fail({ text: `${notDone(result).text} You can try again until ${until(approval)}.` });
        else { setReady(undefined); fail(STALE); }
      } else {
        fail(notDone(result));
      }
    } catch (e) {
      if (approval && e instanceof ApiError && e.status === 422) { // the contract's answer to an approval that is expired or not given
        setReady(undefined);
        void reloadToday();
        fail(STALE);
      } else {
        fail(madeError(e), e);
      }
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
    if (c.kind === 'add') {
      const approval = { name: c.name, decisionId: c.id, approvedAt: Date.now() };
      setReady(approval);
      setSaid({ text: `Approved. Make the passkey on this device before ${until(approval)}.` });
      setBusy(false);
      return;
    }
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
      {ready && (
        <div className="acts"><button ref={makeButton} type="button" className="btn pri" disabled={busy} onClick={() => void add(ready.name, ready)}>Make the passkey</button></div>
      )}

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
          onClose={() => { setCard(undefined); setBusy(false); }}
          onApproved={() => void approved(card)}
        />
      )}
    </main>
  );
}
