import type { Today } from '@dulystaff/contract';
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { ApiError } from '../api';
import css from '../app.css?raw';
import { fakeApi } from '../test/fakeApi';
import { fixtures } from '../test/fixtures';
import { expectBusyKeepsFocus, grabApp, renderWithApp } from '../test/render';
import { TopBar } from './TopBar';

afterEach(() => history.replaceState(null, '', '/'));

const withToday = (change: Partial<Today>) => fakeApi({ today: async () => ({ ...fixtures.today, ...change }) });
const pausedApi = (overrides: Parameters<typeof fakeApi>[0] = {}) => fakeApi({ today: async () => ({ ...fixtures.today, state: fixtures.statePaused }), ...overrides });
const names = (api: { calls: { name: string }[] }) => api.calls.map((c) => c.name);

// ---- the places ----
it('has the two places, marks the current one, and counts what waits', async () => {
  renderWithApp(<TopBar />, { route: '/ledger' });
  const nav = (await screen.findAllByRole('navigation', { name: 'Main' }))[0]!;
  expect(within(nav).getByRole('link', { name: 'Ledger' }).getAttribute('aria-current')).toBe('page');
  expect(within(nav).getByRole('link', { name: /Today/ }).getAttribute('aria-current')).toBeNull();
  expect(within(nav).getByRole('link', { name: /Today/ }).textContent).toContain(String(fixtures.today.waiting.length));
});
it('the top bar has Today and Ledger only, and the phone gets the same two in a second nav', async () => {
  renderWithApp(<TopBar />, { route: '/ledger' });
  const navs = await screen.findAllByRole('navigation', { name: 'Main' });
  expect(navs.map((n) => n.className)).toEqual(['nav', 'tabs']);
  for (const nav of navs) {
    expect([...nav.querySelectorAll('a')].map((a) => a.getAttribute('href'))).toEqual(['/', '/ledger']);
    expect(within(nav).getByRole('link', { name: 'Ledger' }).getAttribute('aria-current')).toBe('page'); // in both navs
    expect(within(nav).queryByRole('link', { name: 'New task' })).toBeNull();
  }
});
it('the count is part of the link name, so a screen reader hears what it counts', async () => {
  renderWithApp(<TopBar />);
  expect((await screen.findAllByRole('link', { name: 'Today 3 waiting' })).length).toBe(2); // the top bar and the phone's tabs
});
it.each(['/', '/new', '/tasks/15', '/decisions/14'])('%s is a place under Today, so Today is the current one', async (route) => {
  renderWithApp(<TopBar />, { route });
  const nav = (await screen.findAllByRole('navigation', { name: 'Main' }))[0]!;
  expect(within(nav).getByRole('link', { name: /Today/ }).getAttribute('aria-current')).toBe('page');
  expect(nav.querySelectorAll('[aria-current]')).toHaveLength(1);
});
it('shows no count when nothing waits', async () => {
  renderWithApp(<TopBar />, { api: withToday({ waiting: [] }) });
  const today = (await screen.findAllByRole('link', { name: 'Today' }))[0]!;
  expect(today.querySelector('.n')).toBeNull();
  expect(document.querySelector('.n')).toBeNull();
});
it('every link is a path, not a hash', async () => {
  const { container } = renderWithApp(<TopBar />);
  await screen.findByRole('link', { name: 'Passkeys' });
  const hrefs = [...container.querySelectorAll('a')].map((a) => a.getAttribute('href'));
  expect(hrefs.length).toBe(6); // the plate, two places twice, Passkeys
  for (const h of hrefs) expect(h).toMatch(/^\//);
});
it('the plate is the agent name and goes to Today; Passkeys goes to the passkeys page', async () => {
  renderWithApp(<TopBar />, { route: '/ledger' });
  expect((await screen.findByRole('link', { name: 'Otto' })).getAttribute('href')).toBe('/');
  expect(screen.getByRole('link', { name: 'Passkeys' }).getAttribute('href')).toBe('/passkeys');
});
it('the plate carries the whole agent name as its title, so a name cut by the ellipsis can still be read', async () => {
  renderWithApp(<TopBar />, { api: withToday({ state: { ...fixtures.today.state, agentName: 'Bartholomew Featherstone' } }) });
  expect((await screen.findByRole('link', { name: 'Bartholomew Featherstone' })).getAttribute('title')).toBe('Bartholomew Featherstone');
});
it('a click on a place moves inside the app', async () => {
  renderWithApp(<TopBar />);
  fireEvent.click((await screen.findAllByRole('link', { name: 'Ledger' }))[0]!);
  expect(location.pathname).toBe('/ledger');
  expect(screen.getAllByRole('link', { name: 'Ledger' })[0]!.getAttribute('aria-current')).toBe('page');
});
it('draws nothing until Today has loaded', () => {
  const { container } = renderWithApp(<TopBar />, { api: fakeApi({ today: () => new Promise(() => {}) }) });
  expect(container.querySelector('header, nav')).toBeNull();
});

// ---- the status line ----
it('shows the status line', async () => {
  renderWithApp(<TopBar />);
  await screen.findByText('31%');
  const status = document.querySelector('.status')!.textContent!;
  expect(status).toContain('plan week 31% (pace 34%)');
  expect(status).toContain('sessions 2 of 5');
  expect(status).toMatch(/heartbeat .*ago/);
  expect(status).toContain('Passkeys');
});
it('the session cap is the one the state gives', async () => {
  renderWithApp(<TopBar />, { api: fakeApi({ today: async () => ({ ...fixtures.today, state: { ...fixtures.today.state, sessionCap: 3 } }) }) });
  await screen.findByText('31%');
  expect(document.querySelector('.status')!.textContent).toContain('sessions 2 of 3');
});
it('says so when the plan week or the heartbeat is not known yet', async () => {
  const state = { ...fixtures.today.state, planWeek: null, heartbeatAt: null };
  renderWithApp(<TopBar />, { api: withToday({ state }) });
  await screen.findByText('Passkeys');
  const status = document.querySelector('.status')!.textContent!;
  expect(status).toContain('plan week not known yet');
  expect(status).toContain('heartbeat none yet');
  expect(status).not.toContain('NaN');
});
it('the heartbeat age keeps counting while nothing else changes', async () => {
  vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] });
  vi.setSystemTime(new Date('2026-12-10T09:12:00Z')); // the fixture's heartbeat is 09:10
  renderWithApp(<TopBar />);
  await screen.findByText('2 min ago');
  act(() => { vi.advanceTimersByTime(5 * 60_000); });
  expect(screen.getByText('7 min ago')).toBeTruthy();
});
it('stops the clock when the bar goes away', async () => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  const { unmount } = renderWithApp(<TopBar />);
  await screen.findByText('Passkeys');
  expect(vi.getTimerCount()).toBeGreaterThan(0);
  unmount();
  expect(vi.getTimerCount()).toBe(0);
});

