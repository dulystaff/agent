import { lstatSync, readFileSync, statSync, type Stats } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { parse } from 'yaml';
import { LOOPBACK_HOSTS } from '@dulystaff/contract';
import { METRICS_ADDRESS } from './constants.ts';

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
    // app (path A, the default): Otto is a GitHub App, which also makes the check runs. account (path B): a machine account's tokens,
    // and a check-run App beside them (docs/design.md, "Its identity on GitHub").
    identity: 'app' | 'account';
    account: string; // Otto's login: on path A the App's bot, <slug>[bot], and '' before the App is made
    // Path B only, [] on path A. One entry per owner (an organization's login, or a personal account's login). A repo's calls use the
    // token whose owner is the repo's owner. kind: fine_grained for an organization, classic for a personal account. `file` holds the token.
    tokens: { owner: string; kind: TokenKind; file: string }[];
    // Path A: Otto itself, from appFiles(stateDir), or null before the App is made. Path B: the check-run App, used for check runs only.
    // botId: path A only, the App's bot user's ID, for GitHub's noreply address of its commits, when setup could read it.
    app: { appId: number; privateKeyFile: string; botId?: number } | null;
    // Path A only, [] on path B: the owners besides the App's own whose installations count. A private App has its owner only; listing
    // more needs a public App, which anyone could install, and only these count.
    owners: string[];
  };
  ledgerRepo: { fullName: string; url: string; deployKeyFile: string };
  charterRepo: { url: string; deployKeyFile: string; branch: string };
  knownHostsFile: string;
  cloudflaredMetrics: string;
  termsPages: string[];
  runnerSocket?: string; // the runner's socket, RUNNER_SOCKET on the machine; left out, no runner link is made and no step starts
}

const DEFAULT_API_URL = 'https://api.github.com';
const DEFAULT_METRICS = `http://${METRICS_ADDRESS}/metrics`;
const DEFAULT_TERMS = ['https://www.anthropic.com/legal/consumer-terms', 'https://www.anthropic.com/legal/aup', 'https://code.claude.com/docs/en/changelog'];

const isMap = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
export const APP_SLUG = /^[a-z0-9][a-z0-9-]{0,99}$/; // GitHub makes an App's slug from its name: lowercase letters, digits and hyphens
export const LOGIN = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/; // a GitHub account's login

// Path A: the App's ID and slug, and its private key, in the state folder, as setup writes them (each mode 0600).
export const appFiles = (stateDir: string) => ({ json: join(stateDir, 'github-app.json'), pem: join(stateDir, 'github-app.pem') });
// Otto can work on GitHub: path B always (its tokens and App are required), path A once the App is made.
export const hasIdentity = (config: Pick<Config, 'github'>): boolean => config.github.app !== null;

