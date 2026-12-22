// Every call to GitHub goes through here (docs/design.md, "Its identity on GitHub"). Otto works in one of two ways:
//   Path A, the default: Otto is a GitHub App. Every call as Otto for an owner carries the installation token of the App's installation
//   on that owner, bought with the App's JWT and renewed before it ends. The same App makes the check runs. Only installations on the
//   App's own owner, or on an owner in github.owners, count. They are known by ID, across restarts: a new login under a known ID is a
//   rename. Uninstalling or suspending the App on an owner cuts Otto off there, as revoking a token does on path B, and deleting the App
//   cuts it off everywhere.
//   Path B: Otto's token, one per owner (an organization's fine-grained token, a personal account's classic token), for every read and
//   write; and a check-run App, for check runs and for finding its own installations. A fine-grained token cannot call the Checks API,
//   which is why the App stays: it makes the check runs, and on both paths it reads them (`as: 'app'` on a check-run read).
// Nothing here logs a token or a JWT, and an error names the route, never the header. The guard is asked before every HTTP request
// (not once per operation), so a lock down stops a refresh half way, a retry and the next page alike.
import { createPrivateKey, sign } from 'node:crypto';
import { closeSync, constants, fstatSync, openSync, readFileSync } from 'node:fs';
import type { Iso } from '@dulystaff/contract';
import { secretProblem, type Config } from './config.ts';
import {
  APP_JWT_BACKDATE_S, APP_JWT_LIFETIME_S, GITHUB_ETAG_CACHE_MAX, GITHUB_FETCH_TIMEOUT_MS, GITHUB_MAX_PAGES, GITHUB_PAGE_SIZE, GITHUB_RATE_LIMIT_WAIT_MS,
  RATE_LIMIT_FLOOR, TOKEN_RENEW_BEFORE_MS,
} from './constants.ts';
import type { Log } from './log.ts';
import type { Clock, Guard, GuardAction } from './ports.ts';

// Path B: the owner's token was revoked. Path A: the App was uninstalled from the owner, or suspended there.
export class TokenRevoked extends Error {
  owner: string;
  constructor(owner: string) { super(`GitHub access for ${owner} was revoked`); this.name = new.target.name; this.owner = owner; }
}
export class NoToken extends Error {
  owner: string | null;
  constructor(owner: string | null) { super(owner === null ? 'no GitHub token: the call names neither a repo nor an owner' : `no GitHub token for the owner ${owner}`); this.name = new.target.name; this.owner = owner; }
}
// A credential used where it must not be: the App on a route that is not a check run or a lookup, or a token on another owner's path.
export class WrongCredential extends Error {
  constructor(message: string) { super(message); this.name = new.target.name; }
}
export class AppNotInstalled extends Error {
  repo: string;
  constructor(repo: string) { super(`the check-run App has no active installation on ${repo}`); this.name = new.target.name; this.repo = repo; }
}
export class GuardRefused extends Error {
  action: GuardAction;
  constructor(action: GuardAction) { super(`not allowed now: ${action}`); this.name = new.target.name; this.action = action; }
}
// status 0: GitHub did not answer (no connection, or it took too long). The message has the method, the route and the status.
export class GitHubError extends Error {
  status: number; body: unknown;
  constructor(method: string, path: string, status: number, body: unknown, note?: string) {
    const said = typeof body === 'object' && body !== null && typeof (body as { message?: unknown }).message === 'string' ? `: ${(body as { message: string }).message.slice(0, 200)}` : '';
    super(`GitHub ${method} ${path} ${note ?? `answered ${status}${said}`}`);
    this.name = new.target.name; this.status = status; this.body = body;
  }
}

export interface RequestOptions {
  repo?: string; owner?: string; as?: 'otto' | 'app'; body?: unknown;
  etag?: boolean; // send If-None-Match, and answer a 304 from a copy kept in memory (at most GITHUB_ETAG_CACHE_MAX of them)
  write?: boolean; // asks the guard for github_write; left out, any call but GET and HEAD counts as a write
}
// status is the one GitHub sent: 304 when notModified. data is the caller's own copy. next: the path (with its query) of the next
// page, from the Link header's rel="next", or null on the last page and on answers that are not lists.
// date: GitHub's own time when it answered (its Date header, a 304's included), or null when it sent none.
export interface GitHubResponse<T> { status: number; data: T; notModified: boolean; next: string | null; date: string | null }
export interface Installation { id: number; account: string; repos: string[] }
// installation: the check-run App's installation on the repo, or null. Null also means "not known yet": the App's list has not been read
// (or could not be read) or has not caught up with a repo added a moment ago, and a later repos() may fill it in.
// id: GitHub's numeric repo ID, which stays the same when the repo is renamed or moved to another owner. As GitHub sent it: check it before use.
export interface RepoListing { id: number; fullName: string; private: boolean; installation: number | null }

