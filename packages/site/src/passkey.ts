// The browser half of every passkey step: Face ID on an approval, sign-in, and making a passkey. Each helper asks the
// API for options, has the browser sign or make, and sends the result back. Nothing here keeps state.
import type { AddPasskeyRequest, AppMade, AppSetupRequest, Opened } from '@dulystaff/contract';
import { browserSupportsWebAuthn, startAuthentication, startRegistration } from '@simplewebauthn/browser';
import { ApiError, type Api } from './api';

// cancelled: the owner closed the prompt, or it timed out. stale: the server said the card moved (409).
// unsupported: this browser has no WebAuthn, and nothing was asked of the server.
export type PasskeyOutcome = 'done' | 'cancelled' | 'stale' | 'unsupported';

// SimpleWebAuthn's errors copy `name` from the browser's. Every other error is the caller's to show.
const cancelled = (error: unknown) => error instanceof Error && (error.name === 'NotAllowedError' || error.name === 'AbortError');
function outcome(error: unknown): PasskeyOutcome {
  if (error instanceof ApiError && error.kind === 'stale') return 'stale';
  if (cancelled(error)) return 'cancelled';
  throw error;
}

// The bound keeps the literals: without it, `return 'done'` widens T to string and callers lose the union.
async function attempt<T extends PasskeyOutcome>(work: () => Promise<T>): Promise<T | PasskeyOutcome> {
  if (!browserSupportsWebAuthn()) return 'unsupported';
  try {
    return await work();
  } catch (error) {
    return outcome(error);
  }
}

export const approveWithPasskey = (api: Api, decisionId: number) =>
  attempt(async () => {
    const response = await startAuthentication({ optionsJSON: await api.challenge(decisionId) });
    await api.approve(decisionId, response);
    return 'done';
  });

// Finishing the GitHub App's setup is an approval too: a challenge bound to the setup's state, Face ID, then the post that saves the App.
// `sending` is told once Face ID is given and the post goes out. The answer is the App made; a refusal is thrown, as for an approval.
export async function finishAppWithPasskey(api: Api, back: Omit<AppSetupRequest, 'response'>, sending?: () => void): Promise<Exclude<PasskeyOutcome, 'done'> | AppMade> {
  let made!: AppMade;
  const outcome = await attempt(async () => {
    const response = await startAuthentication({ optionsJSON: (await api.appChallenge(back.state)).options });
    sending?.();
    made = await api.finishApp({ ...back, response: { ...response } });
    return 'done';
  });
  return outcome === 'done' ? made : outcome;
}

export const signInWithPasskey = (api: Api) =>
  attempt(async () => {
    const response = await startAuthentication({ optionsJSON: await api.signInOptions() });
    await api.signIn(response);
    return 'done';
  });

// The new passkey's key code, "3F9 C2A": the first 6 characters of the uppercase hex SHA-256 of the credential ID's bytes. The
// server works out the same and puts it in the card's title, so the owner can tell the passkey they made from one made by someone else.
export async function keyCode(rawId: string): Promise<string> {
  const bytes = Uint8Array.from(atob(rawId.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0)); // base64url; atob takes it without padding
  const hex = [...new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))].slice(0, 3).map((b) => b.toString(16).padStart(2, '0')).join('').toUpperCase();
  return `${hex.slice(0, 3)} ${hex.slice(3)}`;
}

// The card that activates a new passkey, with that passkey's key code.
export interface WaitingPasskey extends Opened { keyCode: string }

// Options, one browser prompt, then the passkey. With a setup link (`setupToken`) the server answers with the passkey: 'done'.
// Signed in, it answers Opened: the new passkey waits, inactive, until the owner approves that card with Face ID, and its key
// code goes back with it. There is no second prompt. A 409 here means "added already", "a passkey waits already" or "the name is
// taken", so it is thrown, not an outcome: nothing moved under the caller. Once the device has made the passkey, any error thrown
// carries its `keyCode`, so the page can show it (the passkey may stay on the device); a key code that cannot be worked out is a
// "KeyCodeError", and nothing was sent.
export async function registerPasskey(api: Api, body: Omit<AddPasskeyRequest, 'response'>): Promise<'done' | 'cancelled' | 'unsupported' | WaitingPasskey> {
  if (!browserSupportsWebAuthn()) return 'unsupported';
  let code: string | undefined; // set once the device has made the passkey
  try {
    const { name, ...ask } = body; // the options request takes the token, not the name
    const response = await startRegistration({ optionsJSON: await api.passkeyOptions(ask) });
    // Before anything is sent: a failure here leaves nothing waiting on the server.
    code = await keyCode(response.rawId).catch((cause: unknown) => { throw Object.assign(new Error('The key code could not be worked out.', { cause }), { name: 'KeyCodeError' }); });
    // The one place a SimpleWebAuthn interface becomes the contract's plain-object WebAuthnJSON.
    const added = await api.addPasskey({ ...body, response: { ...response } });
    return 'decisionId' in added ? { ...added, keyCode: code } : 'done';
  } catch (error) {
    if (cancelled(error)) return 'cancelled';
    if (code !== undefined && error instanceof Error) Object.assign(error, { keyCode: code });
    throw error;
  }
}