// ---- Pause ----
it('Pause is one tap', async () => {
  const { api } = renderWithApp(<TopBar />);
  fireEvent.click(await screen.findByRole('button', { name: 'Pause' }));
  await waitFor(() => expect(names(api)).toEqual(['today', 'pause', 'today'])); // the call, then Today again
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(names(api)).not.toContain('challenge');
});
it('Pause cannot be pressed twice while it is on its way', async () => {
  let done!: () => void;
  const api = fakeApi({ pause: () => new Promise<void>((resolve) => { done = resolve; }) });
  renderWithApp(<TopBar />, { api });
  const pause = await screen.findByRole('button', { name: 'Pause' }) as HTMLButtonElement;
  pause.focus();
  fireEvent.click(pause);
  expectBusyKeepsFocus(pause); // and Resume takes its place in the same element
  fireEvent.click(pause);
  act(() => done());
  await waitFor(() => expect(pause.getAttribute('aria-disabled')).toBeNull());
  expect(names(api).filter((n) => n === 'pause')).toHaveLength(1);
});
it('a Pause the server refused says so, loads Today again, and can be tried again', async () => {
  const api = fakeApi({ pause: () => Promise.reject(new ApiError('refused', 423)) });
  renderWithApp(<TopBar />, { api });
  fireEvent.click(await screen.findByRole('button', { name: 'Pause' }));
  expect((await screen.findByRole('alert')).textContent).toBe('The site is locked down. Pause did not happen.');
  expect(names(api)).toEqual(['today', 'pause', 'today']); // a 423 changes what the whole site shows
  await waitFor(() => expect(screen.getByRole('button', { name: 'Pause' }).getAttribute('aria-disabled')).toBeNull());
  fireEvent.click(screen.getByRole('button', { name: 'Pause' }));
  await waitFor(() => expect(names(api).filter((n) => n === 'pause')).toHaveLength(2)); // tried again
});
it('a Pause with no answer does not claim it did not happen', async () => {
  renderWithApp(<TopBar />, { api: fakeApi({ pause: () => Promise.reject(new ApiError('down', 0)) }) });
  fireEvent.click(await screen.findByRole('button', { name: 'Pause' }));
  expect((await screen.findByRole('alert')).textContent).toBe('The machine does not answer. Check Today before you try again.');
});
it('the line goes when the next try starts', async () => {
  let fail = true;
  renderWithApp(<TopBar />, { api: fakeApi({ pause: () => (fail ? Promise.reject(new ApiError('refused', 400)) : Promise.resolve()) }) });
  fireEvent.click(await screen.findByRole('button', { name: 'Pause' }));
  await screen.findByRole('alert');
  fail = false;
  fireEvent.click(screen.getByRole('button', { name: 'Pause' }));
  await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
});

