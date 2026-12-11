import { paths } from '@dulystaff/contract';
import { useMemo, useSyncExternalStore } from 'react';

export type Route =
  | { name: 'today' } | { name: 'ledger'; seq?: number }
  | { name: 'task'; id: number } | { name: 'decision'; id: number }
  | { name: 'passkeys' } | { name: 'setup'; token: string } | { name: 'github_app'; code?: string; state?: string } | { name: 'missing' };

const MISSING: Route = { name: 'missing' };
const num = (s: string | undefined) => (s !== undefined && /^\d+$/.test(s) && Number.isSafeInteger(Number(s)) ? Number(s) : undefined);

// `path` is location.pathname. `hash` is location.hash and matters only on /setup, whose one-time token lives in the
// fragment as the contract writes the link (/setup#token=<token>), so it never reaches the server, the tunnel or their logs.
// `search` is location.search and matters only on the GitHub App's page, where GitHub sends the owner back with ?code=...&state=...
export function parseRoute(path: string, hash = '', search = ''): Route {
  const [a, b, ...rest] = path.split('/').filter(Boolean);
  if (rest.length) return MISSING;
  if (`/${a}/${b}` === paths.githubApp) {
    const q = new URLSearchParams(search);
    return { name: 'github_app', code: q.get('code') ?? undefined, state: q.get('state') ?? undefined };
  }
  if (a === undefined) return { name: 'today' };
  if (a === 'new' && b === undefined) return { name: 'today' }; // New task folded into Today; old links and home-screen icons land there
  if (a === 'passkeys' && b === undefined) return { name: 'passkeys' };
  if (a === 'ledger') return b === undefined ? { name: 'ledger' } : num(b) === undefined ? MISSING : { name: 'ledger', seq: num(b) };
  if (a === 'tasks') return num(b) === undefined ? MISSING : { name: 'task', id: num(b)! };
  if (a === 'decisions') return num(b) === undefined ? MISSING : { name: 'decision', id: num(b)! };
  const token = a === 'setup' && b === undefined ? /^#token=(.+)$/.exec(hash)?.[1] : undefined; // no token= is no setup link
  if (token !== undefined) {
    try { return { name: 'setup', token: decodeURIComponent(token) }; } catch { return MISSING; } // a broken %-escape
  }
  return MISSING;
}

export const href = {
  today: '/', passkeys: '/passkeys',
  ledger: (seq?: number) => (seq === undefined ? '/ledger' : `/ledger/${seq}`),
  task: (id: number) => `/tasks/${id}`,
  decision: (id: number) => `/decisions/${id}`,
};

const where = () => location.pathname + location.search + location.hash; // a string, so the snapshot is stable between changes

function subscribe(cb: () => void) {
  window.addEventListener('popstate', cb);
  window.addEventListener('hashchange', cb);
  return () => {
    window.removeEventListener('popstate', cb);
    window.removeEventListener('hashchange', cb);
  };
}

// In-app navigation: pushState fires no event, so announce the change the way the back button does.
// `replace` swaps the current history entry instead of adding one: Setup uses it to scrub /setup#token=<token> after the token is used.
export function navigate(to: string, opts: { replace?: boolean } = {}) {
  if (opts.replace) history.replaceState(null, '', to); else history.pushState(null, '', to);
  window.dispatchEvent(new PopStateEvent('popstate'));
}

export function useRoute(): Route {
  const at = useSyncExternalStore(subscribe, where);
  return useMemo(() => {
    const i = at.indexOf('#'); // a path never holds a literal '#' or '?': they are %23 and %3F
    const [rest, hash] = i < 0 ? [at, ''] : [at.slice(0, i), at.slice(i)];
    const q = rest.indexOf('?');
    return q < 0 ? parseRoute(rest, hash) : parseRoute(rest.slice(0, q), hash, rest.slice(q));
  }, [at]);
}
