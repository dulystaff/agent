// The service token's Client Secret, read from the Mac's Keychain by /usr/bin/security at send time. Only this process holds it, for the
// request it sends: it is never written to a file, an environment variable, a command line or a log.
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { KEYCHAIN_SERVICE, KEYCHAIN_TIMEOUT_MS } from './constants.ts';

const run = promisify(execFile);

export async function readSecret(clientId: string, security = '/usr/bin/security'): Promise<string> {
  let secret = '';
  try {
    const { stdout } = await run(security, ['find-generic-password', '-s', KEYCHAIN_SERVICE, '-a', clientId, '-w'], { timeout: KEYCHAIN_TIMEOUT_MS });
    secret = stdout.replace(/\n$/, '');
  } catch {
    // Not found, locked, or too slow. The error is not passed on: it holds what security printed.
  }
  if (secret === '') throw new Error(`No secret for ${clientId} under ${KEYCHAIN_SERVICE} in the Keychain.`);
  return secret;
}
