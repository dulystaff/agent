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

// Reset the stub, open the setup link, make a passkey, press Sign in, sign in with that passkey, and wait for Today.
export async function ready(page: Page): Promise<Authenticator> {
  await page.request.post('/__test/reset');
  const phone = await addAuthenticator(page);
  await page.goto('/setup#token=test-token');
  await page.getByLabel('Name this passkey').fill("Alex's iPhone");
  await page.getByRole('button', { name: /^Make a passkey with/ }).click();
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await page.getByRole('button', { name: /^Sign in with/ }).click();
  await expect(page.getByRole('heading', { level: 1, name: fixtures.today.headline })).toBeVisible();
  return phone;
}
