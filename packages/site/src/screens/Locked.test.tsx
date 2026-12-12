import type { Today } from '@dulystaff/contract';
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';
import { ApiError } from '../api';
import { resetPrompting } from '../components/ApprovalSheet';
import { approveWithPasskey, type PasskeyOutcome } from '../passkey';
import { fakeApi } from '../test/fakeApi';
import { fixtures } from '../test/fixtures';
import { expectBusyKeepsFocus, renderWithApp } from '../test/render';
import { Locked } from './Locked';

vi.mock('../passkey', () => ({ approveWithPasskey: vi.fn() }));
beforeEach(() => {
  vi.mocked(approveWithPasskey).mockReset();
  resetPrompting();
});

const withToday = (change: Partial<Today>, overrides: Parameters<typeof fakeApi>[0] = {}) =>
  fakeApi({ today: async () => ({ ...fixtures.today, ...change }), ...overrides });
const lockedApi = (overrides: Parameters<typeof fakeApi>[0] = {}) => withToday({ state: fixtures.stateLocked }, overrides);
const names = (api: { calls: { name: string }[] }) => api.calls.map((c) => c.name);
const releaseButton = () => screen.getByRole('button', { name: /^Release with/ }) as HTMLButtonElement;

// A locked site where release opens the release card, which Today then lists, as the control plane does.
function releasingApi(overrides: Parameters<typeof fakeApi>[0] = {}) {
  let opened = false;
  return fakeApi({
    release: async () => { opened = true; return { decisionId: fixtures.releaseDecision.id }; },
    today: async () => ({ ...fixtures.today, state: fixtures.stateLocked, waiting: opened ? [fixtures.releaseDecision, ...fixtures.today.waiting] : fixtures.today.waiting }),
    ...overrides,
  });
}

