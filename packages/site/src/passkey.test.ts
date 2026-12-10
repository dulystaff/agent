import { browserSupportsWebAuthn, startAuthentication, startRegistration } from '@simplewebauthn/browser';
import type { Opened } from '@dulystaff/contract';
import { beforeEach, expect, expectTypeOf, it, vi } from 'vitest';
import { ApiError } from './api';
import { approveWithPasskey, registerPasskey, signInWithPasskey, type PasskeyOutcome } from './passkey';
import { fakeApi } from './test/fakeApi';
import { fixtures } from './test/fixtures';

vi.mock('@simplewebauthn/browser', () => ({ startAuthentication: vi.fn(), startRegistration: vi.fn(), browserSupportsWebAuthn: vi.fn(() => true) }));
const browserError = (name: string) => Object.assign(new Error('The operation either timed out or was not allowed.'), { name });
const cancelled = browserError('NotAllowedError');
const names = (api: { calls: { name: string }[] }) => api.calls.map((c) => c.name);

// Each test sets what the browser answers; nothing carries over from the one before.
beforeEach(() => {
  vi.mocked(startAuthentication).mockReset();
  vi.mocked(startRegistration).mockReset();
  vi.mocked(browserSupportsWebAuthn).mockReset().mockReturnValue(true);
});

// A type test: it is checked by `npm run typecheck`, since expectTypeOf does nothing at run time. A caller that switches on
// the outcome must see the names, so a typo such as 'canceled' is a compile error, not a branch that never runs. Making a
// passkey has no 'stale': a 409 there is thrown, because it means "already added" or "the card closed".
it('the helpers promise the outcome names, not a plain string', () => {
  expectTypeOf(approveWithPasskey).returns.resolves.toEqualTypeOf<PasskeyOutcome>();
  expectTypeOf(signInWithPasskey).returns.resolves.toEqualTypeOf<PasskeyOutcome>();
  expectTypeOf(registerPasskey).returns.resolves.toEqualTypeOf<Exclude<PasskeyOutcome, 'stale'> | Opened>();
});

it('approve: asks for the challenge, signs it, sends the response', async () => {
  vi.mocked(startAuthentication).mockResolvedValue(fixtures.authResponse);
  const api = fakeApi();
  expect(await approveWithPasskey(api, 12)).toBe('done');
  expect(vi.mocked(startAuthentication)).toHaveBeenCalledWith({ optionsJSON: fixtures.requestOptions });
  expect(names(api)).toEqual(['challenge', 'approve']);
  expect(api.calls[0]!.args).toEqual([12]);
  expect(api.calls[1]!.args).toEqual([12, fixtures.authResponse]);
});
it.each(['NotAllowedError', 'AbortError'])('cancelled (%s): nothing is sent', async (name) => {
  vi.mocked(startAuthentication).mockRejectedValue(browserError(name));
  const api = fakeApi();
  expect(await approveWithPasskey(api, 12)).toBe('cancelled');
  expect(names(api)).toEqual(['challenge']);
});
it('stale: the server refused a moved head', async () => {
  vi.mocked(startAuthentication).mockResolvedValue(fixtures.authResponse);
  const api = fakeApi({ approve: () => Promise.reject(new ApiError('stale', 409)) });
  expect(await approveWithPasskey(api, 12)).toBe('stale');
});
it('stale: the server refused the challenge request itself', async () => {
  const api = fakeApi({ challenge: () => Promise.reject(new ApiError('stale', 409)) });
  expect(await approveWithPasskey(api, 12)).toBe('stale');
  expect(vi.mocked(startAuthentication)).not.toHaveBeenCalled();
});
it('unsupported: no challenge is asked for', async () => {
  vi.mocked(browserSupportsWebAuthn).mockReturnValue(false);
  const api = fakeApi();
  expect(await approveWithPasskey(api, 12)).toBe('unsupported');
  expect(api.calls).toEqual([]);
});
it('other errors are thrown to the caller: an API error, and a browser error that is not a cancel', async () => {
  vi.mocked(startAuthentication).mockResolvedValue(fixtures.authResponse);
  const refused = new ApiError('signed-out', 401);
  await expect(approveWithPasskey(fakeApi({ approve: () => Promise.reject(refused) }), 12)).rejects.toBe(refused);
  const broken = browserError('InvalidStateError');
  vi.mocked(startAuthentication).mockRejectedValue(broken);
  await expect(approveWithPasskey(fakeApi(), 12)).rejects.toBe(broken);
});

