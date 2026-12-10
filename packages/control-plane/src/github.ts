// Every call to GitHub goes through here. Two credentials only:
//   Otto's token, one per owner (an organization's fine-grained token, a personal account's classic token): every read and write.
//   The check-run App, for check runs and for finding its own installations (docs/design.md, "Its identity on GitHub"): the App's JWT,
//   and the installation tokens it buys with it. A fine-grained token cannot call the Checks API, which is why the App stays.
// Nothing here logs a token or a JWT, and an error names the route, never the header. The guard is asked before any call.
import { createPrivateKey, sign } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { Iso } from '@dulystaff/contract';
import type { Config } from './config.ts';
import { APP_JWT_BACKDATE_S, APP_JWT_LIFETIME_S, GITHUB_FETCH_TIMEOUT_MS, GITHUB_PAGE_SIZE, RATE_LIMIT_FLOOR, TOKEN_RENEW_BEFORE_MS } from './constants.ts';
import type { Log } from './log.ts';
import type { Clock, Guard, GuardAction } from './ports.ts';

export class TokenRevoked extends Error {
  owner: string;
  constructor(owner: string) { super(`Otto's GitHub token for ${owner} was revoked`); this.name = new.target.name; this.owner = owner; }
}
export class NoToken extends Error {
  owner: string | null;
  constructor(owner: string | null) { super(owner === null ? 'no GitHub token: the call names neither a repo nor an owner' : `no GitHub token for the owner ${owner}`); this.name = new.target.name; this.owner = owner; }
}
export class WrongCredential extends Error {
  constructor(method: string, path: string) { super(`the check-run App may not call ${method} ${path}`); this.name = new.target.name; }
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
  etag?: boolean; // send If-None-Match, and answer a 304 from the copy kept in memory
  write?: boolean; // asks the guard for github_write; left out, any call but GET and HEAD counts as a write
}
// status is the one GitHub sent: 304 when notModified.
export interface GitHubResponse<T> { status: number; data: T; notModified: boolean }
export interface Installation { id: number; account: string; repos: string[] }
export interface RepoListing { fullName: string; private: boolean; installation: number | null }

export interface GitHub {
  request<T>(method: string, path: string, o?: RequestOptions): Promise<GitHubResponse<T>>;
  graphql<T>(query: string, variables: Record<string, unknown>, repo: string): Promise<T>;
  installations(): Promise<Installation[]>; // where the check-run App is installed (the App's JWT); also refreshes what check runs know
  repos(): Promise<RepoListing[]>; // what Otto's tokens can push to, each with the App's installation or null
  pollAllowed(): boolean;
  tokenEnds(): { owner: string; at: Iso | null }[];
  secrets(): string[]; // for the log's redaction
}
export interface GitHubDeps {
  config: Config; clock: Clock; guard: Guard; log: Log;
  onRevoked: (owner: string) => Promise<void>; // main pauses with token_revoked
  onAppSuspended: () => void; // a notice; the agent is not paused
}

const API_VERSION = '2022-11-28';
const CHECK_RUN_PATH = /^\/repos\/([^/]+\/[^/]+)\/check-runs$/;
const APP_LOOKUP_PATH = /^\/(?:app|installation)(?:\/|$)/;

interface Raw { status: number; headers: Headers; data: unknown }
interface OttoToken { owner: string; file: string; token: string; revoked: boolean; end: Iso | null }
interface RateLimit { remaining: number; limit: number; resetMs: number; retryMs: number }
interface AppInstallation { id: number; account: { login: string }; suspended_at: string | null }

const num = (v: string | null) => (v === null || v.trim() === '' ? NaN : Number(v));

