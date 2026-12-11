// The service token's Client Secret, read from the Mac's Keychain by /usr/bin/security at send time. Only this process holds it, for the
// request it sends: it is never written to a file, an environment variable, a command line or a log.
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { KEYCHAIN_SERVICE, KEYCHAIN_TIMEOUT_MS } from './constants.ts';

const run = promisify(execFile);

// security was stopped for taking too long, as when a Keychain dialog waits for an answer. The installer says so in its own words.
export class KeychainTimeout extends Error {}

export async function readSecret(clientId: string, security = '/usr/bin/security', timeout = KEYCHAIN_TIMEOUT_MS): Promise<string> {
  let secret = '';
  try {
    const { stdout } = await run(security, ['find-generic-password', '-s', KEYCHAIN_SERVICE, '-a', clientId, '-w'], { timeout });
    secret = stdout.replace(/\n$/, '');
  } catch (e) {
    // Not found, locked, or too slow. The error is not passed on: it holds what security printed.
    if ((e as { killed?: boolean }).killed === true) throw new KeychainTimeout(`security did not answer within ${timeout} ms.`);
  }
  if (secret === '') throw new Error(`No secret for ${clientId} under ${KEYCHAIN_SERVICE} in the Keychain.`);
  return secret;
}
