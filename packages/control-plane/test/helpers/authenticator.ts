import { createHash, generateKeyPairSync, randomBytes, sign, type KeyObject } from 'node:crypto';
import type { Opened, PasskeyView, Sha, WebAuthnJSON } from '@dulystaff/contract';
import { createBus } from '../../src/bus.ts';
import type { Db } from '../../src/db.ts';
import { createDecisions } from '../../src/decisions.ts';
import { createLedger } from '../../src/ledger.ts';
import type { Log } from '../../src/log.ts';
import { createNotices } from '../../src/notices.ts';
import { createPasskeys } from '../../src/passkeys.ts';
import { createSessions } from '../../src/sessions.ts';
import { createStepUp } from '../../src/stepup.ts';
import { fakeClock } from './clock.ts';
import { tempDb } from './db.ts';

export const ORIGIN = 'https://otto.example.com';
export const RP_ID = 'otto.example.com';

type Cbor = number | string | Uint8Array | Map<number | string, Cbor>;
// The few CBOR shapes WebAuthn needs here: whole numbers, byte strings, text and maps.
function cbor(v: Cbor): Buffer {
  const head = (major: number, n: number) =>
    Buffer.from(n < 24 ? [(major << 5) | n] : n < 256 ? [(major << 5) | 24, n] : [(major << 5) | 25, n >> 8, n & 255]);
  if (typeof v === 'number') return v >= 0 ? head(0, v) : head(1, -1 - v);
  if (typeof v === 'string') return Buffer.concat([head(3, Buffer.byteLength(v)), Buffer.from(v)]);
  if (v instanceof Uint8Array) return Buffer.concat([head(2, v.length), v]);
  return Buffer.concat([head(5, v.size), ...[...v].flatMap(([k, x]) => [cbor(k), cbor(x)])]);
}

const b64 = (b: Uint8Array) => Buffer.from(b).toString('base64url');
const sha256 = (b: Uint8Array | string) => createHash('sha256').update(b).digest();
const UP = 0x01, UV = 0x04, AT = 0x40;

// forged: signed by another key, under the registered passkey's credential ID. counter: the count to sign with, instead of the next one.
// again: register the credential made before once more, instead of a new one. id: register a new credential with this ID, for a known key code.
export interface Tamper { uv?: boolean; origin?: string; rpId?: string; unknownCredential?: boolean; forged?: boolean; crossOrigin?: boolean; counter?: number; again?: boolean; id?: Buffer }
interface Credential { id: Buffer; key: KeyObject; counter: number; cose: Buffer; userHandle?: string }

function newCredential(id: Buffer = randomBytes(16)): Credential {
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const { x, y } = publicKey.export({ format: 'jwk' });
  // COSE EC2 key: kty 2, alg -7 (ES256), crv 1 (P-256), x, y
  const cose = cbor(new Map<number, Cbor>([[1, 2], [3, -7], [-1, 1], [-2, Buffer.from(x!, 'base64url')], [-3, Buffer.from(y!, 'base64url')]]));
  return { id, key: privateKey, counter: 0, cose };
}

// A software passkey: P-256, attestation "none", user present and user verified unless told otherwise. It ignores
// allowCredentials, as an attacker's client would, so the server's own checks are what the tests exercise.
export function softAuthenticator({ origin, rpId }: { origin: string; rpId: string }) {
  let cred: Credential | null = null;
  const clientData = (type: string, options: WebAuthnJSON, o: Tamper) =>
    b64(Buffer.from(JSON.stringify({ type, challenge: options['challenge'], origin: o.origin ?? origin, crossOrigin: o.crossOrigin ?? false })));
  const flags = (o: Tamper) => UP | (o.uv === false ? 0 : UV);
  return {
    register(options: WebAuthnJSON, o: Tamper = {}): WebAuthnJSON {
      const c = o.again && cred ? cred : newCredential(o.id);
      cred = { ...c, userHandle: (options['user'] as { id: string }).id };
      const authData = Buffer.concat([sha256(o.rpId ?? rpId), Buffer.from([flags(o) | AT]), Buffer.alloc(4), Buffer.alloc(16), Buffer.from([0, c.id.length]), c.id, c.cose]);
      return {
        id: b64(c.id), rawId: b64(c.id), type: 'public-key', clientExtensionResults: {},
        response: { clientDataJSON: clientData('webauthn.create', options, o), transports: ['internal'],
          attestationObject: b64(cbor(new Map<string, Cbor>([['fmt', 'none'], ['attStmt', new Map()], ['authData', authData]]))) },
      };
    },
    sign(options: WebAuthnJSON, o: Tamper = {}): WebAuthnJSON {
      const c = o.unknownCredential ? newCredential() : cred;
      if (!c) throw new Error('softAuthenticator: register first');
      const counter = Buffer.alloc(4);
      counter.writeUInt32BE(o.counter ?? ++c.counter);
      const authData = Buffer.concat([sha256(o.rpId ?? rpId), Buffer.from([flags(o)]), counter]);
      const clientDataJSON = clientData('webauthn.get', options, o);
      const signature = sign('sha256', Buffer.concat([authData, sha256(Buffer.from(clientDataJSON, 'base64url'))]), o.forged ? newCredential().key : c.key);
      return {
        id: b64(c.id), rawId: b64(c.id), type: 'public-key', clientExtensionResults: {},
        response: { clientDataJSON, authenticatorData: b64(authData), signature: b64(signature), ...(c.userHandle ? { userHandle: c.userHandle } : {}) },
      };
    },
  };
}
export type SoftAuthenticator = ReturnType<typeof softAuthenticator>;

