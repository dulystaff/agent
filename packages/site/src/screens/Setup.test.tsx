import { act, fireEvent, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ApiError } from '../api';
import { registerPasskey } from '../passkey';
import { renderWithApp } from '../test/render';
import { useRoute } from '../routes';
import { Setup } from './Setup';

vi.mock('../passkey', () => ({ registerPasskey: vi.fn(), approveWithPasskey: vi.fn() }));

const EXPIRED = 'This link has expired or has been used, or your passkey was not accepted. Run the admin command on the machine for a new link.';
const DOWN = 'The machine did not answer. Try again in a minute.';
beforeEach(() => { vi.mocked(registerPasskey).mockReset(); });
afterEach(() => vi.restoreAllMocks());

const MAKE = /^Make a passkey( with (Face ID|Touch ID))?$/; // the button's exact labels
const nameField = () => screen.getByLabelText('Name this passkey') as HTMLInputElement;
const makeButton = () => screen.getByRole('button', { name: MAKE }) as HTMLButtonElement;
const type = (value: string) => fireEvent.change(nameField(), { target: { value } });
const make = (value = 'Phone') => { type(value); fireEvent.click(makeButton()); };

it('is a page that says what it is for, how long the link lasts, and asks for a name', () => {
  renderWithApp(<Setup token="tok1" />, { route: '/setup#token=tok1' });
  expect(screen.getByRole('heading', { level: 1, name: 'Make a passkey for this site' })).toBeTruthy();
  expect(screen.getByText('This link works once, for 15 minutes. Use the device you will approve with.')).toBeTruthy();
  expect(nameField().getAttribute('type')).toBe('text');
  expect(makeButton().textContent).toMatch(MAKE);
});

it('the button names Face ID or Touch ID only on an Apple device; anywhere else it says "Make a passkey"', () => {
  const agents = [
    ['Mozilla/5.0 (iPhone; CPU iPhone OS 19_0 like Mac OS X) Safari', 'Make a passkey with Face ID'],
    ['Mozilla/5.0 (Macintosh; Intel Mac OS X 15_0) Safari', 'Make a passkey with Touch ID'],
    ['Mozilla/5.0 (X11; Linux x86_64) Chrome', 'Make a passkey'],
    ['Mozilla/5.0 (Windows NT 10.0; Win64; x64) Edge', 'Make a passkey'],
    ['Mozilla/5.0 (Linux; Android 16) Chrome Mobile', 'Make a passkey'],
  ];
  for (const [agent, text] of agents) {
    vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue(agent!);
    const { unmount } = renderWithApp(<Setup token="tok1" />);
    expect(makeButton().textContent, agent).toBe(text);
    unmount();
  }
});

it('keeps the name to 64 characters', () => {
  renderWithApp(<Setup token="tok1" />);
  expect(nameField().maxLength).toBe(64);
});

it('makes a passkey with the token from the link; Sign in then leaves the link out of history', async () => {
  vi.mocked(registerPasskey).mockResolvedValue('done');
  const { api } = renderWithApp(<Setup token="tok1" />, { route: '/setup#token=tok1' });
  make("Alex's phone");
  await waitFor(() => expect(vi.mocked(registerPasskey)).toHaveBeenCalledTimes(1));
  expect(vi.mocked(registerPasskey).mock.calls[0]).toEqual([api, { name: "Alex's phone", setupToken: 'tok1' }]);
  expect(await screen.findByText(/Passkey added\./)).toBeTruthy();
  expect(screen.getByText('Passkey added. Add a second one from the Passkeys page, on another device or a security key, for when this one is lost.')).toBeTruthy();
  expect(location.hash).toBe('#token=tok1'); // the link stays until Sign in: the page that says "added" must stay on screen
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
  renderWithApp(<><Where /><Setup token="tok1" /></>, { route: '/setup#token=tok1' });
  expect(screen.getByTestId('route').textContent).toBe('setup');
  make();
  fireEvent.click(await screen.findByRole('button', { name: 'Sign in' }));
  await waitFor(() => expect(screen.getByTestId('route').textContent).toBe('today'));
});

