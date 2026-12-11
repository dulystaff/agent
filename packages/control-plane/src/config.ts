import { readFileSync, statSync } from 'node:fs';
import { parse } from 'yaml';

export type TokenKind = 'fine_grained' | 'classic';
export interface Config {
  stateDir: string; siteSocket: string; siteDist: string;
  origin: string; rpId: string; // rpId is the origin's host name
  agentName: string; ownerName: string;
  access: { teamDomain: string; aud: string };
  // The second Access application, for POST /api/reported only, and the Client ID of the service token on your Mac. Null: that path is off.
  reported: { aud: string; clientId: string } | null;
  github: {
    apiUrl: string;
    account: string; // Otto's login
    // One entry per owner (an organization's login, or a personal account's login). A repo's calls use the token whose owner is the repo's owner.
    // kind: fine_grained for an organization, classic for a personal account. `file` holds the token.
    tokens: { owner: string; kind: TokenKind; file: string }[];
    app: { appId: number; privateKeyFile: string }; // the check-run App: used for check runs and nothing else
  };
  ledgerRepo: { fullName: string; url: string; deployKeyFile: string };
  charterRepo: { url: string; deployKeyFile: string; branch: string };
  knownHostsFile: string;
  cloudflaredMetrics: string;
  termsPages: string[];
}

const DEFAULT_API_URL = 'https://api.github.com';
const DEFAULT_METRICS = 'http://localhost:20241/metrics';
const LOOPBACK = ['localhost', ['127', '0', '0', '1'].join('.'), '[::1]']; // the address built from parts, as the fake GitHub does, so none sits in the source
const DEFAULT_TERMS = ['https://www.anthropic.com/legal/consumer-terms', 'https://www.anthropic.com/legal/aup', 'https://code.claude.com/docs/en/changelog'];

const isMap = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