export interface GitHub {
  request<T>(method: string, path: string, o?: RequestOptions): Promise<GitHubResponse<T>>;
  graphql<T>(query: string, variables: Record<string, unknown>, repo: string): Promise<T>;
  installations(): Promise<Installation[]>; // where the App is installed (the App's JWT); also refreshes what check runs know
  // Path B: what Otto's tokens can push to, each with the App's installation or null (see RepoListing). Path A: every repo of every
  // active installation; while the App is cut off on an owner it throws TokenRevoked instead, so no repo of that owner counts as lost.
  repos(): Promise<RepoListing[]>;
  pollAllowed(): boolean;
  tokenEnds(): { owner: string; at: Iso | null }[]; // path B's tokens; [] on path A, whose tokens the client renews itself
  secrets(): string[]; // for the log's redaction
  // After Resume: a token still known revoked calls onRevoked again at its next use, so the agent pauses again. Path A: an installation
  // that is gone (uninstalled, not suspended), and whose pause was told, is forgotten instead, so Resume takes the uninstall as meant;
  // the owners it forgot are returned, and their repos are lost with no new pause (Poller.drop).
  rearm(): string[];
  appSuspended(): boolean; // an installation of the check-run App is known to be suspended
  // git's environment for HTTPS as Otto on the repo's owner: GIT_CONFIG_COUNT, and http.https://github.com/.extraHeader with the
  // credential as Basic auth. The token never goes on a command line. NoToken, TokenRevoked and GuardRefused as for request.
  gitAuth(repo: string): Promise<Record<string, string>>;
}
// Why Otto was cut off: path B's token was refused; path A's App was uninstalled from the owner or suspended there; an owner listed
// in github.owners now has another login; or the App itself was deleted, or its key is refused (the owner is then the App's own login).
export type CutCause = 'token' | 'app' | 'owner_renamed' | 'app_gone';
// accountId: the owner's GitHub account ID, pinned the first time it is seen, so another account that takes the login later never counts.
export interface KnownInstallation { id: number; login: string; accountId?: number }
export interface GitHubDeps {
  config: Config; clock: Clock; guard: Guard; log: Log;
  onRevoked: (owner: string, cause: CutCause) => Promise<void>; // main pauses with token_revoked; called again by the next call when it failed
  onAppSuspended: () => void; // path B: a notice, and the agent is not paused. Path A calls onRevoked instead
  // Path A: the installations Otto knows, kept across restarts, so one gone while the control plane was down still pauses. Main keeps
  // them in the state table; left out, they are kept in memory only.
  known?: { load(): KnownInstallation[]; save(list: KnownInstallation[]): void };
}

