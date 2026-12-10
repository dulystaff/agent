// The browser half of every passkey step: Face ID on an approval, sign-in, and making a passkey. Each helper asks the
// API for options, has the browser sign or make, and sends the result back. Nothing here keeps state.
import type { AddPasskeyRequest, Opened, PasskeyOptionsRequest } from '@dulystaff/contract';
import { browserSupportsWebAuthn, startAuthentication, startRegistration } from '@simplewebauthn/browser';
import { ApiError, type Api } from './api';

// cancelled: the owner closed the prompt, or it timed out. stale: the server said the card moved (409).
// unsupported: this browser has no WebAuthn, and nothing was asked of the server.
export type PasskeyOutcome = 'done' | 'cancelled' | 'stale' | 'unsupported';

// SimpleWebAuthn's errors copy `name` from the browser's. Every other error is the caller's to show.
function outcome(error: unknown): PasskeyOutcome {
  if (error instanceof ApiError && error.kind === 'stale') return 'stale';
  if (error instanceof Error && (error.name === 'NotAllowedError' || error.name === 'AbortError')) return 'cancelled';
  throw error;
}

// The bound keeps the literals: without it, `return 'done'` widens T to string and callers lose the union.
async function attempt<T extends PasskeyOutcome | Opened>(work: () => Promise<T>): Promise<T | PasskeyOutcome> {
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

// A setup link (`setupToken`) goes straight to the browser prompt. Adding one later answers Opened first: the caller has
// that card approved with Face ID, then calls again with the same name and `decisionId`, and gets the prompt.
export const registerPasskey = (api: Api, body: PasskeyOptionsRequest & Pick<AddPasskeyRequest, 'name'>) =>
  attempt(async (): Promise<'done' | Opened> => {
    const { name, ...ask } = body; // the options request takes the token and the decision, not the name
    const options = await api.passkeyOptions(ask);
    if ('decisionId' in options) return options;
    const response = await startRegistration({ optionsJSON: options });
    // The one place a SimpleWebAuthn interface becomes the contract's plain-object WebAuthnJSON.
    await api.addPasskey({ ...body, response: { ...response } });
    return 'done';
  });