it('sign-in: options, then the signed response', async () => {
  vi.mocked(startAuthentication).mockResolvedValue(fixtures.authResponse);
  const api = fakeApi();
  expect(await signInWithPasskey(api)).toBe('done');
  expect(vi.mocked(startAuthentication)).toHaveBeenCalledWith({ optionsJSON: fixtures.requestOptions });
  expect(names(api)).toEqual(['signInOptions', 'signIn']);
  expect(api.calls[1]!.args).toEqual([fixtures.authResponse]);
});
it('sign-in: cancelled sends nothing, and an unsupported browser asks for nothing', async () => {
  vi.mocked(startAuthentication).mockRejectedValue(cancelled);
  const api = fakeApi();
  expect(await signInWithPasskey(api)).toBe('cancelled');
  expect(names(api)).toEqual(['signInOptions']);
  vi.mocked(browserSupportsWebAuthn).mockReturnValue(false);
  const other = fakeApi();
  expect(await signInWithPasskey(other)).toBe('unsupported');
  expect(other.calls).toEqual([]);
});

const added = { decisionId: fixtures.passkeyAddDecision.id };
it('register, signed in: options, one ceremony, then the passkey is sent and a card to approve comes back', async () => {
  vi.mocked(startRegistration).mockResolvedValue(fixtures.regResponse);
  const api = fakeApi();
  expect(await registerPasskey(api, { name: 'Phone' })).toEqual(added);
  expect(vi.mocked(startRegistration)).toHaveBeenCalledTimes(1);
  expect(vi.mocked(startRegistration)).toHaveBeenCalledWith({ optionsJSON: fixtures.creationOptions });
  // The options come before the ceremony, and nothing but the name and the response goes with the passkey.
  expect(api.calls).toEqual([
    { name: 'passkeyOptions', args: [{}] },
    { name: 'addPasskey', args: [{ name: 'Phone', response: fixtures.regResponse }] },
  ]);
});
it('register, signed in: no second ceremony is asked for, and no approval is made', async () => {
  vi.mocked(startRegistration).mockResolvedValue(fixtures.regResponse);
  await registerPasskey(fakeApi(), { name: 'Phone' });
  expect(vi.mocked(startRegistration)).toHaveBeenCalledTimes(1);
  expect(vi.mocked(startAuthentication)).not.toHaveBeenCalled();
});
it('register, with a setup link: options and the passkey both carry the token, and the passkey is done', async () => {
  vi.mocked(startRegistration).mockResolvedValue(fixtures.regResponse);
  const api = fakeApi();
  expect(await registerPasskey(api, { name: 'Phone', setupToken: 't1' })).toBe('done');
  expect(vi.mocked(startRegistration)).toHaveBeenCalledWith({ optionsJSON: fixtures.creationOptions });
  // The name is for addPasskey only: the options request takes the token, as the contract says.
  expect(api.calls[0]).toEqual({ name: 'passkeyOptions', args: [{ setupToken: 't1' }] });
  expect(api.calls.at(-1)).toEqual({ name: 'addPasskey', args: [{ name: 'Phone', setupToken: 't1', response: fixtures.regResponse }] });
});
it('register: cancelled adds nothing, and an unsupported browser asks for nothing', async () => {
  vi.mocked(startRegistration).mockRejectedValue(cancelled);
  const api = fakeApi();
  expect(await registerPasskey(api, { name: 'Phone' })).toBe('cancelled');
  expect(names(api)).toEqual(['passkeyOptions']); // the passkey is not sent
  vi.mocked(browserSupportsWebAuthn).mockReturnValue(false);
  const other = fakeApi();
  expect(await registerPasskey(other, { name: 'Phone' })).toBe('unsupported');
  expect(other.calls).toEqual([]);
});
it('register: cancelled with a setup link adds nothing either', async () => {
  vi.mocked(startRegistration).mockRejectedValue(cancelled);
  const api = fakeApi();
  expect(await registerPasskey(api, { name: 'Phone', setupToken: 't1' })).toBe('cancelled');
  expect(names(api)).toEqual(['passkeyOptions']);
});
it('register: an API error is thrown to the caller, and a 409 is not an outcome the caller could mistake for a moved card', async () => {
  const expired = new ApiError('refused', 400);
  await expect(registerPasskey(fakeApi({ passkeyOptions: () => Promise.reject(expired) }), { name: 'Phone', setupToken: 'old' })).rejects.toBe(expired);
  vi.mocked(startRegistration).mockResolvedValue(fixtures.regResponse);
  for (const error of [new ApiError('refused', 422), new ApiError('stale', 409), new ApiError('signed-out', 401)]) {
    await expect(registerPasskey(fakeApi({ addPasskey: () => Promise.reject(error) }), { name: 'Phone' })).rejects.toBe(error);
  }
  const used = new ApiError('refused', 422);
  await expect(registerPasskey(fakeApi({ passkeyOptions: () => Promise.reject(used) }), { name: 'Phone' })).rejects.toBe(used);
});
it('register: a browser error that is not a cancel, such as a passkey this device already has, is thrown', async () => {
  const broken = browserError('InvalidStateError');
  vi.mocked(startRegistration).mockRejectedValue(broken);
  await expect(registerPasskey(fakeApi(), { name: 'Phone' })).rejects.toBe(broken);
});