it('the link the installer prints, /setup#token=<token>, reaches registerPasskey as the bare token', async () => {
  vi.mocked(registerPasskey).mockResolvedValue('done');
  function Shell() {
    const route = useRoute();
    return route.name === 'setup' ? <Setup token={route.token} /> : <p>{route.name}</p>;
  }
  renderWithApp(<Shell />, { route: '/setup#token=tok_A-9' });
  make();
  await waitFor(() => expect(vi.mocked(registerPasskey)).toHaveBeenCalledTimes(1));
  expect(vi.mocked(registerPasskey).mock.calls[0]![1]).toEqual({ name: 'Phone', setupToken: 'tok_A-9' });
});

it('sends the token it was given, unchanged', async () => {
  vi.mocked(registerPasskey).mockResolvedValue('done');
  renderWithApp(<Setup token="token=x" />);
  make();
  await waitFor(() => expect(vi.mocked(registerPasskey)).toHaveBeenCalledTimes(1));
  expect(vi.mocked(registerPasskey).mock.calls[0]![1]).toEqual({ name: 'Phone', setupToken: 'token=x' });
});

it('once the passkey is made the form is gone: the link cannot be used twice', async () => {
  vi.mocked(registerPasskey).mockResolvedValue('done');
  renderWithApp(<Setup token="tok1" />, { route: '/setup#token=tok1' });
  make();
  await screen.findByText(/Passkey added\./);
  expect(screen.queryByRole('button', { name: MAKE })).toBeNull();
  expect(screen.queryByLabelText('Name this passkey')).toBeNull();
});

it('an expired or used link says what to do', async () => {
  vi.mocked(registerPasskey).mockRejectedValue(new ApiError('refused', 400));
  renderWithApp(<Setup token="old" />);
  make();
  const line = await screen.findByText(EXPIRED);
  expect(line.getAttribute('role')).toBe('alert');
  expect(makeButton().disabled).toBe(false);
});
it('a used link answers 422, the contract\'s proof refusal, and says the same', async () => {
  vi.mocked(registerPasskey).mockRejectedValue(new ApiError('refused', 422));
  renderWithApp(<Setup token="old" />);
  make();
  expect(await screen.findByText(EXPIRED)).toBeTruthy();
  expect(screen.queryByText(/was not accepted\. No passkey/)).toBeNull();
});
// A 409 on a setup link: the link always works, since it closes any waiting add card inside its own transaction, so a 409 means only that
// the name is taken or this passkey is already known to the site. It is thrown inside the transaction that would use the link up, so
// the link still works. The code is the one the device made, kept on the error by registerPasskey.
const DEVICE = 'AF7 D0B';
const NO_ADD = (code?: string) => `${code ? `Your device just made a passkey with key code ${code}. ` : ''}It was not added, and this link still works. This name is taken, or this passkey is already known to the site. Use another name and try again with this same link.`;
const LEFT = "Your device may keep a passkey this site never saw. You can delete it in your device's passkey settings.";
const KEY_FAILED = 'Your device made the passkey, but its key code could not be worked out, so nothing was sent. Try again with the same link.';
const after = <E extends Error>(error: E, keyCode = DEVICE) => Object.assign(error, { keyCode }); // what registerPasskey does to an error that comes after the ceremony
// Every line that says to approve something says when: only if the owner started it. And nothing sends the owner to Today.
const noBlindApproval = () => {
  for (const p of document.querySelectorAll('main p')) if (/approve it/i.test(p.textContent ?? '')) expect(p.textContent, p.textContent ?? '').toMatch(/only if/);
  expect(document.body.textContent).not.toMatch(/Approve it on Today|Today|sudo|dulystaff-admin/);
};

