import { createPublicKey, verify, type KeyObject } from 'node:crypto';
import type { Config } from './config.ts';
import { ACCESS_CERTS_REFETCH_MS, ACCESS_CERTS_TIMEOUT_MS } from './constants.ts';
import type { Clock } from './ports.ts';

export interface Access { check(token: string | undefined): Promise<boolean> }

type Json = Record<string, unknown>;
const part = (s: string): Json => {
  const v: unknown = JSON.parse(Buffer.from(s, 'base64url').toString('utf8'));
  return typeof v === 'object' && v !== null ? v as Json : {};
};

// The Cloudflare Access check on every request to the site (docs/design.md, "The front door"): the cf-access-jwt-assertion token must be
// signed RS256 by a key from https://<teamDomain>/cdn-cgi/access/certs, issued by the team, for our audience, unexpired, and for the owner's
// email. The certs are kept, and fetched again for a key ID they do not hold at most once every ACCESS_CERTS_REFETCH_MS. It needs no
// GitHub token, so it runs while locked down too. It never throws and never logs: anything wrong is a refusal.
export function createAccess(deps: { config: Pick<Config, 'access'>; ownerEmail: () => string; fetch?: typeof fetch; clock: Clock }): Access {
  const { teamDomain, aud } = deps.config.access;
  const issuer = `https://${teamDomain}`;
  const get = deps.fetch ?? fetch;
  let keys = new Map<string, KeyObject>();
  let fetchedAt = -Infinity;
  let fetching: Promise<void> | null = null; // requests that need the certs at once share one fetch

  async function fetchCerts(): Promise<void> {
    fetchedAt = deps.clock.now(); // a fetch that fails counts too, so a broken certs page is asked at most once a minute
    const res = await get(`${issuer}/cdn-cgi/access/certs`, { signal: AbortSignal.timeout(ACCESS_CERTS_TIMEOUT_MS), redirect: 'error' });
    if (!res.ok) throw new Error(`the Access certs answered ${res.status}`);
    const listed = (await res.json() as { keys?: unknown }).keys;
    const next = new Map<string, KeyObject>();
    for (const k of Array.isArray(listed) ? listed as Json[] : []) {
      if (k?.['kty'] !== 'RSA' || typeof k['kid'] !== 'string') continue;
      try { next.set(k['kid'], createPublicKey({ key: k as JsonWebKey, format: 'jwk' })); } catch { /* a key that does not parse is left out */ }
    }
    keys = next;
  }
  async function keyFor(kid: string): Promise<KeyObject | undefined> {
    if (!keys.has(kid) && (fetching || deps.clock.now() - fetchedAt >= ACCESS_CERTS_REFETCH_MS)) {
      fetching ??= fetchCerts().finally(() => { fetching = null; });
      try { await fetching; } catch { /* the kept keys stay */ }
    }
    return keys.get(kid);
  }

  return {
    async check(token) {
      try {
        const [h, p, s, extra] = (token ?? '').split('.');
        if (h === undefined || p === undefined || s === undefined || extra !== undefined) return false;
        const header = part(h);
        if (header['alg'] !== 'RS256' || typeof header['kid'] !== 'string') return false; // RS256 only: never none, never a MAC
        const key = await keyFor(header['kid']);
        if (!key || !verify('sha256', Buffer.from(`${h}.${p}`), key, Buffer.from(s, 'base64url'))) return false;
        const c = part(p);
        const now = deps.clock.now() / 1000;
        const auds = Array.isArray(c['aud']) ? c['aud'] : [c['aud']];
        const owner = deps.ownerEmail().toLowerCase();
        return c['iss'] === issuer && auds.includes(aud) && typeof c['exp'] === 'number' && c['exp'] > now
          && (c['nbf'] === undefined || (typeof c['nbf'] === 'number' && c['nbf'] <= now))
          && owner !== '' && typeof c['email'] === 'string' && c['email'].toLowerCase() === owner;
      } catch {
        return false;
      }
    },
  };
}
