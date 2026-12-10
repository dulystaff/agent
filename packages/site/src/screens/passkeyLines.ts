// What Passkeys and Setup tell the owner when making a passkey does not end well. One place, so both say it the same way.
import { failed } from '../components/Sheet';
import { passkeyLabel } from '../format';
import type { PasskeyOutcome } from '../passkey';

export type Said = { text: string; alert?: boolean };

// The contract sets no limit on a passkey's name, so this is the site's own: enough for "Alex's iPhone 15 Pro", short enough to list.
export const NAME_MAX = 64;

// Cancelling the prompt is the owner's choice, so it is a plain line and not an alert. A 409 is not an outcome (it is thrown):
// a setup link needs a new link, and adding a passkey needs a new start.
export function notDone(outcome: Exclude<PasskeyOutcome, 'done' | 'stale'>): Said {
  if (outcome === 'unsupported') return { text: 'This browser cannot use passkeys. Open the site in Safari or Chrome on your phone.', alert: true };
  const label = passkeyLabel(navigator.userAgent, navigator.maxTouchPoints);
  return { text: `${label[0]!.toUpperCase()}${label.slice(1)} was cancelled. No passkey was made.` };
}

// An error thrown while making a passkey. SimpleWebAuthn passes the browser's InvalidStateError on as a plain Error, and it
// means this device already holds a passkey for the site. Nothing else of the error is shown.
export function madeError(error: unknown): Said {
  if (error instanceof Error && error.name === 'InvalidStateError') {
    return { text: 'This device already has a passkey for this site. Use another device or a security key.', alert: true };
  }
  return { text: failed(error, 'No passkey was made.'), alert: true };
}
