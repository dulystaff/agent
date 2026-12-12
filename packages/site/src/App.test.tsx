import type { Today } from '@dulystaff/contract';
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import page from '../index.html?raw';
import { ApiError } from './api';
import { App } from './App';
import css from './app.css?raw';
import { connectEvents } from './events';
import { signInWithPasskey } from './passkey';
import { navigate } from './routes';
import { fakeApi } from './test/fakeApi';
import { fixtures } from './test/fixtures';
import { grabApp, renderWithApp } from './test/render';

vi.mock('./events', () => ({ connectEvents: vi.fn() }));
vi.mock('./passkey', async (real) => ({ ...(await real<typeof import('./passkey')>()), signInWithPasskey: vi.fn() }));
beforeEach(() => {
  vi.mocked(connectEvents).mockReset().mockImplementation(() => () => {});
  vi.mocked(signInWithPasskey).mockReset();
  sessionStorage.clear();
});
afterEach(() => {
  vi.restoreAllMocks(); // the spies on Date.now and Storage
  delete (document as { visibilityState?: unknown }).visibilityState; // back to jsdom's own getter
});

const withToday = (today: () => Promise<Today>) => fakeApi({ today });
const STALE = 'Could not refresh Today. What you see may be out of date.';
const todayCalls = (api: { calls: { name: string }[] }) => api.calls.filter((c) => c.name === 'today').length;
const ACCESS_LINE = 'Cloudflare Access did not let this browser in. Open the site again to sign in to Access.';
const banner = () => document.querySelector('p.note[role="status"]')!;
// Today answers well first, then with `then`: a session or a connection that ends while the site is open.
function goodThen(then: () => Promise<Today>) {
  let n = 0;
  return withToday(() => (n++ === 0 ? Promise.resolve(structuredClone(fixtures.today)) : then()));
}
// Today answers well while `session.on`, and 401 otherwise. A sign-in turns it on, as the server's cookie does.
function withSession(session: { on: boolean }) {
  vi.mocked(signInWithPasskey).mockImplementation(async () => { session.on = true; return 'done'; });
  return withToday(() => (session.on ? Promise.resolve(structuredClone(fixtures.today)) : Promise.reject(new ApiError('signed-out', 401))));
}
function show(state: DocumentVisibilityState) {
  Object.defineProperty(document, 'visibilityState', { value: state, configurable: true });
  act(() => void document.dispatchEvent(new Event('visibilitychange')));
}

