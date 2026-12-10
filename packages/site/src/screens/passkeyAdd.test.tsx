// Making a passkey end to end: the real Passkeys, Setup, ApprovalSheet and passkey helpers over a small fake server.
// Only the browser's WebAuthn is replaced, so a second ceremony or a call out of order would show here.
import type { DecisionCard } from '@dulystaff/contract';
import { browserSupportsWebAuthn, startAuthentication, startRegistration } from '@simplewebauthn/browser';
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';
import { fakeApi } from '../test/fakeApi';
import { fixtures } from '../test/fixtures';
import { renderWithApp } from '../test/render';
import { Passkeys } from './Passkeys';
import { Setup } from './Setup';

vi.mock('@simplewebauthn/browser', () => ({ startAuthentication: vi.fn(), startRegistration: vi.fn(), browserSupportsWebAuthn: vi.fn(() => true) }));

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
function server() {
  const list = structuredClone(fixtures.passkeys);
  let card: DecisionCard | undefined;
  return fakeApi({
    passkeys: async () => structuredClone(list),
    today: async () => ({ ...structuredClone(fixtures.today), waiting: card ? [structuredClone(card)] : [] }),
    addPasskey: async () => { card = addCard; return { decisionId: addCard.id }; },
    approve: async () => { list.push(ipad); card = undefined; },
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
  fireEvent.click(screen.getByRole('button', { name: /^Make a passkey with/ }));
  expect(await screen.findByText(/Passkey added\./)).toBeTruthy();
  expect(calls(api)).toEqual([
    { name: 'passkeyOptions', args: [{ setupToken: 'tok1' }] },
    { name: 'addPasskey', args: [{ name: NAME, setupToken: 'tok1', response: fixtures.regResponse }] },
  ]);
  expect(vi.mocked(startRegistration)).toHaveBeenCalledTimes(1);
  expect(vi.mocked(startAuthentication)).not.toHaveBeenCalled();
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
});
