import { createHash, randomBytes } from 'node:crypto';
import type { ApproveRequest, Sha, WebAuthnJSON } from '@dulystaff/contract';
import { generateAuthenticationOptions } from '@simplewebauthn/server';
import type { Config } from './config.ts';
import { CHALLENGE_MS } from './constants.ts';
import { tx, type Db } from './db.ts';
import { PROOF, type DecisionRow, type Decisions } from './decisions.ts';
import { NotFoundError, ProofError, StaleError } from './errors.ts';
import { LIVE_SESSION, sessionEnded, type Passkeys } from './passkeys.ts';
import type { Clock } from './ports.ts';

export interface StepUp {
  challenge(decisionId: number, sessionId: number): Promise<WebAuthnJSON>;
  approve(decisionId: number, req: ApproveRequest, sessionId: number): Promise<void>;
}

// What a Face ID approval signs: SHA-256 over a challenge's nonce and the card's action hash, so it is good for that card's one action.
// Finishing the GitHub App's setup signs the same, over its own action (app-setup.ts).
export const bound = (nonce: string, actionHash: string) => createHash('sha256').update(Buffer.from(nonce, 'base64url')).update(Buffer.from(actionHash, 'hex')).digest();

// The Face ID check behind every irreversible approval (docs/design.md, "The front door", steps 1 to 5). The signature, origin,
// rp ID, user verification and revocation are checked here, and the challenge is checked first, so a used or late response costs no
// GitHub read. Each session has its own challenge per card, so a stolen session asking for one never voids the owner's (the review's
// S7); a session's new challenge voids only its own one before. Each works once, within CHALLENGE_MS, and only while the card's nonce
// is the one it was made under, so a card that changed voids them all. A refused try leaves it for another. They live in memory, as
// sign-in's do, and expired ones are dropped at the next challenge. The approval is saved only if, at that moment, the challenge is
// still in time and the approving session still counts. Nothing here logs.
export function createStepUp(deps: {
  db: Db; config: Pick<Config, 'rpId'>; decisions: Decisions; passkeys: Passkeys; clock: Clock; liveHead: (d: DecisionRow) => Promise<Sha | null>;
}): StepUp {
  const { db, config, decisions, passkeys, clock, liveHead } = deps;
  const open = new Map<string, { nonce: string; cardNonce: string; at: number }>(); // `<card>:<session>`
  const liveSession = db.prepare(`SELECT 1 FROM sessions s JOIN passkeys p ON p.id = s.passkey WHERE s.id = ? AND ${LIVE_SESSION}`);
  // The card, while it can still be approved. A passkey card that can no longer succeed closes first, so it is never signed for,
  // and the refusal says why (a new passkey that waited too long, say) rather than only that the card is closed.
  const openRow = (id: number): DecisionRow => {
    passkeys.sweep();
    const row = decisions.get(id);
    if (!row) throw new NotFoundError('no such card');
    if (row.state !== 'open') throw new StaleError(passkeys.whyDead(row) ?? 'this card is no longer open: reload it');
    return row;
  };
  return {
    async challenge(decisionId, sessionId) {
      const row = openRow(decisionId);
      if (PROOF[row.kind] !== 'face_id') throw new ProofError('this card is answered with a tap');
      for (const [k, c] of open) if (clock.now() - c.at > CHALLENGE_MS) open.delete(k);
      const nonce = randomBytes(32).toString('base64url');
      open.set(`${decisionId}:${sessionId}`, { nonce, cardNonce: row.nonce, at: clock.now() });
      return { ...(await generateAuthenticationOptions({ rpID: config.rpId, challenge: bound(nonce, row.action_hash), allowCredentials: passkeys.allowed(), userVerification: 'required' })) };
    },
    async approve(decisionId, req, sessionId) {
      const row = openRow(decisionId);
      const key = `${decisionId}:${sessionId}`;
      const c = open.get(key);
      if (!c || c.cardNonce !== row.nonce || clock.now() - c.at > CHALLENGE_MS) throw new ProofError('no challenge is open for this card, or it has expired: try again');
      const { passkeyId, counter } = await passkeys.verify(req?.response, bound(c.nonce, row.action_hash).toString('base64url'));
      if (row.head !== null) { // step 5: the PR head now, from GitHub
        const head = await liveHead(row);
        if (head === null) throw new StaleError('the pull request could not be read from GitHub: try again'); // never refresh a card to no head
        if (head !== row.head) {
          decisions.refresh(decisionId, { head }); // a new nonce: this approval is void, and the card comes back for the new head
          throw new StaleError('the pull request has a new commit: the card is back for it');
        }
      }
      tx(db, () => { // checked again here, for what may have changed during the awaits above (a slow GitHub read, say)
        if (open.get(key) !== c) throw new ProofError('this challenge was used or replaced: try again');
        if (clock.now() - c.at > CHALLENGE_MS) throw new ProofError('the challenge has expired: try again'); // decisions cannot see it: its own challenge opens below
        if (!liveSession.get(sessionId, new Date(clock.now()).toISOString())) throw sessionEnded(); // Lock down, say
        if (decisions.get(decisionId)?.nonce !== c.cardNonce) throw new StaleError('this card has changed since the challenge: reload it');
        passkeys.recordUse(passkeyId, counter);
        // The card's challenge is opened with the nonce that was signed and used at once, so the approval keeps that nonce as evidence.
        decisions.newChallengeNonce(decisionId, c.nonce);
        decisions.acceptVerifiedApproval(decisionId, { passkeyId, signedResponse: JSON.stringify(req.response), sessionId, nonce: c.nonce });
      }); // used once: the card has moved on, and it opens again only through a refresh, with a new card nonce
    },
  };
}