it('no session: only sign-in, no top bar', async () => {
  renderWithApp(<App />, { api: withToday(() => Promise.reject(new ApiError('signed-out', 401))) });
  expect(await screen.findByRole('button', { name: /^Sign in with/ })).toBeTruthy();
  expect(document.querySelector('header.top')).toBeNull();
});
it('a setup link works without a session', async () => {
  renderWithApp(<App />, { route: '/setup#token=tok1', api: withToday(() => Promise.reject(new ApiError('signed-out', 401))) });
  expect(await screen.findByRole('heading', { name: 'Make a passkey for this site' })).toBeTruthy();
});
it('an Access failure reloads once, then explains', async () => {
  const reload = vi.fn();
  const api = withToday(() => Promise.reject(new ApiError('access', 403)));
  const first = renderWithApp(<App reload={reload} />, { api });
  await waitFor(() => expect(reload).toHaveBeenCalledTimes(1));
  first.unmount();
  renderWithApp(<App reload={reload} />, { api });
  expect(await screen.findByText(ACCESS_LINE)).toBeTruthy();
  expect(screen.getAllByRole('heading', { level: 1 })).toHaveLength(1);
  expect(reload).toHaveBeenCalledTimes(1);
});
it.each([31_000, -60_000])('the Access line stays when the page draws again with the clock moved %i ms', async (shift) => {
  sessionStorage.setItem('dulystaff.accessReload', String(Date.now())); // this tab has just reloaded for Access
  const reload = vi.fn();
  renderWithApp(<App reload={reload} />, { api: withToday(() => Promise.reject(new ApiError('access', 403))) });
  await screen.findByText(ACCESS_LINE);
  vi.spyOn(Date, 'now').mockReturnValue(Date.now() + shift);
  act(() => navigate('/ledger')); // any new draw
  expect(screen.getByText(ACCESS_LINE)).toBeTruthy();
  expect(reload).not.toHaveBeenCalled();
});
it.each(['getItem', 'setItem'] as const)('storage that refuses %s shows the Access line instead of a blank page, and never reloads', async (method) => {
  vi.spyOn(Storage.prototype, method).mockImplementation(() => { throw new DOMException('The operation is insecure.', 'SecurityError'); });
  const reload = vi.fn();
  renderWithApp(<App reload={reload} />, { api: withToday(() => Promise.reject(new ApiError('access', 403))) });
  expect(await screen.findByText(ACCESS_LINE)).toBeTruthy();
  expect(reload).not.toHaveBeenCalled();
});
it('a signed-in owner with a setup link goes to Passkeys, and the used token leaves the address and the history', async () => {
  const before = history.length;
  renderWithApp(<App />, { route: '/setup#token=tok1' });
  expect(await screen.findByRole('heading', { level: 1, name: 'Passkeys' })).toBeTruthy();
  expect(location.pathname + location.hash).toBe('/passkeys');
  expect(history.length).toBe(before); // replaced, not added
  expect(screen.queryByRole('heading', { name: 'Make a passkey for this site' })).toBeNull();
});
it('locked down: the locked screen, with Today read-only and only Release to press', async () => {
  renderWithApp(<App />, { api: withToday(async () => ({ ...fixtures.today, state: fixtures.stateLocked })) });
  expect(await screen.findByRole('button', { name: /^Release with/ })).toBeTruthy();
  expect(screen.getByRole('heading', { level: 2, name: fixtures.today.headline })).toBeTruthy();
  expect(screen.queryByRole('navigation')).toBeNull();
  expect(screen.getAllByRole('button')).toHaveLength(1);
});
it.each(['/', '/new', '/ledger', '/tasks/13', '/decisions/14', '/passkeys', '/setup#token=tok1', '/nope'])('locked down, %s shows the locked screen and nothing else', async (route) => {
  renderWithApp(<App />, { route, api: withToday(async () => ({ ...fixtures.today, state: fixtures.stateLocked })) });
  expect(await screen.findByRole('button', { name: /^Release with/ })).toBeTruthy();
  expect(screen.getAllByRole('heading', { level: 1 }).map((h) => h.textContent)).toEqual(['Locked down.']);
  expect(screen.getAllByRole('button')).toHaveLength(1);
  expect(document.querySelector('header.top, nav, textarea, input, select')).toBeNull();
});
it('a sheet open when lock down lands does not survive it', async () => {
  renderWithApp(<App />);
  fireEvent.click(await screen.findByRole('button', { name: /^Approve with/ }));
  expect(document.querySelector('dialog[open]')).toBeTruthy();
  act(() => grabApp().publish({ type: 'state', data: fixtures.stateLocked }));
  expect(document.querySelector('dialog')).toBeNull();
  expect(screen.getAllByRole('button').map((b) => b.textContent)).toEqual([expect.stringMatching(/^Release with/)]);
});
it.each([
  ['/', { level: 1, name: fixtures.today.headline }], ['/new', { level: 1, name: fixtures.today.headline }],
  ['/ledger', { level: 1, name: 'Ledger' }], ['/tasks/13', { level: 1, name: fixtures.task13.task.title }],
  ['/passkeys', { level: 1, name: 'Passkeys' }], ['/nope', { level: 1, name: 'No such page.' }],
])('%s shows its screen under the top bar', async (route, heading) => {
  renderWithApp(<App />, { route });
  expect(await screen.findByRole('heading', heading)).toBeTruthy();
  expect(document.querySelector('header.top')).toBeTruthy();
  expect(screen.getAllByRole('heading', { level: 1 })).toHaveLength(1);
});
it('a page that does not exist links back to Today', async () => {
  renderWithApp(<App />, { route: '/nope' });
  await screen.findByRole('heading', { level: 1, name: 'No such page.' });
  fireEvent.click(screen.getByRole('link', { name: 'Go to Today' }));
  expect(await screen.findByRole('heading', { level: 1, name: fixtures.today.headline })).toBeTruthy();
  expect(location.pathname).toBe('/');
});
it.each([['/', 'Otto'], ['/new', 'Otto'], ['/ledger', 'Ledger, Otto'], ['/tasks/13', 'Task, Otto'], ['/nope', 'No such page, Otto']])('the title on %s is "%s"', async (route, title) => {
  renderWithApp(<App />, { route });
  await screen.findByRole('heading', { level: 1 });
  await waitFor(() => expect(document.title).toBe(title));
});
it('when Otto stops answering, the last data stays and a banner says so', async () => {
  renderWithApp(<App />, { api: goodThen(() => Promise.reject(new ApiError('down', 0))) });
  await screen.findByRole('heading', { level: 1, name: fixtures.today.headline });
  await act(() => grabApp().reloadToday());
  expect(banner().textContent).toMatch(/^Otto is not answering since \d\d:\d\d\. Trying again\.$/);
  expect(screen.getByRole('heading', { level: 1, name: fixtures.today.headline })).toBeTruthy();
});
it('the banner is a live region in a landmark, always there, empty while the stream is up', async () => {
  renderWithApp(<App />);
  await screen.findByRole('heading', { level: 1, name: fixtures.today.headline });
  const live = banner();
  expect(live.closest('section')).toBe(screen.getByRole('region', { name: 'Connection' }));
  expect(live.textContent).toBe('');
  act(() => grabApp().setStream('down'));
  expect(live.textContent).toMatch(/^Otto is not answering since \d\d:\d\d\. Trying again\.$/);
  act(() => grabApp().setStream('open'));
  await waitFor(() => expect(live.textContent).toBe(''));
  expect(banner()).toBe(live); // the same node throughout, so a screen reader hears what arrives in it
  expect(css).toMatch(/\.banner:empty\{padding:0;border:0;margin-block:0\}/); // empty, it takes no room and draws no box
});
it.each([['down', 0], ['server', 500]] as const)('with no Today and a %s failure, the page has one h1 and a way to try again', async (kind, status) => {
  renderWithApp(<App />, { api: withToday(() => Promise.reject(new ApiError(kind, status))) });
  expect(await screen.findByRole('button', { name: 'Try again' })).toBeTruthy();
  expect(screen.getAllByRole('heading', { level: 1 })).toHaveLength(1);
  expect(banner().textContent).toMatch(kind === 'down' ? /^The agent is not answering since \d\d:\d\d\. Trying again\.$/ : /^$/);
});
it('opens the stream only once signed in, so a sign-in leads to a shell with no banner, and nothing asks for events while signed out', async () => {
  const session = { on: false };
  // As the real stream does: with no session its request answers 401, and it reports down.
  vi.mocked(connectEvents).mockImplementation(({ onStatus }) => { onStatus(session.on ? 'open' : 'down'); return () => {}; });
  renderWithApp(<App />, { api: withSession(session) });
  const signIn = await screen.findByRole('button', { name: /^Sign in with/ });
  expect(vi.mocked(connectEvents)).not.toHaveBeenCalled();
  fireEvent.click(signIn);
  expect(await screen.findByRole('heading', { level: 1, name: fixtures.today.headline })).toBeTruthy();
  await waitFor(() => expect(vi.mocked(connectEvents)).toHaveBeenCalledTimes(1)); // opened in an effect, which can run just after the screen changes
  expect(banner().textContent).toBe('');
});
it('closes the stream when the session ends, and opens it again once Today loads after sign-in', async () => {
  const close = vi.fn();
  vi.mocked(connectEvents).mockImplementation(() => close);
  const session = { on: true };
  renderWithApp(<App />, { api: withSession(session) });
  await screen.findByRole('heading', { level: 1, name: fixtures.today.headline });
  await waitFor(() => expect(vi.mocked(connectEvents)).toHaveBeenCalledTimes(1));
  session.on = false;
  await act(() => grabApp().reloadToday());
  expect(close).toHaveBeenCalledTimes(1);
  fireEvent.click(screen.getByRole('button', { name: /^Sign in with/ }));
  await screen.findByRole('heading', { level: 1, name: fixtures.today.headline });
  await waitFor(() => expect(vi.mocked(connectEvents)).toHaveBeenCalledTimes(2));
  expect(close).toHaveBeenCalledTimes(1);
});
it('a stream that dropped before the session ended leaves no banner after the next sign-in', async () => {
  const session = { on: true };
  const { api } = renderWithApp(<App />, { api: withSession(session) });
  await screen.findByRole('heading', { level: 1, name: fixtures.today.headline });
  session.on = false;
  act(() => grabApp().setStream('down')); // the stream drops, and the reload it asks for answers 401
  const signIn = await screen.findByRole('button', { name: /^Sign in with/ });
  await act(() => new Promise((done) => setTimeout(done, 300))); // past the 250 ms a reload would wait
  expect(todayCalls(api)).toBe(2); // the first load and the one as the stream dropped: closing the stream reloads nothing
  fireEvent.click(signIn);
  await screen.findByRole('heading', { level: 1, name: fixtures.today.headline });
  expect(banner().textContent).toBe(''); // the new stream has not reported yet, and nothing is down
  expect(grabApp().stream).toBe('open');
  expect(todayCalls(api)).toBe(3);
});
it('with Otto down at the first load, Today is tried again after 2, 4, 8 and 16 s, then every 30 s, and no more once it loads', async () => {
  vi.useFakeTimers();
  let up = false;
  const { api } = renderWithApp(<App />, { api: withToday(() => (up ? Promise.resolve(structuredClone(fixtures.today)) : Promise.reject(new ApiError('down', 503)))) });
  await act(() => vi.advanceTimersByTimeAsync(0));
  expect(banner().textContent).toMatch(/^The agent is not answering since \d\d:\d\d\. Trying again\.$/);
  expect(todayCalls(api)).toBe(1);
  for (const [wait, calls] of [[1_999, 1], [1, 2], [3_999, 2], [1, 3], [7_999, 3], [1, 4], [16_000, 5], [30_000, 6], [30_000, 7]] as const) {
    await act(() => vi.advanceTimersByTimeAsync(wait));
    expect(todayCalls(api), `${wait} ms later`).toBe(calls);
  }
  up = true;
  await act(() => vi.advanceTimersByTimeAsync(30_000));
  expect(todayCalls(api)).toBe(8);
  expect(screen.getByRole('heading', { level: 1, name: fixtures.today.headline })).toBeTruthy();
  expect(banner().textContent).toBe('');
  await act(() => vi.advanceTimersByTimeAsync(120_000));
  expect(todayCalls(api)).toBe(8);
});
it('the retries stop when the failure is no longer down', async () => {
  vi.useFakeTimers();
  let kind: 'down' | 'signed-out' = 'down';
  const { api } = renderWithApp(<App />, { api: withToday(() => Promise.reject(new ApiError(kind, kind === 'down' ? 503 : 401))) });
  await act(() => vi.advanceTimersByTimeAsync(0));
  kind = 'signed-out';
  await act(() => vi.advanceTimersByTimeAsync(2_000));
  expect(todayCalls(api)).toBe(2);
  expect(screen.getByRole('button', { name: /^Sign in with/ })).toBeTruthy();
  await act(() => vi.advanceTimersByTimeAsync(120_000));
  expect(todayCalls(api)).toBe(2);
});
it('a tab return and a reconnect together load Today once', async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  const { api } = renderWithApp(<App />);
  await screen.findByRole('heading', { level: 1, name: fixtures.today.headline });
  show('visible');
  act(() => grabApp().setStream('down'));
  act(() => grabApp().setStream('open'));
  await act(() => vi.advanceTimersByTimeAsync(300));
  expect(todayCalls(api)).toBe(2); // the first load, and one for all three
});
it('connects the event stream once, to the store, and closes it on unmount', async () => {
  const close = vi.fn();
  vi.mocked(connectEvents).mockReturnValueOnce(close);
  const { unmount } = renderWithApp(<App />);
  await screen.findByRole('heading', { level: 1 });
  await waitFor(() => expect(vi.mocked(connectEvents)).toHaveBeenCalledTimes(1));
  expect(vi.mocked(connectEvents).mock.calls[0]![0]).toMatchObject({ onEvent: grabApp().publish, onStatus: grabApp().setStream });
  unmount();
  expect(close).toHaveBeenCalledTimes(1);
});
it.each([
  ['access', 403, () => screen.findByText(ACCESS_LINE)],
  ['signed-out', 401, () => screen.findByRole('button', { name: /^Sign in with/ })],
] as const)('the stream going down while Today answers %s reaches the right screen', async (kind, status, find) => {
  sessionStorage.setItem('dulystaff.accessReload', String(Date.now())); // this tab has just reloaded for Access
  const reload = vi.fn();
  const close = vi.fn();
  vi.mocked(connectEvents).mockImplementation(() => close);
  renderWithApp(<App reload={reload} />, { api: goodThen(() => Promise.reject(new ApiError(kind, status))) });
  await screen.findByRole('heading', { level: 1, name: fixtures.today.headline });
  act(() => grabApp().setStream('down'));
  expect(await find()).toBeTruthy();
  expect(document.querySelector('header.top')).toBeNull();
  expect(reload).not.toHaveBeenCalled();
  await waitFor(() => expect(close).toHaveBeenCalledTimes(1)); // no session or no Access: the stream would only collect refusals. The shell closes it in an effect, which can run just after the screen changes
});
it('a sign-in whose session does not hold says the passkey was not accepted, and can be tried again', async () => {
  vi.mocked(signInWithPasskey).mockResolvedValue('done');
  const { api } = renderWithApp(<App />, { api: withToday(() => Promise.reject(new ApiError('signed-out', 401))) });
  const button = (await screen.findByRole('button', { name: /^Sign in with/ })) as HTMLButtonElement;
  fireEvent.click(button);
  expect((await screen.findByRole('alert')).textContent).toBe('Your passkey was not accepted. You are not signed in.');
  expect(todayCalls(api)).toBe(2);
  expect(button.disabled).toBe(false);
});
it('loads Today again when the page comes back into view, the watch for a stream that died quietly', async () => {
  const { api } = renderWithApp(<App />, { api: goodThen(() => Promise.reject(new ApiError('signed-out', 401))) });
  await screen.findByRole('heading', { level: 1, name: fixtures.today.headline });
  show('hidden');
  expect(todayCalls(api)).toBe(1);
  show('visible');
  expect(await screen.findByRole('button', { name: /^Sign in with/ })).toBeTruthy();
  expect(todayCalls(api)).toBe(2);
});

