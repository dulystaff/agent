import { randomBytes } from 'node:crypto';
import { paths, STATUS, type AddPasskeyRequest, type Opened, type PasskeyOptionsRequest, type PasskeyView, type WebAuthnJSON } from '@dulystaff/contract';
import {
  generateRegistrationOptions, verifyAuthenticationResponse, verifyRegistrationResponse, type AuthenticationResponseJSON, type RegistrationResponseJSON,
} from '@simplewebauthn/server';
import { sha256hex } from './canonical.ts';
import type { Config } from './config.ts';
import { CHALLENGE_MS, SETUP_LINK_MS } from './constants.ts';
import { getState, setState, tx, type Db } from './db.ts';
import type { ApprovalRow, Decisions, Shows } from './decisions.ts';
import { BadRequestError, HttpError, NotFoundError, ProofError, StaleError } from './errors.ts';
import type { Ledger } from './ledger.ts';
import type { Clock } from './ports.ts';

// A row of `passkeys`, as stored.
export interface PasskeyRow {
  id: number; credential_id: string; public_key: Uint8Array<ArrayBuffer>; counter: number; name: string; added_at: string;
  added_how: PasskeyView['addedHow']; last_used_at: string | null; revoked_at: string | null;
}
export type PasskeyConfig = Pick<Config, 'origin' | 'rpId' | 'agentName' | 'ownerName'>;

export interface Passkeys {
  setupLink(): string;
  registrationOptions(req: PasskeyOptionsRequest, sessionId: number | null): Promise<WebAuthnJSON | Opened>;
  register(req: AddPasskeyRequest, sessionId: number | null): Promise<PasskeyView>;
  list(): PasskeyView[]; // the active ones
  openRemoval(id: number): Opened;
  byCredential(id: string): PasskeyRow | null; // revoked ones too: the caller checks revoked_at
  allowed(): { id: string }[]; // the active passkeys, for WebAuthn options
  // The checks every signature passes, for sign-in and for Face ID: a known passkey that is not revoked, a valid signature over
  // `expectedChallenge`, the site's origin and rp ID, and user verification. Every failure is the same ProofError, which repeats
  // nothing from the response or the library's message (that holds the challenge).
  verify(response: unknown, expectedChallenge: string | ((challenge: string) => boolean)): Promise<{ passkeyId: number; counter: number }>;
  recordUse(passkeyId: number, counter: number): void; // in the caller's transaction; refuses a passkey revoked since verify
}

const NOT_ACCEPTED = 'Face ID was not accepted for this passkey';
const LAST = 'you cannot remove your last passkey: add another one first';
type Action = { passkey: 'add' } | { passkey: 'remove'; id: number };
const card = (title: string, why: string, undo: string): Shows =>
  ({ title, why, undo, options: [], evidence: [], risk: [], cost: null, links: [], githubReviewNeeded: false });

// A new one-time link for the site's setup page, good for SETUP_LINK_MS. It replaces any link before it, and only the token's hash
// is stored. The token is in the fragment, which no request carries. Used by Passkeys and by the admin command.
export function newSetupLink(db: Db, origin: string, clock: Clock): string {
  const token = randomBytes(32).toString('base64url');
  setState(db, 'setup_token', { hash: sha256hex(token), expiresAt: new Date(clock.now() + SETUP_LINK_MS).toISOString() });
  return `${origin}${paths.setup}#token=${token}`;
}

