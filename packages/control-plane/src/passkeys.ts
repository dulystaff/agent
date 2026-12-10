import { createHash, randomBytes } from 'node:crypto';
import { paths, STATUS, type AddPasskeyRequest, type Opened, type PasskeyOptionsRequest, type PasskeyView, type WebAuthnJSON } from '@dulystaff/contract';
import {
  generateRegistrationOptions, verifyAuthenticationResponse, verifyRegistrationResponse, type AuthenticationResponseJSON, type RegistrationResponseJSON,
} from '@simplewebauthn/server';
import type { Bus } from './bus.ts';
import { sha256hex } from './canonical.ts';
import type { Config } from './config.ts';
import { CHALLENGE_MS, PASSKEY_NAME_MAX, PENDING_PASSKEY_MS, SETUP_LINK_MS } from './constants.ts';
import { getState, setState, tx, type Db } from './db.ts';
import type { DecisionRow, Decisions, Shows } from './decisions.ts';
import { BadRequestError, HttpError, NotFoundError, ProofError, StaleError } from './errors.ts';
import type { Ledger } from './ledger.ts';
import type { Log } from './log.ts';
import type { Notices } from './notices.ts';
import type { Clock } from './ports.ts';

// A row of `passkeys`, as stored. Every row is a passkey that works, unless revoked: a passkey waiting for its Face ID card is not a row.
export interface PasskeyRow {
  id: number; credential_id: string; public_key: Uint8Array<ArrayBuffer>; counter: number; name: string; added_at: string;
  added_how: PasskeyView['addedHow']; last_used_at: string | null; revoked_at: string | null;
}
export type PasskeyConfig = Pick<Config, 'origin' | 'rpId' | 'agentName' | 'ownerName'>;

export interface Passkeys {
  setupLink(): string;
  registrationOptions(req: PasskeyOptionsRequest, sessionId: number | null): Promise<WebAuthnJSON>;
  register(req: AddPasskeyRequest, sessionId: number | null): Promise<PasskeyView | Opened>;
  list(): PasskeyView[]; // the active ones
  openRemoval(id: number): Opened;
  byCredential(id: string): PasskeyRow | null; // revoked ones too: the caller checks revoked_at
  allowed(): { id: string }[]; // the active passkeys, for WebAuthn options
  // The checks every signature passes, for sign-in and for Face ID: a known passkey that is not revoked, a valid signature over
  // `expectedChallenge`, the site's origin and rp ID, not framed by another origin, user verification, and a counter that does not go
  // back. Every failure is the same ProofError, which repeats nothing from the response or the library's message (that holds the challenge).
  verify(response: unknown, expectedChallenge: string | ((challenge: string) => boolean)): Promise<{ passkeyId: number; counter: number }>;
  recordUse(passkeyId: number, counter: number): void; // in the caller's transaction; refuses a passkey revoked since verify
  sweep(): void; // closes passkey cards that can no longer succeed; step-up calls it first, every state event (Lock down) runs it, and the timers may too
  whyDead(row: Pick<DecisionRow, 'kind' | 'action'>): string | null; // why a passkey card cannot succeed now; null when it can, or is another kind
}

const NOT_ACCEPTED = 'Face ID was not accepted for this passkey';
const LAST = 'you cannot remove your last passkey: add another one first';
const minutes = (ms: number) => `${ms / 60_000} minutes`;
const WAITED = `this new passkey waited more than ${minutes(PENDING_PASSKEY_MS)}: start again from the Passkeys page`;
// Never "approve it": an attacker may have added first, and the waiting card then holds the attacker's key under the owner's name.
const WAITING = 'a passkey is already waiting for approval. Approve it only if you started it and its key code matches the one your device showed. '
  + 'If you did not start it, use Lock down: that drops it. Signing out drops only one you started on this device.';
const ENDED = 'the session that made this passkey has ended: start again from the Passkeys page';
const OFFERED = 'a passkey with this key code was offered before: make a new one on your device'; // never the code: no hint for a grinder
// What to say about a credential that is stored already: added, or removed (a removed one never comes back).
const known = (row: Record<string, unknown>) => (row['revoked_at'] === null ? 'this passkey is added already' : 'this passkey was removed: make a new one on that device');