export const API_VERSION = '2022-11-28';
// Both are matched on the path as it resolves. A lookup path is plain segments only: no %, which a server could decode into a / or a dot.
const CHECK_RUN_PATH = /^\/repos\/([^/]+\/[^/]+)\/check-runs$/;
// A read of check runs: a commit's list, or one run. GitHub takes only an App's tokens (or a classic token) there, never a fine-grained one
// (https://docs.github.com/en/rest/checks/runs#list-check-runs-for-a-git-reference), so the check-run App reads them.
const CHECK_READ_PATH = /^\/repos\/([^/]+\/[^/]+)\/(?:commits\/[^/]+\/check-runs|check-runs\/\d+)$/;
const APP_LOOKUP_PATH = /^\/(?:app|installation)(?:\/[\w.-]+)*\/?$/;
// Only a document that clearly starts as a query, and has no word "mutation" anywhere in it, is a read. Anything else is a write.
const GRAPHQL_READ = /^[ \t\r\n]*(?:query\b|\{)/;

interface Raw { status: number; headers: Headers; data: unknown }
// What can be cut off, and is told once to onRevoked: path B's token of an owner; path A's App as a whole (appGone).
interface OttoToken { owner: string; file: string; token: string; revoked: boolean; notified: boolean; pending: Promise<void> | null; end: Iso | null; cause: CutCause }
// Path A: an installation of the App, by ID. owner: its account's login now. gone: no longer listed (uninstalled), not suspended.
type Known = OttoToken & { id: number; gone: boolean; accountId?: number };
interface RateLimit { remaining: number; limit: number; resetMs: number; retryMs: number }
interface AppInstallation { id: number; account: { login: string; id: number }; suspended_at: string | null }
interface AppRepo { id: number; full_name: string; private: boolean }
interface Page<T> { data: T[]; next: string | null }

const num = (v: string | null) => (v === null || v.trim() === '' ? NaN : Number(v));
const messageOf = (data: unknown) => (typeof data === 'object' && data !== null && typeof (data as { message?: unknown }).message === 'string' ? (data as { message: string }).message : '');
// Path A: an answer that may mean the installation is gone or suspended, so it is read again: a 401, or a 403 that says it is suspended.
// A permission 403 reads nothing.
const refusedFor = (status: number, data: unknown) => status === 401 || (status === 403 && /suspended/i.test(messageOf(data)));
const APP_CUT = 'github App uninstalled or suspended', APP_GONE = 'github App deleted, or its key refused';

export function createGitHub(deps: GitHubDeps): GitHub {
  const { config, clock, guard, log } = deps;
  const base = config.github.apiUrl.replace(/\/+$/, '');
  const baseUrl = new URL(base);
  const basePath = baseUrl.pathname.replace(/\/+$/, '');
  const pathA = config.github.identity === 'app';
  const app = config.github.app; // null only on path A, before the App is made
  let lastJwt = '';

  const blank = (owner: string, cause: CutCause): OttoToken => ({ owner, file: '', token: '', revoked: false, notified: false, pending: null, end: null, cause });
  const ottos = new Map<string, OttoToken>(); // path B: by lowercase owner
  for (const t of config.github.tokens) ottos.set(t.owner.toLowerCase(), { ...blank(t.owner, 'token'), file: t.file, token: readFileSync(t.file, 'utf8').trim() });
  const known = new Map<number, Known>(); // path A: by installation ID
  const saved: unknown = pathA ? deps.known?.load() ?? [] : [];
  if (!Array.isArray(saved)) log.warn('github: the state key github_installations is not a list, so no installation is known');
  for (const k of (Array.isArray(saved) ? saved : []) as (Partial<KnownInstallation> | null)[]) { // our own row, still checked: a bad entry is left out
    if (!Number.isSafeInteger(k?.id) || k!.id! <= 0 || typeof k?.login !== 'string') continue;
    known.set(k.id!, { ...blank(k.login, 'app'), id: k.id!, gone: false, accountId: Number.isSafeInteger(k.accountId) ? k.accountId : undefined });
  }
  const remember = () => deps.known?.save([...known.values()].map((k) => ({ id: k.id, login: k.owner, accountId: k.accountId })));
  const appGone = blank(config.github.account, 'app_gone'); // path A: the App itself
  const owners = new Set(config.github.owners.map((o) => o.toLowerCase())); // path A: besides the App's own owner
  const limits = new Map<string, RateLimit>(); // by lowercase owner: GitHub counts the limit for each token
  const etags = new Map<string, { etag: string; data: unknown; next: string | null }>(); // oldest first; at most GITHUB_ETAG_CACHE_MAX

  const ask = (action: GuardAction) => { if (!guard.allows(action)) throw new GuardRefused(action); };

  // One HTTP request, and the only place that sends one: it asks the guard first. Throws GitHubError with status 0 when there is no
  // answer, and for a redirect, which is never followed: the token would go with it, unchecked. Any other HTTP status is returned.
  async function http(method: string, path: string, bearer: string, action: GuardAction, o: { body?: unknown; ifNoneMatch?: string } = {}): Promise<Raw> {
    ask(action);
    const headers: Record<string, string> = { accept: 'application/vnd.github+json', 'x-github-api-version': API_VERSION, 'user-agent': 'dulystaff', authorization: `Bearer ${bearer}` };
    if (o.body !== undefined) headers['content-type'] = 'application/json';
    if (o.ifNoneMatch) headers['if-none-match'] = o.ifNoneMatch;
    let res: Response; let text: string;
    try {
      res = await fetch(base + path, { method, headers, body: o.body === undefined ? undefined : JSON.stringify(o.body), redirect: 'manual', signal: AbortSignal.timeout(GITHUB_FETCH_TIMEOUT_MS) });
      text = await res.text();
    } catch {
      throw new GitHubError(method, path, 0, null, 'got no answer (no connection, or it took too long)');
    }
    if (res.status >= 300 && res.status < 400 && res.status !== 304) { // GitHub redirects the API calls of a renamed or moved repo
      const repo = /^\/repos\/([^/]+\/[^/?#]+)/.exec(path)?.[1] ?? 'the repo';
      throw new GitHubError(method, path, res.status, null, `answered ${res.status}, a redirect, which is not followed: ${repo} was renamed or moved, so update the repo name in the settings`);
    }
    let data: unknown = null;
    if (text !== '') { try { data = JSON.parse(text); } catch { data = text; } }
    return { status: res.status, headers: res.headers, data };
  }
  const okOrThrow = (method: string, path: string, r: Raw): Raw => { if (r.status >= 400) throw new GitHubError(method, path, r.status, r.data); return r; };

  // The path of the next page from a Link header, or null. A Link to another host is never followed: the token would go with it.
  const nextOf = (h: Headers): string | null => {
    for (const part of (h.get('link') ?? '').split(/,\s*(?=<)/)) {
      const m = /^\s*<([^>]*)>(.*)$/.exec(part);
      if (!m || !/;\s*rel="?next"?/.test(m[2]!)) continue;
      try {
        const u = new URL(m[1]!, `${baseUrl.origin}/`);
        if (u.origin === baseUrl.origin && u.pathname.startsWith(`${basePath}/`)) return u.pathname.slice(basePath.length) + u.search;
      } catch { /* not a URL: treated as no next page */ }
      log.warn('github Link to another place was not followed');
      return null;
    }
    return null;
  };
  // Every page of a list: the first, then each rel="next" GitHub names, however short a page is. GITHUB_MAX_PAGES stops a Link that never ends.
  async function walk<T>(first: string, get: (path: string) => Promise<Page<T>>): Promise<T[]> {
    const out: T[] = [];
    let path: string | null = first;
    for (let n = 1; path !== null; n++) {
      if (n > GITHUB_MAX_PAGES) throw new GitHubError('GET', first.split('?')[0]!, 0, null, `has more than ${GITHUB_MAX_PAGES} pages`);
      const page: Page<T> = await get(path);
      out.push(...page.data); path = page.next;
    }
    return out;
  }

  // --- Otto's tokens ---
  // Reads the owner's token file again. True when it holds a token other than `than`; that token is then the one in use, and not revoked.
  const reread = (st: OttoToken, than: string): boolean => {
    let fresh = '';
    try { fresh = readFileSync(st.file, 'utf8').trim(); } catch (e) { // shortcut: a file that cannot be read counts as unchanged; the next call reads it again
      log.warn('github token file unreadable', { owner: st.owner, code: (e as NodeJS.ErrnoException).code ?? 'error' });
    }
    if (fresh === '' || fresh === than) return false;
    st.token = fresh; st.revoked = false; st.notified = false; st.end = null;
    return true;
  };
  // Calls onRevoked until it has worked once for this token. Calls made while it runs share it; after a failure the next call runs it again.
  // `notified` is set before it runs, so a Resume while it runs (rearm) is not undone when it ends: the next call pauses again.
  const notifyRevoked = (st: OttoToken): Promise<void> => {
    if (st.notified) return st.pending ?? Promise.resolve();
    st.notified = true;
    const token = st.token;
    const p: Promise<void> = Promise.resolve().then(() => deps.onRevoked(st.owner, st.cause))
      .catch((e: unknown) => { if (st.token === token) st.notified = false; log.error('github onRevoked failed', { owner: st.owner, error: e }); })
      .finally(() => { if (st.pending === p) st.pending = null; });
    st.pending = p;
    return p;
  };
  // Otto is cut off for this owner: no call goes out for it until a new token (path B) or a new install (path A) is seen.
  const revoke = (st: OttoToken, why: string) => { if (!st.revoked) { st.revoked = true; log.warn(why, { owner: st.owner }); } };
  const cut = async (st: OttoToken, why: string): Promise<never> => { revoke(st, why); await notifyRevoked(st); throw new TokenRevoked(st.owner); };

  const rateLimited = (r: Raw) => r.status === 429 || (r.status === 403 && /rate limit/i.test(messageOf(r.data)));
  const note = (owner: string, r: Raw) => {
    const h = r.headers;
    const prev = limits.get(owner) ?? { remaining: Infinity, limit: 1, resetMs: 0, retryMs: 0 };
    const remaining = num(h.get('x-ratelimit-remaining')); const limit = num(h.get('x-ratelimit-limit')); const reset = num(h.get('x-ratelimit-reset'));
    const retry = num(h.get('retry-after')); // a 429 or a rate-limit 403 with no Retry-After waits the least GitHub asks for
    const waitMs = !Number.isNaN(retry) ? retry * 1000 : rateLimited(r) ? GITHUB_RATE_LIMIT_WAIT_MS : NaN;
    limits.set(owner, {
      remaining: Number.isNaN(remaining) ? prev.remaining : remaining, limit: Number.isNaN(limit) ? prev.limit : limit,
      resetMs: Number.isNaN(reset) ? prev.resetMs : reset * 1000, retryMs: Number.isNaN(waitMs) ? prev.retryMs : clock.now() + waitMs,
    });
  };

  // Path B: the owner's token. Known revoked, its file is read again first: no request until the file holds another token.
  async function tokenOf(owner: string | null): Promise<OttoToken> {
    const st = owner === null ? undefined : ottos.get(owner.toLowerCase());
    if (!st) throw new NoToken(owner);
    if (st.revoked && !reread(st, st.token)) return cut(st, 'github token revoked');
    return st;
  }

  async function callOtto(method: string, path: string, owner: string | null, action: GuardAction, o: { body?: unknown; ifNoneMatch?: string }): Promise<Raw> {
    if (pathA) return callApp(method, path, owner, action, o);
    const st = await tokenOf(owner);
    let used = st.token;
    let r = await http(method, path, used, action, o);
    if (r.status === 401) {
      if (reread(st, used)) { used = st.token; r = await http(method, path, used, action, o); } // a new token was put in the file: not a revocation
      if (r.status === 401) return cut(st, 'github token revoked');
    }
    note(st.owner.toLowerCase(), r);
    const end = Date.parse(r.headers.get('github-authentication-token-expiration') ?? '');
    st.end = Number.isNaN(end) ? null : new Date(end).toISOString();
    return r;
  }

  // Path A: the App's installation on the owner. None there: NoToken. Cut off there, or the App itself gone: TokenRevoked. Neither sends
  // anything but, the first time, the list of installations.
  async function installationOf(owner: string): Promise<{ id: number; k: Known }> {
    if (appGone.revoked) return cut(appGone, APP_GONE); // no request until a list works again
    if (!installed) await refreshInstallations();
    const lower = owner.toLowerCase();
    const id = installed?.byAccount.get(lower);
    const k = id !== undefined ? known.get(id) : [...known.values()].find((x) => x.revoked && x.owner.toLowerCase() === lower);
    if (k?.revoked) return cut(k, APP_CUT); // no request until a list shows the App installed there again
    if (!k || id === undefined) throw new NoToken(owner);
    return { id, k };
  }

  // Path A: the owner's call goes with the token of the App's installation on that owner (installationOf). An installation the call
  // finds gone is looked for once in a new list: a quick reinstall made another one, which the call then takes, with no pause.
  async function callApp(method: string, path: string, owner: string | null, action: GuardAction, o: { body?: unknown; ifNoneMatch?: string }): Promise<Raw> {
    if (owner === null) throw new NoToken(null);
    for (let again = true; ; again = false) {
      const { id, k } = await installationOf(owner);
      const r = await viaInstallation(id, method, path, action, o);
      if (r === 'suspended') return cut(k, APP_CUT);
      if (r === 'gone') { if (again) { await refreshInstallations(); continue; } return cut(k, APP_CUT); } // gone or not, the next list decides
      note(owner.toLowerCase(), r);
      return r;
    }
  }

  // git's environment to fetch from and push to the repo as Otto: the credential goes in a header through git's config in its
  // environment, never on its command line, which every user of the machine can read. Asks the guard as a read; a push is the caller's to hold.
  async function gitAuth(repo: string): Promise<Record<string, string>> {
    ask('github_read');
    const owner = repo.split('/')[0]!;
    const token = pathA ? await installationToken((await installationOf(owner)).id) : (await tokenOf(owner)).token;
    return { GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'http.https://github.com/.extraHeader',
      GIT_CONFIG_VALUE_0: `Authorization: Basic ${Buffer.from(`x-access-token:${token}`).toString('base64')}` };
  }
  // One call through installation `id`. 'gone' (404) or 'suspended' when its token could not be made, or GitHub refused the call
  // (refusedFor), and a read of the installation says so. Still installed after a 401, the call goes once more with a new token.
  async function viaInstallation(id: number, method: string, path: string, action: GuardAction, o: { body?: unknown; ifNoneMatch?: string }): Promise<Raw | 'gone' | 'suspended'> {
    const send = async () => http(method, path, await installationToken(id), action, o);
    // GitHub could not say: not a cut, and the call's own answer stands. A lock down still stops it.
    const check = () => installationState(id).catch((e: unknown) => { if (e instanceof GuardRefused) throw e; return 'active' as const; });
    let r: Raw;
    try { r = await send(); } catch (e) {
      if (e instanceof GitHubError && (e.status === 404 || refusedFor(e.status, e.body))) { const s = await check(); if (s !== 'active') return s; } // no token made
      throw e;
    }
    if (r.status === 401) retire(id);
    if (refusedFor(r.status, r.data)) {
      const s = await check(); if (s !== 'active') return s;
      if (r.status === 401) r = await send();
    }
    return r;
  }

  // --- the App: Otto itself on path A, the check-run App on path B ---
  const b64 = (v: unknown) => Buffer.from(JSON.stringify(v)).toString('base64url');
  function makeJwt(): string {
    if (app === null) throw new Error('there is no GitHub App yet: set one up on the site');
    // The key is checked again each time it is read, on the file opened: a link is refused, not followed, and a pipe opens without
    // waiting for a writer, so fstat refuses it as not a file (secretProblem).
    const fd = openSync(app.privateKeyFile, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    let pem: Buffer;
    try {
      const wrong = secretProblem(fstatSync(fd), true);
      if (wrong) throw new Error(`the GitHub App's key ${app.privateKeyFile} ${wrong}`);
      pem = readFileSync(fd);
    } finally { closeSync(fd); }
    const t = Math.floor(clock.now() / 1000);
    const head = `${b64({ alg: 'RS256', typ: 'JWT' })}.${b64({ iat: t - APP_JWT_BACKDATE_S, exp: t + APP_JWT_LIFETIME_S, iss: app.appId })}`;
    lastJwt = `${head}.${sign('sha256', Buffer.from(head), createPrivateKey(pem)).toString('base64url')}`;
    return lastJwt;
  }
  // A lookup or a token request with the App's JWT: a read as far as the guard is concerned.
  async function callJwt(method: string, path: string): Promise<Raw> { return okOrThrow(method, path, await http(method, path, makeJwt(), 'github_read')); }

  const installTokens = new Map<number, { token: string; expiresAt: number }>();
  let retired: { token: string; expiresAt: number }[] = []; // tokens replaced or refused: still redacted until they end
  const retire = (id: number) => {
    const t = installTokens.get(id); installTokens.delete(id);
    retired = [...retired.filter((x) => x.expiresAt > clock.now()), ...(t ? [t] : [])];
  };
  const minting = new Map<number, Promise<string>>();
  async function installationToken(id: number): Promise<string> {
    const have = installTokens.get(id);
    if (have && have.expiresAt - clock.now() >= TOKEN_RENEW_BEFORE_MS) return have.token;
    let p = minting.get(id);
    if (!p) {
      p = callJwt('POST', `/app/installations/${id}/access_tokens`)
        .then((r) => { const t = r.data as { token: string; expires_at: string }; retire(id); installTokens.set(id, { token: t.token, expiresAt: Date.parse(t.expires_at) }); return t.token; })
        .finally(() => { minting.delete(id); });
      minting.set(id, p);
    }
    return p;
  }

  // The installations known to be suspended. One notice when the set goes from empty to not empty, so a healthy installation beside a
  // suspended one does not raise it again at every refresh. On path A a suspension cuts Otto off, and that pause says it.
  const suspended = new Set<number>();
  const setSuspended = (id: number, yes: boolean) => {
    if (!yes) { suspended.delete(id); return; }
    const was = suspended.size; suspended.add(id);
    if (was === 0) { log.warn('github App is suspended', { installation: id }); if (!pathA) deps.onAppSuspended(); }
  };
  async function checkSuspended(id: number) {
    try { setSuspended(id, (await callJwt('GET', `/app/installations/${id}`).then((r) => r.data as AppInstallation)).suspended_at !== null); }
    catch (e) { log.warn('github suspension check failed', { error: e }); }
  }
  // Path A: what GitHub says of installation `id` now. Throws when it could not say.
  async function installationState(id: number): Promise<'active' | 'suspended' | 'gone'> {
    let i: AppInstallation;
    try { i = (await callJwt('GET', `/app/installations/${id}`)).data as AppInstallation; }
    catch (e) { if (e instanceof GitHubError && e.status === 404) return 'gone'; throw e; }
    setSuspended(id, i.suspended_at !== null);
    return i.suspended_at === null ? 'active' : 'suspended';
  }
  async function callInstallation(id: number, method: string, path: string, action: GuardAction, body?: unknown, ifNoneMatch?: string): Promise<Raw> {
    let r: Raw;
    try {
      r = await http(method, path, await installationToken(id), action, { body, ifNoneMatch });
    } catch (e) {
      if (e instanceof GitHubError && (e.status === 401 || e.status === 403)) await checkSuspended(id); // the token could not be made
      throw e;
    }
    if (r.status === 401) retire(id); // a 403 does not say the token is bad: a suspension, a permission
    if (r.status === 401 || r.status === 403) await checkSuspended(id); else if (r.status < 400) setSuspended(id, false);
    return r;
  }

  // Which repo has which installation: filled by installations(), and by the first check run when nothing was loaded yet.
  // A repo missing from it has no installation, and the answer costs no call. The periodic repo refresh keeps it current.
  let installed: { byRepo: Map<string, number>; byAccount: Map<string, number> } | null = null;
  let loading: Promise<Installation[]> | null = null;
  let appRepos: RepoListing[] = []; // path A: every repo of every active installation, from the last list
  let appOwnerId: number | null = null; // path A: the account ID of the App's owner, read once from GET /app
  const ignored = new Set<number>(); // path A: installations already logged as not counted
  const readAppOwner = async (): Promise<number> => {
    const r = await callJwt('GET', '/app'); const id = (r.data as { owner?: { id?: unknown } } | null)?.owner?.id;
    if (!Number.isSafeInteger(id)) throw new GitHubError('GET', '/app', r.status, null, 'gave no owner for the App');
    return id as number;
  };
  // A JWT that GitHub refuses (401), or an App it does not find (404), seen again on GET /app: the App was deleted, or its key no longer works.
  const appRefused = () => callJwt('GET', '/app').then(() => false, (e: unknown) => { if (e instanceof GitHubError && (e.status === 401 || e.status === 404)) return true; throw e; });
  // The App's owner counts by its account ID. An owner in github.owners counts by its login, while that login belongs to the account
  // first seen under it (KnownInstallation.accountId).
  const counts = (i: AppInstallation) => {
    const login = i.account.login.toLowerCase();
    const why = i.account.id === appOwnerId ? null
      : !owners.has(login) ? 'its owner is not the App\'s owner or in github.owners'
      : [...known.values()].some((k) => k.owner.toLowerCase() === login && k.accountId !== undefined && k.accountId !== i.account.id)
        ? 'its owner\'s login now belongs to another account' : null;
    if (why !== null && !ignored.has(i.id)) { ignored.add(i.id); log.warn(`github App installation ignored: ${why}`, { installation: i.id, owner: i.account.login }); }
    return why === null;
  };
  async function loadInstallations(): Promise<Installation[]> {
    let listed: AppInstallation[];
    try {
      if (pathA) appOwnerId ??= await readAppOwner();
      listed = await walk<AppInstallation>(`/app/installations?per_page=${GITHUB_PAGE_SIZE}`, async (p) => {
        const r = await callJwt('GET', appPage(p)); return { data: r.data as AppInstallation[], next: nextOf(r.headers) };
      });
    } catch (e) {
      if (pathA && e instanceof GitHubError && (e.status === 401 || e.status === 404) && await appRefused()) return cut(appGone, APP_GONE);
      throw e;
    }
    appGone.revoked = false; appGone.notified = false; // the App answers: a deleted App's pause stays until Resume, as any other
    const found = pathA ? listed.filter(counts) : listed;
    const out: Installation[] = []; const listing: RepoListing[] = [];
    for (const i of found) {
      setSuspended(i.id, i.suspended_at !== null); // a suspended installation gives no token, so no repos
      const repos = i.suspended_at !== null ? [] : await walk<AppRepo>(`/installation/repositories?per_page=${GITHUB_PAGE_SIZE}`, async (p) => {
        const r = okOrThrow('GET', p, await callInstallation(i.id, 'GET', appPage(p), 'github_read')); return { data: (r.data as { repositories: AppRepo[] }).repositories, next: nextOf(r.headers) };
      });
      out.push({ id: i.id, account: i.account.login, repos: repos.map((r) => r.full_name) });
      listing.push(...repos.map((r) => ({ id: r.id, fullName: r.full_name, private: r.private, installation: i.id })));
    }
    for (const id of suspended) if (!found.some((i) => i.id === id)) suspended.delete(id); // an installation that is gone is not suspended
    if (pathA) track(listed, found);
    appRepos = listing;
    installed = {
      byRepo: new Map(out.flatMap((i) => i.repos.map((r): [string, number] => [r.toLowerCase(), i.id]))),
      byAccount: new Map(out.map((i): [string, number] => [i.account.toLowerCase(), i.id])),
    };
    return out;
  }
  const refreshInstallations = () => (loading ??= loadInstallations().finally(() => { loading = null; }));
  // Path A: the installations Otto knows, by ID, against a new list. A known ID under a new login that counts is a rename, not a cut;
  // under a new login that no longer counts, it is an owner of github.owners renamed: cut off, and kept, until the config names it.
  // A suspended one is cut off. A known one no longer listed is gone, and cut off, unless a new active installation on its owner took
  // its place, or it is still listed under its login but no longer counts (its owner left github.owners): then it is forgotten.
  function track(listed: AppInstallation[], found: AppInstallation[]): void {
    let changed = false;
    for (const i of found) {
      let k = known.get(i.id);
      if (!k) { k = { ...blank(i.account.login, 'app'), id: i.id, gone: false }; known.set(i.id, k); changed = true; }
      else if (k.owner !== i.account.login) { log.info('github App owner renamed', { installation: i.id, owner: i.account.login }); k.owner = i.account.login; changed = true; }
      if (k.accountId !== i.account.id) { k.accountId = i.account.id; changed = true; }
      k.gone = false; k.cause = 'app';
      if (i.suspended_at !== null) revoke(k, APP_CUT); else { k.revoked = false; k.notified = false; } // installed or unsuspended: calls work, and the pause stays until Resume
    }
    for (const k of [...known.values()]) {
      if (found.some((i) => i.id === k.id)) continue;
      const now = listed.find((i) => i.id === k.id);
      if (now && now.account.login.toLowerCase() !== k.owner.toLowerCase()) { k.cause = 'owner_renamed'; revoke(k, 'github App owner renamed, and github.owners still names the old login'); continue; }
      const replaced = found.some((i) => i.suspended_at === null && i.account.login.toLowerCase() === k.owner.toLowerCase());
      if (replaced || now) { known.delete(k.id); changed = true; } else { k.gone = true; revoke(k, APP_CUT); }
    }
    if (changed) remember();
  }

  // --- request ---
  // The path as the HTTP call will take it, below the API's base path: the URL resolves dot segments and %2e, so every check reads
  // what really goes out. Null when it resolves outside the base path, or is not a URL at all.
  function resolve(path: string): string | null {
    let p: string;
    try { p = new URL(base + path).pathname; } catch { return null; }
    return p.startsWith(`${basePath}/`) ? p.slice(basePath.length) : null;
  }
  // A page of a list the App walks itself (the Link header names it) stays inside the App's allowlist, like any path it is given.
  const appPage = (path: string): string => {
    const at = resolve(path);
    if (at === null || !APP_LOOKUP_PATH.test(at)) throw new WrongCredential(`the check-run App may not call GET ${path.split('?')[0]}`);
    return path;
  };
  // The next page of a list Otto's token, or the check-run App, reads. GitHub names a repo's own next page by the repo's id (/repositories/{id}/...), a path
  // whose owner only a lookup could tell, so that URL is never called: the next page is the path asked for (`at`, resolved) asked again,
  // with the link's paging query in place of its own. A link to any other path is refused.
  function ottoNext(verb: string, route: string, at: string, path: string, link: string): string {
    const next = new URL(link, baseUrl.origin); const lower = next.pathname.toLowerCase();
    const rest = /^\/repos\/[^/]+\/[^/]+(\/.*)?$/.exec(at.toLowerCase());
    const byId = /^\/repositories\/\d+(\/.*)?$/.exec(lower);
    if (lower !== at.toLowerCase() && !(rest && byId && (byId[1] ?? '') === (rest[1] ?? ''))) {
      throw new WrongCredential(`GitHub ${verb} ${route}: the next page it names, ${next.pathname}, is not this list`);
    }
    const query = new URL(base + path).searchParams; const asked = query.toString();
    for (const k of ['page', 'per_page', 'after', 'before']) { const v = next.searchParams.get(k); if (v === null) query.delete(k); else query.set(k, v); }
    // a link that pages by anything else (since, say) maps back to this very page: following it would read it GITHUB_MAX_PAGES times
    if (query.toString() === asked) throw new WrongCredential(`GitHub ${verb} ${route}: the next page it names is the same page again`);
    return query.size > 0 ? `${at}?${query}` : at;
  }

  async function request<T>(method: string, path: string, o: RequestOptions = {}): Promise<GitHubResponse<T>> {
    const verb = method.toUpperCase(); const route = path.split('?')[0]!; const as = o.as ?? 'otto';
    if (!path.startsWith('/')) throw new WrongCredential(`GitHub ${verb} ${route}: a path starts with /`); // base + path must stay on GitHub's host
    const at = resolve(path);
    if (at === null) throw new WrongCredential(`GitHub ${verb} ${route}: the path leaves the API`);
    const checkRepo = verb === 'POST' ? CHECK_RUN_PATH.exec(at)?.[1] : verb === 'GET' ? CHECK_READ_PATH.exec(at)?.[1] : undefined;
    if (as === 'app' && !checkRepo && !(verb === 'GET' && APP_LOOKUP_PATH.test(at))) throw new WrongCredential(`the check-run App may not call ${verb} ${route}`);
    if (as === 'app' && checkRepo && checkRepo.toLowerCase() !== o.repo?.toLowerCase()) throw new WrongCredential(`a check run for ${o.repo ?? 'no repo'} may not go to ${route}`);
    const write = o.write ?? (verb !== 'GET' && verb !== 'HEAD');
    const action: GuardAction = write ? 'github_write' : 'github_read';
    ask(action);

    let send: (ifNoneMatch?: string) => Promise<Raw>; let key: string;
    if (as === 'otto') {
      const owner = o.owner ?? o.repo?.split('/')[0] ?? null;
      // The token of one owner never goes to the repos or the org of another. A repo named by id has an owner only a lookup could
      // tell, so no token goes there; a path under /users names another account, so only a read goes there.
      const m = /^\/(repos|repositories|orgs|users)(?=\/|$)(?:\/([^/]*))?/.exec(at);
      let seen: string | null;
      try { seen = m?.[2] === undefined ? null : decodeURIComponent(m[2]); }
      catch { throw new WrongCredential(`GitHub ${verb} ${route}: not a path the token of ${owner} may call`); }
      if (m?.[1] === 'repositories') throw new WrongCredential(`GitHub ${verb} ${route}: a repo named by id has no owner to check`);
      if (m?.[1] === 'users' && verb !== 'GET') throw new WrongCredential(`GitHub ${verb} ${route}: ${config.agentName}'s token only reads under /users`);
      if (owner !== null && seen !== null && (m?.[1] === 'repos' || m?.[1] === 'orgs') && seen.toLowerCase() !== owner.toLowerCase()) {
        throw new WrongCredential(`the token for ${owner} may not call ${verb} ${route}`);
      }
      send = (ifNoneMatch) => callOtto(verb, path, owner, action, { body: o.body, ifNoneMatch }); key = `otto:${owner?.toLowerCase()} ${path}`;
    } else if (checkRepo) {
      if (!installed) await refreshInstallations();
      const id = installed?.byRepo.get(checkRepo.toLowerCase());
      if (id === undefined) throw new AppNotInstalled(checkRepo);
      send = (ifNoneMatch) => callInstallation(id, verb, path, action, o.body, ifNoneMatch); key = `app:${id} ${path}`; // a check-run read sends its ETag
    } else if (at.startsWith('/app/') || at === '/app') {
      send = async () => http(verb, path, makeJwt(), action); key = `jwt ${path}`;
    } else { // /installation/...: the installation of the repo, or of the owner's account
      if (!installed) await refreshInstallations();
      const id = o.repo ? installed?.byRepo.get(o.repo.toLowerCase()) : o.owner ? installed?.byAccount.get(o.owner.toLowerCase()) : undefined;
      if (id === undefined) throw new AppNotInstalled(o.repo ?? o.owner ?? '(none)');
      send = () => callInstallation(id, verb, path, action); key = `app:${id} ${path}`;
    }

    const cached = o.etag && verb === 'GET' ? etags.get(key) : undefined;
    const r = await send(cached?.etag);
    if (r.status === 304 && cached) return { status: 304, data: structuredClone(cached.data) as T, notModified: true, next: cached.next, date: r.headers.get('date') };
    if (r.status >= 400 || r.status === 304) {
      log.warn('github call failed', { method: verb, path: route, status: r.status, as });
      throw new GitHubError(verb, path, r.status, r.data);
    }
    const etag = r.headers.get('etag'); const link = nextOf(r.headers);
    const next = link !== null && (as === 'otto' || checkRepo !== undefined) ? ottoNext(verb, route, at, path, link) : link; // a check-run read pages as Otto's do
    if (o.etag && verb === 'GET' && etag) { // the copy kept is not the one returned, so a caller cannot change what the next 304 returns
      etags.delete(key); etags.set(key, { etag, data: structuredClone(r.data), next });
      if (etags.size > GITHUB_ETAG_CACHE_MAX) etags.delete(etags.keys().next().value!);
    }
    if (write) log.info('github write', { method: verb, path: route, status: r.status, as });
    return { status: r.status, data: r.data as T, notModified: false, next, date: r.headers.get('date') };
  }

  async function graphql<T>(query: string, variables: Record<string, unknown>, repo: string): Promise<T> {
    const write = !(GRAPHQL_READ.test(query) && !/\bmutation\b/.test(query)); // fails closed: what is not clearly a query is a write
    const r = await request<{ data?: T; errors?: { message?: string }[] }>('POST', '/graphql', { repo, body: { query, variables }, write });
    const errors = r.data.errors;
    if (errors && errors.length > 0) throw new GitHubError('POST', '/graphql', r.status, r.data, `answered with errors: ${errors.map((e) => e.message ?? '').join('; ').slice(0, 200)}`);
    return r.data.data as T;
  }

  async function installations(): Promise<Installation[]> { ask('github_read'); return refreshInstallations(); }

  async function repos(): Promise<RepoListing[]> {
    ask('github_read');
    if (pathA) { // the App is Otto: a list that fails, or an owner cut off, gives no list at all, so no repo of theirs counts as lost
      await refreshInstallations();
      const off = [...known.values()].filter((k) => k.revoked);
      if (off.length > 0) { await Promise.all(off.map(notifyRevoked)); throw new TokenRevoked(off[0]!.owner); }
      return [...appRepos];
    }
    try { await refreshInstallations(); } catch (e) { // the App is for check runs only: a broken one never stops the repo list
      if (e instanceof GuardRefused) throw e;
      log.warn('github installations could not be read', { error: e });
    }
    const out: RepoListing[] = []; const seen = new Set<string>();
    for (const t of ottos.values()) {
      const list = await walk<{ id: number; full_name: string; private: boolean; owner: { login: string }; permissions?: { push?: boolean } }>(
        `/user/repos?per_page=${GITHUB_PAGE_SIZE}`, (p) => request('GET', p, { owner: t.owner }));
      for (const r of list) { // a classic token also sees repos of other owners: each repo is listed through its own owner's token
        if (r.permissions?.push !== true || r.owner.login.toLowerCase() !== t.owner.toLowerCase() || seen.has(r.full_name.toLowerCase())) continue;
        seen.add(r.full_name.toLowerCase());
        out.push({ id: r.id, fullName: r.full_name, private: r.private, installation: installed?.byRepo.get(r.full_name.toLowerCase()) ?? null });
      }
    }
    return out;
  }

  const pollAllowed = () => [...limits.values()].every((l) => clock.now() >= l.retryMs && !(l.remaining < RATE_LIMIT_FLOOR * l.limit && clock.now() < l.resetMs));
  const tokenEnds = () => (pathA ? [] : [...ottos.values()].map((t) => ({ owner: t.owner, at: t.end })));
  const secrets = () => [...[...ottos.values()].map((t) => t.token), ...[...installTokens.values(), ...retired.filter((t) => t.expiresAt > clock.now())].map((t) => t.token), lastJwt]
    .filter((s) => s !== '');

  const rearm = (): string[] => {
    const told = [...known.values()].filter((k) => k.gone && k.notified); // only an uninstall the owner was told of, then resumed past
    for (const k of told) known.delete(k.id);
    for (const t of [...ottos.values(), appGone, ...known.values()]) if (t.revoked) t.notified = false;
    if (told.length > 0) remember();
    return told.map((k) => k.owner);
  };

  return { request, graphql, installations, repos, pollAllowed, tokenEnds, secrets, rearm, appSuspended: () => suspended.size > 0, gitAuth };
}

// Path A before the App is made (hasIdentity is false): the control plane still starts, and serves the site.
export class NoIdentity extends Error {
  constructor() { super('there is no GitHub identity yet: set up the GitHub App on the site'); this.name = new.target.name; }
}
export const NO_IDENTITY = (agent: string) => `${agent} has no GitHub identity yet. Set it up.`; // the notice on Today, and a new task's refusal
// The client until then: every call is refused before anything is sent, and it holds no secret.
export function idleGitHub(): GitHub {
  const refuse = () => Promise.reject(new NoIdentity());
  return { request: refuse, graphql: refuse, installations: refuse, repos: refuse, pollAllowed: () => false, tokenEnds: () => [], secrets: () => [],
    rearm: () => [], appSuspended: () => false, gitAuth: refuse };
}