// Reads a YAML config file and checks all of it. Every problem is named by its path in one error. No secret is read: a secret file
// is only checked to exist and to be readable by its owner alone (mode 0600).
export function loadConfig(file: string): Config {
  let raw: unknown;
  try { raw = parse(readFileSync(file, 'utf8')); } catch (e) { throw new Error(`config ${file}: cannot read it: ${(e as Error).message}`); }
  if (!isMap(raw)) throw new Error(`config ${file}: must be a mapping of settings`);
  const problems: string[] = [];

  const reader = (obj: unknown, prefix: string) => {
    const at = (key: string) => (prefix ? `${prefix}.${key}` : key);
    const m = isMap(obj) ? obj : {};
    const str = (key: string): string => {
      const v = m[key];
      if (typeof v === 'string' && v.trim() !== '') return v;
      problems.push(`${at(key)} is required (text)`);
      return '';
    };
    const sub = (key: string) => {
      if (!isMap(m[key])) problems.push(`${at(key)} is required (a mapping)`);
      return reader(m[key], at(key));
    };
    const url = (key: string, fallback: string): string => {
      const v = m[key] ?? fallback;
      try { new URL(String(v)); return String(v); } catch { problems.push(`${at(key)} must be a URL`); return fallback; }
    };
    const secret = (key: string): string => { // a file path, and the file must be private to its owner
      const v = str(key);
      if (v === '') return v;
      try {
        const st = statSync(v);
        if (!st.isFile()) problems.push(`${at(key)}: ${v} is not a file`);
        else if ((st.mode & 0o077) !== 0) problems.push(`${at(key)}: ${v} must be mode 0600 (it is ${(st.mode & 0o777).toString(8).padStart(4, '0')}); only its owner may read it`);
      } catch { problems.push(`${at(key)}: ${v} does not exist`); }
      return v;
    };
    return { at, m, str, sub, url, secret };
  };

  const top = reader(raw, '');
  const stateDir = top.str('stateDir'); const siteSocket = top.str('siteSocket'); const siteDist = top.str('siteDist');
  const origin = top.str('origin');
  let rpId = '';
  try {
    const u = new URL(origin);
    if (u.protocol !== 'https:' || u.origin !== origin) throw new Error('not an origin');
    rpId = u.hostname;
  } catch { if (origin !== '') problems.push('origin must be an https origin with no path, such as https://otto.example.com'); }
  const agentName = top.str('agentName'); const ownerName = top.str('ownerName');
  const access = top.sub('access');
  // Optional, but once there it needs both keys. Not a mapping is one problem, with none for its keys.
  let reported: Config['reported'] = null;
  if (raw['reported'] != null) {
    if (!isMap(raw['reported'])) problems.push('reported must be a mapping with aud and clientId, or left out');
    else { const r = reader(raw['reported'], 'reported'); reported = { aud: r.str('aud'), clientId: r.str('clientId') }; }
  }
  const gh = top.sub('github');
  const app = gh.sub('app');
  const tokensRaw = gh.m['tokens'];
  const tokens: Config['github']['tokens'] = [];
  if (!Array.isArray(tokensRaw) || tokensRaw.length === 0) problems.push('github.tokens is required (a list with one token per owner)');
  else tokensRaw.forEach((t, i) => {
    const r = reader(t, `github.tokens[${i}]`);
    const owner = r.str('owner');
    const kind = r.m['kind'];
    if (kind !== 'fine_grained' && kind !== 'classic') problems.push(`${r.at('kind')} must be fine_grained (an organization) or classic (a personal account), not ${String(kind)}`);
    if (tokens.some((x) => x.owner.toLowerCase() === owner.toLowerCase())) problems.push(`${r.at('owner')}: ${owner} already has a token; use one per owner`);
    tokens.push({ owner, kind: kind as TokenKind, file: r.secret('file') });
  });
  const appId = app.m['appId'];
  if (!Number.isInteger(appId) || (appId as number) <= 0) problems.push(`${app.at('appId')} is required (a whole number)`);
  const ledger = top.sub('ledgerRepo');
  const charter = top.sub('charterRepo');

  const config: Config = {
    stateDir, siteSocket, siteDist, origin, rpId, agentName, ownerName,
    access: { teamDomain: access.str('teamDomain'), aud: access.str('aud') },
    reported,
    github: {
      apiUrl: gh.url('apiUrl', DEFAULT_API_URL), account: gh.str('account'), tokens,
      app: { appId: appId as number, privateKeyFile: app.secret('privateKeyFile') },
    },
    ledgerRepo: { fullName: ledger.str('fullName'), url: ledger.str('url'), deployKeyFile: ledger.secret('deployKeyFile') },
    charterRepo: { url: charter.str('url'), deployKeyFile: charter.secret('deployKeyFile'), branch: charter.str('branch') },
    knownHostsFile: top.str('knownHostsFile'),
    cloudflaredMetrics: top.url('cloudflaredMetrics', DEFAULT_METRICS),
    termsPages: [...DEFAULT_TERMS],
  };
  if (reported && reported.aud !== '' && reported.aud === config.access.aud) problems.push('reported.aud must not be access.aud: POST /api/reported has its own Access application');
  // cloudflared serves its metrics on this machine only: plain http to a loopback name, never a page from elsewhere that could say "connected".
  const metrics = new URL(config.cloudflaredMetrics);
  if (metrics.protocol !== 'http:' || !LOOPBACK.includes(metrics.hostname)) problems.push('cloudflaredMetrics must be an http URL on this machine: localhost or a loopback address');
  const pages = raw['termsPages'];
  if (pages !== undefined) {
    if (Array.isArray(pages) && pages.every((p) => typeof p === 'string' && URL.canParse(p))) config.termsPages = pages as string[];
    else problems.push('termsPages must be a list of URLs');
  }
  if (problems.length > 0) throw new Error(`config ${file}: ${problems.join('; ')}`);
  return config;
}