// What the owner compares on the card with what their device showed: the first 6 characters of the uppercase hex SHA-256 of the new
// credential ID's raw bytes, as "3F9 C2A". The site computes the same from the registration response's rawId.
export function keyCode(credentialId: Uint8Array): string {
  const h = createHash('sha256').update(credentialId).digest('hex').toUpperCase();
  return `${h.slice(0, 3)} ${h.slice(3, 6)}`;
}
// A new passkey waits in its card's action: the approval's challenge covers the action's hash, so Face ID approves exactly this key.
type AddAction = { passkey: 'add'; name: string; keyCode: string; credentialId: string; publicKey: string; counter: number; session: number; expiresAt: string };
type Action = AddAction | { passkey: 'remove'; id: number };
const card = (passkeyChange: Action['passkey'], title: string, why: string, undo: string): Shows =>
  ({ title, why, undo, options: [], evidence: [], risk: [], cost: null, links: [], githubReviewNeeded: false, repo: null, pr: null, passkeyChange });
// Control and format characters (which reorder text, hide in it or join it) and line and paragraph separators: none belongs in a name.
const BAD_CHARS = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u;

function checkName(v: unknown): string {
  const name = typeof v === 'string' ? v.trim() : '';
  if (!name || name.length > PASSKEY_NAME_MAX || BAD_CHARS.test(name)) throw new BadRequestError(`a passkey needs a name of 1 to ${PASSKEY_NAME_MAX} characters, with no control or invisible characters`);
  return name;
}

// A session that still counts (sessions s JOIN passkeys p): not ended, not expired, its passkey not revoked. Shared with sessions.ts.
export const LIVE_SESSION = 's.ended_at IS NULL AND s.expires_at > ? AND p.revoked_at IS NULL';
// For a session that ended while its request was on the way (Lock down, a setup-link add). Shared with stepup.ts.
export const sessionEnded = () => new HttpError(STATUS.session, 'session', 'this session has ended: sign in again');

// The library accepts crossOrigin: true when no top origin is given, so a page framed by another site is refused here. Unreadable counts as framed.
function framed(response: unknown): boolean {
  try {
    const data = (response as { response?: { clientDataJSON?: unknown } } | null)?.response?.clientDataJSON;
    return (JSON.parse(Buffer.from(String(data), 'base64url').toString('utf8')) as { crossOrigin?: unknown }).crossOrigin === true; // some browsers leave it out
  } catch { return true; }
}

// A new one-time link for the site's setup page, good for SETUP_LINK_MS. It replaces any link before it, and only the token's hash
// is stored. The token is in the fragment, which no request carries. Used by Passkeys and by the admin command.
export function newSetupLink(db: Db, origin: string, clock: Clock): string {
  const token = randomBytes(32).toString('base64url');
  setState(db, 'setup_token', { hash: sha256hex(token), expiresAt: new Date(clock.now() + SETUP_LINK_MS).toISOString() });
  return `${origin}${paths.setup}#token=${token}`;
}

