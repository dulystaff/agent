import { createPublicKey, verify, type KeyObject } from 'node:crypto';
import type { Config } from './config.ts';
import { ACCESS_CERTS_REFETCH_MS, ACCESS_CERTS_TIMEOUT_MS, ACCESS_CLOCK_SKEW_S, ACCESS_KEYS_MAX_AGE_MS } from './constants.ts';
import type { Clock } from './ports.ts';

export interface Access {
  check(token: string | undefined): Promise<boolean>; // the owner's token, on every path of the site
  checkReported(token: string | undefined): Promise<boolean>; // the service token on your Mac, on POST /api/reported only
}

type Json = Record<string, unknown>;
// A-Z only: toLowerCase() would fold the Kelvin sign and other letters into a k or an i, so a lookalike address would pass.
const asciiLower = (s: string) => s.replace(/[A-Z]/g, (ch) => ch.toLowerCase());
const part = (s: string): Json => {
  const v: unknown = JSON.parse(Buffer.from(s, 'base64url').toString('utf8'));
  return typeof v === 'object' && v !== null ? v as Json : {};
};

// The Cloudflare Access check on every request to the site (docs/design.md, "The front door"): the cf-access-jwt-assertion token must be
// signed RS256 by a key from https://<teamDomain>/cdn-cgi/access/certs, issued by the team, for our audience, unexpired, and for the owner's
// email. The certs are kept, and fetched again for a key ID they do not hold at most once every ACCESS_CERTS_REFETCH_MS. It needs no
// GitHub token, so it runs while locked down too. It never throws and never logs: anything wrong is a refusal.
// checkReported makes the same checks for the reported application's audience, then wants the service token's Client ID as common_name,
// an empty sub and no email. A service token's JWT has no email, so check refuses it everywhere else.
export function createAccess(deps: { config: Pick<Config, 'access' | 'reported'>; ownerEmail: () => string; fetch?: typeof fetch; clock: Clock }): Access {
  const { teamDomain, aud } = deps.config.access;
  const issuer = `https://${teamDomain}`;
  const get = deps.fetch ?? fetch;
  let keys = new Map<string, KeyObject>();
  let keysAt = -Infinity; // when the kept certs were fetched
  let fetchedAt = -Infinity; // when a fetch was last tried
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
    keys = next; keysAt = fetchedAt;
  }
  // An unknown kid, or certs older than ACCESS_KEYS_MAX_AGE_MS (so a key Cloudflare dropped stops working), fetch again; never more than once a minute.
  async function keyFor(kid: string): Promise<KeyObject | undefined> {
    const stale = !keys.has(kid) || deps.clock.now() - keysAt >= ACCESS_KEYS_MAX_AGE_MS;
    if (stale && (fetching || deps.clock.now() - fetchedAt >= ACCESS_CERTS_REFETCH_MS)) {
      fetching ??= fetchCerts().finally(() => { fetching = null; });
      try { await fetching; } catch { /* the kept keys stay */ }
    }
    return keys.get(kid);
  }

  // The token's claims when it is signed by the team's certs, issued by the team, for this audience and unexpired; null for anything else.
  async function claimsFor(token: string | undefined, forAud: string): Promise<Json | null> {
    try {
      const [h, p, s, extra] = (token ?? '').split('.');
      if (h === undefined || p === undefined || s === undefined || extra !== undefined) return null;
      const header = part(h);
      if (header['alg'] !== 'RS256' || typeof header['kid'] !== 'string') return null; // RS256 only: never none, never a MAC
      const key = await keyFor(header['kid']);
      if (!key || !verify('sha256', Buffer.from(`${h}.${p}`), key, Buffer.from(s, 'base64url'))) return null;
      const c = part(p);
      const now = deps.clock.now() / 1000;
      const auds = Array.isArray(c['aud']) ? c['aud'] : [c['aud']];
      return c['iss'] === issuer && auds.includes(forAud) && typeof c['exp'] === 'number' && c['exp'] + ACCESS_CLOCK_SKEW_S > now
        && (c['nbf'] === undefined || (typeof c['nbf'] === 'number' && c['nbf'] - ACCESS_CLOCK_SKEW_S <= now)) ? c : null;
    } catch {
      return null;
    }
  }

  return {
    async check(token) {
      const c = await claimsFor(token, aud);
      if (c === null) return false;
      try {
        const owner = asciiLower(deps.ownerEmail());
        return owner !== '' && typeof c['email'] === 'string' && asciiLower(c['email']) === owner;
      } catch {
        return false; // the owner's email could not be read
      }
    },
    async checkReported(token) {
      const reported = deps.config.reported;
      if (!reported) return false;
      const c = await claimsFor(token, reported.aud);
      // Exact, as Cloudflare signs a service token: its Client ID as common_name, an empty sub, and no email. No case folding.
      return c !== null && c['common_name'] === reported.clientId && c['sub'] === '' && c['email'] === undefined;
    },
  };
}
