import type { Today } from '@dulystaff/contract';
import { act, fireEvent, screen, waitFor } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';
import page from '../index.html?raw';
import { ApiError } from './api';
import { App } from './App';
import { connectEvents } from './events';
import { signInWithPasskey } from './passkey';
import { fakeApi } from './test/fakeApi';
import { fixtures } from './test/fixtures';
import { grabApp, renderWithApp } from './test/render';

vi.mock('./events', () => ({ connectEvents: vi.fn(() => () => {}) }));
vi.mock('./passkey', async (real) => ({ ...(await real<typeof import('./passkey')>()), signInWithPasskey: vi.fn() }));
beforeEach(() => {
  vi.mocked(connectEvents).mockClear();
  vi.mocked(signInWithPasskey).mockReset();
  sessionStorage.clear();
});

const withToday = (today: () => Promise<Today>) => fakeApi({ today });
const todayCalls = (api: { calls: { name: string }[] }) => api.calls.filter((c) => c.name === 'today').length;
const ACCESS_LINE = 'Cloudflare Access did not let this browser in. Open the site again to sign in to Access.';
// Today answers well first, then with `then`: a session or a connection that ends while the site is open.
function goodThen(then: () => Promise<Today>) {
  let n = 0;
  return withToday(() => (n++ === 0 ? Promise.resolve(structuredClone(fixtures.today)) : then()));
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
it('locked down: the locked screen, with Today read-only and only Release to press', async () => {
  renderWithApp(<App />, { api: withToday(async () => ({ ...fixtures.today, state: fixtures.stateLocked })) });
  expect(await screen.findByRole('button', { name: /^Release with/ })).toBeTruthy();
  expect(screen.getByRole('heading', { level: 2, name: fixtures.today.headline })).toBeTruthy();
  expect(screen.queryByRole('navigation')).toBeNull();
  expect(screen.getAllByRole('button')).toHaveLength(1);
});
it.each(['/', '/new', '/ledger', '/tasks/13', '/decisions/14', '/passkeys', '/nope'])('locked down, %s shows the locked screen and nothing else', async (route) => {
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
  ['/', { level: 1, name: fixtures.today.headline }], ['/new', { level: 1, name: 'New task' }],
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
it.each([['/', 'Otto'], ['/ledger', 'Ledger, Otto'], ['/tasks/13', 'Task, Otto'], ['/nope', 'No such page, Otto']])('the title on %s is "%s"', async (route, title) => {
  renderWithApp(<App />, { route });
  await screen.findByRole('heading', { level: 1 });
  await waitFor(() => expect(document.title).toBe(title));
});
it('when Otto stops answering, the last data stays and a banner says so', async () => {
  renderWithApp(<App />, { api: goodThen(() => Promise.reject(new ApiError('down', 0))) });
  await screen.findByRole('heading', { level: 1, name: fixtures.today.headline });
  await act(() => grabApp().reloadToday());
  const banner = document.querySelector('p.note[role="status"]')!;
  expect(banner.textContent).toMatch(/^Otto is not answering since \d\d:\d\d\. Trying again\.$/);
  expect(screen.getByRole('heading', { level: 1, name: fixtures.today.headline })).toBeTruthy();
});
it('the banner also shows while the stream is down, and leaves when it is back', async () => {
  renderWithApp(<App />);
  await screen.findByRole('heading', { level: 1, name: fixtures.today.headline });
  const banner = () => screen.queryByText(/is not answering since/);
  expect(banner()).toBeNull();
  act(() => grabApp().setStream('down'));
  expect(banner()).toBeTruthy();
  act(() => grabApp().setStream('open'));
  await waitFor(() => expect(banner()).toBeNull());
});
it('connects the event stream once, to the store, and closes it on unmount', async () => {
  const close = vi.fn();
  vi.mocked(connectEvents).mockReturnValueOnce(close);
  const { unmount } = renderWithApp(<App />);
  await screen.findByRole('heading', { level: 1 });
  expect(vi.mocked(connectEvents)).toHaveBeenCalledTimes(1);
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
  renderWithApp(<App reload={reload} />, { api: goodThen(() => Promise.reject(new ApiError(kind, status))) });
  await screen.findByRole('heading', { level: 1, name: fixtures.today.headline });
  act(() => grabApp().setStream('down'));
  expect(await find()).toBeTruthy();
  expect(document.querySelector('header.top')).toBeNull();
  expect(reload).not.toHaveBeenCalled();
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
  const show = (state: DocumentVisibilityState) => {
    Object.defineProperty(document, 'visibilityState', { value: state, configurable: true });
    act(() => void document.dispatchEvent(new Event('visibilitychange')));
  };
  try {
    show('hidden');
    expect(todayCalls(api)).toBe(1);
    show('visible');
    expect(await screen.findByRole('button', { name: /^Sign in with/ })).toBeTruthy();
    expect(todayCalls(api)).toBe(2);
  } finally {
    delete (document as { visibilityState?: unknown }).visibilityState; // back to jsdom's own getter
  }
});

// ---- the page ----
it('the page runs under the one strict policy, and has nothing inline for it to refuse', () => {
  expect(page).toContain(`<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'self'; style-src 'self'; font-src 'self'; img-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'self'">`);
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