// ---- the page ----
it('the page runs under the one strict policy, and has nothing inline for it to refuse', () => {
  expect(page).toContain(`<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'self'; style-src 'self'; font-src 'self'; img-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'self' https://github.com">`);
  const scripts = [...page.matchAll(/<script\b[^>]*>/gi)].map((m) => m[0]);
  expect(scripts).toEqual(['<script type="module" src="./src/main.tsx">']);
  expect(page).not.toMatch(/<style|\sstyle=|\son[a-z]+=|javascript:/i);
});
it('the page holds the root and the head the brief gives', () => {
  for (const tag of [
    '<html lang="en-GB">', 'viewport-fit=cover', '<meta name="referrer" content="no-referrer">', '<meta name="color-scheme" content="light dark">',
    '<meta name="theme-color" content="#FFFFFF" media="(prefers-color-scheme: light)">', '<meta name="theme-color" content="#161D2E" media="(prefers-color-scheme: dark)">',
    '<meta name="apple-mobile-web-app-capable" content="yes">', '<title>Dulystaff</title>', '<link rel="stylesheet" href="./src/app.css">',
    '<link rel="icon" href="../../brand/dulystaff-favicon.svg" type="image/svg+xml">', '<link rel="apple-touch-icon" href="../../site/apple-touch-icon.png">',
    '<div id="root"></div>',
  ]) expect(page).toContain(tag);
});

