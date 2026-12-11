// Making a passkey end to end: the real Passkeys, Setup, ApprovalSheet and passkey helpers over a small fake server.
// Only the browser's WebAuthn is replaced, so a second ceremony or a call out of order would show here.
import type { DecisionCard } from '@dulystaff/contract';
import { browserSupportsWebAuthn, startAuthentication, startRegistration } from '@simplewebauthn/browser';
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { useState } from 'react';
import { beforeEach, expect, it, vi } from 'vitest';
import { ApiError, type Api } from '../api';
import { fakeApi } from '../test/fakeApi';
import { fixtures } from '../test/fixtures';
import { grabApp, renderWithApp } from '../test/render';
import { Passkeys } from './Passkeys';
import { Setup } from './Setup';
import { Today } from './Today';

vi.mock('@simplewebauthn/browser', () => ({ startAuthentication: vi.fn(), startRegistration: vi.fn(), browserSupportsWebAuthn: vi.fn(() => true) }));
const MAKE = /^Make a passkey( with (Face ID|Touch ID))?$/; // the Setup button's exact labels

const NAME = "Alex's iPad";
const addCard = fixtures.passkeyAddDecision;
const ipad = { id: 3, name: NAME, addedAt: '2026-12-10T12:00:00Z', addedHow: 'face_id' as const, lastUsedAt: null };
const cancelled = Object.assign(new Error('The operation either timed out or was not allowed.'), { name: 'NotAllowedError' });

beforeEach(() => {
  vi.mocked(startRegistration).mockReset().mockResolvedValue(fixtures.regResponse);
  vi.mocked(startAuthentication).mockReset().mockResolvedValue(fixtures.authResponse);
  vi.mocked(browserSupportsWebAuthn).mockReset().mockReturnValue(true);
});

// What the server does with a signed-in add: the new passkey waits, inactive and out of the list, on a card; Face ID on that card
// makes it active and closes the card.
function server(overrides: Partial<Api> = {}, waiting?: DecisionCard) {
  const list = structuredClone(fixtures.passkeys);
  let card = waiting;
  return fakeApi({
    passkeys: async () => structuredClone(list),
    today: async () => ({ ...structuredClone(fixtures.today), waiting: card ? [structuredClone(card)] : [] }),
    addPasskey: async () => { card = addCard; return { decisionId: addCard.id }; },
    approve: async () => { list.push(ipad); card = undefined; },
    ...overrides,
  });
}
const typeName = (value: string) => fireEvent.change(screen.getByLabelText('Name this passkey'), { target: { value } });
const calls = (api: { calls: { name: string; args: unknown[] }[] }) => api.calls.filter((c) => c.name !== 'today' && c.name !== 'passkeys');

it('signed in: one tap, one ceremony, a card, Face ID, and the list shows the new passkey', async () => {
  const api = server();
  renderWithApp(<Passkeys />, { api });
  await screen.findByText(fixtures.passkeys[0]!.name);
  typeName(NAME);
  fireEvent.click(screen.getByRole('button', { name: 'Add a passkey' }));

  const sheet = await screen.findByRole('dialog', { name: addCard.title });
  // The key code is worked out in the browser, from the credential the ceremony made (regResponse's "cred-2"): the real SHA-256.
  const keyLine = "Your new passkey's key code is EAE 75A. Approve the card only if it shows the same code.";
  expect(within(sheet).getByText(keyLine)).toBeTruthy();
  expect(screen.getAllByText(keyLine)).toHaveLength(2); // and on the page behind the sheet
  expect(addCard.title).toContain('key code EAE 75A'); // the server's title carries the same code
  expect(screen.queryByText(NAME)).toBeNull(); // made, but waiting: it is not in the list yet
  expect(vi.mocked(startRegistration)).toHaveBeenCalledTimes(1);
  expect(vi.mocked(startAuthentication)).not.toHaveBeenCalled(); // nothing is approved until the owner does it

  fireEvent.click(await screen.findByRole('button', { name: /^Approve with/ }));
  expect(await screen.findByText(NAME)).toBeTruthy(); // in the list
  expect(screen.getByText('Passkey added.')).toBeTruthy();
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(screen.queryByRole('button', { name: 'Make the passkey' })).toBeNull();
  expect(screen.queryByText(/key code is/)).toBeNull(); // approved: nothing waits any more

  // The signed-in order, with no decision id and no token: options, the passkey, then the card's challenge and approval.
  expect(vi.mocked(startRegistration)).toHaveBeenCalledTimes(1); // no second ceremony
  expect(vi.mocked(startAuthentication)).toHaveBeenCalledTimes(1); // the Face ID on the card
  expect(calls(api)).toEqual([
    { name: 'passkeyOptions', args: [{}] },
    { name: 'addPasskey', args: [{ name: NAME, response: fixtures.regResponse }] },
    { name: 'challenge', args: [addCard.id] },
    { name: 'approve', args: [addCard.id, fixtures.authResponse] },
  ]);
});

