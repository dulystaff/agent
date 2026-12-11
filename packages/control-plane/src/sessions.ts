import { randomBytes } from 'node:crypto';
import type { SignInRequest, WebAuthnJSON } from '@dulystaff/contract';
import { generateAuthenticationOptions } from '@simplewebauthn/server';
import { sha256hex } from './canonical.ts';
import type { Config } from './config.ts';
import { CHALLENGE_MS, SITE_SESSION_MS } from './constants.ts';
import { tx, type Db } from './db.ts';
import { LIVE_SESSION, type Passkeys } from './passkeys.ts';
import type { Clock } from './ports.ts';

export interface Sessions {
  signInOptions(): Promise<WebAuthnJSON>;
  signIn(req: SignInRequest): Promise<{ setCookie: string; sessionId: number }>;
  check(cookieHeader: string | undefined): { sessionId: number; passkeyId: number } | null;
  end(sessionId: number): void;
}

const COOKIE = '__Host-dulystaff';
const VALUE = new RegExp(`(?:^|;\\s*)${COOKIE}=([\\w-]{43})(?:;|$)`);
const ATTRIBUTES = 'Path=/; HttpOnly; Secure; SameSite=Strict';
export const SIGNED_OUT_COOKIE = `${COOKIE}=; ${ATTRIBUTES}; Max-Age=0`; // sign-out's Set-Cookie: the browser drops the cookie

// Site sessions: Face ID once, then a 12-hour cookie the page's scripts cannot read. Only the cookie's hash is stored. A session
// counts until it expires, is ended (sign out, Lock down), or its passkey is revoked. Sign-in challenges live in memory, each
// good once within CHALLENGE_MS. Nothing here logs.
export function createSessions(deps: { db: Db; config: Pick<Config, 'rpId'>; passkeys: Passkeys; clock: Clock }): Sessions {
  const { db, config, passkeys, clock } = deps;
  const iso = (ms = clock.now()) => new Date(ms).toISOString();
  const pending = new Map<string, number>(); // challenge -> when it was made
  const insert = db.prepare('INSERT INTO sessions (cookie_hash, passkey, created_at, expires_at) VALUES (?, ?, ?, ?)');
  const live = db.prepare(`SELECT s.id, s.passkey FROM sessions s JOIN passkeys p ON p.id = s.passkey WHERE s.cookie_hash = ? AND ${LIVE_SESSION}`);
  const endOne = db.prepare('UPDATE sessions SET ended_at = ? WHERE id = ? AND ended_at IS NULL');
  const inTime = (challenge: string) => {
    const at = pending.get(challenge);
    pending.delete(challenge); // one try
    return at !== undefined && clock.now() - at <= CHALLENGE_MS;
  };

  return {
    async signInOptions() {
      for (const [c, at] of pending) if (clock.now() - at > CHALLENGE_MS) pending.delete(c);
      const options = await generateAuthenticationOptions({ rpID: config.rpId, allowCredentials: [], userVerification: 'required' }); // every passkey is discoverable: none is named
      pending.set(options.challenge, clock.now());
      return { ...options };
    },
    async signIn(req) {
      const { passkeyId, counter } = await passkeys.verify(req?.response, inTime);
      const value = randomBytes(32).toString('base64url');
      const sessionId = tx(db, () => {
        passkeys.recordUse(passkeyId, counter);
        return Number(insert.run(sha256hex(value), passkeyId, iso(), iso(clock.now() + SITE_SESSION_MS)).lastInsertRowid);
      });
      return { setCookie: `${COOKIE}=${value}; ${ATTRIBUTES}; Max-Age=${SITE_SESSION_MS / 1000}`, sessionId };
    },
    check(cookieHeader) {
      const value = VALUE.exec(cookieHeader ?? '')?.[1];
      const row = value === undefined ? undefined : live.get(sha256hex(value), iso());
      return row ? { sessionId: Number(row['id']), passkeyId: Number(row['passkey']) } : null;
    },
    end(sessionId) {
      endOne.run(iso(), sessionId);
      passkeys.sweep(); // a passkey this session left waiting on a card is dropped with it
    },
  };
}