it('a 409 after the ceremony shows the code the device made, says the link still works, the name is taken or the passkey known, and what to do; the same link works again', async () => {
  vi.mocked(registerPasskey).mockRejectedValueOnce(after(new ApiError('stale', 409))).mockResolvedValueOnce('done');
  renderWithApp(<Setup token="tok1" />);
  make();
  const line = await screen.findByRole('alert');
  expect(line.textContent).toBe(NO_ADD(DEVICE));
  expect(screen.queryByText(EXPIRED)).toBeNull(); // the link did not expire
  expect(makeButton().disabled).toBe(false);
  expect(nameField().value).toBe('Phone');
  noBlindApproval();
  fireEvent.click(makeButton());
  expect(await screen.findByText(/Passkey added\./)).toBeTruthy();
  expect(vi.mocked(registerPasskey).mock.calls[1]![1]).toEqual({ name: 'Phone', setupToken: 'tok1' }); // the same link, unchanged
});
it('a 409 without a key code says the same, without the sentence about a code', async () => {
  vi.mocked(registerPasskey).mockRejectedValue(new ApiError('stale', 409));
  renderWithApp(<Setup token="tok1" />);
  make();
  expect((await screen.findByRole('alert')).textContent).toBe(NO_ADD());
  expect(screen.queryByText(LEFT)).toBeNull(); // nothing says the device made a passkey
});
it('a 409 does not say a passkey is waiting, does not tell the owner to Lock down, and sends no one to Today: a link closes a waiting add itself', async () => {
  vi.mocked(registerPasskey).mockRejectedValue(after(new ApiError('stale', 409)));
  renderWithApp(<Setup token="tok1" />);
  make();
  await screen.findByRole('alert');
  noBlindApproval();
  expect(document.body.textContent).not.toMatch(/waiting|Lock down|admin command|expire/i);
});

// The device may keep a passkey the site never saw, after any failure that comes after the ceremony.
it.each([
  ['a 409', after(new ApiError('stale', 409)), true],
  ['a 422', after(new ApiError('refused', 422)), true],
  ['a 400', after(new ApiError('refused', 400)), true],
  ['no answer once the passkey was sent', after(new ApiError('down', 0)), true],
  ['a key code that could not be worked out', Object.assign(new Error('x'), { name: 'KeyCodeError' }), true],
  ['an expired link, found before the ceremony', new ApiError('refused', 422), false],
  ['no answer before the ceremony', new ApiError('down', 0), false],
  ['locked down', new ApiError('refused', 423), false],
  ['a passkey this device already has', Object.assign(new Error('The authenticator was previously registered.'), { name: 'InvalidStateError' }), false],
])('%s: the left-on-device line', async (_, error, left) => {
  vi.mocked(registerPasskey).mockRejectedValue(error);
  renderWithApp(<Setup token="tok1" />);
  make();
  await screen.findByRole('alert');
  if (left) expect(screen.getByText(LEFT).getAttribute('role')).toBeNull(); // a plain line under the alert
  else expect(screen.queryByText(LEFT)).toBeNull();
});
it.each([
  ['no answer once the passkey was sent', after(new ApiError('down', 0)), DOWN],
  ['an expired-link answer once the passkey was sent', after(new ApiError('refused', 422)), EXPIRED],
  ['locked down once the passkey was sent', after(new ApiError('refused', 423)), 'The site is locked down. Nothing was added.'],
])('%s: the line starts with the key code the device made, and never says no passkey was made', async (_, error, line) => {
  vi.mocked(registerPasskey).mockRejectedValue(error);
  renderWithApp(<Setup token="tok1" />);
  make();
  const alert = await screen.findByRole('alert');
  expect(alert.textContent).toBe(`Your device just made a passkey with key code ${DEVICE}. ${line}`);
  expect(alert.textContent).not.toMatch(/No passkey was made/);
  expect(screen.getByText(LEFT)).toBeTruthy();
});
it('a key code that could not be worked out says nothing was sent, and to try the same link again', async () => {
  vi.mocked(registerPasskey).mockRejectedValue(Object.assign(new Error('x'), { name: 'KeyCodeError' }));
  renderWithApp(<Setup token="tok1" />);
  make();
  expect((await screen.findByRole('alert')).textContent).toBe(KEY_FAILED);
  expect(makeButton().disabled).toBe(false);
});
it('the left-on-device line goes when the owner tries again, and a cancelled prompt or an unsupported browser never shows it', async () => {
  vi.mocked(registerPasskey).mockRejectedValueOnce(after(new ApiError('refused', 422))).mockResolvedValueOnce('cancelled').mockResolvedValueOnce('unsupported');
  renderWithApp(<Setup token="tok1" />);
  make();
  await screen.findByText(LEFT);
  fireEvent.click(makeButton());
  await screen.findByText(/was cancelled\./);
  expect(screen.queryByText(LEFT)).toBeNull();
  fireEvent.click(makeButton());
  await screen.findByRole('alert');
  expect(screen.queryByText(LEFT)).toBeNull();
});
it('a server that opens a Face ID card instead of taking the link says the same', async () => {
  vi.mocked(registerPasskey).mockResolvedValue({ decisionId: 21, keyCode: 'EAE 75A' });
  renderWithApp(<Setup token="old" />);
  make();
  expect(await screen.findByText(EXPIRED)).toBeTruthy();
});

