#!/usr/bin/env node
// Admin commands, run on the agent's machine as the control plane's own user: `sudo -u _dulystaff node <path to this file> <command>`. Run as
// root they refuse: a database or a file root made is one the control plane could not open. check, owner and setup-link make no database.
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { parseArgs } from 'node:util';
import { paths } from '@dulystaff/contract';
import { RUNNER_LABEL, signIn } from '@dulystaff/contract/runner';
import { hasIdentity, loadConfig, type Config } from './config.ts';
import { dbFile, getState, openDb, openDbReadOnly, setState, tx, type Db } from './db.ts';
import { CHECK_FETCH_TIMEOUT_MS, COMMAND_OUTPUT_MAX, LAUNCHD_LABELS, LOG_DIR, MANAGED_SETTINGS_FILE, SETUP_LINK_MS, UNKNOWN_UID } from './constants.ts';
import { PF_LABEL, lastExit } from './install-runner.ts';
import { newSetupLink } from './passkeys.ts';

const USAGE = `usage: dulystaff-admin init --config <file> --owner-github-id <id> --owner-access-email <email> --owner-name <name> --signing-key <public key file> --trusted-charter <commit>
       dulystaff-admin setup-link --config <file>
       dulystaff-admin check --config <file>
       dulystaff-admin owner --state-dir <folder>`;
// What init checks, also checked by the installer before it makes anything.
export const OWNER_ID = /^[1-9]\d*$/;
export const OWNER_EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
export const COMMIT_ID = /^[0-9a-f]{40}$/;
export const PUBLIC_KEY = /^((?:ssh-ed25519|ssh-rsa|ecdsa-sha2-nistp(?:256|384|521)|sk-ssh-ed25519@openssh\.com|sk-ecdsa-sha2-nistp256@openssh\.com) [A-Za-z0-9+/]+={0,2})(?: .*)?$/;

// A command, run with no shell. It never throws: a command that cannot start gives a non-zero code and its reason as the output.
export function runCommand(args: string[]): Promise<{ code: number; out: string }> {
  return new Promise((done) => {
    const child = execFile(args[0]!, args.slice(1), { maxBuffer: COMMAND_OUTPUT_MAX, encoding: 'utf8' }, (err, stdout, stderr) => {
      const code = err === null ? 0 : typeof (err as { code?: unknown }).code === 'number' ? (err as { code: number }).code : 1;
      done({ code, out: `${stdout}${stderr}${err !== null && stdout === '' && stderr === '' ? err.message : ''}` });
    });
    child.stdin?.end(); // nothing is typed to a command: one that asks (ssh-keygen over a key that is there) gets the end of input, not a wait for ever
  });
}

// The home folders of /Users, as the installer and the check see them: each folder but Shared, with its mode and owner (a lstat: the folder is not entered).
export function listHomes(root = '/Users'): { path: string; mode: number; uid: number }[] {
  let names: string[];
  try { names = readdirSync(root); } catch { return []; }
  return names.filter((n) => n !== 'Shared' && !n.startsWith('.')).flatMap((n) => {
    try { const st = lstatSync(join(root, n)); return st.isDirectory() ? [{ path: join(root, n), mode: st.mode, uid: st.uid }] : []; } catch { return []; }
  });
}

export interface CheckDeps {
  config: string; // the config file
  run(args: string[]): Promise<{ code: number; out: string }>;
  fetch: typeof fetch;
  isSocket(path: string): boolean;
  homes(): { path: string; mode: number; uid: number }[];
  readFile(path: string): { data: Buffer; uid: number; mode: number } | null; // a file that is there, with its owner and mode; a link or a folder is none
}
export type CheckLine = { ok: boolean; line: string };
// The command as it can be typed on the agent's machine: this file by its own path, as the user it must run as.
const adminCommand = (command: string, config: string) => `sudo -u _dulystaff ${process.execPath} ${process.argv[1] ?? import.meta.filename} ${command} --config ${config}`;
// Thrown by the check command when something is not ready: its message is every line, so the person reads them all, and the exit code is 1.
export class NotReady extends Error {}
const realCheckDeps = (): Omit<CheckDeps, 'config'> => ({
  run: runCommand, fetch, homes: () => listHomes(), isSocket: (p) => { try { return lstatSync(p).isSocket(); } catch { return false; } },
  readFile: (p) => { try { const st = lstatSync(p); return st.isFile() ? { data: readFileSync(p), uid: st.uid, mode: st.mode } : null; } catch { return null; } },
});

