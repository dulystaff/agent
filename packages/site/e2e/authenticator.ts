// Chromium's virtual authenticator stands in for Face ID, and `ready` takes a fresh world to Today the way the owner first gets there.
import { expect, type CDPSession, type Page } from '@playwright/test';
import { fixtures } from '../src/test/fixtures.ts';

export interface Authenticator { cdp: CDPSession; authenticatorId: string }

// A passkey device with user verification that always passes and presence that is always given. `internal` is the phone's
// own (Face ID); `usb` is a security key. Pass the first one's `cdp` to add a second device to the same page.
export async function addAuthenticator(page: Page, cdp?: CDPSession, transport: 'internal' | 'usb' = 'internal'): Promise<Authenticator> {
  if (!cdp) {
    cdp = await page.context().newCDPSession(page);
    await cdp.send('WebAuthn.enable', { enableUI: false });
  }
  const { authenticatorId } = await cdp.send('WebAuthn.addVirtualAuthenticator', {
    options: { protocol: 'ctap2', transport, hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true },
  });
  return { cdp, authenticatorId };
}

// Open a setup link, make a passkey with it, and press Sign in. The page then shows sign-in.
export async function makePasskey(page: Page, token: string, name: string) {
  await page.goto(`/setup#token=${token}`);
  await page.getByLabel('Name this passkey').fill(name);
  await page.getByRole('button', { name: /^Make a passkey( with (Face ID|Touch ID))?$/ }).click();
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
}

// Reset the stub, open the setup link, make a passkey, sign in with it, and wait for Today. The browser's clock stands at
// 09:30 UTC on the fixtures' day, so times read the same on any machine on any day.
export async function ready(page: Page): Promise<Authenticator> {
  await page.request.post('/__test/reset');
  await page.clock.setFixedTime(new Date('2026-12-10T09:30:00Z'));
  const phone = await addAuthenticator(page);
  await makePasskey(page, 'test-token', "Alex's iPhone");
  await page.getByRole('button', { name: /^Sign in with/ }).click();
  await expect(page.getByRole('heading', { level: 1, name: fixtures.today.headline })).toBeVisible();
  return phone;
}

// Lock down from the top bar, confirm in its sheet, and wait for sign-in: Lock down signs every browser out, this one too.
export async function lockDown(page: Page) {
  await page.getByRole('button', { name: 'Lock down' }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Lock down' }).click();
  await expect(page.getByRole('button', { name: /^Sign in with/ })).toBeVisible();
}

// Lock down, then sign in again: the locked screen, Today read-only under Release.
export async function lockDownAndSignIn(page: Page) {
  await lockDown(page);
  await page.getByRole('button', { name: /^Sign in with/ }).click();
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Locked down.');
}