it('signed in: a cancelled ceremony sends no passkey and opens no card', async () => {
  vi.mocked(startRegistration).mockRejectedValue(cancelled);
  const api = server();
  renderWithApp(<Passkeys />, { api });
  await screen.findByText(fixtures.passkeys[0]!.name);
  typeName(NAME);
  fireEvent.click(screen.getByRole('button', { name: 'Add a passkey' }));
  const line = await screen.findByText(/was cancelled\. No passkey was made\./);
  expect(line.getAttribute('role')).toBe('status');
  expect(calls(api).map((c) => c.name)).toEqual(['passkeyOptions']);
  expect(screen.queryByRole('dialog')).toBeNull();
  expect((screen.getByRole('button', { name: 'Add a passkey' }) as HTMLButtonElement).disabled).toBe(false);
});

it('with a setup link: options and the passkey carry the token, the passkey is made at once, and no card is involved', async () => {
  const api = fakeApi();
  renderWithApp(<Setup token="tok1" />, { api, route: '/setup#token=tok1' });
  typeName(NAME);
  fireEvent.click(screen.getByRole('button', { name: MAKE }));
  expect(await screen.findByText(/Passkey added\./)).toBeTruthy();
  expect(calls(api)).toEqual([
    { name: 'passkeyOptions', args: [{ setupToken: 'tok1' }] },
    { name: 'addPasskey', args: [{ name: NAME, setupToken: 'tok1', response: fixtures.regResponse }] },
  ]);
  expect(vi.mocked(startRegistration)).toHaveBeenCalledTimes(1);
  expect(vi.mocked(startAuthentication)).not.toHaveBeenCalled();
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
});

// Passkeys and Today in one tab: the store keeps what the Passkeys page started, so Today's sheet can show the same code.
function Pages() {
  const [page, setPage] = useState<'passkeys' | 'today'>('passkeys');
  return <><button type="button" onClick={() => setPage(page === 'passkeys' ? 'today' : 'passkeys')}>{page === 'passkeys' ? 'Go to Today' : 'Go to Passkeys'}</button>{page === 'passkeys' ? <Passkeys /> : <Today />}</>;
}
const KEY_LINE = "Your new passkey's key code is EAE 75A. Approve the card only if it shows the same code.";
const OTHER_PAGE = 'This passkey was made on another page or device. Approve it only if you made it just now and the code on your device matches.';

it("leaving Passkeys with the card waiting: Today's sheet shows the same key code, and approving there adds the passkey", async () => {
  const api = server();
  renderWithApp(<Pages />, { api });
  await screen.findByText(fixtures.passkeys[0]!.name);
  typeName(NAME);
  fireEvent.click(screen.getByRole('button', { name: 'Add a passkey' }));
  fireEvent.click(await screen.findByRole('button', { name: 'Not now' }));
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());

  fireEvent.click(screen.getByRole('button', { name: 'Go to Today' }));
  fireEvent.click(await screen.findByRole('button', { name: /^Approve with/ }));
  const sheet = await screen.findByRole('dialog', { name: addCard.title });
  expect(within(sheet).getByText(KEY_LINE)).toBeTruthy(); // the code the device made, next to the title that carries the server's
  expect(screen.queryByText(OTHER_PAGE)).toBeNull();
  fireEvent.click(within(sheet).getByRole('button', { name: /^Approve with/ }));
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  expect(grabApp().startedAdd).toBeUndefined(); // used up

  fireEvent.click(screen.getByRole('button', { name: 'Go to Passkeys' }));
  expect(await screen.findByText(NAME)).toBeTruthy(); // in the list
  expect(screen.queryByText(KEY_LINE)).toBeNull();
  expect(screen.queryByRole('button', { name: 'Review the card' })).toBeNull();
  expect(vi.mocked(startRegistration)).toHaveBeenCalledTimes(1);
  expect(calls(api).map((c) => c.name).filter((n) => n !== 'repos')).toEqual(['passkeyOptions', 'addPasskey', 'challenge', 'approve']); // Today also asks for the repos
});