export const tokenOf = (link: string): string => new URL(link).hash.slice('#token='.length);

// Everything the passkey, sign-in and Face ID tests need: Alex's phone added with the setup link, and a session signed in with it.
// `faceId(id, a)` approves a card through the real step-up check, signed by `a` (the phone by default). `addLater(a, name, session)`
// makes a passkey while signed in and returns its Face ID card. `logged` holds every log line.
export async function passkeyWorld(db: Db = tempDb()) {
  const clock = fakeClock();
  const bus = createBus();
  const ledger = createLedger(db, bus, clock);
  const decisions = createDecisions(db, ledger, bus, clock, 'Alex', () => 0);
  const config = { origin: ORIGIN, rpId: RP_ID, agentName: 'Otto', ownerName: 'Alex' };
  const notices = createNotices(db, () => {}, clock);
  const logged: { level: string; msg: string; fields?: Record<string, unknown> }[] = [];
  const log: Log = { info: (msg, fields) => logged.push({ level: 'info', msg, fields }), warn: (msg, fields) => logged.push({ level: 'warn', msg, fields }),
    error: (msg, fields) => logged.push({ level: 'error', msg, fields }) };
  const passkeys = createPasskeys({ db, config, decisions, ledger, clock, notices, log, bus });
  const sessions = createSessions({ db, config, passkeys, clock });
  const live: { head: Sha | null; reads: number; onRead?: () => void } = { head: null, reads: 0 }; // what GitHub says the PR head is now
  const step = createStepUp({ db, config, decisions, passkeys, clock, liveHead: async () => { live.reads++; live.onRead?.(); return live.head; } });
  const auth = softAuthenticator({ origin: ORIGIN, rpId: RP_ID });
  const signIn = async (a: SoftAuthenticator) => sessions.signIn({ response: a.sign(await sessions.signInOptions()) });
  let session = { sessionId: 0, setCookie: '' };
  // A setup-link add ends every site session, so the phone signs in again after it, as the owner would: `sid` and `setCookie` are that session.
  const addWithLink = async (a: SoftAuthenticator, name: string) => {
    const token = tokenOf(passkeys.setupLink());
    const options = (await passkeys.registrationOptions({ setupToken: token }, null)) as WebAuthnJSON;
    const view = (await passkeys.register({ name, setupToken: token, response: a.register(options) }, null)) as PasskeyView;
    session = await signIn(auth);
    return view;
  };
  const addLater = async (a: SoftAuthenticator, name: string, s: number, o: Tamper = {}) =>
    (await passkeys.register({ name, response: a.register(await passkeys.registrationOptions({}, s), o) }, s)) as Opened;
  const phone = await addWithLink(auth, "Alex's phone");
  const faceId = async (id: number, a: SoftAuthenticator = auth) => step.approve(id, { response: a.sign(await step.challenge(id, session.sessionId)) }, session.sessionId);
  const count = (table: 'passkeys' | 'sessions' | 'approvals' | 'receipts' | 'decisions') => Number(db.prepare(`SELECT count(*) n FROM ${table}`).get()!['n']);
  return {
    db, clock, bus, ledger, decisions, config, notices, logged, passkeys, sessions, step, live, auth, phone, addWithLink, addLater, signIn, faceId, count,
    get sid() { return session.sessionId; }, get setCookie() { return session.setCookie; },
  };
}