it('locked with a broken record: the line does not promise that Resume works after release', async () => {
  renderWithApp(<Locked />, { api: withToday({ state: { ...fixtures.stateLocked, pauseReason: 'ledger_broken' } }) });
  expect(await screen.findByText('No deadline. After release Otto stays paused: the record on this machine does not verify, so Resume works only once it is repaired and the control plane restarted.')).toBeTruthy();
  expect(screen.queryByText(/until you tap Resume/)).toBeNull();
});
it('locked with a copy off the machine that disagrees: the line names the copy, not the record', async () => {
  renderWithApp(<Locked />, { api: withToday({ state: { ...fixtures.stateLocked, pauseReason: 'ledger_broken', ledgerBroken: 'copy' } }) });
  expect(await screen.findByText('No deadline. After release Otto stays paused: the copy off the machine disagrees with the record, so Resume works only once the copy is checked and the control plane restarted.')).toBeTruthy();
  expect(screen.queryByText(/does not verify|until you tap Resume/)).toBeNull();
});
it('Release opened the card but Today could not load it: no sheet that says the card closed, and a line that says so', async () => {
  let n = 0;
  const api = releasingApi({ today: () => (n++ === 0 ? Promise.resolve({ ...fixtures.today, state: fixtures.stateLocked }) : Promise.reject(new ApiError('down', 502))) });
  renderWithApp(<Locked />, { api });
  fireEvent.click(await screen.findByRole('button', { name: /^Release with/ }));
  expect((await screen.findByRole('alert')).textContent).toBe('The release card is open, but Today could not be loaded, so it cannot be shown yet. Tap Release again in a moment.');
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(screen.queryByText('This card has closed.')).toBeNull();
});
it('shows Today read-only, and only Release with Face ID does anything', async () => {
  const { container } = renderWithApp(<Locked />, { api: lockedApi() });
  expect(await screen.findByText(fixtures.today.headline)).toBeTruthy();
  for (const d of fixtures.today.waiting) expect(screen.getByText(d.title)).toBeTruthy();
  for (const s of fixtures.today.running) expect(screen.getByText(s.taskTitle)).toBeTruthy();
  expect(screen.getAllByRole('button').map((b) => b.textContent)).toEqual([expect.stringMatching(/^Release with (Face ID|Touch ID|your passkey)$/)]);
  expect(fixtures.today.state.notices.some((n) => n.link?.startsWith('https:'))).toBe(true); // a notice with a link it could draw
  expect(container.querySelector('a, textarea, input, select')).toBeNull(); // no link of any kind: Release is the only way off this screen
  expect(screen.getAllByText('Sign here')).toHaveLength(1);
  expect(screen.getByText('No deadline. After release Otto stays paused until you tap Resume.')).toBeTruthy();
  expect(screen.getByText('Read-only. Otto does not poll GitHub while locked down, so this may be out of date.')).toBeTruthy();
});
it('stays read-only on its own, even when Today already says the site is released', async () => {
  const { container } = renderWithApp(<Locked />); // the default Today is not locked down
  await screen.findByRole('heading', { level: 2, name: fixtures.today.headline });
  expect(screen.getAllByRole('button').map((b) => b.textContent)).toEqual([expect.stringMatching(/^Release with/)]);
  expect(container.querySelector('form, textarea, input, select')).toBeNull();
});
it('says what locked down means, in the heavy slip', async () => {
  const { container } = renderWithApp(<Locked />, { api: lockedApi() });
  await screen.findByText(fixtures.today.headline);
  expect(screen.getByRole('heading', { level: 1, name: 'Locked down.' })).toBeTruthy();
  const slip = container.querySelector('.slip.heavy')!;
  expect(slip.querySelector('.stub')!.textContent).toBe('Locked down');
  expect(within(slip as HTMLElement).getByRole('heading', { level: 2, name: 'Otto runs nothing.' })).toBeTruthy();
  expect(within(slip as HTMLElement).getByText('Every session stopped. Otto does not poll GitHub and uses no token except the key for the ledger copy.')).toBeTruthy();
  expect(slip.contains(releaseButton())).toBe(true);
});
it('uses the agent name it is given', async () => {
  const state = { ...fixtures.stateLocked, agentName: 'Larch' };
  renderWithApp(<Locked />, { api: withToday({ state }) });
  expect(await screen.findByRole('heading', { name: 'Larch runs nothing.' })).toBeTruthy();
  expect(screen.getByText('No deadline. After release Larch stays paused until you tap Resume.')).toBeTruthy();
});
it('has no top bar, and no tabs', async () => {
  renderWithApp(<Locked />, { api: lockedApi() });
  await screen.findByText(fixtures.today.headline);
  expect(screen.queryByRole('navigation')).toBeNull();
  expect(document.querySelector('header.top')).toBeNull();
});
it('shows the mark, and h1 is the one top heading', async () => {
  const { container } = renderWithApp(<Locked />, { api: lockedApi() });
  await screen.findByText(fixtures.today.headline);
  expect(container.querySelector('.mark svg')).toBeTruthy();
  expect(screen.getAllByRole('heading', { level: 1 })).toHaveLength(1); // Today draws its headline as an h2 while locked
});
it('draws a card with the markup of untrusted text as text', async () => {
  const { container } = renderWithApp(<Locked />, { api: lockedApi() });
  await screen.findByText(fixtures.today.headline);
  expect(container.querySelector('img')).toBeNull();
  expect(container.textContent).toContain('<img src=x onerror=alert(1)>');
});
it('a question waits while locked down, and says so', async () => {
  renderWithApp(<Locked />, { api: lockedApi() });
  expect(await screen.findByText('The deadline waits while Otto is locked down.')).toBeTruthy();
});
it('keeps the page up while Today has not loaded, with Release already there', () => {
  renderWithApp(<Locked />, { api: fakeApi({ today: () => new Promise(() => {}) }) });
  expect(screen.getByRole('heading', { level: 1, name: 'Locked down.' })).toBeTruthy();
  expect(screen.getByRole('heading', { name: 'The agent runs nothing.' })).toBeTruthy(); // no name yet, and no example name
  expect(screen.getByText('Every session stopped. The agent does not poll GitHub and uses no token except the key for the ledger copy.')).toBeTruthy();
  expect(releaseButton()).toBeTruthy();
});