// What is ready on this machine and what is not, in plain words: the config, the owner, the three launchd jobs, the socket, the tunnel, the
// Claude login the runner last reported, the firewall's job, the managed settings, what Cloudflare Access does with a visit that has no
// login, your Mac's reports, the agent's GitHub identity and the passkeys. It changes nothing and sends no token.
export async function check(deps: CheckDeps): Promise<CheckLine[]> {
  let config: Config;
  try { config = loadConfig(deps.config); } catch (e) { return [{ ok: false, line: `The config does not load: ${(e as Error).message}` }]; }
  const { agentName, origin } = config;
  const seen = readState(config.stateDir, (db) => ({
    owner: getState(db, 'owner') !== null, tunnel: getState<boolean>(db, 'tunnel_connected'), signedIn: getState<boolean>(db, 'claude_signed_in'),
    passkeys: Number(db.prepare('SELECT count(*) n FROM passkeys WHERE revoked_at IS NULL').get()!['n']),
  }));
  const lines: CheckLine[] = [{ ok: true, line: 'The config loads.' }];
  const add = (ok: boolean, line: string) => { lines.push({ ok, line }); };
  if (seen === null) add(false, 'The control plane is not set up yet: its database is not there. Run the installer.');
  else add(seen.owner, seen.owner ? 'The owner is set.' : 'No owner is set yet. Run the installer.');
  for (const [label, name, how] of [[LAUNCHD_LABELS.controlPlane, "The control plane's job", ` Its errors are in ${LOG_DIR}/control-plane.err.`],
    [LAUNCHD_LABELS.cloudflared, "cloudflared's job", ''], [RUNNER_LABEL, "The runner's job", ` Its errors are in ${LOG_DIR}/runner.err.`]] as const) {
    const r = await deps.run(['/bin/launchctl', 'print', `system/${label}`]);
    const state = /^\s*state = (\S+)/m.exec(r.out)?.[1];
    if (r.code !== 0) add(false, `${name} is not loaded. ${label === LAUNCHD_LABELS.cloudflared ? "Run the installer's tunnel-token command to start it." : 'Run the installer again.'}`);
    else if (state !== 'running') add(false, `${name} is loaded but not running (launchd says: ${state ?? 'nothing'}).${how}`);
    else add(true, `${name} is running.`);
  }
  const socket = deps.isSocket(config.siteSocket);
  add(socket, socket ? "The site's socket is there." : `The site's socket is not there: ${config.siteSocket}. The control plane is not serving.`);
  if (seen !== null && seen.tunnel === null) add(false, "Nothing says yet whether the tunnel is connected: the heartbeat has not read cloudflared's metrics.");
  else if (seen !== null) add(seen.tunnel === true, seen.tunnel ? 'The tunnel is connected.' : 'The tunnel is not connected: cloudflared is not running, or its token is wrong.');
  if (seen !== null) {
    add(seen.signedIn === true, seen.signedIn === null ? 'Nothing says yet whether Claude is signed in on the runner: the runner has not connected.'
      : seen.signedIn ? 'Claude is signed in on the runner.' : `Claude is signed out on the runner, so no session starts. Sign in again on the machine: ${signIn()}`);
  }
  lines.push(await firewallLine(deps));
  lines.push(managedLine(deps));
  lines.push(await accessLine(config, deps));
  add(config.reported !== null, config.reported !== null ? "Your Mac's reports are on." : "Your Mac's reports are off. Run the installer again with --reported-aud and --reported-client-id.");
  add(hasIdentity(config), hasIdentity(config) ? `${agentName} has a GitHub identity.` : `${agentName} has no GitHub identity yet. Open ${origin}${paths.githubApp}.`);
  if (seen !== null && seen.passkeys === 0) add(false, `No passkey yet. Make one: ${adminCommand('setup-link', deps.config)}`);
  else if (seen !== null && seen.passkeys === 1) add(false, 'Only one passkey. Add a second one, on another device or a security key.');
  else if (seen !== null) add(true, `${seen.passkeys} passkeys.`);
  // The agent's users are other users of this machine: a home folder they can read is open to them, the keychain in it too.
  const homes = deps.homes();
  const open = homes.filter((h) => (h.mode & 0o077) !== 0).map((h) => h.path);
  const wrong = await wrongOwners(homes, deps);
  if (open.length === 0 && wrong.length === 0) add(true, 'No home folder under /Users is open to other users.');
  else if (open.length === 1) add(false, `The home folder ${open[0]} is open to other users of this machine, so the agent's users could read it. Close it, as an administrator: chmod go-rwx ${open[0]}`);
  else if (open.length > 1) add(false, `The home folders ${open.slice(0, -1).join(', ')} and ${open.at(-1)} are open to other users of this machine, so the agent's users could read them. Close each one, as an administrator: chmod go-rwx <folder>`);
  for (const line of wrong) add(false, line);
  return lines;
}