// The owner's passkeys: the setup link, adding one later with Face ID, removing one with Face ID, and the signature checks
// sessions.ts and stepup.ts share. Pending registration challenges live in memory for CHALLENGE_MS. Nothing here logs.
export function createPasskeys(deps: { db: Db; config: PasskeyConfig; decisions: Decisions; ledger: Ledger; clock: Clock }): Passkeys {
  const { db, config, decisions, ledger, clock } = deps;
  const iso = () => new Date(clock.now()).toISOString();
  const pending = new Map<string, { challenge: string; at: number }>(); // `setup:<token hash>` or `decision:<id>`
  const byCredential = db.prepare('SELECT * FROM passkeys WHERE credential_id = ?');
  const byId = db.prepare('SELECT * FROM passkeys WHERE id = ?');
  const activeById = db.prepare('SELECT * FROM passkeys WHERE id = ? AND revoked_at IS NULL');
  const active = db.prepare('SELECT * FROM passkeys WHERE revoked_at IS NULL ORDER BY id');
  const activeCount = () => Number(db.prepare('SELECT count(*) n FROM passkeys WHERE revoked_at IS NULL').get()!['n']);
  const insert = db.prepare('INSERT INTO passkeys (credential_id, public_key, counter, name, added_at, added_how) VALUES (?, ?, ?, ?, ?, ?)');
  const revoke = db.prepare('UPDATE passkeys SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL');
  const touch = db.prepare('UPDATE passkeys SET counter = ?, last_used_at = ? WHERE id = ? AND revoked_at IS NULL');
  const view = (r: PasskeyRow): PasskeyView => ({ id: r.id, name: r.name, addedAt: r.added_at, addedHow: r.added_how, lastUsedAt: r.last_used_at });
  const rows = () => active.all() as unknown as PasskeyRow[];

  // The setup token's hash, while the link is the newest one and in time. Its use is in `register`, so a failed try leaves it working.
  function setupHash(token: unknown): string {
    const t = getState<{ hash: string; expiresAt: string }>(db, 'setup_token');
    const hash = typeof token === 'string' ? sha256hex(token) : '';
    if (!t || t.hash !== hash || clock.now() > Date.parse(t.expiresAt)) throw new ProofError('this setup link was used, has expired, or a newer one replaced it');
    return hash;
  }

  // The unused Face ID approval of an add card, within CHALLENGE_MS of its approval. Past that, the card closes, so starting again
  // opens a new one. Call it outside a transaction: the close must stay when the refusal is thrown.
  function approvalFor(decisionId: unknown): ApprovalRow {
    const row = Number.isSafeInteger(decisionId) ? decisions.get(decisionId as number) : null;
    if (!row || row.kind !== 'passkey_change' || (JSON.parse(row.action) as Action).passkey !== 'add') throw new ProofError('this card does not approve adding a passkey');
    const a = decisions.unusedApproval(row.id);
    if (!a) throw new ProofError('approve adding a passkey with Face ID first');
    if (clock.now() - Date.parse(a.checked_at) > CHALLENGE_MS) {
      decisions.close(row.id, 'the 2 minutes to add the passkey passed');
      throw new ProofError('the 2 minutes to add a passkey have passed: start again');
    }
    return a;
  }

  // Which way in a request uses: the setup link, an approved add card, or neither (null).
  function keyFor(req: PasskeyOptionsRequest): string | null {
    if (req.setupToken !== undefined && req.decisionId !== undefined) throw new BadRequestError('send a setup token or a card, not both');
    if (req.setupToken !== undefined) return `setup:${setupHash(req.setupToken)}`;
    if (req.decisionId !== undefined) return `decision:${approvalFor(req.decisionId).decision}`;
    return null;
  }

  // Removing acts at once, inside the approval's transaction. It checks the last passkey again here, not only when the card
  // opened: two removal cards approved one after the other would otherwise leave none. Adding leaves the approval for `register`.
  decisions.on('passkey_change', (row, approval) => {
    const act = JSON.parse(row.action) as Action;
    if (act.passkey !== 'remove') return;
    if (!activeById.get(act.id)) throw new StaleError('this passkey was removed already');
    if (activeCount() <= 1) throw new BadRequestError(LAST);
    revoke.run(iso(), act.id);
    decisions.markUsed(approval.id);
  });

  const passkeys: Passkeys = {
    setupLink: () => newSetupLink(db, config.origin, clock),
    async registrationOptions(req, sessionId) {
      const key = keyFor(req);
      if (key === null) {
        if (sessionId === null) throw new HttpError(STATUS.session, 'session', 'sign in first, or open a setup link');
        const add = { kind: 'passkey_change', taskId: null, head: null, action: { passkey: 'add' } satisfies Action,
          shows: card('Add a passkey', 'A new passkey can sign in and approve. Adding one needs Face ID with a passkey you have. You then have 2 minutes to make it.',
            'Remove it on the Passkeys page, with Face ID') } as const;
        const id = decisions.open(add); // a card still waiting for Face ID comes back as it is
        if (decisions.get(id)!.state !== 'approved') return { decisionId: id };
        decisions.close(id, 'a new start'); // an approval left unused would come back forever: a new start needs a new approval
        return { decisionId: decisions.open(add) };
      }
      let userId = getState<string>(db, 'webauthn_user_id');
      if (userId === null) { userId = randomBytes(16).toString('base64url'); setState(db, 'webauthn_user_id', userId); }
      const options = await generateRegistrationOptions({
        rpName: config.agentName, rpID: config.rpId, userName: 'owner', userID: Buffer.from(userId, 'base64url'), attestationType: 'none',
        authenticatorSelection: { residentKey: 'required', userVerification: 'required' }, excludeCredentials: passkeys.allowed(),
      });
      pending.set(key, { challenge: options.challenge, at: clock.now() });
      return { ...options };
    },
    async register(req, _sessionId) {
      const name = typeof req.name === 'string' ? req.name.trim() : '';
      if (!name) throw new BadRequestError('a passkey needs a name');
      const key = keyFor(req);
      if (key === null) throw new BadRequestError('adding a passkey needs a setup link or an approved card');
      const p = pending.get(key);
      pending.delete(key); // one try per set of options
      if (!p || clock.now() - p.at > CHALLENGE_MS) throw new ProofError('these options were used or have expired: ask for new ones');
      let info;
      try {
        const r = await verifyRegistrationResponse({ response: req.response as unknown as RegistrationResponseJSON, expectedChallenge: p.challenge,
          expectedOrigin: config.origin, expectedRPID: config.rpId, requireUserVerification: true });
        if (r.verified && r.registrationInfo.userVerified && r.registrationInfo.origin === config.origin && r.registrationInfo.rpID === config.rpId) info = r.registrationInfo;
      } catch { /* the library's message holds the challenge: refused below, saying nothing of it */ }
      if (!info) throw new ProofError('this passkey was not accepted: it must be made with Face ID or the device passcode, on this site');
      const approval = req.decisionId === undefined ? null : approvalFor(req.decisionId); // again, after the wait
      return tx(db, () => {
        if (approval) decisions.markUsed(approval.id); // throws if it was used meanwhile, which undoes the insert
        else { setupHash(req.setupToken); setState(db, 'setup_token', null); }
        const id = Number(insert.run(info.credential.id, info.credential.publicKey, info.credential.counter, name, iso(), approval ? 'face_id' : 'setup_link').lastInsertRowid);
        ledger.append({ task: null, kind: 'owner', status: 'done', settles: null, body: {
          what: `Passkey added: ${name}`, whoDecided: `${config.ownerName}, ${approval ? 'with Face ID' : 'with the one-time setup link'}`, decidedBy: 'owner',
          repo: null, agent: null, evidence: [], cost: null, undo: 'Remove it on the Passkeys page, with Face ID', model: null, charter: null, base: null, head: null,
          data: { passkey: id },
        } });
        return view(byId.get(id) as unknown as PasskeyRow);
      });
    },
    list: () => rows().map(view),
    openRemoval(id) {
      const key = activeById.get(id) as unknown as PasskeyRow | undefined;
      if (!key) throw new NotFoundError('no such passkey');
      if (activeCount() <= 1) throw new BadRequestError(LAST);
      return { decisionId: decisions.open({ kind: 'passkey_change', taskId: null, head: null, action: { passkey: 'remove', id } satisfies Action,
        shows: card(`Remove the passkey ${key.name}`, 'It will no longer sign in or approve, and its sessions end. Removing one needs Face ID.',
          'Add a new passkey on that device, with Face ID') }) };
    },
    byCredential: (id) => (byCredential.get(id) as unknown as PasskeyRow | undefined) ?? null,
    allowed: () => rows().map((r) => ({ id: r.credential_id })),
    async verify(response, expectedChallenge) {
      const id = (response as { id?: unknown } | null)?.id;
      const key = typeof id === 'string' ? passkeys.byCredential(id) : null;
      if (!key) throw new ProofError('this passkey is not one of yours');
      if (key.revoked_at !== null) throw new ProofError('this passkey was removed');
      try {
        const r = await verifyAuthenticationResponse({ response: response as AuthenticationResponseJSON, expectedChallenge, expectedOrigin: config.origin,
          expectedRPID: config.rpId, requireUserVerification: true, credential: { id: key.credential_id, publicKey: key.public_key, counter: key.counter } });
        const i = r.authenticationInfo;
        if (r.verified && i.userVerified && i.origin === config.origin && i.rpID === config.rpId) return { passkeyId: key.id, counter: i.newCounter };
      } catch { /* the library's message holds the challenge: refused below, saying nothing of it */ }
      throw new ProofError(NOT_ACCEPTED);
    },
    recordUse(passkeyId, counter) {
      if (touch.run(counter, iso(), passkeyId).changes === 0) throw new ProofError('this passkey was removed');
    },
  };
  return passkeys;
}