it("a card this tab did not start: Today's sheet says it was made on another page or device", async () => {
  renderWithApp(<Today />, { api: server({}, addCard) });
  fireEvent.click(await screen.findByRole('button', { name: /^Approve with/ }));
  const sheet = await screen.findByRole('dialog', { name: addCard.title });
  expect(within(sheet).getByText(OTHER_PAGE)).toBeTruthy();
  expect(screen.queryByText(/Your new passkey's key code is/)).toBeNull();
});

it('a 409 after the ceremony, with another passkey waiting: the code of the passkey the device just made is shown, and the owner is never asked to compare it with the waiting card', async () => {
  // The card that waits is another add, with its own code. The device just made EAE 75A: every ceremony makes a new credential, so the two never match.
  const waiting = { ...structuredClone(addCard), id: 30, title: 'Add the passkey "Alex\'s watch", key code 3F9 C2A' };
  expect(waiting.title).not.toContain('EAE 75A');
  const api = server({ addPasskey: () => Promise.reject(new ApiError('stale', 409)) }, waiting);
  renderWithApp(<Passkeys />, { api });
  await screen.findByText(fixtures.passkeys[0]!.name);
  await waitFor(() => expect(grabApp().today?.waiting).toHaveLength(1));
  typeName(NAME);
  fireEvent.click(screen.getByRole('button', { name: 'Add a passkey' }));
  const line = (await screen.findByRole('alert')).textContent!;
  expect(line).toBe(
    'Your device just made a passkey with key code EAE 75A. It was not added: another passkey is already waiting for approval. Approve that one only if you started it and its code matches the code shown when you started it. If you did not start it, use Lock down, which drops it.',
  );
  expect(line).not.toMatch(/matches this one|the codes differ/i);
  expect(screen.getByText("Your device may keep a passkey this site never saw. You can delete it in your device's passkey settings.")).toBeTruthy();
  expect(document.body.textContent).not.toMatch(/Approve it on Today/);
  expect(vi.mocked(startRegistration)).toHaveBeenCalledTimes(1); // one ceremony, and the code was worked out from it
});

it('with a setup link, a 409 after the ceremony shows the real key code and the left-on-device line, and the same link works on the next try', async () => {
  let n = 0;
  const api = fakeApi({ addPasskey: async (body) => { if (n++ === 0) throw new ApiError('stale', 409); return { ...fixtures.passkeys[1]!, name: body.name }; } });
  renderWithApp(<Setup token="tok1" />, { api, route: '/setup#token=tok1' });
  typeName(NAME);
  fireEvent.click(screen.getByRole('button', { name: MAKE }));
  const line = (await screen.findByRole('alert')).textContent!;
  expect(line.startsWith('Your device just made a passkey with key code EAE 75A. It was not added, and this link still works.')).toBe(true);
  expect(line).toBe('Your device just made a passkey with key code EAE 75A. It was not added, and this link still works. This name is taken, or this passkey is already known to the site. Use another name and try again with this same link.');
  expect(line).not.toMatch(/expired or has been used|waiting|Lock down/);
  expect(screen.getByText("Your device may keep a passkey this site never saw. You can delete it in your device's passkey settings.")).toBeTruthy();
  expect(document.body.textContent).not.toMatch(/Today|Approve it on/);

  fireEvent.click(screen.getByRole('button', { name: MAKE })); // the same page, the same link
  expect(await screen.findByText(/Passkey added\./)).toBeTruthy();
  expect(calls(api)).toEqual([
    { name: 'passkeyOptions', args: [{ setupToken: 'tok1' }] },
    { name: 'addPasskey', args: [{ name: NAME, setupToken: 'tok1', response: fixtures.regResponse }] },
    { name: 'passkeyOptions', args: [{ setupToken: 'tok1' }] }, // fresh options: the first set was used up by the try that failed
    { name: 'addPasskey', args: [{ name: NAME, setupToken: 'tok1', response: fixtures.regResponse }] },
  ]);
});
