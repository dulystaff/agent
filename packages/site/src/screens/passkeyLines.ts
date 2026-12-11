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

// An error that came after the ceremony: the device made the passkey, so registerPasskey kept its key code on the error (or, when the
// code could not be worked out, named it "KeyCodeError"). Such a passkey may stay on the device without the site ever seeing it.
export const keyCodeOf = (error: unknown): string | undefined => (error instanceof Error && 'keyCode' in error && typeof error.keyCode === 'string' ? error.keyCode : undefined);
export const keyCodeFailed = (error: unknown) => error instanceof Error && error.name === 'KeyCodeError';
export const leftOnDevice = (error: unknown) => keyCodeOf(error) !== undefined || keyCodeFailed(error);
export const LEFT_ON_DEVICE = "Your device may keep a passkey this site never saw. You can delete it in your device's passkey settings.";
// "Your device just made a passkey with key code AF7 D0B. ", or nothing when the error has no code. It names the passkey the device holds;
// it is never compared with a waiting card's code, because every ceremony makes a new credential and so a new code.
export const deviceMade = (error: unknown) => { const code = keyCodeOf(error); return code ? `Your device just made a passkey with key code ${code}. ` : ''; };
// A line shown for an error that came after the ceremony starts with the passkey the device made. Once, whatever the line already says.
export const withDeviceCode = (error: unknown, line: Said): Said => {
  const made = deviceMade(error);
  return made && !line.text.startsWith(made) ? { ...line, text: `${made}${line.text}` } : line;
};
// `next` is what to do now, which differs between the Passkeys page and a setup link.
export const keyFailed = (next: string): Said => ({ text: `Your device made the passkey, but its key code could not be worked out, so nothing was sent. ${next}`, alert: true });

// An error thrown while making a passkey. SimpleWebAuthn passes the browser's InvalidStateError on as a plain Error, and it
// means this device already holds a passkey for the site. Nothing else of the error is shown.
export function madeError(error: unknown): Said {
  if (error instanceof Error && error.name === 'InvalidStateError') {
    return { text: 'This device already has a passkey for this site. Use another device or a security key.', alert: true };
  }
  // After the ceremony the device holds the passkey, so "No passkey was made" would be false next to the left-on-device line.
  return { text: failed(error, keyCodeOf(error) ? 'Nothing was added.' : 'No passkey was made.'), alert: true };
}
