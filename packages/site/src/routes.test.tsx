import { act, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { href, navigate, parseRoute, useRoute } from './routes';

afterEach(() => history.replaceState(null, '', '/'));

it.each([
  ['', { name: 'today' }], ['/', { name: 'today' }], ['/new', { name: 'today' }], // the old New task page: old links and home-screen icons open Today
  ['/ledger', { name: 'ledger' }], ['/ledger/2316', { name: 'ledger', seq: 2316 }], ['/ledger/x', { name: 'missing' }],
  ['/ledger/99999999999999999999', { name: 'missing' }],
  ['/tasks/13', { name: 'task', id: 13 }], ['/tasks/x', { name: 'missing' }], ['/tasks', { name: 'missing' }], ['/tasks/13/more', { name: 'missing' }],
  ['/decisions/14', { name: 'decision', id: 14 }], ['/decisions/d14', { name: 'missing' }],
  ['/tasks/%31%33', { name: 'missing' }], // ids are plain digits, never decoded
  ['/passkeys', { name: 'passkeys' }], ['/nope', { name: 'missing' }],
  ['/setup/tok_A-9', { name: 'missing' }], // the token lives in the fragment, never in the path
])('%s is %o', (path, route) => expect(parseRoute(path)).toEqual(route));

it.each([
  ['/setup', '#token=tok_A-9', { name: 'setup', token: 'tok_A-9' }],
  ['/setup', '#token=a%2Bb', { name: 'setup', token: 'a+b' }],
  ['/setup', '#token=%E0%A4%A', { name: 'missing' }], // a broken escape is a missing page, not a crash
  ['/setup', '', { name: 'missing' }], ['/setup', '#', { name: 'missing' }], ['/setup', '#token=', { name: 'missing' }],
  ['/setup', '#tok_A-9', { name: 'missing' }], // the link is #token=<token>: a bare fragment is not a setup link
  ['/setup', '#tokens=tok_A-9', { name: 'missing' }], ['/setup', '#a#token=tok_A-9', { name: 'missing' }],
  ['/ledger', '#top', { name: 'ledger' }], // the fragment means nothing outside setup
])('%s with hash %s is %o', (path, hash, route) => expect(parseRoute(path, hash)).toEqual(route));

// GitHub sends the owner back to the contract's paths.githubApp with ?code=...&state=...; the query means nothing on any other page.
it.each([
  ['/setup/github-app', '', { name: 'github_app' }], ['/setup/github-app/', '', { name: 'github_app' }],
  ['/setup/github-app', '?code=c0de&state=s1', { name: 'github_app', code: 'c0de', state: 's1' }],
  ['/setup/github-app', '?state=a%2Bb&code=c0de&x=1', { name: 'github_app', code: 'c0de', state: 'a+b' }],
  ['/setup/github-app', '?code=c0de', { name: 'github_app', code: 'c0de' }],
  ['/setup/github-app/x', '?code=c0de&state=s1', { name: 'missing' }],
  ['/ledger', '?code=c0de&state=s1', { name: 'ledger' }], ['/setup', '?code=c0de', { name: 'missing' }],
])('%s with query %s is %o', (path, search, route) => expect(parseRoute(path, '', search)).toEqual(route));

it('href gives paths, and they round-trip', () => {
  expect([href.today, href.passkeys, href.ledger(), href.ledger(2316), href.task(13), href.decision(14)])
    .toEqual(['/', '/passkeys', '/ledger', '/ledger/2316', '/tasks/13', '/decisions/14']);
  expect(parseRoute(href.task(13))).toEqual({ name: 'task', id: 13 });
  expect(parseRoute(href.decision(14))).toEqual({ name: 'decision', id: 14 });
  expect(parseRoute(href.ledger(2316))).toEqual({ name: 'ledger', seq: 2316 });
  expect(parseRoute(href.ledger())).toEqual({ name: 'ledger' });
  expect(Object.keys(href)).not.toContain('new'); // New task is no longer a place
});

let renders = 0;
function Where() {
  renders++;
  return <p>{JSON.stringify(useRoute())}</p>;
}

it('useRoute reads the address, and follows popstate and navigate', () => {
  history.replaceState(null, '', '/tasks/13');
  renders = 0;
  render(<Where />);
  expect(screen.getByText('{"name":"task","id":13}')).toBeTruthy();
  expect(renders).toBe(1); // a stable snapshot: no render loop

  act(() => {
    history.pushState(null, '', '/passkeys');
    window.dispatchEvent(new PopStateEvent('popstate'));
  });
  expect(screen.getByText('{"name":"passkeys"}')).toBeTruthy();

  act(() => navigate('/ledger/2316'));
  expect(location.pathname).toBe('/ledger/2316');
  expect(screen.getByText('{"name":"ledger","seq":2316}')).toBeTruthy();

  act(() => navigate('/setup#token=tok1'));
  expect(location.pathname + location.hash).toBe('/setup#token=tok1');
  expect(screen.getByText('{"name":"setup","token":"tok1"}')).toBeTruthy();

  act(() => navigate('/setup/github-app?code=c0de&state=s1#top'));
  expect(screen.getByText('{"name":"github_app","code":"c0de","state":"s1"}')).toBeTruthy();
});

it('navigate adds a history entry', () => {
  const before = history.length;
  render(<Where />);
  act(() => navigate('/new'));
  expect(history.length).toBe(before + 1);
});

it('navigate with replace swaps the current entry, and still tells the subscribers', () => {
  history.replaceState(null, '', '/setup#token=tok1');
  render(<Where />);
  expect(screen.getByText('{"name":"setup","token":"tok1"}')).toBeTruthy();
  const before = history.length;
  act(() => navigate('/', { replace: true }));
  expect(history.length).toBe(before);
  expect(location.pathname + location.hash).toBe('/'); // the token is gone from the address bar
  expect(screen.getByText('{"name":"today"}')).toBeTruthy();
});

it('every listener useRoute adds is removed again on unmount', () => {
  const added = vi.spyOn(window, 'addEventListener');
  const removed = vi.spyOn(window, 'removeEventListener');
  render(<Where />).unmount();
  const mine = (spy: typeof added) => spy.mock.calls.filter(([t]) => t === 'popstate' || t === 'hashchange');
  expect(mine(added).length).toBeGreaterThan(0);
  expect(mine(removed)).toEqual(mine(added));
  vi.restoreAllMocks();
});
