import { act, fireEvent, screen, waitFor } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';
import { ApiError } from '../api';
import { signInWithPasskey, type PasskeyOutcome } from '../passkey';
import { fakeApi } from '../test/fakeApi';
import { renderWithApp } from '../test/render';
import { SignIn } from './SignIn';

vi.mock('../passkey', () => ({ signInWithPasskey: vi.fn() }));
beforeEach(() => { vi.mocked(signInWithPasskey).mockReset(); });

const todayCalls = (api: { calls: { name: string }[] }) => api.calls.filter((c) => c.name === 'today').length;
const button = () => screen.getByRole('button', { name: /^Sign in with/ }) as HTMLButtonElement;
const signIn = () => fireEvent.click(button());
// A sign-in that stays open until the test settles it.
function promptOpen() {
  let finish!: (outcome: PasskeyOutcome) => void;
  vi.mocked(signInWithPasskey).mockReturnValue(new Promise<PasskeyOutcome>((resolve) => { finish = resolve; }));
  return (outcome: PasskeyOutcome) => finish(outcome);
}

it('shows only Sign in with Face ID', () => {
  renderWithApp(<SignIn />);
  expect(screen.getByRole('heading', { level: 1, name: 'Sign in' })).toBeTruthy();
  expect(screen.getAllByRole('button').map((b) => b.textContent)).toEqual([expect.stringMatching(/^Sign in with (Face ID|Touch ID|your passkey)$/)]);
  expect(screen.queryByRole('navigation')).toBeNull();
  expect(screen.queryByRole('link')).toBeNull();
  expect(screen.queryByRole('alert')).toBeNull();
});
it('asks for the label of the passkey the device has', () => {
  const was = navigator.userAgent;
  Object.defineProperty(navigator, 'userAgent', { value: 'Mozilla/5.0 (iPhone; CPU iPhone OS 19_0 like Mac OS X)', configurable: true });
  try {
    renderWithApp(<SignIn />);
    expect(button().textContent).toBe('Sign in with Face ID');
  } finally {
    Object.defineProperty(navigator, 'userAgent', { value: was, configurable: true });
  }
});
it('signs in and reloads Today', async () => {
  vi.mocked(signInWithPasskey).mockResolvedValue('done');
  const { api } = renderWithApp(<SignIn />);
  await waitFor(() => expect(todayCalls(api)).toBe(1)); // the store's first load
  signIn();
  await waitFor(() => expect(todayCalls(api)).toBe(2));
  expect(vi.mocked(signInWithPasskey).mock.calls).toEqual([[api]]);
  expect(screen.queryByRole('alert')).toBeNull();
});
it.each([
  ['cancelled', /was cancelled\. You are not signed in\./],
  ['unsupported', /This browser cannot use passkeys/],
] as const)('%s says so', async (outcome, text) => {
  vi.mocked(signInWithPasskey).mockResolvedValue(outcome);
  const { api } = renderWithApp(<SignIn />);
  await waitFor(() => expect(todayCalls(api)).toBe(1));
  signIn();
  expect(await screen.findByText(text)).toBeTruthy();
  expect(todayCalls(api)).toBe(1); // nothing changed, so nothing to load
  expect(button().disabled).toBe(false); // it can be tried again
});
it('a cancelled prompt is not an error: no alert', async () => {
  vi.mocked(signInWithPasskey).mockResolvedValue('cancelled');
  renderWithApp(<SignIn />);
  signIn();
  const line = await screen.findByText(/was cancelled/);
  expect(line.getAttribute('role')).toBe('status');
  expect(screen.queryByRole('alert')).toBeNull();
});
it('a browser without passkeys gets a plain line to read', async () => {
  vi.mocked(signInWithPasskey).mockResolvedValue('unsupported');
  renderWithApp(<SignIn />);
  signIn();
  expect((await screen.findByRole('alert')).textContent).toBe('This browser cannot use passkeys. Open the site in Safari or Chrome on your phone.');
});
it.each([[401, 'signed-out'], [422, 'refused']] as const)('a %s says the passkey was not accepted, and stays on the sign-in screen', async (status, kind) => {
  vi.mocked(signInWithPasskey).mockRejectedValue(new ApiError(kind, status));
  const { api } = renderWithApp(<SignIn />, { route: '/ledger' });
  await waitFor(() => expect(todayCalls(api)).toBe(1));
  signIn();
  expect((await screen.findByRole('alert')).textContent).toBe('Your passkey was not accepted. You are not signed in.');
  expect(location.pathname).toBe('/ledger'); // no navigation, so no loop back to sign-in
  expect(todayCalls(api)).toBe(1);
  expect(button().disabled).toBe(false);
});
it('a machine that does not answer says so, and does not say you are signed in', async () => {
  vi.mocked(signInWithPasskey).mockRejectedValue(new ApiError('down', 0));
  renderWithApp(<SignIn />);
  signIn();
  expect((await screen.findByRole('alert')).textContent).toBe('The machine does not answer. You are not signed in. Try again in a minute.');
});
it('any other failure says so plainly, and shows nothing of the error', async () => {
  vi.mocked(signInWithPasskey).mockRejectedValue(new Error('secret detail from the server'));
  const { container } = renderWithApp(<SignIn />);
  signIn();
  expect((await screen.findByRole('alert')).textContent).toBe('Something went wrong. You are not signed in. Try again.');
  expect(container.textContent).not.toContain('secret detail');
});
it('a moved card (409) is the same plain failure, since a sign-in has no card', async () => {
  vi.mocked(signInWithPasskey).mockResolvedValue('stale');
  renderWithApp(<SignIn />);
  signIn();
  expect((await screen.findByRole('alert')).textContent).toBe('Something went wrong. You are not signed in. Try again.');
});
it('an access refusal is the shell\'s to show: sign-in loads Today again, so the shell sees it', async () => {
  vi.mocked(signInWithPasskey).mockRejectedValue(new ApiError('access', 403));
  const { api } = renderWithApp(<SignIn />);
  await waitFor(() => expect(todayCalls(api)).toBe(1));
  signIn();
  await waitFor(() => expect(todayCalls(api)).toBe(2));
});
it('the button is off while the prompt is open, so a second tap cannot cancel the first', async () => {
  const finish = promptOpen();
  renderWithApp(<SignIn />);
  signIn();
  expect(button().disabled).toBe(true);
  signIn();
  expect(vi.mocked(signInWithPasskey)).toHaveBeenCalledTimes(1);
  act(() => finish('cancelled'));
  await waitFor(() => expect(button().disabled).toBe(false));
  signIn();
  expect(vi.mocked(signInWithPasskey)).toHaveBeenCalledTimes(2);
});
it('a new try clears the last line', async () => {
  vi.mocked(signInWithPasskey).mockResolvedValueOnce('cancelled');
  renderWithApp(<SignIn />);
  signIn();
  await screen.findByText(/was cancelled/);
  const finish = promptOpen();
  signIn();
  expect(screen.queryByText(/was cancelled/)).toBeNull();
  act(() => finish('cancelled'));
  await screen.findByText(/was cancelled/);
});
it('draws the heading and the button and nothing else, however Today answered', async () => {
  const api = fakeApi({ today: () => Promise.reject(new ApiError('signed-out', 401)) });
  const { container } = renderWithApp(<SignIn />, { api });
  await waitFor(() => expect(todayCalls(api)).toBe(1));
  expect(container.textContent).toBe('Sign inSign in with your passkey');
});
