import { act, fireEvent, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ApiError } from '../api';
import { registerPasskey } from '../passkey';
import { renderWithApp } from '../test/render';
import { useRoute } from '../routes';
import { Setup } from './Setup';

vi.mock('../passkey', () => ({ registerPasskey: vi.fn(), approveWithPasskey: vi.fn() }));

const EXPIRED = 'This link has expired or has been used. Run the admin command on the machine for a new one.';
beforeEach(() => { vi.mocked(registerPasskey).mockReset(); });
afterEach(() => vi.restoreAllMocks());

const nameField = () => screen.getByLabelText('Name this passkey') as HTMLInputElement;
const makeButton = () => screen.getByRole('button', { name: /^Make a passkey with/ }) as HTMLButtonElement;
const type = (value: string) => fireEvent.change(nameField(), { target: { value } });
const make = (value = 'Phone') => { type(value); fireEvent.click(makeButton()); };

it('is a page that says what it is for, how long the link lasts, and asks for a name', () => {
  renderWithApp(<Setup token="tok1" />, { route: '/setup#tok1' });
  expect(screen.getByRole('heading', { level: 1, name: 'Make a passkey for this site' })).toBeTruthy();
  expect(screen.getByText('This link works once, for 15 minutes. Use the device you will approve with.')).toBeTruthy();
  expect(nameField().getAttribute('type')).toBe('text');
  expect(makeButton().textContent).toMatch(/^Make a passkey with (Face ID|Touch ID|your passkey)$/);
});

it('makes a passkey with the token from the link; Sign in then leaves the link out of history', async () => {
  vi.mocked(registerPasskey).mockResolvedValue('done');
  const { api } = renderWithApp(<Setup token="tok1" />, { route: '/setup#tok1' });
  make("Alex's phone");
  await waitFor(() => expect(vi.mocked(registerPasskey)).toHaveBeenCalledTimes(1));
  expect(vi.mocked(registerPasskey).mock.calls[0]).toEqual([api, { name: "Alex's phone", setupToken: 'tok1' }]);
  expect(await screen.findByText(/Passkey added\./)).toBeTruthy();
  expect(screen.getByText('Passkey added. Add a second one from the Passkeys page, on another device or a security key, for when this one is lost.')).toBeTruthy();
  expect(location.hash).toBe('#tok1'); // the link stays until Sign in: the page that says "added" must stay on screen
  const before = history.length;
  fireEvent.click(screen.getByRole('button', { name: 'Sign in' }));
  await waitFor(() => expect(location.pathname).toBe('/'));
  expect(location.hash).toBe('');
  expect(location.href).not.toContain('tok1');
  expect(history.length).toBe(before); // replaced, not added: Back does not return to the used link
});

it('Sign in takes the route to Today, so the shell leaves the setup page', async () => {
  vi.mocked(registerPasskey).mockResolvedValue('done');
  function Where() { return <span data-testid="route">{useRoute().name}</span>; }
  renderWithApp(<><Where /><Setup token="tok1" /></>, { route: '/setup#tok1' });
  expect(screen.getByTestId('route').textContent).toBe('setup');
  make();
  fireEvent.click(await screen.findByRole('button', { name: 'Sign in' }));
  await waitFor(() => expect(screen.getByTestId('route').textContent).toBe('today'));
});

it('once the passkey is made the form is gone: the link cannot be used twice', async () => {
  vi.mocked(registerPasskey).mockResolvedValue('done');
  renderWithApp(<Setup token="tok1" />, { route: '/setup#tok1' });
  make();
  await screen.findByText(/Passkey added\./);
  expect(screen.queryByRole('button', { name: /^Make a passkey with/ })).toBeNull();
  expect(screen.queryByLabelText('Name this passkey')).toBeNull();
});

it('sends the token the installer made: a "token=" in front of it, as the contract writes the link, is not part of it', async () => {
  vi.mocked(registerPasskey).mockResolvedValue('done');
  renderWithApp(<Setup token="token=tok1" />, { route: '/setup#token=tok1' });
  make();
  await waitFor(() => expect(vi.mocked(registerPasskey)).toHaveBeenCalledTimes(1));
  expect(vi.mocked(registerPasskey).mock.calls[0]![1]).toEqual({ name: 'Phone', setupToken: 'tok1' });
});

