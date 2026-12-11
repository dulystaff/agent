#!/usr/bin/env node
// The installer for the agent's machine, without the runner. Run as root, from a checkout:
//   sudo node packages/control-plane/src/install.ts --origin https://agent.example.com --team-domain ... (docs/setup.md lists every flag)
//   sudo node packages/control-plane/src/install.ts tunnel-token        the tunnel token is typed at a prompt that shows nothing
// It makes the user _dulystaff, a root-owned copy of this commit, the config, two deploy keys, GitHub's host keys and the owner, and starts
// the control plane's launchd job. Run again with more flags, it changes the config and restarts the job, and nothing else that is there.
// installSteps is pure: what to do, from what the machine has. inspect reads that, and stops before any change when the machine cannot
// take the install. install does the steps, in order. The full installer, with the runner, updates and rollback, waits on spike S7.
import { chmodSync, lstatSync, readFileSync, readlinkSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { stringify } from 'yaml';
import { paths } from '@dulystaff/contract';
import { COMMIT_ID, OWNER_EMAIL, OWNER_ID, PUBLIC_KEY, runCommand } from './admin.ts';
import { INSTALL_FAIL_CHARS, INSTALL_FETCH_TIMEOUT_MS, INSTALL_READ_MAX, LAUNCHD_LABELS, MIN_CLOUDFLARED, SYSTEM_ID_END, SYSTEM_ID_FIRST, TUNNEL_TOKEN_PATTERN } from './constants.ts';
import { dbFile } from './db.ts';
import { redact } from './log.ts';

export const APP_DIR = '/usr/local/lib/dulystaff'; // one folder per commit, and `current`, a link to the one in use
export const STATE_DIR = '/var/db/dulystaff'; // no space, so the tunnel's unix: service needs no quoting
export const SOCKET = `${STATE_DIR}/run/site.sock`;
const USER = '_dulystaff';
const CURRENT = `${APP_DIR}/current`;
const CONFIG = `${STATE_DIR}/config.yaml`;
const KNOWN_HOSTS = `${STATE_DIR}/known_hosts`;
const SIGNING_COPY = `${STATE_DIR}/charter-signing-key.pub`; // the public key, where _dulystaff can read it: the one given may be in a folder it cannot enter
const TOKEN_FILE = `${STATE_DIR}/tunnel-token`;
const KEYS = { ledger: `${STATE_DIR}/ledger-deploy-key`, charter: `${STATE_DIR}/charter-deploy-key` };
const DB = dbFile(STATE_DIR);
const ADMIN = `${CURRENT}/packages/control-plane/src/admin.ts`;
const plistFile = (label: string) => `/Library/LaunchDaemons/${label}.plist`;
const CP = LAUNCHD_LABELS.controlPlane; const CF = LAUNCHD_LABELS.cloudflared;
const SSH_HOST = `${'git'}@github.com`; // built from parts, as the tests do, so no address sits in the source
// The system tools by their full names: this runs as root, and a PATH an attacker can write to must not pick them.
const T = { dscl: '/usr/bin/dscl', sudo: '/usr/bin/sudo', install: '/usr/bin/install', chown: '/usr/sbin/chown', chmod: '/bin/chmod', mv: '/bin/mv', rm: '/bin/rm',
  mkdir: '/bin/mkdir', ln: '/bin/ln', cp: '/bin/cp', tar: '/usr/bin/tar', git: '/usr/bin/git', keygen: '/usr/bin/ssh-keygen', launchctl: '/bin/launchctl', which: '/usr/bin/which' };

export interface InstallOptions {
  origin: string; teamDomain: string; aud: string; agentName: string; ownerName: string; ledgerRepo: string; charterRepo: string; charterBranch: string;
  ownerGithubId: string; ownerAccessEmail: string; signingKeyFile: string; trustedCharter: string; reportedAud?: string; reportedClientId?: string;
}
// A command to run; a file to write (written, then given to its owner); or words to show. In `say`, {pub:<path>.pub} is replaced by that
// public key when the words are shown, because the key does not exist until an earlier step has made it.
export type Step = { run: string[] } | { file: string; mode: number; owner: string; text: string } | { say: string };
// What the machine has: what installSteps needs to leave out the steps whose result is there. `files` maps each path the installer cares
// about to its text (a link: where it points; a folder or a file too big to read: ''), and holds no path that is not there.
export interface Have {
  checkout: string; commit: string; node: string; cloudflared: string; user: boolean;
  freeId: number; // the user and group ID to make _dulystaff with, when there is no user yet
  loaded: string[]; // the labels of the launchd jobs that are loaded
  hostKeys: string[]; // GitHub's published SSH host keys, read only when known_hosts is not there
  files: Record<string, string>;
}
export interface InstallDeps {
  run(args: string[]): Promise<{ code: number; out: string }>; // never throws: a command that fails to start gives a non-zero code
  fs: { read(path: string): string | null; write(path: string, text: string, mode: number): void };
  fetch: typeof fetch;
  out(line: string): void;
  node: { path: string; version: string };
  checkout: string;
}

// The command as _dulystaff, from the root folder: a folder _dulystaff cannot enter makes node fail at start, and the installer's own may be one.
export const asUser = (...cmd: string[]): string[] => [T.sudo, '-u', USER, '/bin/sh', '-c', 'cd / && exec "$@"', 'sh', ...cmd];

const VERSION = /^\d+(?:\.\d+)*$/;
// Whole numbers, part by part: 2025.10.0 is newer than 2025.4.0. A missing part is 0.
export function atLeast(have: string, want: string): boolean {
  const [a, b] = [have, want].map((v) => v.split('.').map(Number)) as [number[], number[]];
  for (let i = 0; i < Math.max(a.length, b.length); i++) { const d = (a[i] ?? 0) - (b[i] ?? 0); if (d !== 0) return d > 0; }
  return true;
}
export function pickFreeId(used: number[]): number {
  for (let n = SYSTEM_ID_FIRST; n < SYSTEM_ID_END; n++) if (!used.includes(n)) return n;
  throw new Error(`no user ID from ${SYSTEM_ID_FIRST} to ${SYSTEM_ID_END - 1} is free on this machine`);
}
const publicKeyOf = (text: string): string | undefined => PUBLIC_KEY.exec(text.trim())?.[1];

// ---- the options

const REQUIRED = ['origin', 'team-domain', 'aud', 'agent-name', 'owner-name', 'ledger-repo', 'charter-repo', 'owner-github-id', 'owner-access-email', 'signing-key', 'trusted-charter'] as const;
const USAGE = `usage: sudo node install.ts ${REQUIRED.map((f) => `--${f} <value>`).join(' ')} [--charter-branch main] [--reported-aud <tag> --reported-client-id <id>]\n       sudo node install.ts tunnel-token`;
const REPO = /^[A-Za-z0-9][A-Za-z0-9-]{0,38}\/(?!\.+$)[A-Za-z0-9._-]{1,100}$/; // owner/name
const HOST = /^(?=.{1,253}$)[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+$/;
const TAG = /^[A-Za-z0-9._-]{1,200}$/; // an Access audience tag, a service token's Client ID
const BRANCH = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,99}$/;

export function parseOptions(argv: string[]): InstallOptions {
  const names = [...REQUIRED, 'charter-branch', 'reported-aud', 'reported-client-id'];
  let values: Record<string, string | undefined>;
  try { values = parseArgs({ args: argv, strict: true, options: Object.fromEntries(names.map((n) => [n, { type: 'string' as const }])) }).values; } catch (e) { throw new Error(`${(e as Error).message}\n${USAGE}`); }
  const missing = REQUIRED.filter((f) => !values[f]);
  if (missing.length > 0) throw new Error(`missing ${missing.map((f) => `--${f}`).join(', ')}\n${USAGE}`);
  const v = (f: string) => values[f] ?? '';
  const problems: string[] = [];
  const need = (flag: string, ok: boolean, what: string) => { if (!ok) problems.push(`--${flag} must be ${what}`); };
  const origin = v('origin');
  need('origin', URL.canParse(origin) && new URL(origin).protocol === 'https:' && new URL(origin).origin === origin, 'an https origin with no path, such as https://agent.example.com');
  need('team-domain', HOST.test(v('team-domain')), 'a host name with no https://, such as yourteam.cloudflareaccess.com');
  need('aud', TAG.test(v('aud')), 'the Access application\'s audience tag');
  need('agent-name', v('agent-name').trim() !== '', 'not empty'); need('owner-name', v('owner-name').trim() !== '', 'not empty');
  need('ledger-repo', REPO.test(v('ledger-repo')), 'a GitHub repo as owner/name'); need('charter-repo', REPO.test(v('charter-repo')), 'a GitHub repo as owner/name');
  need('owner-github-id', OWNER_ID.test(v('owner-github-id')), 'the numeric GitHub account ID');
  need('owner-access-email', OWNER_EMAIL.test(v('owner-access-email')), 'an email address');
  need('trusted-charter', COMMIT_ID.test(v('trusted-charter')), 'a full 40 character commit ID');
  const branch = values['charter-branch'] ?? 'main';
  need('charter-branch', BRANCH.test(branch), 'a branch name');
  const [rAud, rClient] = [values['reported-aud'], values['reported-client-id']];
  if ((rAud === undefined) !== (rClient === undefined)) problems.push('--reported-aud and --reported-client-id go together: give both, or neither');
  else if (rAud !== undefined && rClient !== undefined) {
    need('reported-aud', TAG.test(rAud), 'the second Access application\'s audience tag'); need('reported-client-id', TAG.test(rClient), 'the service token\'s Client ID');
    if (rAud === v('aud')) problems.push('--reported-aud must not be --aud: POST /api/reported has its own Access application');
  }
  if (problems.length > 0) throw new Error(problems.join('\n'));
  return { origin, teamDomain: v('team-domain'), aud: v('aud'), agentName: v('agent-name').trim(), ownerName: v('owner-name').trim(), ledgerRepo: v('ledger-repo'),
    charterRepo: v('charter-repo'), charterBranch: branch, ownerGithubId: v('owner-github-id'), ownerAccessEmail: v('owner-access-email'), signingKeyFile: resolve(v('signing-key')),
    trustedCharter: v('trusted-charter'), ...(rAud !== undefined && rClient !== undefined ? { reportedAud: rAud, reportedClientId: rClient } : {}) };
}

// ---- what to write

// No secret: the paths of the deploy keys, and the names and tags Cloudflare shows. The GitHub App is made later, from the site.
const configText = (o: InstallOptions): string => stringify({
  stateDir: STATE_DIR, siteSocket: SOCKET, siteDist: `${CURRENT}/packages/site/dist`, origin: o.origin, agentName: o.agentName, ownerName: o.ownerName,
  access: { teamDomain: o.teamDomain, aud: o.aud },
  ...(o.reportedAud !== undefined && o.reportedClientId !== undefined ? { reported: { aud: o.reportedAud, clientId: o.reportedClientId } } : {}),
  github: { identity: 'app' },
  ledgerRepo: { fullName: o.ledgerRepo, url: `${SSH_HOST}:${o.ledgerRepo}.git`, deployKeyFile: KEYS.ledger },
  charterRepo: { url: `${SSH_HOST}:${o.charterRepo}.git`, deployKeyFile: KEYS.charter, branch: o.charterBranch },
  knownHostsFile: KNOWN_HOSTS,
});

type PlistValue = string | boolean | PlistValue[] | { [key: string]: PlistValue };
const esc = (s: string) => s.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
const xml = (v: PlistValue): string => (typeof v === 'string' ? `<string>${esc(v)}</string>` : typeof v === 'boolean' ? `<${v}/>`
  : Array.isArray(v) ? `<array>${v.map(xml).join('')}</array>` : `<dict>${Object.entries(v).map(([k, x]) => `<key>${esc(k)}</key>${xml(x)}`).join('')}</dict>`);
// A job that runs as _dulystaff and stays alive. launchd starts it again whenever it stops.
const job = (label: string, args: string[], node: string, errFile: string): string => `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
${xml({ Label: label, ProgramArguments: args, UserName: USER, GroupName: USER, WorkingDirectory: STATE_DIR, KeepAlive: true, RunAtLoad: true,
  EnvironmentVariables: { HOME: STATE_DIR, PATH: `${dirname(node)}:/usr/bin:/bin:/usr/sbin:/sbin` }, StandardErrorPath: `${STATE_DIR}/${errFile}` })}
</plist>
`;

export function installSteps(o: InstallOptions, have: Have): Step[] {
  const key = publicKeyOf(have.files[o.signingKeyFile] ?? '');
  if (!key) throw new Error('--signing-key must be a file holding an SSH public key');
  const app = `${APP_DIR}/${have.commit}`; const tmp = `${APP_DIR}/.${have.commit}.new`;
  const steps: Step[] = [];
  const run = (...args: string[]) => { steps.push({ run: args }); };
  const file = (path: string, mode: number, owner: string, text: string) => { if (have.files[path] !== text) steps.push({ file: path, mode, owner, text }); };

  if (!have.user) {
    const id = String(have.freeId); const group = `/Groups/${USER}`; const user = `/Users/${USER}`;
    const make = (...a: string[]) => { run(T.dscl, '.', '-create', ...a); };
    make(group); make(group, 'PrimaryGroupID', id);
    make(user); make(user, 'UniqueID', id); make(user, 'PrimaryGroupID', id); make(user, 'UserShell', '/usr/bin/false'); make(user, 'NFSHomeDirectory', STATE_DIR);
    make(user, 'RealName', 'Dulystaff control plane'); make(user, 'IsHidden', '1'); make(user, 'Password', '*'); // * is no password: nothing logs in as it
    steps.push({ run: asUser(have.node, '--version') }); // a Node that _dulystaff cannot run (one in a home folder) is found now, not when the job fails
  }
  if (have.files[APP_DIR] === undefined) run(T.install, '-d', '-m', '0755', '-o', 'root', '-g', 'wheel', APP_DIR);
  if (have.files[app] === undefined) {
    run(T.rm, '-rf', tmp, `${tmp}.tar`); // what a run that stopped left
    run(T.mkdir, tmp);
    run(T.git, '-C', have.checkout, 'archive', '--format=tar', '-o', `${tmp}.tar`, have.commit);
    run(T.tar, '-xf', `${tmp}.tar`, '-C', tmp);
    run(T.rm, `${tmp}.tar`);
    run(T.cp, '-R', `${have.checkout}/node_modules`, `${tmp}/node_modules`);
    run(T.cp, '-R', `${have.checkout}/packages/site/dist`, `${tmp}/packages/site/dist`);
    run(T.chown, '-R', 'root:wheel', tmp);
    run(T.chmod, '-R', 'a+rX,a-w', tmp);
    run(T.mv, tmp, app); // the folder is there only when it is whole
  }
  if (have.files[CURRENT] !== app) run(T.ln, '-sfn', app, CURRENT);
  if (have.files[STATE_DIR] === undefined) run(T.install, '-d', '-m', '0700', '-o', USER, '-g', USER, STATE_DIR);

  const cfg = configText(o);
  const configChanged = have.files[CONFIG] !== cfg;
  file(CONFIG, 0o600, USER, cfg);
  file(SIGNING_COPY, 0o600, USER, `${key}\n`);
  for (const [repo, path, write] of [[o.ledgerRepo, KEYS.ledger, true], [o.charterRepo, KEYS.charter, false]] as const) {
    if (have.files[`${path}.pub`] !== undefined) continue;
    run(...asUser(T.keygen, '-q', '-t', 'ed25519', '-N', '', '-C', `dulystaff ${write ? 'ledger' : 'charter'} deploy key`, '-f', path));
    steps.push({ say: `Add this public key as a deploy key of ${repo}, with "Allow write access" ${write ? 'ticked' : 'left unticked'}:\n  https://github.com/${repo}/settings/keys/new\n  {pub:${path}.pub}` });
  }
  if (have.files[KNOWN_HOSTS] === undefined) {
    if (have.hostKeys.length === 0) throw new Error('GitHub\'s host keys are missing: they are read before known_hosts is written');
    file(KNOWN_HOSTS, 0o600, USER, `${have.hostKeys.map((k) => `github.com ${k}`).join('\n')}\n`);
  }
  if (have.files[DB] === undefined) {
    run(...asUser(have.node, ADMIN, 'init', `--config=${CONFIG}`, `--owner-github-id=${o.ownerGithubId}`, `--owner-access-email=${o.ownerAccessEmail}`, `--owner-name=${o.ownerName}`,
      `--signing-key=${SIGNING_COPY}`, `--trusted-charter=${o.trustedCharter}`));
  }

  const cpPlist = job(CP, [have.node, `${CURRENT}/packages/control-plane/src/main.ts`, CONFIG], have.node, 'control-plane.err');
  // cloudflared has no token yet: the tunnel-token command starts its job, so it does not fail again and again until then.
  const cfPlist = job(CF, [have.cloudflared, 'tunnel', '--metrics', 'localhost:20241', 'run', '--token-file', TOKEN_FILE], have.node, 'cloudflared.log');
  const loaded = have.loaded.includes(CP);
  const plistChanged = have.files[plistFile(CP)] !== cpPlist;
  if (loaded && plistChanged) run(T.launchctl, 'bootout', `system/${CP}`);
  file(plistFile(CP), 0o644, 'root', cpPlist);
  file(plistFile(CF), 0o644, 'root', cfPlist);
  if (!loaded || plistChanged) run(T.launchctl, 'bootstrap', 'system', plistFile(CP));
  else if (configChanged || have.files[CURRENT] !== app) run(T.launchctl, 'kickstart', '-k', `system/${CP}`); // it read its config at start
  if (!loaded) {
    const admin = `sudo -u ${USER} ${have.node} ${ADMIN}`;
    steps.push({ say: [`${o.agentName}'s control plane is installed and started. What is left, in order:`,
      `  1. In Cloudflare's dashboard, give the tunnel the public name ${new URL(o.origin).host} and the service unix:${SOCKET}.`,
      `  2. Add the two public deploy keys. They stay in ${KEYS.ledger}.pub and ${KEYS.charter}.pub.`,
      `  3. Start the tunnel: sudo ${have.node} ${have.checkout}/packages/control-plane/src/install.ts tunnel-token (the token is typed at a prompt that shows nothing).`,
      `  4. Make your first passkey: ${admin} setup-link --config ${CONFIG}`,
      `  5. Give ${o.agentName} its GitHub identity: open ${o.origin}${paths.githubApp}`,
      `  6. See what is not ready: ${admin} check --config ${CONFIG}`].join('\n') });
  }
  return steps;
}

// ---- reading the machine, and doing the steps

const ids = (out: string): number[] => out.split('\n').flatMap((l) => { const m = /\s(\d+)\s*$/.exec(l); return m ? [Number(m[1])] : []; });
const HOST_KEY = /^(?:ssh-ed25519|ssh-rsa|ecdsa-sha2-nistp(?:256|384|521)) [A-Za-z0-9+/]+={0,2}$/;

async function githubHostKeys(d: InstallDeps): Promise<string[]> {
  let keys: unknown;
  try {
    const res = await d.fetch('https://api.github.com/meta', { redirect: 'error', signal: AbortSignal.timeout(INSTALL_FETCH_TIMEOUT_MS) });
    if (!res.ok) throw new Error(`status ${res.status}`);
    keys = ((await res.json()) as { ssh_keys?: unknown }).ssh_keys;
  } catch (e) { throw new Error(`cannot read GitHub's host keys (https://api.github.com/meta): ${(e as Error).message}`); }
  if (!Array.isArray(keys) || keys.length === 0) throw new Error('GitHub gave no host keys at https://api.github.com/meta');
  if (!keys.every((k) => typeof k === 'string' && HOST_KEY.test(k))) throw new Error('GitHub gave a host key that is not an SSH public key');
  return keys as string[];
}

// Reads what installSteps needs, and checks that this machine can take the install. It changes nothing.
export async function inspect(o: InstallOptions, d: InstallDeps): Promise<Have> {
  const wanted = d.fs.read(`${d.checkout}/.node-version`)?.trim().replace(/^v/, '');
  if (!wanted || !VERSION.test(wanted)) throw new Error(`cannot read the Node version in ${d.checkout}/.node-version`);
  if (!atLeast(d.node.version, wanted)) throw new Error(`Node ${d.node.version} is older than ${wanted}, the version in .node-version. Install Node ${wanted} or newer and run this with it.`);
  const found = await d.run([T.which, 'cloudflared']);
  const cloudflared = found.code === 0 ? found.out.trim() : '';
  if (!cloudflared.startsWith('/')) throw new Error(`cloudflared is not installed, or not on the PATH of this command. Install cloudflared ${MIN_CLOUDFLARED} or newer.`);
  const seen = /version (\d+(?:\.\d+)+)/.exec((await d.run([cloudflared, '--version'])).out)?.[1];
  if (!seen || !atLeast(seen, MIN_CLOUDFLARED)) throw new Error(`cloudflared ${seen ?? '(version unknown)'} is older than ${MIN_CLOUDFLARED}, the first with --token-file. Install a newer one.`);
  if (d.fs.read(`${d.checkout}/packages/site/dist/index.html`) === null) throw new Error('The site is not built. Build it first: npm run -w @dulystaff/site build');
  if (d.fs.read(`${d.checkout}/node_modules`) === null) throw new Error('The dependencies are not installed. Install them first: npm ci --ignore-scripts');
  const keyText = d.fs.read(o.signingKeyFile);
  if (keyText === null) throw new Error(`--signing-key: cannot read ${o.signingKeyFile}`);
  if (!publicKeyOf(keyText)) throw new Error('--signing-key must be a file holding an SSH public key');
  const head = await d.run([T.git, '-C', d.checkout, 'rev-parse', 'HEAD']);
  const commit = head.out.trim();
  if (head.code !== 0 || !COMMIT_ID.test(commit)) throw new Error(`cannot read the commit of ${d.checkout}: is it a git checkout?`);

  const user = (await d.run([T.dscl, '.', '-read', `/Users/${USER}`])).code === 0;
  let freeId = 0;
  if (!user) {
    const [users, groups] = [await d.run([T.dscl, '.', '-list', '/Users', 'UniqueID']), await d.run([T.dscl, '.', '-list', '/Groups', 'PrimaryGroupID'])];
    if (users.code !== 0 || groups.code !== 0) throw new Error('cannot list the user and group IDs in use (dscl)');
    freeId = pickFreeId([...ids(users.out), ...ids(groups.out)]);
  }
  const loaded: string[] = [];
  for (const label of [CP, CF]) if ((await d.run([T.launchctl, 'print', `system/${label}`])).code === 0) loaded.push(label);
  // A private key is never read: its public half stands for the pair.
  const watched = [APP_DIR, `${APP_DIR}/${commit}`, CURRENT, STATE_DIR, CONFIG, KNOWN_HOSTS, SIGNING_COPY, `${KEYS.ledger}.pub`, `${KEYS.charter}.pub`, DB,
    plistFile(CP), plistFile(CF), o.signingKeyFile];
  const files: Record<string, string> = {};
  for (const p of watched) { const text = d.fs.read(p); if (text !== null) files[p] = text; }
  const hostKeys = files[KNOWN_HOSTS] === undefined ? await githubHostKeys(d) : [];
  return { checkout: d.checkout, commit, node: d.node.path, cloudflared, user, freeId, loaded, hostKeys, files };
}

async function perform(s: Step, d: Pick<InstallDeps, 'run' | 'fs' | 'out'>): Promise<void> {
  if ('say' in s) {
    d.out(s.say.replace(/\{pub:(\/[^}]+\.pub)\}/g, (_, p: string) => { const k = d.fs.read(p); if (k === null) throw new Error(`the public key ${p} is not there`); return k.trim(); }));
    return;
  }
  if ('file' in s) {
    d.fs.write(s.file, s.text, s.mode);
    return perform({ run: [T.chown, s.owner === 'root' ? 'root:wheel' : `${s.owner}:${s.owner}`, s.file] }, d);
  }
  const r = await d.run(s.run);
  if (r.code !== 0) throw new Error(`${s.run.join(' ')} failed (exit ${r.code}): ${r.out.trim().slice(-INSTALL_FAIL_CHARS)}`);
}

