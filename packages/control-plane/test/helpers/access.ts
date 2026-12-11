import { createHmac, createPublicKey, generateKeyPairSync, sign as rsaSign, type KeyObject } from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';

export interface AccessSigner {
  teamDomain: string; aud: string;
  // An Access token as Cloudflare signs it. alg goes in the header as given; a kid the certs do not hold signs with a key nobody serves,
  // and a null kid leaves it out of the header.
  sign(claims: object, o?: { alg?: string; kid?: string | null }): string;
  hmacWithPublicKey(claims: object): string; // the old confusion attack: HS256, keyed with the served public key's PEM

  claims(now: number, email: string): Record<string, unknown>; // claims that pass: our issuer and audience, an hour left, this email
  addKey(kid: string): void; // the certs serve one more key, as when Cloudflare rotates them
  fetch: typeof fetch; // sends https://<teamDomain>/cdn-cgi/access/certs to the local server, and refuses any other URL
  readonly fetches: number; // how many times the certs were served
  close(): Promise<void>;
}

const newKey = () => generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey;
const b64 = (o: object) => Buffer.from(JSON.stringify(o)).toString('base64url');

// Cloudflare Access for tests: a local server for the certs, and a signer with the keys it serves. No network.
export async function accessSigner(): Promise<AccessSigner> {
  const teamDomain = 'larch.cloudflareaccess.com'; const aud = 'aud-123'; // as in the config fixture
  const keys = new Map<string, KeyObject>([['k1', newKey()]]);
  const stranger = newKey();
  let fetches = 0;
  const server = http.createServer((req, res) => {
    if (req.method !== 'GET' || req.url !== '/cdn-cgi/access/certs') { res.writeHead(404).end(); return; }
    fetches++;
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ keys: [...keys].map(([kid, k]) => ({ ...createPublicKey(k).export({ format: 'jwk' }), kid, alg: 'RS256', use: 'sig' })) }));
  });
  await new Promise<void>((resolve) => server.listen(0, 'localhost', resolve));
  const local = `http://localhost:${(server.address() as AddressInfo).port}/`;
  const prefix = `https://${teamDomain}/`;
  return {
    teamDomain, aud,
    sign(claims, o = {}) {
      const alg = o.alg ?? 'RS256'; const kid = o.kid === undefined ? 'k1' : o.kid;
      const input = `${b64(kid === null ? { alg, typ: 'JWT' } : { alg, kid, typ: 'JWT' })}.${b64(claims)}`;
      if (alg === 'none') return `${input}.`;
      return `${input}.${rsaSign('sha256', Buffer.from(input), (kid === null ? undefined : keys.get(kid)) ?? stranger).toString('base64url')}`;
    },
    hmacWithPublicKey(claims) {
      const input = `${b64({ alg: 'HS256', kid: 'k1', typ: 'JWT' })}.${b64(claims)}`;
      const pem = createPublicKey(keys.get('k1')!).export({ type: 'spki', format: 'pem' });
      return `${input}.${createHmac('sha256', pem).update(input).digest('base64url')}`;
    },
    claims: (now, email) => ({ iss: `https://${teamDomain}`, aud: [aud], email, iat: Math.floor(now / 1000), exp: Math.floor(now / 1000) + 3600, sub: 'alex-id' }),
    addKey(kid) { keys.set(kid, newKey()); },
    fetch: (input, init) => {
      const url = input instanceof Request ? input.url : String(input);
      if (!url.startsWith(prefix)) return Promise.reject(new Error('no network in tests'));
      return fetch(local + url.slice(prefix.length), init);
    },
    get fetches() { return fetches; },
    close: () => new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()); }),
  };
}

// The same token with one character of its payload changed: the signature no longer covers it.
export function tamper(token: string): string {
  const [h, p, s] = token.split('.') as [string, string, string];
  const i = Math.floor(p.length / 2);
  return `${h}.${p.slice(0, i)}${p[i] === 'A' ? 'B' : 'A'}${p.slice(i + 1)}.${s}`;
}