it('an expired or used link says what to do', async () => {
  vi.mocked(registerPasskey).mockRejectedValue(new ApiError('refused', 400));
  renderWithApp(<Setup token="old" />);
  make();
  const line = await screen.findByText(EXPIRED);
  expect(line.getAttribute('role')).toBe('alert');
  expect(makeButton().disabled).toBe(false);
});
it('a link the server calls stale says the same', async () => {
  vi.mocked(registerPasskey).mockResolvedValue('stale');
  renderWithApp(<Setup token="old" />);
  make();
  expect(await screen.findByText(EXPIRED)).toBeTruthy();
});
it('a server that opens a Face ID card instead of taking the link says the same', async () => {
  vi.mocked(registerPasskey).mockResolvedValue({ decisionId: 21 });
  renderWithApp(<Setup token="old" />);
  make();
  expect(await screen.findByText(EXPIRED)).toBeTruthy();
});
it('does not call a link expired when the machine did not answer, or the site is locked down', async () => {
  vi.mocked(registerPasskey).mockRejectedValueOnce(new ApiError('down', 0));
  renderWithApp(<Setup token="tok1" />);
  make();
  expect((await screen.findByRole('alert')).textContent).toBe('The machine does not answer. Check Today before you try again.');
  expect(screen.queryByText(EXPIRED)).toBeNull();
  vi.mocked(registerPasskey).mockRejectedValueOnce(new ApiError('refused', 423));
  fireEvent.click(makeButton());
  expect(await screen.findByText('The site is locked down. No passkey was made.')).toBeTruthy();
  expect(screen.queryByText(EXPIRED)).toBeNull();
  vi.mocked(registerPasskey).mockRejectedValueOnce(new ApiError('refused', 422));
  fireEvent.click(makeButton());
  expect(await screen.findByText('Your passkey was not accepted. No passkey was made.')).toBeTruthy();
});

it('cancelled: says no passkey was made, is not an alert, and the button works again with the same link', async () => {
  vi.mocked(registerPasskey).mockResolvedValueOnce('cancelled');
  renderWithApp(<Setup token="tok1" />);
  make();
  const line = await screen.findByText(/was cancelled\. No passkey was made\./);
  expect(line.getAttribute('role')).toBe('status');
  expect(makeButton().disabled).toBe(false);
  vi.mocked(registerPasskey).mockResolvedValueOnce('done');
  fireEvent.click(makeButton());
  expect(await screen.findByText(/Passkey added\./)).toBeTruthy();
  expect(vi.mocked(registerPasskey).mock.calls[1]![1]).toEqual({ name: 'Phone', setupToken: 'tok1' });
});

it('a browser that has no passkeys says so', async () => {
  vi.mocked(registerPasskey).mockResolvedValue('unsupported');
  renderWithApp(<Setup token="tok1" />);
  make();
  expect((await screen.findByRole('alert')).textContent).toBe('This browser cannot use passkeys. Open the site in Safari or Chrome on your phone.');
});

it('a passkey this device already has is said in plain words', async () => {
  vi.mocked(registerPasskey).mockRejectedValue(Object.assign(new Error('The authenticator was previously registered.'), { name: 'InvalidStateError' }));
  renderWithApp(<Setup token="tok1" />);
  make();
  expect((await screen.findByRole('alert')).textContent).toBe('This device already has a passkey for this site. Use another device or a security key.');
  expect(screen.queryByText(/previously registered/)).toBeNull();
});

it('the name is needed: blank and space-only leave the button off', () => {
  renderWithApp(<Setup token="tok1" />);
  expect(makeButton().disabled).toBe(true);
  type('   ');
  expect(makeButton().disabled).toBe(true);
  type('Phone');
  expect(makeButton().disabled).toBe(false);
});
it('the name is sent without the spaces around it', async () => {
  vi.mocked(registerPasskey).mockResolvedValue('done');
  renderWithApp(<Setup token="tok1" />);
  make('  Phone  ');
  await waitFor(() => expect(vi.mocked(registerPasskey).mock.calls[0]![1]).toEqual({ name: 'Phone', setupToken: 'tok1' }));
});
it('a blank name sends nothing, even by Enter', () => {
  renderWithApp(<Setup token="tok1" />);
  type('  ');
  fireEvent.submit(nameField().form!);
  expect(vi.mocked(registerPasskey)).not.toHaveBeenCalled();
});

it('turns the button off while the prompt is open: a second prompt would cancel the first', async () => {
  let settle!: (v: 'done') => void;
  vi.mocked(registerPasskey).mockReturnValueOnce(new Promise((resolve) => { settle = resolve; }));
  renderWithApp(<Setup token="tok1" />);
  make();
  expect(makeButton().disabled).toBe(true);
  fireEvent.click(makeButton());
  fireEvent.submit(nameField().form!);
  expect(vi.mocked(registerPasskey)).toHaveBeenCalledTimes(1);
  await act(async () => settle('done'));
  expect(await screen.findByText(/Passkey added\./)).toBeTruthy();
});

it('never shows or logs the token, on the page, after a failure, or after success', async () => {
  const token = 'sEcReT-t0ken_9';
  const spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((m) => vi.spyOn(console, m).mockImplementation(() => {}));
  renderWithApp(<Setup token={token} />, { route: `/setup#${token}` });
  const seen = () => document.documentElement.outerHTML + [...document.querySelectorAll('input')].map((i) => i.value).join();
  expect(seen()).not.toContain(token);
  vi.mocked(registerPasskey).mockRejectedValueOnce(new ApiError('refused', 400));
  make();
  await screen.findByText(EXPIRED);
  expect(seen()).not.toContain(token);
  vi.mocked(registerPasskey).mockResolvedValueOnce('done');
  fireEvent.click(makeButton());
  await screen.findByText(/Passkey added\./);
  expect(seen()).not.toContain(token);
  expect(spies.flatMap((s) => s.mock.calls).flat().map(String).join()).not.toContain(token);
});