// A home that its own user does not own is open whatever its mode says: macOS treats a folder of _unknown (uid 99) as owned by whoever asks, and
// another user who owns it can read it. A home belongs to the account whose NFSHomeDirectory it is. One that no account has is judged only by uid 99.
// shortcut: a dscl that fails leaves the owner unjudged (uid 99 still counts), where a failed read could say so.
async function wrongOwners(homes: { path: string; uid: number }[], deps: CheckDeps): Promise<string[]> {
  const list = async (key: string) => { // dscl prints a name, then padding, then the value
    const r = await deps.run(['/usr/bin/dscl', '.', '-list', '/Users', key]);
    return r.code !== 0 ? [] : r.out.split('\n').flatMap((l) => { const m = /^(\S+)\s+(.*\S)$/.exec(l); return m ? [{ name: m[1]!, value: m[2]! }] : []; });
  };
  const [homeOf, idOf] = [await list('NFSHomeDirectory'), await list('UniqueID')];
  return homes.flatMap((h) => {
    const own = homeOf.filter((a) => a.value === h.path).map((a) => a.name);
    const user = own[0] ?? basename(h.path); const fix = `Give it back to its user, as an administrator: sudo chown ${user} ${h.path}`;
    if (h.uid === UNKNOWN_UID) return [`The home folder ${h.path} is owned by _unknown (uid ${UNKNOWN_UID}), which macOS treats as owned by whoever asks, so the agent's users could read it whatever its mode says. ${fix}`];
    if (own.length === 0 || idOf.some((a) => own.includes(a.name) && a.value === String(h.uid))) return [];
    const found = idOf.find((a) => a.value === String(h.uid))?.name;
    return [`The home folder ${h.path} is owned by ${found === undefined ? `uid ${h.uid}` : `${found} (uid ${h.uid})`}, not by ${user}, so its owner could read it whatever its mode says. ${fix}`];
  });
}

// The firewall rule, by launchd's record of its job's last run: the check runs as _dulystaff, and only root can read pf. pfctl -E -f ends
// with 0 only once the rule is loaded and pf is on, and the installer runs the job again after each load of its own and after a failed run.
// shortcut: pf turned off, or the rule removed from the anchor, since the job last ran does not show; read pf itself if the check ever runs
// with root's help.
async function firewallLine(deps: CheckDeps): Promise<CheckLine> {
  const r = await deps.run(['/bin/launchctl', 'print', `system/${PF_LABEL}`]);
  const exit = lastExit(r.out);
  if (r.code !== 0) return { ok: false, line: "The firewall's job is not loaded, so nothing loads the firewall rule at the next start. Run the installer again." };
  if (exit !== '0') {
    return { ok: false, line: `The firewall rule did not load when its job last ran (launchd says: last exit code ${exit ?? 'nothing'}), so other machines may reach a port a code check opens. Its errors are in ${LOG_DIR}/firewall.err. Run the installer again.` };
  }
  return { ok: true, line: "The firewall's job loaded the firewall rule and turned pf on when it last ran." };
}