// ---- Lock down ----
it('Lock down asks first', async () => {
  const { api } = renderWithApp(<TopBar />);
  fireEvent.click(await screen.findByRole('button', { name: 'Lock down' }));
  expect(screen.getByRole('heading', { name: 'Lock down now?' })).toBeTruthy();
  expect(names(api)).not.toContain('lockdown');
  fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Lock down' }));
  await waitFor(() => expect(names(api)).toContain('lockdown'));
});
it('Cancel leaves everything as it was', async () => {
  const { api } = renderWithApp(<TopBar />);
  fireEvent.click(await screen.findByRole('button', { name: 'Lock down' }));
  fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(names(api)).not.toContain('lockdown');
});

// ---- paused ----
it('paused: says so, and Resume is one tap with no sheet and no Face ID', async () => {
  const api = pausedApi();
  renderWithApp(<TopBar />, { api });
  expect(await screen.findByText('Paused')).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Pause' })).toBeNull();
  expect(screen.getByRole('button', { name: 'Lock down' })).toBeTruthy(); // paused, it can still be locked down
  fireEvent.click(screen.getByRole('button', { name: 'Resume' }));
  await waitFor(() => expect(names(api)).toEqual(['today', 'resume', 'today']));
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(names(api)).not.toContain('challenge');
});
it('paused because the record does not verify: says so, in words that name the record', async () => {
  renderWithApp(<TopBar />, { api: fakeApi({ today: async () => ({ ...fixtures.today, state: { ...fixtures.statePaused, pauseReason: 'ledger_broken' } }) }) });
  expect(await screen.findByText('The record on this machine does not verify, so Otto is paused. Repair the record, then restart the control plane.')).toBeTruthy();
  expect(screen.getByText('Paused')).toBeTruthy();
});
it('paused because the copy off the machine disagrees: its own line, with no word that the record does not verify, and no Resume', async () => {
  renderWithApp(<TopBar />, { api: fakeApi({ today: async () => ({ ...fixtures.today, state: { ...fixtures.statePaused, pauseReason: 'ledger_broken', ledgerBroken: 'copy' } }) }) });
  expect(await screen.findByText('The copy off the machine disagrees with the record, so Otto is paused. Check the ledger repo\'s copy against this machine\'s record, then restart the control plane.')).toBeTruthy();
  expect(screen.queryByText(/does not verify|Repair the record/)).toBeNull();
  expect(screen.queryByRole('button', { name: 'Resume' })).toBeNull();
});
it('paused because the record does not verify: no Resume, which the control plane refuses until a restart; Lock down stays', async () => {
  renderWithApp(<TopBar />, { api: fakeApi({ today: async () => ({ ...fixtures.today, state: { ...fixtures.statePaused, pauseReason: 'ledger_broken' } }) }) });
  await screen.findByText(/does not verify/);
  expect(screen.queryByRole('button', { name: 'Resume' })).toBeNull();
  expect(screen.queryByRole('button', { name: 'Pause' })).toBeNull();
  expect(screen.getByRole('button', { name: 'Lock down' })).toBeTruthy();
});
it('paused because a repo was lost: its own line, and Resume is there', async () => {
  renderWithApp(<TopBar />, { api: fakeApi({ today: async () => ({ ...fixtures.today, state: { ...fixtures.statePaused, pauseReason: 'repo_lost' } }) }) });
  expect(await screen.findByText('Otto lost a repo it works in, so it is paused. A notice on Today names it. Give the account access again, then tap Resume.')).toBeTruthy();
  expect(screen.queryByText(/revoked|does not verify/)).toBeNull();
  expect(screen.getByRole('button', { name: 'Resume' })).toBeTruthy();
});
it('a Resume refused with 409 refused says it did not happen; one answered stale does not claim that', async () => {
  const said = async (e: ApiError) => {
    const { unmount } = renderWithApp(<TopBar />, { api: pausedApi({ resume: () => Promise.reject(e) }) });
    fireEvent.click(await screen.findByRole('button', { name: 'Resume' }));
    const text = (await screen.findByRole('alert')).textContent;
    unmount();
    return text;
  };
  expect(await said(new ApiError('refused', 409))).toBe('Something went wrong. Resume did not happen.');
  expect(await said(new ApiError('stale', 409))).toBe('Something went wrong. Check Today before you try again.');
});
it('the record line sits in a polite live region that was there before it, so it is announced', async () => {
  renderWithApp(<TopBar />);
  await screen.findByRole('button', { name: 'Pause' });
  const region = document.querySelector('.top-in > [aria-live="polite"]')!;
  expect(region.textContent).toBe('');
  act(() => grabApp().publish({ type: 'state', data: { ...fixtures.statePaused, pauseReason: 'ledger_broken' } }));
  expect(document.querySelector('.top-in > [aria-live="polite"]')).toBe(region); // the same element, so the change is heard
  expect(region.textContent).toBe('The record on this machine does not verify, so Otto is paused. Repair the record, then restart the control plane.');
});
it('the empty record line takes no room and draws no box, but stays in the tree', () => {
  expect(css).toMatch(/\.top-in>\.note:empty\{position:absolute;padding:0;border:0\}/);
});
it('paused by you: no word about the record', async () => {
  renderWithApp(<TopBar />, { api: pausedApi() });
  await screen.findByText('Paused');
  expect(screen.queryByText(/does not verify/)).toBeNull();
});
it('running: no Resume, and nothing says Paused', async () => {
  renderWithApp(<TopBar />);
  await screen.findByRole('button', { name: 'Pause' });
  expect(screen.queryByRole('button', { name: 'Resume' })).toBeNull();
  expect(screen.queryByText('Paused')).toBeNull();
});
it('the Paused pill sits in a live region that was there before it, so it is announced', async () => {
  renderWithApp(<TopBar />);
  await screen.findByRole('button', { name: 'Pause' });
  const region = screen.getByRole('status');
  expect(region.textContent).toBe('');
  act(() => grabApp().publish({ type: 'state', data: fixtures.statePaused }));
  expect(screen.getByRole('status')).toBe(region); // the same element, so the change is heard
  expect(region.textContent).toBe('Paused');
  expect(screen.getByRole('button', { name: 'Resume' })).toBeTruthy();
});
it('a Resume the server refused says so', async () => {
  renderWithApp(<TopBar />, { api: pausedApi({ resume: () => Promise.reject(new ApiError('refused', 423)) }) });
  fireEvent.click(await screen.findByRole('button', { name: 'Resume' }));
  expect((await screen.findByRole('alert')).textContent).toBe('The site is locked down. Resume did not happen.');
});
it('Resume cannot be pressed twice while it is on its way', async () => {
  let done!: () => void;
  const api = pausedApi({ resume: () => new Promise<void>((resolve) => { done = resolve; }) });
  renderWithApp(<TopBar />, { api });
  const resume = await screen.findByRole('button', { name: 'Resume' }) as HTMLButtonElement;
  resume.focus();
  fireEvent.click(resume);
  fireEvent.click(resume);
  expectBusyKeepsFocus(resume);
  act(() => done());
  await waitFor(() => expect(names(api).filter((n) => n === 'today')).toHaveLength(2));
  expect(names(api).filter((n) => n === 'resume')).toHaveLength(1);
});

