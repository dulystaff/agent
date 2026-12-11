#!/usr/bin/env node
// Admin commands, run on the agent's machine as the control plane's own user: `sudo -u _dulystaff dulystaff-admin <command>`.
import { execFile } from 'node:child_process';
import { lstatSync, mkdirSync, readFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { paths } from '@dulystaff/contract';
import { hasIdentity, loadConfig, type Config } from './config.ts';
import { dbFile, getState, openDb, setState, tx, type Db } from './db.ts';
import { CHECK_FETCH_TIMEOUT_MS, COMMAND_OUTPUT_MAX, LAUNCHD_LABELS, SETUP_LINK_MS } from './constants.ts';
import { newSetupLink } from './passkeys.ts';

const USAGE = `usage: dulystaff-admin init --config <file> --owner-github-id <id> --owner-access-email <email> --owner-name <name> --signing-key <public key file> --trusted-charter <commit>
       dulystaff-admin setup-link --config <file>
       dulystaff-admin check --config <file>`;
// What init checks, also checked by the installer before it makes anything.
export const OWNER_ID = /^[1-9]\d*$/;
export const OWNER_EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
export const COMMIT_ID = /^[0-9a-f]{40}$/;
export const PUBLIC_KEY = /^((?:ssh-ed25519|ssh-rsa|ecdsa-sha2-nistp(?:256|384|521)|sk-ssh-ed25519@openssh\.com|sk-ecdsa-sha2-nistp256@openssh\.com) [A-Za-z0-9+/]+={0,2})(?: .*)?$/;

// A command, run with no shell. It never throws: a command that cannot start gives a non-zero code and its reason as the output.
export function runCommand(args: string[]): Promise<{ code: number; out: string }> {
  return new Promise((done) => {
    execFile(args[0]!, args.slice(1), { maxBuffer: COMMAND_OUTPUT_MAX, encoding: 'utf8' }, (err, stdout, stderr) => {
      const code = err === null ? 0 : typeof (err as { code?: unknown }).code === 'number' ? (err as { code: number }).code : 1;
      done({ code, out: `${stdout}${stderr}${err !== null && stdout === '' && stderr === '' ? err.message : ''}` });
    });
  });
}

export interface CheckDeps {
  config: string; // the config file
  run(args: string[]): Promise<{ code: number; out: string }>;
  fetch: typeof fetch;
  isSocket(path: string): boolean;
}
export type CheckLine = { ok: boolean; line: string };
// Thrown by the check command when something is not ready: its message is every line, so the person reads them all, and the exit code is 1.
export class NotReady extends Error {}
const realCheckDeps = (): Omit<CheckDeps, 'config'> => ({ run: runCommand, fetch, isSocket: (p) => { try { return lstatSync(p).isSocket(); } catch { return false; } } });

// What is ready on this machine and what is not, in plain words: the config, the owner, both launchd jobs, the socket, the tunnel, what Cloudflare
// Access does with a visit that has no login, your Mac's reports, the agent's GitHub identity and the passkeys. It changes nothing and sends no token.
export async function check(deps: CheckDeps): Promise<CheckLine[]> {
  let config: Config;
  try { config = loadConfig(deps.config); } catch (e) { return [{ ok: false, line: `The config does not load: ${(e as Error).message}` }]; }
  const { agentName, origin } = config;
  const seen = withState(deps.config, (db) => ({
    owner: getState(db, 'owner') !== null, tunnel: getState<boolean>(db, 'tunnel_connected'),
    passkeys: Number(db.prepare('SELECT count(*) n FROM passkeys WHERE revoked_at IS NULL').get()!['n']),
  }));
  const lines: CheckLine[] = [{ ok: true, line: 'The config loads.' }];
  const add = (ok: boolean, line: string) => { lines.push({ ok, line }); };
  add(seen.owner, seen.owner ? 'The owner is set.' : 'No owner is set yet. Run the installer, or dulystaff-admin init.');
  for (const [label, name, how] of [[LAUNCHD_LABELS.controlPlane, "The control plane's job", ' Its errors are in control-plane.err in its state folder.'],
    [LAUNCHD_LABELS.cloudflared, "cloudflared's job", '']] as const) {
    const r = await deps.run(['/bin/launchctl', 'print', `system/${label}`]);
    const state = /^\s*state = (\S+)/m.exec(r.out)?.[1];
    if (r.code !== 0) add(false, `${name} is not loaded. ${label === LAUNCHD_LABELS.controlPlane ? 'Run the installer again.' : "Run the installer's tunnel-token command to start it."}`);
    else if (state !== 'running') add(false, `${name} is loaded but not running (launchd says: ${state ?? 'nothing'}).${how}`);
    else add(true, `${name} is running.`);
  }
  const socket = deps.isSocket(config.siteSocket);
  add(socket, socket ? "The site's socket is there." : `The site's socket is not there: ${config.siteSocket}. The control plane is not serving.`);
  if (seen.tunnel === null) add(false, "Nothing says yet whether the tunnel is connected: the heartbeat has not read cloudflared's metrics.");
  else add(seen.tunnel, seen.tunnel ? 'The tunnel is connected.' : 'The tunnel is not connected: cloudflared is not running, or its token is wrong.');
  lines.push(await accessLine(config, deps));
  add(config.reported !== null, config.reported !== null ? "Your Mac's reports are on." : "Your Mac's reports are off. Run the installer again with --reported-aud and --reported-client-id.");
  add(hasIdentity(config), hasIdentity(config) ? `${agentName} has a GitHub identity.` : `${agentName} has no GitHub identity yet. Open ${origin}${paths.githubApp}.`);
  if (seen.passkeys === 0) add(false, `No passkey yet. Make one: dulystaff-admin setup-link --config ${deps.config}`);
  else if (seen.passkeys === 1) add(false, 'Only one passkey. Add a second one, on another device or a security key.');
  else add(true, `${seen.passkeys} passkeys.`);
  return lines;
}

// One request from this machine to the site's own name, with no login and no token of any kind: Access should answer it with a
// redirect to the team's login. It is not sent to /api/reported: with no token that path answers as the first application does.
async function accessLine(config: Config, deps: CheckDeps): Promise<CheckLine> {
  const url = `${config.origin}/`; const team = config.access.teamDomain;
  const unguarded = `Cloudflare Access does not guard ${url} yet:`;
  let res: Response;
  try { res = await deps.fetch(url, { redirect: 'manual', signal: AbortSignal.timeout(CHECK_FETCH_TIMEOUT_MS) }); } catch (e) {
    return { ok: false, line: `Could not reach ${url} from this machine: ${(e as Error).message}` };
  }
  void res.body?.cancel().catch(() => undefined);
  if (res.status >= 300 && res.status < 400) {
    const where = res.headers.get('location');
    const to = where && URL.canParse(where, url) ? new URL(where, url).host : '';
    if (to === team) return { ok: true, line: `Cloudflare Access guards ${url}: a visit with no login is sent to ${team}.` };
    return { ok: false, line: to === '' ? `${unguarded} it sent a visit somewhere other than ${team}.` : `${unguarded} it sent a visit to ${to}, not to ${team}.` };
  }
  if (res.status >= 200 && res.status < 300) return { ok: false, line: `${unguarded} it answered without a login.` };
  return { ok: false, line: `A visit with no login to ${url} got ${res.status}, where Cloudflare Access should send it to ${team}. Check the Access application and the tunnel.` };
}

export async function admin(args: string[], deps: Omit<CheckDeps, 'config'> = realCheckDeps()): Promise<string> {
  const [command, ...rest] = args;
  if (command === 'init') return init(rest);
  if (command === 'setup-link') return setupLink(rest);
  if (command === 'check') return checkCommand(rest, deps);
  throw new Error(USAGE);
}

async function checkCommand(args: string[], deps: Omit<CheckDeps, 'config'>): Promise<string> {
  const { values } = parseArgs({ args, strict: true, options: { config: { type: 'string' } } });
  if (!values.config) throw new Error(`missing --config\n${USAGE}`);
  const lines = await check({ ...deps, config: values.config });
  const text = lines.map((l) => `[${l.ok ? 'ok' : 'not ready'}] ${l.line}`).join('\n');
  if (lines.some((l) => !l.ok)) throw new NotReady(text);
  return text;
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
  if (!OWNER_ID.test(id!)) throw new Error('--owner-github-id must be the numeric GitHub account ID');
  if (!OWNER_EMAIL.test(email!)) throw new Error('--owner-access-email must be an email address');
  if (name!.trim() === '') throw new Error('--owner-name must not be empty');
  if (!COMMIT_ID.test(charter!)) throw new Error('--trusted-charter must be a full 40 character commit ID');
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
    (e instanceof NotReady ? console.log : console.error)(e instanceof Error ? e.message : String(e)); // the check's lines are its answer, not an error
    process.exitCode = 1;
  });
}