// The managed settings every Claude Code session on the machine reads, by their SHA-256, to compare with the copy you expect. Root's and
// mode 0644, as the installer writes them: another owner or mode could let a user change them, or keep Claude Code from reading them.
function managedLine(deps: CheckDeps): CheckLine {
  const file = MANAGED_SETTINGS_FILE;
  const f = deps.readFile(file);
  if (f === null) return { ok: false, line: `The managed settings are not there: ${file}. Run the installer again.` };
  if (f.uid !== 0 || (f.mode & 0o777) !== 0o644) {
    return { ok: false, line: `The managed settings, ${file}, are not root's with mode 0644. Put them back, as an administrator: sudo chown root:wheel "${file}" && sudo chmod 0644 "${file}"` };
  }
  return { ok: true, line: `The managed settings are in place: ${file}, SHA-256 ${createHash('sha256').update(f.data).digest('hex')}.` };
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
    if (to.toLowerCase() === team.toLowerCase()) return { ok: true, line: `Cloudflare Access guards ${url}: a visit with no login is sent to ${team}.` };
    return { ok: false, line: to === '' ? `${unguarded} it sent a visit somewhere other than ${team}.` : `${unguarded} it sent a visit to ${to}, not to ${team}.` };
  }
  if (res.status >= 200 && res.status < 300) return { ok: false, line: `${unguarded} it answered without a login.` };
  return { ok: false, line: `A visit with no login to ${url} got ${res.status}, where Cloudflare Access should send it to ${team}. Check the Access application and the tunnel.` };
}

export async function admin(args: string[], deps: Omit<CheckDeps, 'config'> = realCheckDeps(), uid = process.getuid?.()): Promise<string> {
  if (uid === 0) {
    throw new Error(`dulystaff-admin must not run as root: what it makes, the control plane's user could not open. Run it as that user: sudo -u _dulystaff ${process.execPath} ${import.meta.filename} ${args.join(' ')}`);
  }
  const [command, ...rest] = args;
  if (command === 'init') return init(rest);
  if (command === 'setup-link') return setupLink(rest);
  if (command === 'check') return checkCommand(rest, deps);
  if (command === 'owner') return ownerCommand(rest);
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

// A look at the database, read-only: null when it is not there or has no tables yet (the control plane has not made its schema). Makes nothing.
function readState<T>(stateDir: string, fn: (db: Db) => T): T | null {
  const db = openDbReadOnly(dbFile(stateDir));
  if (db === null) return null;
  try { return fn(db); } catch (e) { if (/no such table/.test((e as Error).message)) return null; throw e; } finally { db.close(); }
}

// What init saved, as one line the installer reads: OWNER and then JSON, or OWNER null where no owner is set. The line has a prefix because
// Node may print a warning of its own before it. It takes the state folder, not the config: a config that does not load yet (a first run
// that stopped after writing it) must not stop the installer from asking.
function ownerCommand(args: string[]): string {
  const { values } = parseArgs({ args, strict: true, options: { 'state-dir': { type: 'string' } } });
  if (!values['state-dir']) throw new Error(`missing --state-dir\n${USAGE}`);
  const owner = readState(values['state-dir'], (db) => {
    const o = getState<{ githubId: number; accessEmail: string; name: string }>(db, 'owner');
    return o === null ? null : { ...o, signingKey: getState<string>(db, 'signing_key'), trustedCharter: getState<string>(db, 'trusted_charter') };
  });
  return `OWNER ${JSON.stringify(owner)}`;
}

// Passkey recovery: a new one-time setup link, printed here and nowhere else. It replaces any link before it.
function setupLink(args: string[]): string {
  const { values } = parseArgs({ args, strict: true, options: { config: { type: 'string' } } });
  if (!values.config) throw new Error(`missing --config\n${USAGE}`);
  const stateDir = loadConfig(values.config).stateDir;
  if (!existsSync(dbFile(stateDir))) throw new Error(`not set up yet: there is no database in ${stateDir}. Run the installer first.`); // a link in a database nobody made is one for nobody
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