it.each([
  ['no answer', new ApiError('down', 0)], ['a gateway error', new ApiError('down', 502)], ['a server error', new ApiError('server', 500)],
])('%s: says the machine did not answer, not that the link expired, and never sends the owner to Today, which they cannot open yet', async (_, error) => {
  vi.mocked(registerPasskey).mockRejectedValue(error);
  renderWithApp(<Setup token="tok1" />);
  make();
  expect((await screen.findByText(DOWN)).getAttribute('role')).toBe('alert');
  expect(screen.queryByText(EXPIRED)).toBeNull();
  expect(document.body.textContent).not.toMatch(/Today/);
  expect(makeButton().disabled).toBe(false);
});
it('an error nobody planned for says so in plain words, and has no dead end', async () => {
  vi.mocked(registerPasskey).mockRejectedValue(new Error('boom'));
  renderWithApp(<Setup token="tok1" />);
  make();
  expect((await screen.findByRole('alert')).textContent).toBe('Something went wrong. No passkey was made. Try again.');
  expect(document.body.textContent).not.toMatch(/Today|boom/);
});
it.each([
  ['signed out (401)', new ApiError('signed-out', 401)],
  ['an Access refusal (403)', new ApiError('access', 403)],
])('%s once the device made the passkey: the line starts with its key code, says nothing was added, and never says no passkey was made', async (_, error) => {
  vi.mocked(registerPasskey).mockRejectedValue(after(error));
  renderWithApp(<Setup token="tok1" />);
  make();
  const alert = await screen.findByRole('alert');
  expect(alert.textContent).toBe(`Your device just made a passkey with key code ${DEVICE}. Something went wrong. Nothing was added. Try again.`);
  expect(alert.textContent).not.toMatch(/No passkey was made/);
  expect(screen.getByText(LEFT)).toBeTruthy();
  expect(makeButton().disabled).toBe(false);
});
it('an error without a key code (before the ceremony) keeps the line that says no passkey was made', async () => {
  vi.mocked(registerPasskey).mockRejectedValue(new ApiError('signed-out', 401));
  renderWithApp(<Setup token="tok1" />);
  make();
  expect((await screen.findByRole('alert')).textContent).toBe('Something went wrong. No passkey was made. Try again.');
  expect(screen.queryByText(LEFT)).toBeNull();
});
it('locked down: says so and that no passkey was made', async () => {
  vi.mocked(registerPasskey).mockRejectedValue(new ApiError('refused', 423));
  renderWithApp(<Setup token="tok1" />);
  make();
  expect(await screen.findByText('The site is locked down. No passkey was made.')).toBeTruthy();
  expect(screen.queryByText(EXPIRED)).toBeNull();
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
  renderWithApp(<Setup token={token} />, { route: `/setup#token=${token}` });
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