// ---- locked down: the bar has nothing to press ----
it('locked down: draws nothing, so only Release on the locked screen does anything', async () => {
  const { container } = renderWithApp(<TopBar />);
  await screen.findByRole('button', { name: 'Pause' });
  act(() => grabApp().publish({ type: 'state', data: fixtures.stateLocked }));
  expect(container.querySelector('header, nav, button, a')).toBeNull();
});
it('an open Lock down sheet closes when the site locks down, and does not come back on release', async () => {
  renderWithApp(<TopBar />);
  fireEvent.click(await screen.findByRole('button', { name: 'Lock down' }));
  expect(screen.getByRole('dialog')).toBeTruthy();
  act(() => grabApp().publish({ type: 'state', data: fixtures.stateLocked }));
  expect(screen.queryByRole('dialog')).toBeNull();
  act(() => grabApp().publish({ type: 'state', data: fixtures.statePaused })); // released
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(screen.getByRole('button', { name: 'Resume' })).toBeTruthy();
});

it('a line about a refused Pause does not come back when the site is released', async () => {
  renderWithApp(<TopBar />, { api: fakeApi({ pause: () => Promise.reject(new ApiError('refused', 423)) }) });
  fireEvent.click(await screen.findByRole('button', { name: 'Pause' }));
  await screen.findByRole('alert');
  act(() => grabApp().publish({ type: 'state', data: fixtures.stateLocked }));
  act(() => grabApp().publish({ type: 'state', data: fixtures.statePaused })); // released
  expect(screen.getByRole('button', { name: 'Resume' })).toBeTruthy();
  expect(screen.queryByRole('alert')).toBeNull();
});