export async function install(o: InstallOptions, d: InstallDeps): Promise<void> {
  d.out(`The site's socket is ${SOCKET}. In Cloudflare, give the tunnel's public name this service: unix:${SOCKET}`);
  const steps = installSteps(o, await inspect(o, d));
  for (const s of steps) await perform(s, d);
  if (steps.length === 0) d.out('Nothing to change: this machine already matches these options.');
}

// The tunnel token is read without echo, written straight to a file only _dulystaff can read, and never shown or put on a command line.
export async function tunnelToken(read: () => Promise<string>, d: Pick<InstallDeps, 'run' | 'fs' | 'out'>): Promise<void> {
  if (d.fs.read(plistFile(CF)) === null) throw new Error('Run the installer first: cloudflared\'s job is not set up yet.');
  const token = (await read()).trim();
  if (!TUNNEL_TOKEN_PATTERN.test(token)) throw new Error('That does not look like a tunnel token: nothing was saved. Copy it again from the tunnel\'s page in Cloudflare.');
  await perform({ file: TOKEN_FILE, mode: 0o600, owner: USER, text: `${token}\n` }, d);
  const running = (await d.run([T.launchctl, 'print', `system/${CF}`])).code === 0;
  await perform({ run: running ? [T.launchctl, 'kickstart', '-k', `system/${CF}`] : [T.launchctl, 'bootstrap', 'system', plistFile(CF)] }, d);
  d.out('The tunnel token is saved and cloudflared is started. Give it a few minutes to connect, then run the check.');
}