// ---- a kept Today that could not be refreshed
it('a kept Today that cannot be refreshed says it may be out of date, with Try again, on every page', async () => {
  let fail = true;
  const api = goodThen(() => (fail ? Promise.reject(new ApiError('server', 500)) : Promise.resolve(structuredClone(fixtures.today))));
  renderWithApp(<App />, { api, route: '/ledger' });
  await screen.findByRole('heading', { level: 1, name: 'Ledger' });
  await act(async () => { await grabApp().reloadToday(); });
  const line = await screen.findByText(STALE);
  expect(line.closest('[role="alert"]')).toBeTruthy();
  fail = false;
  fireEvent.click(within(line.closest('p')!).getByRole('button', { name: 'Try again' }));
  await waitFor(() => expect(screen.queryByText(STALE)).toBeNull());
});
it('while Otto does not answer, the banner says so, and not the out-of-date line', async () => {
  const api = goodThen(() => Promise.reject(new ApiError('down', 502)));
  renderWithApp(<App />, { api });
  await screen.findByRole('heading', { level: 1, name: fixtures.today.headline });
  await act(async () => { await grabApp().reloadToday(); });
  await waitFor(() => expect(banner().textContent).toMatch(/is not answering/));
  expect(screen.queryByText(STALE)).toBeNull();
});

// ---- moving between pages
it('a move to another page puts focus on its heading and says which page it is; the first load moves nothing', async () => {
  renderWithApp(<App />);
  await screen.findByRole('heading', { level: 1, name: fixtures.today.headline });
  expect(document.activeElement).toBe(document.body);
  const said = () => document.querySelector('[data-announce]')!.textContent;
  expect(said()).toBe('');
  act(() => navigate('/ledger'));
  const ledger = await screen.findByRole('heading', { level: 1, name: 'Ledger' });
  await waitFor(() => expect(document.activeElement).toBe(ledger));
  expect(said()).toBe('Ledger, Otto');
  act(() => navigate('/'));
  await waitFor(() => expect(document.activeElement).toBe(screen.getByRole('heading', { level: 1, name: fixtures.today.headline })));
  expect(said()).toBe('Otto');
});