// ---- the stylesheet ----
it('the pill region stays in the tree when empty, and a phone gets 44 px targets', () => {
  expect(css).toMatch(/\.pill:empty\{position:absolute\}/); // out of the flow but in the tree: a display trick can drop a live region
  expect(css).toMatch(/max-width:899px\)\{[^}]*\.kill \.btn\.sm[^}]*min-height:44px/);
});
it('on a phone the Passkeys link keeps a 44 px target without making the status line 44 px tall', () => {
  expect(css).not.toMatch(/\.status a[^{}]*\{[^}]*min-height/); // a 44 px box in the line made the bar up to 130 px tall
  expect(css).toMatch(/\.status\{[^}]*font:400 11px\/1\.5 /); // a 16.5 px line...
  // ...and 21 px above and 7 px below: a 44.5 px target in no extra room, which ends at the bar's bottom edge (6 px of padding and the
  // 1 px rule), so it takes no tap meant for the page below the bar.
  expect(css).toMatch(/\.status a\{[^}]*padding-block:21px 7px;margin-block:-21px -7px/);
  expect(css).toMatch(/\.top-in\{[^}]*padding:6px [^}]* 6px /);
});
it('on a phone the padded Passkeys link cannot take a tap meant for Pause, Resume or Lock down', () => {
  // The link's target reaches 21 px above its line, into the row with the stop buttons when the status is one line, and a later
  // flex item paints on top. So the stop buttons paint above it, and nothing in the status line paints above them.
  expect(css).toMatch(/\.top-in\{[^}]*gap:6px 10px/);
  expect(css).toMatch(/\.kill\{[^}]*position:relative;z-index:1[;}]/);
  expect(css).not.toMatch(/\.status[^{}]*\{[^}]*(z-index|position:(relative|absolute|fixed|sticky))/);
});