// A line typed without echo. On a terminal, raw mode shows nothing and a backspace removes a character; from a pipe, the first line.
export function readHidden(stdin: NodeJS.ReadableStream & { isTTY?: boolean; setRawMode?(on: boolean): unknown } = process.stdin,
  stdout: NodeJS.WritableStream = process.stdout, prompt = 'Paste the tunnel token (nothing is shown as you type), then press Return: '): Promise<string> {
  return new Promise((done, fail) => {
    stdout.write(prompt);
    const tty = stdin.isTTY === true;
    if (tty) stdin.setRawMode?.(true);
    let text = '';
    const finish = (then: () => void) => { stdin.off('data', onData); stdin.off('end', onEnd); if (tty) stdin.setRawMode?.(false); stdin.pause(); stdout.write('\n'); then(); };
    const onEnd = () => finish(() => { done(text); });
    const onData = (chunk: Buffer | string) => {
      for (const ch of String(chunk).replace(/\x1b\[[0-9;]*[~A-Za-z]/g, '')) { // a terminal may wrap a paste in escape sequences
        if (ch === '\r' || ch === '\n') return finish(() => { done(text); });
        if (ch === '\x03') return finish(() => { fail(new Error('cancelled')); });
        text = ch === '\x7f' || ch === '\b' ? text.slice(0, -1) : text + ch;
      }
    };
    stdin.on('data', onData); stdin.on('end', onEnd); stdin.resume();
  });
}

// ---- the real machine

const realDeps = (): InstallDeps => ({
  run: runCommand,
  fs: {
    read(path) {
      let st;
      try { st = lstatSync(path); } catch (e) { if (['ENOENT', 'ENOTDIR'].includes((e as NodeJS.ErrnoException).code ?? '')) return null; throw e; }
      if (st.isSymbolicLink()) return readlinkSync(path);
      return st.isFile() && st.size <= INSTALL_READ_MAX ? readFileSync(path, 'utf8') : ''; // shortcut: a big file reads as empty, since only the database is one and only its being there matters
    },
    write(path, text, mode) { // to a new file beside it, then renamed over it, so a reader never sees half of it
      const next = `${path}.new`;
      rmSync(next, { force: true });
      writeFileSync(next, text, { mode, flag: 'wx' });
      chmodSync(next, mode);
      renameSync(next, path);
    },
  },
  fetch, out: (line) => { console.log(line); },
  node: { path: process.execPath, version: process.versions.node },
  checkout: resolve(import.meta.dirname, '../../..'),
});

if (import.meta.main) {
  const argv = process.argv.slice(2);
  (async () => {
    if (process.getuid?.() !== 0) throw new Error('Run this as root, with sudo: it makes a user, folders and launchd jobs.');
    if (argv[0] === 'tunnel-token') await tunnelToken(() => readHidden(), realDeps());
    else await install(parseOptions(argv), realDeps());
  })().catch((e: unknown) => {
    console.error(redact(e instanceof Error ? e.message : String(e), []));
    process.exitCode = 1;
  });
}