// The owner's passkeys. The first comes from the setup link. Later ones are made first, by a signed-in session, and wait, inactive, on
// a Face ID card that names them, until a passkey the owner already has approves it. Removing one is a Face ID card too. Pending
// creation options live in memory, one set per setup link or per session, each good for one try within CHALLENGE_MS. Only the clone
// warning logs, and it names the passkey's row, never its credential ID.
export function createPasskeys(deps: { db: Db; config: PasskeyConfig; decisions: Decisions; ledger: Ledger; clock: Clock; notices: Notices; log: Log; bus: Bus }): Passkeys {
  const { db, config, decisions, ledger, clock, notices, log, bus } = deps;
  const iso = () => new Date(clock.now()).toISOString();
  const pending = new Map<string, { challenge: string; at: number }>(); // `setup:<token hash>` or `session:<id>`
  const byCredential = db.prepare('SELECT * FROM passkeys WHERE credential_id = ?');
  const byId = db.prepare('SELECT * FROM passkeys WHERE id = ?');
  const activeById = db.prepare('SELECT * FROM passkeys WHERE id = ? AND revoked_at IS NULL');
  const active = db.prepare('SELECT * FROM passkeys WHERE revoked_at IS NULL ORDER BY id');
  const activeCount = () => Number(db.prepare('SELECT count(*) n FROM passkeys WHERE revoked_at IS NULL').get()!['n']);
  const openCards = db.prepare("SELECT id, kind, action FROM decisions WHERE kind = 'passkey_change' AND state = 'open' ORDER BY id");
  // Any add card ever opened with this key code: approved, dropped or still waiting.
  const offeredCode = db.prepare("SELECT 1 FROM decisions WHERE kind = 'passkey_change' AND json_extract(action, '$.keyCode') = ?");
  const endSessions = db.prepare('UPDATE sessions SET ended_at = ? WHERE ended_at IS NULL');
  const liveSession = db.prepare(`SELECT 1 FROM sessions s JOIN passkeys p ON p.id = s.passkey WHERE s.id = ? AND ${LIVE_SESSION}`);
  const insert = db.prepare('INSERT INTO passkeys (credential_id, public_key, counter, name, added_at, added_how) VALUES (?, ?, ?, ?, ?, ?)');
  const revoke = db.prepare('UPDATE passkeys SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL');
  const touch = db.prepare('UPDATE passkeys SET counter = max(counter, ?), last_used_at = ? WHERE id = ? AND revoked_at IS NULL');
  const view = (r: PasskeyRow): PasskeyView => ({ id: r.id, name: r.name, addedAt: r.added_at, addedHow: r.added_how, lastUsedAt: r.last_used_at });
  const rows = () => active.all() as unknown as PasskeyRow[];
  const cards = () => openCards.all().map((r) => ({ id: Number(r['id']), kind: 'passkey_change' as const, action: String(r['action']), act: JSON.parse(String(r['action'])) as Action }));
  const waitingAdds = () => cards().flatMap((c) => (c.act.passkey === 'add' ? [c.act] : []));
  const fold = (n: string) => n.normalize('NFKC').toLowerCase();
  // One name per active passkey, compared as they read, so a card's name cannot pass for one you have. A waiting card blocks every add.
  function checkNameFree(name: string): void {
    if (rows().some((r) => fold(r.name) === fold(name))) throw new StaleError('another passkey has this name already: choose another name');
  }
  // One waiting add across every session, so there is never a second card to take for the owner's (a lookalike name and a ground key code
  // read the same). Call it in the transaction that opens a card: its sweep comes first, so a dead card blocks nothing.
  function checkNoneWaiting(): void {
    sweep();
    if (waitingAdds().length > 0) throw new StaleError(WAITING);
  }

  // The setup token's hash, while the link is the newest one and in time. Its use is in `register`, so a failed try leaves it working.
  function setupHash(token: unknown): string {
    const t = getState<{ hash: string; expiresAt: string }>(db, 'setup_token');
    const hash = typeof token === 'string' ? sha256hex(token) : '';
    if (!t || t.hash !== hash || clock.now() > Date.parse(t.expiresAt)) throw new ProofError('this setup link was used, has expired, or a newer one replaced it');
    return hash;
  }

  // Which set of options a request uses: its setup link's, or its own session's. Nobody else can take or replace them.
  function optionsKey(req: PasskeyOptionsRequest, sessionId: number | null): string {
    if (req.setupToken !== undefined) return `setup:${setupHash(req.setupToken)}`;
    if (sessionId === null) throw new HttpError(STATUS.session, 'session', 'sign in first, or open a setup link');
    return `session:${sessionId}`;
  }

  // The owner's entry in the ledger for a passkey change, in the caller's transaction.
  const record = (what: string, how: PasskeyView['addedHow'], undo: string, data: Record<string, unknown>) => ledger.append({ task: null, kind: 'owner', status: 'done',
    settles: null, body: { what, whoDecided: `${config.ownerName}, ${how === 'face_id' ? 'with Face ID' : 'with the one-time setup link'}`, decidedBy: 'owner',
      repo: null, agent: null, evidence: [], cost: null, undo, model: null, charter: null, base: null, head: null, data } });

  // Adds a working passkey and its ledger entry, in the caller's transaction. A credential already stored answers 409, never a 500.
  function add(a: { credentialId: string; publicKey: Uint8Array; counter: number; name: string }, how: PasskeyView['addedHow']): number {
    const stored = byCredential.get(a.credentialId);
    if (stored) throw new StaleError(known(stored));
    const id = Number(insert.run(a.credentialId, a.publicKey, a.counter, a.name, iso(), how).lastInsertRowid);
    record(`Passkey added: ${a.name}`, how, 'Remove it on the Passkeys page, with Face ID', { passkey: id });
    return id;
  }

  function whyDead(row: Pick<DecisionRow, 'kind' | 'action'>): string | null {
    if (row.kind !== 'passkey_change') return null;
    const act = JSON.parse(row.action) as Action;
    if (act.passkey === 'remove') return !activeById.get(act.id) ? 'this passkey was removed already' : activeCount() <= 1 ? LAST : null;
    const stored = byCredential.get(act.credentialId);
    if (stored) return known(stored);
    if (clock.now() > Date.parse(act.expiresAt)) return WAITED;
    return liveSession.get(act.session, iso()) ? null : ENDED;
  }

  function sweep(): void {
    for (const c of cards()) {
      const why = whyDead(c);
      if (why) decisions.close(c.id, why);
    }
  }
  // Lock down ends every session, then publishes the state: the cards those sessions left waiting close then, not at the next sweep.
  bus.subscribe((e) => { if (e.name === 'state') sweep(); });

  // Both kinds act at once, inside the approval's transaction, then use the approval up. Each checks again here what it checked when
  // its card opened: two removal cards approved one after the other must not leave no passkey, and a new passkey must still be in time,
  // not added yet, and its session must still count. A dead card gets the status and reason step-up gives for it.
  decisions.on('passkey_change', (row, approval) => {
    const why = whyDead(row);
    if (why) throw new StaleError(why);
    const act = JSON.parse(row.action) as Action;
    if (act.passkey === 'add') add({ ...act, publicKey: Buffer.from(act.publicKey, 'base64url') }, 'face_id');
    else revoke.run(iso(), act.id);
    decisions.markUsed(approval.id);
    sweep(); // a removal may leave other removal cards that can no longer succeed, and an add may make a duplicate card pointless
  });

  const passkeys: Passkeys = {
    setupLink: () => newSetupLink(db, config.origin, clock),
    async registrationOptions(req, sessionId) {
      const key = optionsKey(req, sessionId);
      let userId = getState<string>(db, 'webauthn_user_id');
      if (userId === null) { userId = randomBytes(16).toString('base64url'); setState(db, 'webauthn_user_id', userId); }
      const options = await generateRegistrationOptions({
        rpName: config.agentName, rpID: config.rpId, userName: 'owner', userID: Buffer.from(userId, 'base64url'), attestationType: 'none',
        authenticatorSelection: { residentKey: 'required', userVerification: 'required' }, excludeCredentials: passkeys.allowed(),
      });
      pending.set(key, { challenge: options.challenge, at: clock.now() });
      return { ...options };
    },
    async register(req, sessionId) {
      const name = checkName(req.name);
      const key = optionsKey(req, sessionId);
      const p = pending.get(key);
      pending.delete(key); // one try per set of options
      if (!p || clock.now() - p.at > CHALLENGE_MS) throw new ProofError('these options were used or have expired: ask for new ones');
      let info;
      try {
        const r = await verifyRegistrationResponse({ response: req.response as unknown as RegistrationResponseJSON, expectedChallenge: p.challenge,
          expectedOrigin: config.origin, expectedRPID: config.rpId, requireUserVerification: true });
        if (r.verified && r.registrationInfo.userVerified && r.registrationInfo.origin === config.origin && r.registrationInfo.rpID === config.rpId && !framed(req.response))
          info = r.registrationInfo;
      } catch { /* the library's message holds the challenge: refused below, saying nothing of it */ }
      if (!info) throw new ProofError('this passkey was not accepted: it must be made with Face ID or the device passcode, on this site');
      const c = { credentialId: info.credential.id, publicKey: info.credential.publicKey, counter: info.credential.counter, name };
      if (req.setupToken !== undefined) {
        return tx(db, () => {
          setupHash(req.setupToken); // again, inside the transaction that uses it up
          sweep();
          // The link proves access to the machine and is the recovery path. A waiting add (a stolen session's, say) never holds it up (the
          // review's S8), every site session ends, the stolen one too (the recovering owner has none), and the ledger says so. There is still
          // never more than one card. A refusal below rolls all of it back.
          const dropped = cards().filter((d) => d.act.passkey === 'add');
          for (const d of dropped) decisions.close(d.id, 'replaced by a setup-link add');
          const ended = Number(endSessions.run(iso()).changes);
          checkNameFree(name);
          setState(db, 'setup_token', null);
          const id = add(c, 'setup_link');
          const n = dropped.length;
          if (ended + n > 0) // the first setup has nothing to end or drop, and its add entry says it all
            record(`A setup link added a passkey, ended every site session, and dropped ${n} waiting passkey${n === 1 ? '' : 's'}`, 'setup_link', 'Sign in again with Face ID', { passkey: id, dropped: n });
          return view(byId.get(id) as unknown as PasskeyRow);
        });
      }
      const stored = byCredential.get(c.credentialId);
      if (stored) throw new StaleError(known(stored));
      const code = keyCode(Buffer.from(c.credentialId, 'base64url'));
      const action: AddAction = { passkey: 'add', name, keyCode: code, credentialId: c.credentialId, publicKey: Buffer.from(c.publicKey).toString('base64url'),
        counter: c.counter, session: sessionId!, expiresAt: new Date(clock.now() + PENDING_PASSKEY_MS).toISOString() };
      sweep(); // on its own, so a refusal below does not roll a dead card back onto Today
      return tx(db, () => {
        if (!liveSession.get(sessionId!, iso())) throw sessionEnded(); // its card would be dead at once
        checkNoneWaiting(); // never a second card, and never a replaced one
        // A key ground to the code of an earlier card, under a lookalike name, would read exactly like it, and the owner's device showed
        // that code (the reviews' S7 and S7c). A real device makes a new credential, with a new code, each time.
        if (offeredCode.get(code)) throw new StaleError(OFFERED);
        checkNameFree(name);
        return { decisionId: decisions.open({ kind: 'passkey_change', taskId: null, head: null, action, shows: card('add', `Add the passkey ${name}, key code ${code}`,
          `Approve only if you just added this passkey and this code matches the one your device showed. It will sign in and approve like your others. It waits ${minutes(PENDING_PASSKEY_MS)} for your Face ID, then it is dropped.`,
          'Remove it on the Passkeys page, with Face ID') }) };
      });
    },
    list: () => rows().map(view),
    openRemoval(id) {
      const key = activeById.get(id) as unknown as PasskeyRow | undefined;
      if (!key) throw new NotFoundError('no such passkey');
      if (activeCount() <= 1) throw new BadRequestError(LAST);
      return { decisionId: decisions.open({ kind: 'passkey_change', taskId: null, head: null, action: { passkey: 'remove', id } satisfies Action,
        shows: card('remove', `Remove the passkey ${key.name}`, 'It will no longer sign in or approve, and its sessions end. Removing one needs Face ID.',
          'Add a new passkey on that device, with Face ID') }) };
    },
    byCredential: (id) => (byCredential.get(id) as unknown as PasskeyRow | undefined) ?? null,
    allowed: () => rows().map((r) => ({ id: r.credential_id })),
    async verify(response, expectedChallenge) {
      const id = (response as { id?: unknown } | null)?.id;
      const key = typeof id === 'string' ? passkeys.byCredential(id) : null;
      if (!key || key.revoked_at !== null) throw new ProofError(NOT_ACCEPTED); // one message: an unknown and a removed passkey look the same
      let info;
      try {
        // The library is given counter 0, so it skips its own counter check: the check below runs only once the signature is known good.
        const r = await verifyAuthenticationResponse({ response: response as AuthenticationResponseJSON, expectedChallenge, expectedOrigin: config.origin,
          expectedRPID: config.rpId, requireUserVerification: true, credential: { id: key.credential_id, publicKey: key.public_key, counter: 0 } });
        const i = r.authenticationInfo;
        if (r.verified && i.userVerified && i.origin === config.origin && i.rpID === config.rpId && !framed(response)) info = i;
      } catch { /* the library's message holds the challenge: refused below, saying nothing of it */ }
      if (!info) throw new ProofError(NOT_ACCEPTED);
      if ((info.newCounter > 0 || key.counter > 0) && info.newCounter <= key.counter) {
        log.warn('a passkey signed with a counter that went back: it may have been copied', { passkey: key.id });
        notices.raise('passkey_clone', String(key.id),
          `The passkey ${key.name} signed with a lower count than before, so it may have been copied. If you did not expect this, remove it on the Passkeys page.`);
        throw new ProofError(NOT_ACCEPTED);
      }
      return { passkeyId: key.id, counter: info.newCounter };
    },
    recordUse(passkeyId, counter) {
      if (touch.run(counter, iso(), passkeyId).changes === 0) throw new ProofError('this passkey was removed');
    },
    sweep,
    whyDead,
  };
  return passkeys;
}
