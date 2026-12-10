// The browser half of every passkey step: Face ID on an approval, sign-in, and making a passkey. Each helper asks the
// API for options, has the browser sign or make, and sends the result back. Nothing here keeps state.
import type { AddPasskeyRequest, Opened } from '@dulystaff/contract';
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

export const signInWithPasskey = (api: Api) =>
  attempt(async () => {
    const response = await startAuthentication({ optionsJSON: await api.signInOptions() });
    await api.signIn(response);
    return 'done';
  });

// Options, one browser prompt, then the passkey. With a setup link (`setupToken`) the server answers with the passkey: 'done'.
// Signed in, it answers Opened: the new passkey waits, inactive, until the owner approves that card with Face ID. There is no
// second prompt. A 409 here means "added already" or "the card closed", so it is thrown, not an outcome: nothing moved under the caller.
export async function registerPasskey(api: Api, body: Omit<AddPasskeyRequest, 'response'>): Promise<'done' | 'cancelled' | 'unsupported' | Opened> {
  if (!browserSupportsWebAuthn()) return 'unsupported';
  try {
    const { name, ...ask } = body; // the options request takes the token, not the name
    const response = await startRegistration({ optionsJSON: await api.passkeyOptions(ask) });
    // The one place a SimpleWebAuthn interface becomes the contract's plain-object WebAuthnJSON.
    const added = await api.addPasskey({ ...body, response: { ...response } });
    return 'decisionId' in added ? added : 'done';
  } catch (error) {
    if (cancelled(error)) return 'cancelled';
    throw error;
  }
}
