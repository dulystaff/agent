import { createHash } from 'node:crypto';
import type { ApproveRequest, Sha, WebAuthnJSON } from '@dulystaff/contract';
import { generateAuthenticationOptions } from '@simplewebauthn/server';
import type { Config } from './config.ts';
import { CHALLENGE_MS } from './constants.ts';
import { tx, type Db } from './db.ts';
import type { DecisionRow, Decisions } from './decisions.ts';
import { NotFoundError, ProofError, StaleError } from './errors.ts';
import type { Passkeys } from './passkeys.ts';
import type { Clock } from './ports.ts';

export interface StepUp {
  challenge(decisionId: number, sessionId: number): Promise<WebAuthnJSON>;
  approve(decisionId: number, req: ApproveRequest, sessionId: number): Promise<void>;
}

// What a Face ID approval signs: SHA-256 over the card's nonce and its action hash, so it is good for that card's one action and head.
const bound = (nonce: string, actionHash: string) => createHash('sha256').update(Buffer.from(nonce, 'base64url')).update(Buffer.from(actionHash, 'hex')).digest();

// The Face ID check behind every irreversible approval (docs/design.md, "The front door", steps 1 to 5). The signature, origin,
// rp ID, user verification and revocation are checked here, and the challenge is checked first, so a used or late response costs no
// GitHub read. decisions.acceptVerifiedApproval checks the card and its challenge again and uses the challenge up, in the transaction
// that records the approval. So nothing here may set challenge_used. Nothing here logs.
export function createStepUp(deps: {
  db: Db; config: Pick<Config, 'rpId'>; decisions: Decisions; passkeys: Passkeys; clock: Clock; liveHead: (d: DecisionRow) => Promise<Sha | null>;
}): StepUp {
  const { db, config, decisions, passkeys, clock, liveHead } = deps;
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
    async challenge(decisionId, _sessionId) {
      openRow(decisionId);
      const { nonce, actionHash } = decisions.newChallengeNonce(decisionId); // a new nonce: any challenge before it is void
      return { ...(await generateAuthenticationOptions({ rpID: config.rpId, challenge: bound(nonce, actionHash), allowCredentials: passkeys.allowed(), userVerification: 'required' })) };
    },
    async approve(decisionId, req, sessionId) {
      const row = openRow(decisionId);
      if (row.challenge_used !== 0 || clock.now() - row.nonce_at > CHALLENGE_MS) throw new ProofError('no challenge is open for this card, or it has expired: try again');
      const { passkeyId, counter } = await passkeys.verify(req?.response, bound(row.nonce, row.action_hash).toString('base64url'));
      if (row.head !== null) { // step 5: the PR head now, from GitHub
        const head = await liveHead(row);
        if (head === null) throw new StaleError('the pull request could not be read from GitHub: try again'); // never refresh a card to no head
        if (head !== row.head) {
          decisions.refresh(decisionId, { head }); // a new nonce: this approval is void, and the card comes back for the new head
          throw new StaleError('the pull request has a new commit: the card is back for it');
        }
      }
      tx(db, () => {
        passkeys.recordUse(passkeyId, counter);
        decisions.acceptVerifiedApproval(decisionId, { passkeyId, signedResponse: JSON.stringify(req.response), sessionId, nonce: row.nonce });
      });
    },
  };
}