export function createGitHub(deps: GitHubDeps): GitHub {
  const { config, clock, guard, log } = deps;
  const base = config.github.apiUrl.replace(/\/+$/, '');
  const appId = config.github.app.appId;
  let lastJwt = '';

  const ottos = new Map<string, OttoToken>(); // by lowercase owner
  for (const t of config.github.tokens) ottos.set(t.owner.toLowerCase(), { owner: t.owner, file: t.file, token: readFileSync(t.file, 'utf8').trim(), revoked: false, end: null });
  const limits = new Map<string, RateLimit>(); // by lowercase owner: GitHub counts the limit for each token
  const etags = new Map<string, { etag: string; data: unknown }>(); // shortcut: never trimmed; one entry per polled URL and owner, a bounded set

  const ask = (action: GuardAction) => { if (!guard.allows(action)) throw new GuardRefused(action); };

  // One HTTP call. Never throws for an HTTP status; throws GitHubError with status 0 when there is no answer.
  async function http(method: string, path: string, bearer: string, o: { body?: unknown; ifNoneMatch?: string } = {}): Promise<Raw> {
    const headers: Record<string, string> = { accept: 'application/vnd.github+json', 'x-github-api-version': API_VERSION, 'user-agent': 'dulystaff', authorization: `Bearer ${bearer}` };
    if (o.body !== undefined) headers['content-type'] = 'application/json';
    if (o.ifNoneMatch) headers['if-none-match'] = o.ifNoneMatch;
    try {
      const res = await fetch(base + path, { method, headers, body: o.body === undefined ? undefined : JSON.stringify(o.body), signal: AbortSignal.timeout(GITHUB_FETCH_TIMEOUT_MS) });
      const text = await res.text();
      let data: unknown = null;
      if (text !== '') { try { data = JSON.parse(text); } catch { data = text; } }
      return { status: res.status, headers: res.headers, data };
    } catch {
      throw new GitHubError(method, path, 0, null, 'got no answer (no connection, or it took too long)');
    }
  }
  const okOrThrow = (method: string, path: string, r: Raw) => { if (r.status >= 400) throw new GitHubError(method, path, r.status, r.data); return r.data; };

  // --- Otto's tokens ---
  // Reads the owner's token file again. True when it holds a token other than `than`; that token is then the one in use, and not revoked.
  const reread = (st: OttoToken, than: string): boolean => {
    let fresh = '';
    try { fresh = readFileSync(st.file, 'utf8').trim(); } catch { /* shortcut: a file that cannot be read counts as unchanged; the next call reads it again */ }
    if (fresh === '' || fresh === than) return false;
    st.token = fresh; st.revoked = false; st.end = null;
    return true;
  };
  const note = (owner: string, h: Headers) => {
    const prev = limits.get(owner) ?? { remaining: Infinity, limit: 1, resetMs: 0, retryMs: 0 };
    const remaining = num(h.get('x-ratelimit-remaining')); const limit = num(h.get('x-ratelimit-limit')); const reset = num(h.get('x-ratelimit-reset')); const retry = num(h.get('retry-after'));
    limits.set(owner, {
      remaining: Number.isNaN(remaining) ? prev.remaining : remaining, limit: Number.isNaN(limit) ? prev.limit : limit,
      resetMs: Number.isNaN(reset) ? prev.resetMs : reset * 1000, retryMs: Number.isNaN(retry) ? prev.retryMs : clock.now() + retry * 1000,
    });
  };

  async function callOtto(method: string, path: string, owner: string | null, o: { body?: unknown; ifNoneMatch?: string }): Promise<Raw> {
    const st = owner === null ? undefined : ottos.get(owner.toLowerCase());
    if (!st) throw new NoToken(owner);
    if (st.revoked && !reread(st, st.token)) throw new TokenRevoked(st.owner); // no request until the file holds another token
    let used = st.token;
    let r = await http(method, path, used, o);
    if (r.status === 401) {
      if (reread(st, used)) { used = st.token; r = await http(method, path, used, o); } // a new token was put in the file: not a revocation
      if (r.status === 401) {
        if (!st.revoked) { // the flag is set before the await, so calls made together raise it once
          st.revoked = true; log.warn('github token revoked', { owner: st.owner });
          try { await deps.onRevoked(st.owner); } catch (e) { log.error('github onRevoked failed', { owner: st.owner, error: e }); }
        }
        throw new TokenRevoked(st.owner);
      }
    }
    const key = st.owner.toLowerCase();
    note(key, r.headers);
    const end = Date.parse(r.headers.get('github-authentication-token-expiration') ?? '');
    st.end = Number.isNaN(end) ? null : new Date(end).toISOString();
    return r;
  }

  // --- the check-run App ---
  const b64 = (v: unknown) => Buffer.from(JSON.stringify(v)).toString('base64url');
  function makeJwt(): string {
    const t = Math.floor(clock.now() / 1000);
    const head = `${b64({ alg: 'RS256', typ: 'JWT' })}.${b64({ iat: t - APP_JWT_BACKDATE_S, exp: t + APP_JWT_LIFETIME_S, iss: appId })}`;
    lastJwt = `${head}.${sign('sha256', Buffer.from(head), createPrivateKey(readFileSync(config.github.app.privateKeyFile))).toString('base64url')}`;
    return lastJwt;
  }
  async function callJwt<T>(method: string, path: string): Promise<T> { return okOrThrow(method, path, await http(method, path, makeJwt())) as T; }

  const installTokens = new Map<number, { token: string; expiresAt: number }>();
  const minting = new Map<number, Promise<string>>();
  async function installationToken(id: number): Promise<string> {
    const have = installTokens.get(id);
    if (have && have.expiresAt - clock.now() >= TOKEN_RENEW_BEFORE_MS) return have.token;
    let p = minting.get(id);
    if (!p) {
      p = callJwt<{ token: string; expires_at: string }>('POST', `/app/installations/${id}/access_tokens`)
        .then((r) => { installTokens.set(id, { token: r.token, expiresAt: Date.parse(r.expires_at) }); return r.token; })
        .finally(() => { minting.delete(id); });
      minting.set(id, p);
    }
    return p;
  }

  let suspendedNotified = false; // one notice for a suspension; the next good installation call re-arms it
  const notifySuspended = () => { if (!suspendedNotified) { suspendedNotified = true; log.warn('github check-run App is suspended'); deps.onAppSuspended(); } };
  async function checkSuspended(id: number) {
    try { if ((await callJwt<AppInstallation>('GET', `/app/installations/${id}`)).suspended_at) notifySuspended(); } catch (e) { log.warn('github suspension check failed', { error: e }); }
  }
  async function callInstallation(id: number, method: string, path: string, body?: unknown): Promise<Raw> {
    let r: Raw;
    try {
      r = await http(method, path, await installationToken(id), { body });
    } catch (e) {
      if (e instanceof GitHubError && (e.status === 401 || e.status === 403)) await checkSuspended(id); // the token could not be made
      throw e;
    }
    if (r.status === 401 || r.status === 403) { installTokens.delete(id); await checkSuspended(id); } else if (r.status < 400) suspendedNotified = false;
    return r;
  }

  // Which repo has which installation: filled by installations(), and by the first check run when nothing was loaded yet.
  // A repo missing from it has no installation, and the answer costs no call. The periodic repo refresh keeps it current.
  let installed: { byRepo: Map<string, number>; byAccount: Map<string, number> } | null = null;
  let loading: Promise<Installation[]> | null = null;
  async function loadInstallations(): Promise<Installation[]> {
    const found: AppInstallation[] = [];
    for (let at = 1; ; at++) {
      const list = await callJwt<AppInstallation[]>('GET', `/app/installations?per_page=${GITHUB_PAGE_SIZE}&page=${at}`);
      found.push(...list);
      if (list.length < GITHUB_PAGE_SIZE) break;
    }
    const out: Installation[] = [];
    for (const i of found) {
      const repos: string[] = [];
      if (i.suspended_at) notifySuspended(); // a suspended installation gives no token, so no repos
      else for (let at = 1; ; at++) {
        const path = `/installation/repositories?per_page=${GITHUB_PAGE_SIZE}&page=${at}`;
        const list = (okOrThrow('GET', path, await callInstallation(i.id, 'GET', path)) as { repositories: { full_name: string }[] }).repositories;
        repos.push(...list.map((r) => r.full_name));
        if (list.length < GITHUB_PAGE_SIZE) break;
      }
      out.push({ id: i.id, account: i.account.login, repos });
    }
    installed = {
      byRepo: new Map(out.flatMap((i) => i.repos.map((r): [string, number] => [r.toLowerCase(), i.id]))),
      byAccount: new Map(out.map((i): [string, number] => [i.account.toLowerCase(), i.id])),
    };
    return out;
  }
  const refreshInstallations = () => (loading ??= loadInstallations().finally(() => { loading = null; }));

  // --- request ---
  async function request<T>(method: string, path: string, o: RequestOptions = {}): Promise<GitHubResponse<T>> {
    const verb = method.toUpperCase(); const route = path.split('?')[0]!; const as = o.as ?? 'otto';
    const checkRepo = verb === 'POST' ? CHECK_RUN_PATH.exec(route)?.[1] : undefined;
    if (as === 'app' && !checkRepo && !(verb === 'GET' && APP_LOOKUP_PATH.test(route))) throw new WrongCredential(verb, route);
    const write = o.write ?? (verb !== 'GET' && verb !== 'HEAD');
    ask(write ? 'github_write' : 'github_read');

    let send: (ifNoneMatch?: string) => Promise<Raw>; let key: string;
    if (as === 'otto') {
      const owner = o.owner ?? o.repo?.split('/')[0] ?? null;
      send = (ifNoneMatch) => callOtto(verb, path, owner, { body: o.body, ifNoneMatch }); key = `otto:${owner?.toLowerCase()} ${path}`;
    } else if (checkRepo) {
      if (!installed) await refreshInstallations();
      const id = installed?.byRepo.get(checkRepo.toLowerCase());
      if (id === undefined) throw new AppNotInstalled(checkRepo);
      send = () => callInstallation(id, verb, path, o.body); key = `app:${id} ${path}`;
    } else if (route.startsWith('/app')) {
      send = async () => http(verb, path, makeJwt()); key = `jwt ${path}`;
    } else { // /installation/...: the installation of the repo, or of the owner's account
      if (!installed) await refreshInstallations();
      const id = o.repo ? installed?.byRepo.get(o.repo.toLowerCase()) : o.owner ? installed?.byAccount.get(o.owner.toLowerCase()) : undefined;
      if (id === undefined) throw new AppNotInstalled(o.repo ?? o.owner ?? '(none)');
      send = () => callInstallation(id, verb, path); key = `app:${id} ${path}`;
    }

    const cached = o.etag && verb === 'GET' ? etags.get(key) : undefined;
    const r = await send(cached?.etag);
    if (r.status === 304 && cached) return { status: 304, data: cached.data as T, notModified: true };
    if (r.status >= 400 || r.status === 304) {
      log.warn('github call failed', { method: verb, path: route, status: r.status, as });
      throw new GitHubError(verb, path, r.status, r.data);
    }
    const etag = r.headers.get('etag');
    if (o.etag && verb === 'GET' && etag) etags.set(key, { etag, data: r.data });
    if (write) log.info('github write', { method: verb, path: route, status: r.status, as });
    return { status: r.status, data: r.data as T, notModified: false };
  }

  async function graphql<T>(query: string, variables: Record<string, unknown>, repo: string): Promise<T> {
    const mutation = /^\s*(?:#[^\n]*\n\s*)*mutation\b/.test(query);
    const r = await request<{ data?: T; errors?: { message?: string }[] }>('POST', '/graphql', { repo, body: { query, variables }, write: mutation });
    const errors = r.data.errors;
    if (errors && errors.length > 0) throw new GitHubError('POST', '/graphql', r.status, r.data, `answered with errors: ${errors.map((e) => e.message ?? '').join('; ').slice(0, 200)}`);
    return r.data.data as T;
  }

  async function installations(): Promise<Installation[]> { ask('github_read'); return refreshInstallations(); }

  async function repos(): Promise<RepoListing[]> {
    ask('github_read');
    try { await refreshInstallations(); } catch (e) { // the App is for check runs only: a broken one never stops the repo list
      if (e instanceof GuardRefused) throw e;
      log.warn('github installations could not be read', { error: e });
    }
    const out: RepoListing[] = []; const seen = new Set<string>();
    for (const t of ottos.values()) {
      for (let at = 1; ; at++) {
        const list = (await request<{ full_name: string; private: boolean; owner: { login: string }; permissions?: { push?: boolean } }[]>(
          'GET', `/user/repos?per_page=${GITHUB_PAGE_SIZE}&page=${at}`, { owner: t.owner })).data;
        for (const r of list) { // a classic token also sees repos of other owners: each repo is listed through its own owner's token
          if (r.permissions?.push !== true || r.owner.login.toLowerCase() !== t.owner.toLowerCase() || seen.has(r.full_name.toLowerCase())) continue;
          seen.add(r.full_name.toLowerCase());
          out.push({ fullName: r.full_name, private: r.private, installation: installed?.byRepo.get(r.full_name.toLowerCase()) ?? null });
        }
        if (list.length < GITHUB_PAGE_SIZE) break;
      }
    }
    return out;
  }

  const pollAllowed = () => [...limits.values()].every((l) => clock.now() >= l.retryMs && !(l.remaining < RATE_LIMIT_FLOOR * l.limit && clock.now() < l.resetMs));
  const tokenEnds = () => [...ottos.values()].map((t) => ({ owner: t.owner, at: t.end }));
  const secrets = () => [...[...ottos.values()].map((t) => t.token), ...[...installTokens.values()].map((t) => t.token), lastJwt].filter((s) => s !== '');

  return { request, graphql, installations, repos, pollAllowed, tokenEnds, secrets };
}
