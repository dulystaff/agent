import { browserSupportsWebAuthn, startAuthentication, startRegistration } from '@simplewebauthn/browser';
import { createHash } from 'node:crypto';
import type { AppMade } from '@dulystaff/contract';
import { beforeEach, expect, expectTypeOf, it, vi } from 'vitest';
import { ApiError } from './api';
import { approveWithPasskey, finishAppWithPasskey, keyCode, registerPasskey, signInWithPasskey, type PasskeyOutcome, type WaitingPasskey } from './passkey';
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
  expectTypeOf(registerPasskey).returns.resolves.toEqualTypeOf<Exclude<PasskeyOutcome, 'stale'> | WaitingPasskey>();
  expectTypeOf(finishAppWithPasskey).returns.resolves.toEqualTypeOf<Exclude<PasskeyOutcome, 'done'> | AppMade>();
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

it('finishing the GitHub App: a challenge for its state, Face ID, then the code, the state and the signed response, and the App comes back', async () => {
  vi.mocked(startAuthentication).mockResolvedValue(fixtures.authResponse);
  const api = fakeApi();
  let atSending: string[] | undefined; // what had happened when the helper said the post is going out
  expect(await finishAppWithPasskey(api, { code: 'c0de', state: 's' }, () => { atSending = [...names(api), `signed ${vi.mocked(startAuthentication).mock.calls.length}`]; }))
    .toEqual(fixtures.appMade);
  expect(atSending).toEqual(['appChallenge', 'signed 1']); // after Face ID, before the post
  expect(vi.mocked(startAuthentication)).toHaveBeenCalledWith({ optionsJSON: fixtures.requestOptions });
  expect(api.calls).toEqual([{ name: 'appChallenge', args: ['s'] }, { name: 'finishApp', args: [{ code: 'c0de', state: 's', response: fixtures.authResponse }] }]);
});
it('finishing the GitHub App: cancelled posts nothing, an unsupported browser asks for nothing, and an API error is thrown', async () => {
  vi.mocked(startAuthentication).mockRejectedValue(cancelled);
  const api = fakeApi();
  expect(await finishAppWithPasskey(api, { code: 'c0de', state: 's' })).toBe('cancelled');
  expect(names(api)).toEqual(['appChallenge']);
  vi.mocked(browserSupportsWebAuthn).mockReturnValue(false);
  const other = fakeApi();
  expect(await finishAppWithPasskey(other, { code: 'c0de', state: 's' })).toBe('unsupported');
  expect(other.calls).toEqual([]);
  vi.mocked(browserSupportsWebAuthn).mockReturnValue(true);
  vi.mocked(startAuthentication).mockResolvedValue(fixtures.authResponse);
  const refused = new ApiError('refused', 422);
  await expect(finishAppWithPasskey(fakeApi({ finishApp: () => Promise.reject(refused) }), { code: 'c0de', state: 's' })).rejects.toBe(refused);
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

// The key code of regResponse's credential ID ("cred-2"): the first 6 hex characters of the SHA-256 of its decoded bytes.
const added = { decisionId: fixtures.passkeyAddDecision.id, keyCode: 'EAE 75A' };
const sha256Hex = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex').toUpperCase();

it('keyCode: the first 6 characters of the uppercase hex SHA-256 of the credential ID bytes, as "3F9 C2A"', async () => {
  // SHA-256("abc") is ba7816bf 8f01cfea ...; "abc" in base64url is YWJj. A fixed vector, so the server's can be matched to it.
  expect(await keyCode('YWJj')).toBe('BA7 816');
  expect(await keyCode(fixtures.regResponse.rawId)).toBe('EAE 75A');
});
// The control plane's vectors: raw credential ID bytes in hex, and the code it works out for them. Both sides must give the same.
it.each([
  ['000102030405060708090a0b0c0d0e0f', 'BE4 5CB'],
  ['a1b2c3d4e5f60718293a4b5c6d7e8f90', 'D6F 99A'],
])("keyCode: the control plane's vector %s gives %s", async (hex, code) => {
  expect(await keyCode(Buffer.from(hex, 'hex').toString('base64url'))).toBe(code);
});
it('keyCode: hashes the decoded bytes, not the base64url text, and reads the url alphabet', async () => {
  const bytes = Buffer.from([0xfb, 0xff, 0xfe, 0x00, 0x3e, 0x3f]); // base64 "+//+AD4/", base64url "-__-AD4_": the characters that differ
  const rawId = bytes.toString('base64url');
  expect(rawId).toBe('-__-AD4_');
  const hex = sha256Hex(bytes);
  expect(await keyCode(rawId)).toBe(`${hex.slice(0, 3)} ${hex.slice(3, 6)}`);
  const text = sha256Hex(Buffer.from(rawId));
  expect(hex.slice(0, 6)).not.toBe(text.slice(0, 6)); // the vector tells the two apart
  expect(await keyCode('Zg')).toBe(`${sha256Hex(Buffer.from('f')).slice(0, 3)} ${sha256Hex(Buffer.from('f')).slice(3, 6)}`); // no padding needed
});
it('keyCode: is 3 + 3 uppercase hex characters, whatever the bytes', async () => {
  for (const id of ['AA', 'AAAA', 'Y3JlZC0x', 'Y3JlZC0y', '-__-AD4_']) expect(await keyCode(id)).toMatch(/^[0-9A-F]{3} [0-9A-F]{3}$/);
});
it('register, signed in: options, one ceremony, then the passkey is sent and a card to approve comes back, with the key code of that passkey', async () => {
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
it('register, signed in: a key code that cannot be worked out is thrown before the passkey is sent, so nothing waits on the server', async () => {
  vi.mocked(startRegistration).mockResolvedValue({ ...fixtures.regResponse, rawId: '!!not base64!!' });
  const api = fakeApi();
  await expect(registerPasskey(api, { name: 'Phone' })).rejects.toMatchObject({ name: 'KeyCodeError' }); // the page tells it from a browser error by name
  expect(names(api)).toEqual(['passkeyOptions']);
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
it('register: a failure after the ceremony keeps the key code of the passkey the device made, and one before it has none', async () => {
  vi.mocked(startRegistration).mockResolvedValue(fixtures.regResponse);
  for (const error of [new ApiError('stale', 409), new ApiError('refused', 422), new ApiError('refused', 400), new ApiError('down', 0)]) {
    await expect(registerPasskey(fakeApi({ addPasskey: () => Promise.reject(error) }), { name: 'Phone' })).rejects.toMatchObject({ status: error.status, keyCode: 'EAE 75A' });
  }
  const before = new ApiError('refused', 423);
  const thrown = await registerPasskey(fakeApi({ passkeyOptions: () => Promise.reject(before) }), { name: 'Phone' }).catch((e: unknown) => e);
  expect(thrown).toBe(before);
  expect('keyCode' in before).toBe(false); // the options call failed: the device made nothing
  const broken = browserError('InvalidStateError');
  vi.mocked(startRegistration).mockRejectedValue(broken);
  await expect(registerPasskey(fakeApi(), { name: 'Phone' })).rejects.toBe(broken);
  expect('keyCode' in broken).toBe(false); // the ceremony failed: the device made nothing
});
it('register: a browser error that is not a cancel, such as a passkey this device already has, is thrown', async () => {
  const broken = browserError('InvalidStateError');
  vi.mocked(startRegistration).mockRejectedValue(broken);
  await expect(registerPasskey(fakeApi(), { name: 'Phone' })).rejects.toBe(broken);
});
