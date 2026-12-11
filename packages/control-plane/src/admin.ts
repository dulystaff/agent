#!/usr/bin/env node
// Admin commands, run on the agent's machine as the control plane's own user: `sudo -u _dulystaff dulystaff-admin <command>`.
import { mkdirSync, readFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { loadConfig, type Config } from './config.ts';
import { dbFile, getState, openDb, setState, tx, type Db } from './db.ts';
import { SETUP_LINK_MS } from './constants.ts';
import { newSetupLink } from './passkeys.ts';

const USAGE = `usage: dulystaff-admin init --config <file> --owner-github-id <id> --owner-access-email <email> --owner-name <name> --signing-key <public key file> --trusted-charter <commit>
       dulystaff-admin setup-link --config <file>`;
export const PUBLIC_KEY = /^((?:ssh-ed25519|ssh-rsa|ecdsa-sha2-nistp(?:256|384|521)|sk-ssh-ed25519@openssh\.com|sk-ecdsa-sha2-nistp256@openssh\.com) [A-Za-z0-9+/]+={0,2})(?: .*)?$/;

export async function admin(args: string[]): Promise<string> {
  const [command, ...rest] = args;
  if (command === 'init') return init(rest);
  if (command === 'setup-link') return setupLink(rest);
  throw new Error(USAGE);
}

function withState<T>(configFile: string, fn: (db: Db, cfg: Config) => T): T {
  const cfg = loadConfig(configFile);
  mkdirSync(cfg.stateDir, { recursive: true, mode: 0o700 });
  const db = openDb(dbFile(cfg.stateDir));
  try { return fn(db, cfg); } finally { db.close(); }
}

// Passkey recovery: a new one-time setup link, printed here and nowhere else. It replaces any link before it.
function setupLink(args: string[]): string {
  const { values } = parseArgs({ args, strict: true, options: { config: { type: 'string' } } });
  if (!values.config) throw new Error(`missing --config\n${USAGE}`);
  const link = withState(values.config, (db, cfg) => newSetupLink(db, cfg.origin, { now: Date.now }));
  return `Open this link on the device that will hold the passkey. It works once, for ${SETUP_LINK_MS / 60_000} minutes:\n${link}`;
}

// First set-up: who the owner is, the Charter signing key to pin, and the Charter commit to trust. Runs once.
function init(args: string[]): string {
  const { values } = parseArgs({
    args, strict: true,
    options: { config: { type: 'string' }, 'owner-github-id': { type: 'string' }, 'owner-access-email': { type: 'string' },
      'owner-name': { type: 'string' }, 'signing-key': { type: 'string' }, 'trusted-charter': { type: 'string' } },
  });
  const missing = ['config', 'owner-github-id', 'owner-access-email', 'owner-name', 'signing-key', 'trusted-charter'].filter((f) => !values[f as keyof typeof values]);
  if (missing.length > 0) throw new Error(`missing ${missing.map((f) => `--${f}`).join(', ')}\n${USAGE}`);
  const { config, 'owner-github-id': id, 'owner-access-email': email, 'owner-name': name, 'signing-key': keyFile, 'trusted-charter': charter } = values as Record<string, string>;
  if (!/^[1-9]\d*$/.test(id!)) throw new Error('--owner-github-id must be the numeric GitHub account ID');
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email!)) throw new Error('--owner-access-email must be an email address');
  if (name!.trim() === '') throw new Error('--owner-name must not be empty');
  if (!/^[0-9a-f]{40}$/.test(charter!)) throw new Error('--trusted-charter must be a full 40 character commit ID');
  // Only a public key is pinned; the comment at the end of the line is dropped. A private key is refused without being echoed.
  let keyText: string;
  try { keyText = readFileSync(keyFile!, 'utf8'); } catch { throw new Error(`--signing-key: cannot read ${keyFile}`); }
  const signingKey = PUBLIC_KEY.exec(keyText.trim())?.[1];
  if (!signingKey) throw new Error('--signing-key must be a file holding an SSH public key');

  withState(config!, (db) => tx(db, () => {
    if (getState(db, 'owner') !== null) throw new Error('already set up: the owner is set. Nothing was changed.');
    setState(db, 'owner', { githubId: Number(id), accessEmail: email, name: name!.trim() });
    setState(db, 'signing_key', signingKey);
    setState(db, 'trusted_charter', charter);
  }));
  return `Set up for ${name!.trim()}: the owner, the Charter signing key and the trusted Charter commit are saved.`;
}

if (import.meta.main) {
  admin(process.argv.slice(2)).then((out) => console.log(out), (e: unknown) => {
    console.error(e instanceof Error ? e.message : String(e));
    process.exitCode = 1;
  });
}