// What is wrong with a secret file, or null: it must be a file only its owner can read (mode 0600). The App's key must also be this
// user's own and not a link, so nothing but the control plane reads what it signs with. `st` is from lstat or fstat.
export function secretProblem(st: Stats, key = false): string | null {
  if (key && st.isSymbolicLink()) return 'is a link';
  if (!st.isFile()) return 'is not a file';
  if (key && st.uid !== process.getuid?.()) return 'belongs to another user';
  if ((st.mode & 0o077) !== 0) return `must be mode 0600 (it is ${(st.mode & 0o777).toString(8).padStart(4, '0')}); only its owner may read it`;
  return null;
}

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
    const secret = (key: string, isKey = false): string => { const v = str(key); if (v !== '') privateFile(at(key), v, isKey); return v; };
    return { at, m, str, sub, url, secret };
  };

  // A file that must be private to its owner (mode 0600); the App's key also its own, and not a link (secretProblem).
  const privateFile = (name: string, v: string, key = false) => {
    let wrong: string | null;
    try { wrong = secretProblem(key ? lstatSync(v) : statSync(v), key); } catch { wrong = 'does not exist'; }
    if (wrong) problems.push(`${name}: ${v} ${wrong}`);
  };
  const there = (p: string) => { try { lstatSync(p); return true; } catch { return false; } };

  const top = reader(raw, '');
  const stateDir = top.str('stateDir'); const siteSocket = top.str('siteSocket'); const siteDist = top.str('siteDist');
  const origin = top.str('origin');
  let rpId = '';
  try {
    const u = new URL(origin);
    if (u.protocol !== 'https:' || u.origin !== origin) throw new Error('not an origin');
    rpId = u.hostname;
  } catch { if (origin !== '') problems.push('origin must be an https origin with no path, such as https://agent.example.com'); }
  const agentName = top.str('agentName'); const ownerName = top.str('ownerName');
  const access = top.sub('access');
  // Optional, but once there it needs both keys. Not a mapping is one problem, with none for its keys.
  let reported: Config['reported'] = null;
  if (raw['reported'] != null) {
    if (!isMap(raw['reported'])) problems.push('reported must be a mapping with aud and clientId, or left out');
    else { const r = reader(raw['reported'], 'reported'); reported = { aud: r.str('aud'), clientId: r.str('clientId') }; }
  }
  const gh = top.sub('github');
  const identity = gh.m['identity'] ?? 'app';
  if (identity !== 'app' && identity !== 'account') problems.push(`github.identity must be app (a GitHub App) or account (a machine account), not ${String(identity)}`);
  const tokens: Config['github']['tokens'] = [];
  let account = ''; let app: Config['github']['app'] = null; const owners: string[] = [];
  if (identity === 'account') {
    const a = gh.sub('app');
    const tokensRaw = gh.m['tokens'];
    if (!Array.isArray(tokensRaw) || tokensRaw.length === 0) problems.push('github.tokens is required (a list with one token per owner)');
    else tokensRaw.forEach((t, i) => {
      const r = reader(t, `github.tokens[${i}]`);
      const owner = r.str('owner');
      const kind = r.m['kind'];
      if (kind !== 'fine_grained' && kind !== 'classic') problems.push(`${r.at('kind')} must be fine_grained (an organization) or classic (a personal account), not ${String(kind)}`);
      if (tokens.some((x) => x.owner.toLowerCase() === owner.toLowerCase())) problems.push(`${r.at('owner')}: ${owner} already has a token; use one per owner`);
      tokens.push({ owner, kind: kind as TokenKind, file: r.secret('file') });
    });
    const appId = a.m['appId'];
    if (!Number.isInteger(appId) || (appId as number) <= 0) problems.push(`${a.at('appId')} is required (a whole number)`);
    account = gh.str('account'); app = { appId: appId as number, privateKeyFile: a.secret('privateKeyFile', true) };
    if (gh.m['owners'] !== undefined) problems.push('github.owners is for identity app only: on identity account, each token names its owner');
  } else if (identity === 'app') {
    // Each would be ignored here, so each is refused: the agent is the App that setup made, in the state folder.
    for (const k of ['tokens', 'account', 'app']) if (gh.m[k] !== undefined) problems.push(`github.${k} is for identity account only: on identity app, ${agentName || 'the agent'} is the App in the state folder`);
    const o = gh.m['owners'] ?? [];
    if (Array.isArray(o) && o.every((x) => typeof x === 'string' && LOGIN.test(x))) owners.push(...(o as string[]));
    else problems.push('github.owners must be a list of GitHub logins: the owners besides the App\'s own that it may work for');
    const f = appFiles(stateDir);
    if (stateDir !== '' && there(f.json) && there(f.pem)) { // both, or the App is not made yet
      privateFile('the GitHub App', f.json); privateFile('the GitHub App', f.pem, true);
      let made: unknown = null;
      try { made = JSON.parse(readFileSync(f.json, 'utf8')); } catch { /* named below */ }
      const m = isMap(made) ? made : {};
      if (Number.isSafeInteger(m['appId']) && (m['appId'] as number) > 0 && typeof m['slug'] === 'string' && APP_SLUG.test(m['slug'])) {
        app = { appId: m['appId'] as number, privateKeyFile: f.pem, ...(Number.isSafeInteger(m['botId']) && (m['botId'] as number) > 0 ? { botId: m['botId'] as number } : {}) };
        account = `${m['slug']}[bot]`;
      } else problems.push(`${f.json} must hold the App's ID and slug: {"appId": a whole number, "slug": its name on GitHub}`);
    }
  }
  const ledger = top.sub('ledgerRepo');
  const charter = top.sub('charterRepo');

  const config: Config = {
    stateDir, siteSocket, siteDist, origin, rpId, agentName, ownerName,
    access: { teamDomain: access.str('teamDomain'), aud: access.str('aud') },
    reported,
    github: {
      apiUrl: gh.url('apiUrl', DEFAULT_API_URL), identity: identity === 'account' ? 'account' : 'app', account, tokens, app, owners,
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
  if (metrics.protocol !== 'http:' || !LOOPBACK_HOSTS.includes(metrics.hostname)) problems.push('cloudflaredMetrics must be an http URL on this machine: localhost or a loopback address');
  const runnerSocket = raw['runnerSocket'];
  if (typeof runnerSocket === 'string' && isAbsolute(runnerSocket)) config.runnerSocket = runnerSocket;
  else if (runnerSocket !== undefined) problems.push('runnerSocket must be an absolute path, or left out');
  const pages = raw['termsPages'];
  if (pages !== undefined) {
    if (Array.isArray(pages) && pages.every((p) => typeof p === 'string' && URL.canParse(p))) config.termsPages = pages as string[];
    else problems.push('termsPages must be a list of URLs');
  }
  if (problems.length > 0) throw new Error(`config ${file}: ${problems.join('; ')}`);
  return config;
}