// ---- Release ----
it('Release opens the approval sheet with the release decision', async () => {
  const api = releasingApi();
  renderWithApp(<Locked />, { api });
  await screen.findByText(fixtures.today.headline);
  fireEvent.click(releaseButton());
  const sheet = await screen.findByRole('dialog');
  expect(within(sheet).getByRole('heading', { name: fixtures.releaseDecision.title })).toBeTruthy();
  expect(within(sheet).getByRole('button', { name: /^Approve with/ })).toBeTruthy();
  expect(within(sheet).getByText(fixtures.releaseDecision.why)).toBeTruthy();
  expect(names(api)).toEqual(['today', 'release', 'today']); // Today again, so the card is in it when the sheet opens
  expect(names(api)).not.toContain('challenge'); // opening the card asks nothing of Face ID yet
  expect(screen.queryByText('This card has closed.')).toBeNull();
});
it('approving the release card is Face ID for that card, and then the sheet closes', async () => {
  vi.mocked(approveWithPasskey).mockResolvedValue('done');
  const api = releasingApi();
  renderWithApp(<Locked />, { api });
  await screen.findByText(fixtures.today.headline);
  fireEvent.click(releaseButton());
  fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: /^Approve with/ }));
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  expect(vi.mocked(approveWithPasskey).mock.calls).toEqual([[api, fixtures.releaseDecision.id]]);
  expect(names(api).filter((n) => n === 'today').length).toBeGreaterThanOrEqual(3); // the approval loads Today again, where the state is paused
});
it('Not now closes the sheet and leaves the site locked down', async () => {
  const api = releasingApi();
  renderWithApp(<Locked />, { api });
  await screen.findByText(fixtures.today.headline);
  fireEvent.click(releaseButton());
  fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Not now' }));
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(vi.mocked(approveWithPasskey)).not.toHaveBeenCalled();
  await waitFor(() => expect(releaseButton().getAttribute('aria-disabled')).toBeNull());
  fireEvent.click(releaseButton()); // and it can be opened again
  await waitFor(() => expect(names(api).filter((n) => n === 'release')).toHaveLength(2));
  expect(await screen.findByRole('dialog')).toBeTruthy();
});
it('Release cannot be tapped twice while the card is being opened', async () => {
  let open!: (v: { decisionId: number }) => void;
  const api = releasingApi({ release: () => new Promise((resolve) => { open = resolve; }) });
  renderWithApp(<Locked />, { api });
  await screen.findByText(fixtures.today.headline);
  releaseButton().focus();
  fireEvent.click(releaseButton());
  expectBusyKeepsFocus(releaseButton()); // so the sheet can give focus back to it
  fireEvent.click(releaseButton());
  expect(names(api).filter((n) => n === 'release')).toHaveLength(1);
  act(() => open({ decisionId: fixtures.releaseDecision.id }));
  await waitFor(() => expect(releaseButton().getAttribute('aria-disabled')).toBeNull());
});
it('a Release the server refused says so, and nothing opens', async () => {
  const { api } = renderWithApp(<Locked />, { api: lockedApi({ release: () => Promise.reject(new ApiError('refused', 400)) }) });
  await screen.findByText(fixtures.today.headline);
  fireEvent.click(releaseButton());
  expect((await screen.findByRole('alert')).textContent).toBe('Something went wrong. Release did not happen.');
  expect(screen.queryByRole('dialog')).toBeNull();
  await waitFor(() => expect(names(api)).toEqual(['today', 'release', 'today'])); // a 401 changes what the whole site shows, so Today loads again
  await waitFor(() => expect(releaseButton().getAttribute('aria-disabled')).toBeNull());
  fireEvent.click(releaseButton()); // it can be tried again
  await waitFor(() => expect(names(api).filter((n) => n === 'release')).toHaveLength(2));
});
it('a Release with no answer does not claim it did not happen', async () => {
  renderWithApp(<Locked />, { api: lockedApi({ release: () => Promise.reject(new ApiError('down', 0)) }) });
  await screen.findByText(fixtures.today.headline);
  fireEvent.click(releaseButton());
  expect((await screen.findByRole('alert')).textContent).toBe('The machine does not answer. Check Today before you try again.');
});
it('a card that closed before the sheet opened says so', async () => {
  const api = lockedApi(); // release answers with the card, but Today does not list it
  renderWithApp(<Locked />, { api });
  await screen.findByText(fixtures.today.headline);
  fireEvent.click(releaseButton());
  expect(await screen.findByRole('heading', { name: 'This card has closed.' })).toBeTruthy();
});
it('the release card Today lists is read-only: no second Release, no second Sign here', async () => {
  renderWithApp(<Locked />, { api: releasingApi() });
  await screen.findByText(fixtures.today.headline);
  fireEvent.click(releaseButton());
  const sheet = await screen.findByRole('dialog');
  fireEvent.click(within(sheet).getByRole('button', { name: 'Not now' }));
  expect(screen.getAllByRole('button')).toHaveLength(1);
  expect(screen.getAllByText('Sign here')).toHaveLength(1);
});
