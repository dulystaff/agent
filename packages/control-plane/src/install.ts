#!/usr/bin/env node
// The installer for the agent's machine. Run as root, from a clean checkout:
//   sudo node packages/control-plane/src/install.ts --origin https://agent.example.com --team-domain ... (docs/setup.md lists every flag)
//   sudo node packages/control-plane/src/install.ts tunnel-token        the tunnel token is typed at a prompt that shows nothing
// It makes the user _dulystaff, a root-owned copy of this commit, the config, two deploy keys, GitHub's host keys and the owner, and starts
// the control plane's launchd job, then the runner's part. Run again, it keeps what it is not told to change, changes the config and restarts
// the job, and leaves what is there; from a newer commit, it restarts both jobs on it. It closes the home folder of the administrator who
// ran it, so the agent's users cannot read it.
// installSteps is pure: what to do, from what the machine has. inspect reads that, and stops before any change when the machine cannot
// take the install. install does the steps, in order. The runner's part (install-runner.ts) runs after the control plane's, in the same run.
// Rollback, and installing Claude Code itself, wait on spike S7.
//
// Root writes into folders that _dulystaff owns, and _dulystaff could put a link where root is about to write: so a file is written to a new
// name made with O_EXCL and O_NOFOLLOW, given its mode and owner through that descriptor, and renamed over the target, which replaces a link
// and does not follow it. Nothing here runs chown or chmod on a path in such a folder.
import { randomBytes } from 'node:crypto';
import { closeSync, constants, fchmodSync, fchownSync, fstatSync, fsyncSync, lstatSync, openSync, readdirSync, readFileSync, readlinkSync, realpathSync, renameSync, rmSync, statSync,
  writeSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { parse, stringify } from 'yaml';
import { REPORTED_CLIENT_ID_PATTERN, paths } from '@dulystaff/contract';
import { CLAUDE_CONFIG_DIR, HOME_CLAUDE, LOCKED_FILES, RUNNER_LABEL, RUNNER_SOCKET, RUNNER_USER, lockProblems, signIn, type Seen } from '@dulystaff/contract/runner';
import { COMMIT_ID, OWNER_EMAIL, OWNER_ID, PUBLIC_KEY, runCommand } from './admin.ts';
import { BOOTSTRAP_TRIES, BOOTSTRAP_WAIT_MS, CLAUDE_CODE_MIN, INSTALL_FAIL_CHARS, INSTALL_FETCH_TIMEOUT_MS, INSTALL_READ_MAX, KILL_PASSES, KILL_WAIT_MS, LAUNCHD_LABELS, LOG_DIR,
  METRICS_ADDRESS, MIN_CLOUDFLARED, SYSTEM_ID_END, SYSTEM_ID_FIRST, TUNNEL_TOKEN_PATTERN, UNKNOWN_UID, plistFile } from './constants.ts';
import { dbFile } from './db.ts';
import { writableAbove } from './folders.ts';
import { PF_LABEL, RUNNER_FILES, RUNNER_STATS, firewallLoaded, lastExit, runnerSteps } from './install-runner.ts';
import { APP_DIR, STATE_DIR, T, USER, accountIds, asUser, job, makeUser, stepper } from './install-steps.ts';
import { redact } from './log.ts';

export { APP_DIR, STATE_DIR, asUser } from './install-steps.ts'; // what the tests and the other packages take from here
export const SOCKET = `${STATE_DIR}/run/site.sock`;
const CURRENT = `${APP_DIR}/current`;
const CONFIG = `${STATE_DIR}/config.yaml`;
const KNOWN_HOSTS = `${STATE_DIR}/known_hosts`;
const SIGNING_COPY = `${STATE_DIR}/charter-signing-key.pub`; // the public key, where _dulystaff can read it: the one given may be in a folder it cannot enter
const TOKEN_FILE = `${STATE_DIR}/tunnel-token`;
const KEYS = { ledger: `${STATE_DIR}/ledger-deploy-key`, charter: `${STATE_DIR}/charter-deploy-key` };
const LOGS = { cp: `${LOG_DIR}/control-plane.err`, cf: `${LOG_DIR}/cloudflared.log` };
const DB = dbFile(STATE_DIR);
const ADMIN = `${CURRENT}/packages/control-plane/src/admin.ts`;
const CP = LAUNCHD_LABELS.controlPlane; const CF = LAUNCHD_LABELS.cloudflared;
const SSH_HOST = `${'git'}@github.com`; // built from parts, as the tests do, so no address sits in the source

export interface InstallOptions {
  origin: string; teamDomain: string; aud: string; agentName: string; ownerName: string; ledgerRepo: string; charterRepo: string; charterBranch: string;
  ownerGithubId: string; ownerAccessEmail: string; signingKeyFile: string; trustedCharter: string; reportedAud?: string; reportedClientId?: string;
  noReported?: boolean; // a flag, not a value: it takes the reported section out of the config, and is not kept
}
// A command to run; a file to write (with that mode, for that owner, through a descriptor); words to show; a look at a folder just copied,
// which stops the install if a link in it leaves it; a look at the locked settings files, which stops it unless the runner would take
// them; or the end of every process of a user's (endProcesses: its name; uid: its ID). In `say`, {pub:<path>.pub} is replaced by that public
// key when the words are shown, because the key does not exist until an earlier step has made it.
export type Step = { run: string[] } | { file: string; mode: number; owner: string; text: string } | { say: string } | { noEscapingLinks: string } | { checkLocks: true }
  | { endProcesses: string; uid: number };

export interface Stat { kind: 'file' | 'dir' | 'link' | 'other'; mode: number; uid: number; gid: number; size: number }
// The user record, as dscl has it. A key that is not there is null: a run that stopped part way leaves a record with some of them.
export interface Account { exists: boolean; uid: number | null; gid: number | null; shell: string | null; home: string | null; password: string | null; hidden: string | null; realName: string | null }
// What init saved, as the admin command `owner` reads it from the database.
export interface Owner { githubId: number; accessEmail: string; name: string; signingKey: string | null; trustedCharter: string | null }
// What the machine has: what installSteps needs to leave out the steps whose result is there. `files` maps each path the installer cares about
// to its text (a link: where it points; a folder or a file too big to read: ''); `stats` holds the mode and owner of the paths that are there,
// read with no look at their content; `fileFlags` the file flags of the locked settings files that are there, as stat's %Sf shows them (uchg,
// or - for none); `acls` those of them that have an ACL. None holds a path that is not there.
export interface Have {
  checkout: string; commit: string; node: string; cloudflared: string;
  cloudflaredSha256: string; // the binary's, which its job names: a new binary at the same path is a new job, so launchd starts it again
  account: Account; groupGid: number | null; // null: no group record
  freeId: number; // the user and group ID to make _dulystaff with, when it has neither
  owner: Owner | null;
  loaded: string[]; // the labels of the launchd jobs that are loaded
  hostKeys: string[]; // GitHub's published SSH host keys, read only when known_hosts is not there
  files: Record<string, string>;
  stats: Record<string, Stat>;
  fileFlags: Record<string, string>;
  acls: string[];
  adminHome: { path: string; mode: number } | null; // the home folder of the administrator who ran the installer
  appDrift: boolean; // the copy of this commit that is installed holds another site build or other dependencies than the checkout
  firewall: boolean; // pf is on, and the firewall rule is loaded (install-runner.ts)
  firewallRan: boolean; // the firewall's job is loaded and last exited 0, as launchd records it: what admin check reads
  runner: { account: Account; groupGid: number | null; freeId: number; claude: string }; // dulywork, as _dulystaff above; claude: Claude Code's path
}
export interface InstallDeps {
  run(args: string[]): Promise<{ code: number; out: string }>; // never throws: a command that fails to start gives a non-zero code
  fs: {
    read(path: string, follow?: boolean): string | null; // the text of a small file; a link: where it points, or with `follow`, what it points at; a folder, a pipe or a big file: ''; none: null
    stat(path: string, follow?: boolean): Stat | null;
    write(path: string, text: string, mode: number, owner: { uid: number; gid: number }): void;
    realpath(path: string): string | null;
    readlink(path: string): string | null;
    list(path: string): string[] | null; // a folder's names; not a folder: null
  };
  fetch: typeof fetch;
  out(line: string): void;
  wait(ms: number): Promise<void>;
  node: { path: string; version: string }; // the Node that runs the installer
  checkout: string;
  sudoUser: string | null; // who ran sudo
}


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
// A .pub made again from its private key: written to a new name and moved into place, so a failing ssh-keygen leaves no empty .pub for the next run to take as there.
export const REBUILD_PUB = '"$1" -y -f "$2" > "$3" && /bin/mv "$3" "$4" || { /bin/rm -f "$3"; exit 1; }';
const publicKeyOf = (text: string): string | undefined => PUBLIC_KEY.exec(text.trim())?.[1];

// ---- files, read and written without following a link a user of the agent could plant

const gone = (e: unknown) => ['ENOENT', 'ENOTDIR'].includes((e as NodeJS.ErrnoException).code ?? '');
// A small file's text, through the descriptor opened (O_NOFOLLOW, and O_NONBLOCK so a pipe is not waited on). A link is not read through:
// it reads as where it points, so it never equals the text the installer would write. With `follow`, as for a file the person named, it is.
export function readSmall(path: string, follow = false): string | null {
  let fd: number;
  try { fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK | (follow ? 0 : constants.O_NOFOLLOW)); } catch (e) {
    if (gone(e)) return null;
    const code = (e as NodeJS.ErrnoException).code;
    if (code === 'ELOOP' || code === 'EMLINK') { try { return readlinkSync(path); } catch { return null; } }
    if (['ENXIO', 'EOPNOTSUPP', 'ENODEV'].includes(code ?? '')) return ''; // a socket or a device: there, and not text
    throw e;
  }
  try {
    const st = fstatSync(fd);
    return st.isFile() && st.size <= INSTALL_READ_MAX ? readFileSync(fd, 'utf8') : ''; // shortcut: a big file reads as empty, since only its being there matters
  } finally { closeSync(fd); }
}
export function statOf(path: string, follow = false): Stat | null {
  let st;
  try { st = follow ? statSync(path) : lstatSync(path); } catch (e) { if (gone(e)) return null; throw e; }
  return { kind: st.isSymbolicLink() ? 'link' : st.isDirectory() ? 'dir' : st.isFile() ? 'file' : 'other', mode: st.mode, uid: st.uid, gid: st.gid, size: st.size };
}
// The file is made new, with a name nobody can have planted (O_EXCL fails on anything there, a link too; O_NOFOLLOW besides), given its mode and
// owner through the descriptor, written, synced, and renamed over the target: a rename replaces a link at the target and does not follow it.
export function writeFileSafe(path: string, text: string, mode: number, owner: { uid: number; gid: number }, next = `${path}.${randomBytes(6).toString('hex')}.new`): void {
  const fd = openSync(next, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  try {
    fchownSync(fd, owner.uid, owner.gid);
    fchmodSync(fd, mode);
    writeSync(fd, text);
    fsyncSync(fd);
  } catch (e) { closeSync(fd); rmSync(next, { force: true }); throw e; }
  closeSync(fd);
  try { renameSync(next, path); } catch (e) { rmSync(next, { force: true }); throw e; }
}

// Whether the path itself has an ACL: ls -e prints each entry on a line of its own, and with -l and -d it follows no link and lists no folder.
// An ls that fails stops the step: a lock whose ACL cannot be read is not judged locked.
export async function hasAcl(d: Pick<InstallDeps, 'run'>, path: string): Promise<boolean> {
  const r = await d.run([T.ls, '-lde', path]);
  if (r.code !== 0) throw new Error(`cannot read the ACL of ${path} (ls exited ${r.code}): ${r.out.trim().slice(-INSTALL_FAIL_CHARS)}`);
  return /^ \d+: /m.test(r.out);
}

// ---- the options

interface Field { key: keyof InstallOptions; flag: string; test(v: string): boolean; what: string; clean?(v: string): string; owner?: true; optional?: true }
const REPO = /^[A-Za-z0-9][A-Za-z0-9-]{0,38}\/(?!\.+$)[A-Za-z0-9._-]{1,100}$/; // owner/name
const HOST = /^(?=.{1,253}$)[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+$/;
const TAG = /^[A-Za-z0-9._-]{1,200}$/; // an Access audience tag
const BRANCH = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,99}$/;
const isOrigin = (v: string) => URL.canParse(v) && new URL(v).protocol === 'https:' && new URL(v).origin === v;
const filled = (v: string) => v.trim() !== '';
// owner: what lives in the database once init has run; a run after that does not need these, and cannot change them.
const FIELDS: Field[] = [
  { key: 'origin', flag: 'origin', test: isOrigin, what: 'an https origin with no path, such as https://agent.example.com' },
  { key: 'teamDomain', flag: 'team-domain', test: (v) => HOST.test(v), what: 'a host name with no https://, such as yourteam.cloudflareaccess.com', clean: (v) => v.toLowerCase() },
  { key: 'aud', flag: 'aud', test: (v) => TAG.test(v), what: "the Access application's audience tag" },
  { key: 'agentName', flag: 'agent-name', test: filled, what: 'not empty', clean: (v) => v.trim() },
  { key: 'ownerName', flag: 'owner-name', test: filled, what: 'not empty', clean: (v) => v.trim(), owner: true },
  { key: 'ledgerRepo', flag: 'ledger-repo', test: (v) => REPO.test(v), what: 'a GitHub repo as owner/name' },
  { key: 'charterRepo', flag: 'charter-repo', test: (v) => REPO.test(v), what: 'a GitHub repo as owner/name' },
  { key: 'charterBranch', flag: 'charter-branch', test: (v) => BRANCH.test(v), what: 'a branch name', optional: true },
  { key: 'ownerGithubId', flag: 'owner-github-id', test: (v) => OWNER_ID.test(v), what: 'the numeric GitHub account ID', owner: true },
  { key: 'ownerAccessEmail', flag: 'owner-access-email', test: (v) => OWNER_EMAIL.test(v), what: 'an email address', owner: true },
  { key: 'signingKeyFile', flag: 'signing-key', test: filled, what: 'a public key file', owner: true },
  { key: 'trustedCharter', flag: 'trusted-charter', test: (v) => COMMIT_ID.test(v), what: 'a full 40 character commit ID', owner: true },
  { key: 'reportedAud', flag: 'reported-aud', test: (v) => TAG.test(v), what: "the second Access application's audience tag", optional: true },
  { key: 'reportedClientId', flag: 'reported-client-id', test: (v) => REPORTED_CLIENT_ID_PATTERN.test(v), what: "the service token's Client ID", optional: true },
];
const USAGE = `usage: sudo node install.ts ${FIELDS.filter((f) => !f.optional).map((f) => `--${f.flag} <value>`).join(' ')} [--charter-branch main] [--reported-aud <tag> --reported-client-id <id> | --no-reported]
       sudo node install.ts tunnel-token
       The first run needs every flag in the first line. A later run needs none: what a flag leaves out stays as it is.`;

// What is wrong with the values that are there: each against its kind, and the two reported ones against each other and the first Access application.
function problemsOf(o: Partial<InstallOptions>): string[] {
  const problems = FIELDS.flatMap((f) => { const v = o[f.key]; return typeof v !== 'string' || v === '' || f.test(v) ? [] : [`--${f.flag} must be ${f.what}`]; });
  if ((o.reportedAud === undefined) !== (o.reportedClientId === undefined)) problems.push('--reported-aud and --reported-client-id go together: give both, or neither');
  else if (o.reportedAud !== undefined && o.reportedAud === o.aud) problems.push('--reported-aud must not be --aud: POST /api/reported has its own Access application');
  return problems;
}

// The flags that were given, each checked. What is left out stays out: the installer fills it from what is on the machine.
export function parseOptions(argv: string[]): Partial<InstallOptions> {
  let values: Record<string, string | undefined>;
  let off = false;
  try {
    const parsed = parseArgs({ args: argv, strict: true, options: { ...Object.fromEntries(FIELDS.map((f) => [f.flag, { type: 'string' as const }])), 'no-reported': { type: 'boolean' as const } } }).values;
    values = parsed as Record<string, string | undefined>; off = parsed['no-reported'] === true;
  } catch (e) { throw new Error(`${(e as Error).message}\n${USAGE}`); }
  const o: Record<string, string | boolean> = {};
  for (const f of FIELDS) { const v = values[f.flag]; if (v !== undefined) o[f.key] = f.clean ? f.clean(v) : v; }
  if (typeof o['signingKeyFile'] === 'string' && o['signingKeyFile'] !== '') o['signingKeyFile'] = resolve(o['signingKeyFile']);
  if (off) o['noReported'] = true;
  // each value that was given against its kind, a blank one too; the reported pair is judged later, with the config's values
  const problems = FIELDS.flatMap((f) => { const v = o[f.key]; return v === undefined || (typeof v === 'string' && f.test(v)) ? [] : [`--${f.flag} must be ${f.what}`]; });
  if (problems.length > 0) throw new Error(problems.join('\n'));
  return o as Partial<InstallOptions>;
}

// What a run before left: the config's values, and the owner in the database.
export interface Existing { options: Partial<InstallOptions>; owner: Owner | null }

// The flags, over what is on the machine. A flag that is left out keeps the value it has. The owner is set once: its values come from the
// database, a flag that names another is listed in `ignored` and not applied, so the config's ownerName never drifts from the database's.
export function resolveOptions(flags: Partial<InstallOptions>, existing: Existing): { o: InstallOptions; ignored: string[] } {
  const owner = existing.owner;
  const fromOwner: Partial<InstallOptions> = owner === null ? {} : { ownerGithubId: String(owner.githubId), ownerAccessEmail: owner.accessEmail, ownerName: owner.name,
    trustedCharter: owner.trustedCharter ?? '', signingKeyFile: '' };
  const given = Object.fromEntries(Object.entries(flags).filter(([k, v]) => v !== undefined && k !== 'noReported')) as Record<string, string>;
  const noReported = flags.noReported === true;
  if (noReported && (given['reportedAud'] !== undefined || given['reportedClientId'] !== undefined)) throw new Error('--no-reported cannot go with --reported-aud or --reported-client-id');
  const ignored: string[] = [];
  if (owner !== null) {
    for (const f of FIELDS) {
      if (!f.owner || f.key === 'signingKeyFile' || given[f.key] === undefined) continue;
      if (given[f.key] !== fromOwner[f.key]) ignored.push(`--${f.flag}`);
      delete given[f.key];
    }
  }
  const merged = { charterBranch: 'main', ...existing.options, ...fromOwner, ...given } as Partial<InstallOptions>;
  if (noReported) { delete merged.reportedAud; delete merged.reportedClientId; } // the config's own, left out: the section goes
  const missing = FIELDS.filter((f) => !f.optional && !(owner !== null && f.owner) && (merged[f.key] === undefined || merged[f.key] === ''));
  if (missing.length > 0) throw new Error(`missing ${missing.map((f) => `--${f.flag}`).join(', ')}\n${USAGE}`);
  const problems = problemsOf(merged);
  if (problems.length > 0) throw new Error(problems.join('\n'));
  return { o: merged as InstallOptions, ignored };
}

// The config a run before wrote, as options. Whatever is not as the installer writes it is left out, and so asked for again.
function optionsOf(text: string | null): Partial<InstallOptions> {
  let c: unknown;
  try { c = parse(text ?? ''); } catch { return {}; }
  const at = (v: unknown, ...keys: string[]): unknown => keys.reduce<unknown>((x, k) => (typeof x === 'object' && x !== null ? (x as Record<string, unknown>)[k] : undefined), v);
  const str = (v: unknown): string | undefined => (typeof v === 'string' && v !== '' ? v : undefined);
  const repo = (url: unknown): string | undefined => { const u = str(url); return u?.startsWith(`${SSH_HOST}:`) && u.endsWith('.git') ? u.slice(SSH_HOST.length + 1, -'.git'.length) : undefined; };
  const found = { origin: str(at(c, 'origin')), teamDomain: str(at(c, 'access', 'teamDomain')), aud: str(at(c, 'access', 'aud')), agentName: str(at(c, 'agentName')), ownerName: str(at(c, 'ownerName')),
    ledgerRepo: str(at(c, 'ledgerRepo', 'fullName')), charterRepo: repo(at(c, 'charterRepo', 'url')), charterBranch: str(at(c, 'charterRepo', 'branch')),
    reportedAud: str(at(c, 'reported', 'aud')), reportedClientId: str(at(c, 'reported', 'clientId')) };
  return Object.fromEntries(Object.entries(found).filter(([, v]) => v !== undefined)) as Partial<InstallOptions>;
}

// ---- what to write

// No secret: the paths of the deploy keys, and the names and tags Cloudflare shows. The GitHub App is made later, from the site.
// What the installer does not write is kept from the config there (`before`): the github block set by hand (owners, or path B), and any other key.
const OWNED = ['stateDir', 'siteSocket', 'siteDist', 'origin', 'agentName', 'ownerName', 'access', 'reported', 'github', 'ledgerRepo', 'charterRepo', 'knownHostsFile', 'runnerSocket'];
const configText = (o: InstallOptions, before: string | null | undefined): string => {
  let c: unknown = null;
  try { c = parse(before ?? ''); } catch { /* a config that does not load keeps nothing */ }
  const prior = typeof c === 'object' && c !== null && !Array.isArray(c) ? (c as Record<string, unknown>) : {};
  const github = typeof prior['github'] === 'object' && prior['github'] !== null && !Array.isArray(prior['github']) ? prior['github'] : { identity: 'app' };
  return stringify({
    stateDir: STATE_DIR, siteSocket: SOCKET, siteDist: `${CURRENT}/packages/site/dist`, origin: o.origin, agentName: o.agentName, ownerName: o.ownerName,
    access: { teamDomain: o.teamDomain, aud: o.aud },
    ...(o.reportedAud !== undefined && o.reportedClientId !== undefined ? { reported: { aud: o.reportedAud, clientId: o.reportedClientId } } : {}),
    github,
    ledgerRepo: { fullName: o.ledgerRepo, url: `${SSH_HOST}:${o.ledgerRepo}.git`, deployKeyFile: KEYS.ledger },
    charterRepo: { url: `${SSH_HOST}:${o.charterRepo}.git`, deployKeyFile: KEYS.charter, branch: o.charterBranch },
    knownHostsFile: KNOWN_HOSTS, runnerSocket: RUNNER_SOCKET,
    ...Object.fromEntries(Object.entries(prior).filter(([k]) => !OWNED.includes(k))),
  });
};


const ADMIN_HOME_SAID = "Your home folder is now closed to other users on this machine, so the agent's users cannot read your files or your keychain.";

export function installSteps(o: InstallOptions, have: Have): Step[] {
  const { steps, run, say, file, folder, errors } = stepper(have);
  const { uid, gid } = accountIds(have);
  const app = `${APP_DIR}/${have.commit}`; const tmp = `${APP_DIR}/.${have.commit}.new`;
  const stat = (p: string) => have.stats[p];

  // The administrator's home, before the agent has a user: a user of the agent could read it, and the keychain in it, if it is open.
  if (have.adminHome !== null && (have.adminHome.mode & 0o077) !== 0) { run(T.chmod, 'go-rwx', have.adminHome.path); say(ADMIN_HOME_SAID); }

  const changed = steps.length;
  makeUser(run, USER, { uid, gid }, have, [['UserShell', '/usr/bin/false'], ['NFSHomeDirectory', STATE_DIR], ['IsHidden', '1'], ['Password', '*'], ['RealName', 'Dulystaff control plane']]);
  // a Node that _dulystaff cannot run is found now, not when the job fails
  if (steps.length > changed) steps.push({ run: asUser(have.node, '--version') });

  folder(APP_DIR, '0755', 'root', 'wheel', 0, 0);
  if (have.stats[app] === undefined) {
    run(T.rm, '-rf', tmp, `${tmp}.tar`); // what a run that stopped left
    run(T.mkdir, tmp);
    run(T.git, '-C', have.checkout, 'archive', '--format=tar', '-o', `${tmp}.tar`, have.commit);
    run(T.tar, '-xf', `${tmp}.tar`, '-C', tmp);
    run(T.rm, `${tmp}.tar`);
    run(T.cp, '-R', `${have.checkout}/node_modules`, `${tmp}/node_modules`);
    run(T.cp, '-R', `${have.checkout}/packages/site/dist`, `${tmp}/packages/site/dist`);
    steps.push({ noEscapingLinks: tmp }); // cp and tar keep a link as a link, and a link that leaves the copy reads what is outside it
    run(T.chown, '-R', '-h', 'root:wheel', tmp);
    run(T.chmod, '-R', 'a+rX,a-w', tmp);
    run(T.mv, tmp, app); // the folder is there only when it is whole
  } else if (have.appDrift) {
    say(`This commit is already installed, so its site build and dependencies were left as they are. If you rebuilt the site or installed the dependencies again, commit the change, or stop the control plane and remove ${app}, and run this again.`);
  }
  // On an upgrade the runner stops before current moves, so it never runs on with the new code half in place; runnerSteps starts it again.
  if (have.files[CURRENT] !== app && have.loaded.includes(RUNNER_LABEL)) run(T.launchctl, 'bootout', `system/${RUNNER_LABEL}`);
  if (have.files[CURRENT] !== app) run(T.ln, '-sfn', app, CURRENT);
  folder(STATE_DIR, '0700', USER, USER, uid, gid);
  // The jobs' errors: files that _dulystaff can write in a folder that only root can, so it cannot swap one for a link.
  folder(LOG_DIR, '0755', 'root', 'wheel', 0, 0);
  for (const log of [LOGS.cp, LOGS.cf]) errors(log, USER, uid, gid);

  const cfg = configText(o, have.files[CONFIG]);
  const configChanged = have.files[CONFIG] !== cfg;
  file(CONFIG, 0o600, USER, cfg);
  for (const [repo, path, write] of [[o.ledgerRepo, KEYS.ledger, true], [o.charterRepo, KEYS.charter, false]] as const) {
    // A .pub that is not a key (one a failed run left empty) is no .pub.
    const [priv, pub] = [stat(path) !== undefined, stat(`${path}.pub`) !== undefined && publicKeyOf(have.files[`${path}.pub`] ?? '') !== undefined];
    if (priv && pub) continue;
    // A key with no .pub is made public again from the private half, which is never replaced: ssh-keygen would ask before it did, and nobody answers.
    if (priv) run(...asUser('/bin/sh', '-c', REBUILD_PUB, 'sh', T.keygen, path, `${path}.pub.new`, `${path}.pub`));
    else run(...asUser(T.keygen, '-q', '-t', 'ed25519', '-N', '', '-C', `dulystaff ${write ? 'ledger' : 'charter'} deploy key`, '-f', path));
    say(`Add this public key as a deploy key of ${repo}, with "Allow write access" ${write ? 'ticked' : 'left unticked'}:\n  https://github.com/${repo}/settings/keys/new\n  {pub:${path}.pub}`);
  }
  if (have.files[KNOWN_HOSTS] === undefined) {
    if (have.hostKeys.length === 0) throw new Error('GitHub\'s host keys are missing: they are read before known_hosts is written');
    file(KNOWN_HOSTS, 0o600, USER, `${have.hostKeys.map((k) => `github.com ${k}`).join('\n')}\n`);
  }
  if (have.owner === null) { // the database says who the owner is, not whether its file is there
    const key = publicKeyOf(have.files[o.signingKeyFile] ?? '');
    if (!key) throw new Error('--signing-key must be a file holding an SSH public key');
    file(SIGNING_COPY, 0o600, USER, `${key}\n`);
    run(...asUser(have.node, ADMIN, 'init', `--config=${CONFIG}`, `--owner-github-id=${o.ownerGithubId}`, `--owner-access-email=${o.ownerAccessEmail}`, `--owner-name=${o.ownerName}`,
      `--signing-key=${SIGNING_COPY}`, `--trusted-charter=${o.trustedCharter}`));
  }

  const cpPlist = job(CP, [have.node, `${CURRENT}/packages/control-plane/src/main.ts`, CONFIG], have.node, LOGS.cp, { RunAtLoad: true, KeepAlive: true });
  // --no-autoupdate: the pinned cloudflared never replaces itself, so it changes only with a run of the installer.
  const cfPlist = job(CF, [have.cloudflared, 'tunnel', '--no-autoupdate', '--metrics', METRICS_ADDRESS, 'run', '--token-file', TOKEN_FILE], have.node, LOGS.cf,
    { RunAtLoad: false, KeepAlive: { PathState: { [TOKEN_FILE]: true } } }, undefined, { DULYSTAFF_CLOUDFLARED_SHA256: have.cloudflaredSha256 });
  const cpLoaded = have.loaded.includes(CP);
  const cpPlistNew = have.files[plistFile(CP)] !== cpPlist;
  const cfReload = have.loaded.includes(CF) && have.files[plistFile(CF)] !== cfPlist;
  if (cpLoaded && cpPlistNew) run(T.launchctl, 'bootout', `system/${CP}`);
  if (cfReload) run(T.launchctl, 'bootout', `system/${CF}`);
  file(plistFile(CP), 0o644, 'root', cpPlist);
  file(plistFile(CF), 0o644, 'root', cfPlist);
  if (!cpLoaded || cpPlistNew) run(T.launchctl, 'bootstrap', 'system', plistFile(CP));
  else if (configChanged || have.files[CURRENT] !== app) run(T.launchctl, 'kickstart', '-k', `system/${CP}`); // it read its config at start
  if (cfReload) run(T.launchctl, 'bootstrap', 'system', plistFile(CF)); // the tunnel-token command starts it the first time
  steps.push(...runnerSteps(o, have));
  if (!cpLoaded) {
    const admin = `sudo -u ${USER} ${have.node} ${ADMIN}`;
    say([`${o.agentName}'s control plane is installed and started. What is left, in order:`,
      `  1. In Cloudflare's dashboard, give the tunnel the public name ${new URL(o.origin).host} and the service unix:${SOCKET}.`,
      `  2. Add the two public deploy keys, each on its repo's deploy key page (the keys stay in ${KEYS.ledger}.pub and ${KEYS.charter}.pub):`,
      `       https://github.com/${o.ledgerRepo}/settings/keys/new, with "Allow write access" ticked:`, `       {pub:${KEYS.ledger}.pub}`,
      `       https://github.com/${o.charterRepo}/settings/keys/new:`, `       {pub:${KEYS.charter}.pub}`,
      `  3. Start the tunnel: sudo ${have.node} ${CURRENT}/packages/control-plane/src/install.ts tunnel-token (the token is typed at a prompt that shows nothing).`,
      `  4. Make your first passkey: ${admin} setup-link --config ${CONFIG}`,
      `  5. Give ${o.agentName} its GitHub identity: open ${o.origin}${paths.githubApp}`,
      `  6. Sign Claude in for the runner: ${signIn(have.runner.claude)}`,
      `  7. See what is not ready: ${admin} check --config ${CONFIG}`].join('\n'));
  }
  return steps;
}

// ---- reading the machine, and doing the steps

const ids = (out: string): number[] => out.split('\n').flatMap((l) => { const m = /\s(\d+)\s*$/.exec(l); return m ? [Number(m[1])] : []; });
const HOST_KEY = /^(?:ssh-ed25519|ssh-rsa|ecdsa-sha2-nistp(?:256|384|521)) [A-Za-z0-9+/]+={0,2}$/;
const SUDO_USER = /^[A-Za-z0-9._-]{1,64}$/;
const IN_A_HOME = /^\/Users\/(?!Shared(?:\/|$))/;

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

// The Node the jobs will run: the one the PATH names (which survives an upgrade, as a Cellar path does not) if it is the one running this,
// else the one running this. Not one in a home folder: _dulystaff cannot enter it.
async function jobNode(d: InstallDeps): Promise<string> {
  const found = await d.run([T.which, 'node']);
  const onPath = found.code === 0 ? found.out.trim() : '';
  let node = d.node.path;
  if (onPath.startsWith('/') && (await d.run([onPath, '--version'])).out.trim() === `v${d.node.version}`) node = onPath;
  if (IN_A_HOME.test(node)) throw new Error(`Node is at ${node}, in a home folder, where the agent's user cannot run it. Install Node where every user can, such as /opt/homebrew/bin or /usr/local/bin, and run this with it.`);
  return node;
}

// Claude Code for dulywork: the one the PATH names, outside any home folder, at CLAUDE_CODE_MIN or newer. Installing or updating it stays a
// step for the person until spike S7 says how, since the managed settings turn its own updates off.
async function claudeCode(d: InstallDeps, node: string): Promise<string> {
  const get = `Install Claude Code ${CLAUDE_CODE_MIN} or newer where every user can run it, then run this again: ${dirname(node)}/npm install -g @anthropic-ai/claude-code`;
  const found = await d.run([T.which, 'claude']);
  const claude = found.code === 0 ? found.out.trim() : '';
  if (!claude.startsWith('/')) throw new Error(`Claude Code is not installed, or not on the PATH of this command. ${get}`);
  if (IN_A_HOME.test(claude)) throw new Error(`Claude Code is at ${claude}, in a home folder, where the runner's user cannot run it. ${get}`);
  const seen = /^(\d+(?:\.\d+)+)/.exec((await d.run([claude, '--version'])).out.trim())?.[1];
  if (!seen || !atLeast(seen, CLAUDE_CODE_MIN)) throw new Error(`Claude Code ${seen ?? '(version unknown)'} is older than ${CLAUDE_CODE_MIN}, the first the runner's managed settings hold. ${get}`);
  return claude;
}

// Reads what installSteps needs, and checks that this machine can take the install. It changes nothing. The flags are read over what a run before
// left (the config, and the owner in the database), so a flag left out keeps its value.
export async function inspect(flags: Partial<InstallOptions>, d: InstallDeps): Promise<{ o: InstallOptions; have: Have; ignored: string[] }> {
  // The checkout is the person's own: a link in it is theirs, and read through.
  const wanted = d.fs.read(`${d.checkout}/.node-version`, true)?.trim().replace(/^v/, '');
  if (!wanted || !VERSION.test(wanted)) throw new Error(`cannot read the Node version in ${d.checkout}/.node-version`);
  if (!atLeast(d.node.version, wanted)) throw new Error(`Node ${d.node.version} is older than ${wanted}, the version in .node-version. Install Node ${wanted} or newer and run this with it.`);
  const node = await jobNode(d);
  const found = await d.run([T.which, 'cloudflared']);
  const cloudflared = found.code === 0 ? found.out.trim() : '';
  if (!cloudflared.startsWith('/')) throw new Error(`cloudflared is not installed, or not on the PATH of this command. Install cloudflared ${MIN_CLOUDFLARED} or newer.`);
  const seen = /version (\d+(?:\.\d+)+)/.exec((await d.run([cloudflared, '--version'])).out)?.[1];
  if (!seen || !atLeast(seen, MIN_CLOUDFLARED)) throw new Error(`cloudflared ${seen ?? '(version unknown)'} is older than ${MIN_CLOUDFLARED}, the first with --token-file. Install a newer one.`);
  const cloudflaredSha256 = /^([0-9a-f]{64})\s/.exec((await d.run([T.shasum, '-a', '256', cloudflared])).out)?.[1];
  if (!cloudflaredSha256) throw new Error(`cannot read the SHA-256 of ${cloudflared}`);
  const claude = await claudeCode(d, node);
  if (d.fs.read(`${d.checkout}/packages/site/dist/index.html`, true) === null) throw new Error('The site is not built. Build it first: npm run -w @dulystaff/site build');
  if (d.fs.read(`${d.checkout}/node_modules`, true) === null) throw new Error('The dependencies are not installed. Install them first: npm ci --ignore-scripts');
  const head = await d.run([T.git, '-C', d.checkout, 'rev-parse', 'HEAD']);
  const commit = head.out.trim();
  if (head.code !== 0 || !COMMIT_ID.test(commit)) throw new Error(`cannot read the commit of ${d.checkout}: is it a git checkout?`);
  const dirty = await d.run([T.git, '-C', d.checkout, 'status', '--porcelain']);
  if (dirty.code !== 0) throw new Error(`cannot read the state of ${d.checkout} (git status)`);
  if (dirty.out.trim() !== '') throw new Error(`${d.checkout} has changes that are not committed, and what is installed is the commit, so they would be left out. Commit or stash them first.`);
  const open = writableAbove(dirname(APP_DIR), (p) => d.fs.stat(p, true));
  if (open !== null) throw new Error(`${open} is writable by other users (the group, or anyone), so what is installed under it could be swapped. Take that write away (chmod go-w ${open}) and run this again.`);

  // The two users and their groups, as dscl has them.
  // dscl prints a value on the key's line, or, for a name with spaces, on the line after it
  const attr = (text: string, key: string) => new RegExp(`^${key}:[ \\t]*(?:\\n[ \\t]+)?(.*)$`, 'm').exec(text)?.[1]?.trim() || null;
  const num = (v: string | null) => (v !== null && /^[1-9]\d*$/.test(v) ? Number(v) : null); // 0 is root's, and is never kept
  const readAccount = async (name: string): Promise<{ account: Account; groupGid: number | null }> => {
    const record = await d.run([T.dscl, '.', '-read', `/Users/${name}`]);
    const account: Account = record.code !== 0 ? { exists: false, uid: null, gid: null, shell: null, home: null, password: null, hidden: null, realName: null }
      : { exists: true, uid: num(attr(record.out, 'UniqueID')), gid: num(attr(record.out, 'PrimaryGroupID')), shell: attr(record.out, 'UserShell'), home: attr(record.out, 'NFSHomeDirectory'),
        password: attr(record.out, 'Password'), hidden: attr(record.out, 'IsHidden'), realName: attr(record.out, 'RealName') };
    const groupRecord = await d.run([T.dscl, '.', '-read', `/Groups/${name}`]);
    return { account, groupGid: groupRecord.code === 0 ? num(attr(groupRecord.out, 'PrimaryGroupID')) : null };
  };
  const { account, groupGid } = await readAccount(USER);
  const runner = await readAccount(RUNNER_USER);
  // A free ID for each user that has none, and never the same one twice: the IDs either has already count as used.
  const needsId = (r: { account: Account; groupGid: number | null }) => r.account.uid === null && r.groupGid === null;
  let used: number[] = [];
  if (needsId({ account, groupGid }) || needsId(runner)) {
    const [users, groups] = [await d.run([T.dscl, '.', '-list', '/Users', 'UniqueID']), await d.run([T.dscl, '.', '-list', '/Groups', 'PrimaryGroupID'])];
    if (users.code !== 0 || groups.code !== 0) throw new Error('cannot list the user and group IDs in use (dscl)');
    used = [...ids(users.out), ...ids(groups.out), ...[account.uid, account.gid, groupGid, runner.account.uid, runner.account.gid, runner.groupGid].filter((n) => n !== null)];
  }
  const freeId = needsId({ account, groupGid }) ? pickFreeId(used) : 0;
  const mine = accountIds({ account, groupGid, freeId });
  const runnerFreeId = needsId(runner) ? pickFreeId([...used, mine.uid, mine.gid]) : 0;

  // What a run before left: the config, and who the owner is, asked of the database as _dulystaff (read-only, and by the owner set, not by the file there).
  const configText_ = d.fs.read(CONFIG); // a config that is there but does not load (a run that stopped) is read as far as it goes, and made again
  let owner: Owner | null = null;
  if (account.exists && d.fs.stat(ADMIN, true) !== null) {
    const r = await d.run(asUser(node, ADMIN, 'owner', `--state-dir=${STATE_DIR}`));
    const line = /^OWNER (.*)$/m.exec(r.out)?.[1];
    if (r.code !== 0 || line === undefined) throw new Error(`cannot read the owner already set (${r.out.trim().slice(-INSTALL_FAIL_CHARS)}): nothing was changed`);
    const v = JSON.parse(line) as Owner | null;
    if (v !== null && (typeof v.githubId !== 'number' || typeof v.accessEmail !== 'string' || typeof v.name !== 'string')) throw new Error('the owner in the database is not what init saves: nothing was changed');
    owner = v;
  }
  const resolved = resolveOptions(flags, { options: optionsOf(configText_), owner });
  let o = resolved.o; const ignored = resolved.ignored;

  const files: Record<string, string> = {};
  if (o.signingKeyFile !== '') {
    const keyText = d.fs.read(o.signingKeyFile, true); // as named: the person chose the file, and it may be a link
    if (keyText === null) throw new Error(`--signing-key: cannot read ${o.signingKeyFile}`);
    const key = publicKeyOf(keyText);
    if (!key) throw new Error('--signing-key must be a file holding an SSH public key');
    if (owner !== null) { if (key !== owner.signingKey) ignored.push('--signing-key'); o = { ...o, signingKeyFile: '' }; } else files[o.signingKeyFile] = keyText;
  }
  const app = `${APP_DIR}/${commit}`;
  // A private key is never read: lstat says it is there, and its public half has the key. Nothing in ~/.claude is looked at unless it is a
  // folder of root's: a link there is dulywork's, and lstat, stat and open follow a link on the way.
  const claudeHome = d.fs.stat(HOME_CLAUDE);
  const lookable = (p: string) => !p.startsWith(`${HOME_CLAUDE}/`) || (claudeHome?.kind === 'dir' && claudeHome.uid === 0);
  const stats: Record<string, Stat> = {};
  for (const p of [APP_DIR, app, STATE_DIR, LOG_DIR, LOGS.cp, LOGS.cf, KEYS.ledger, `${KEYS.ledger}.pub`, KEYS.charter, `${KEYS.charter}.pub`, ...RUNNER_STATS].filter(lookable)) {
    const s = d.fs.stat(p); if (s !== null) stats[p] = s;
  }
  for (const p of [CONFIG, KNOWN_HOSTS, SIGNING_COPY, CURRENT, plistFile(CP), plistFile(CF), `${KEYS.ledger}.pub`, `${KEYS.charter}.pub`, ...RUNNER_FILES].filter(lookable)) {
    const text = d.fs.read(p); if (text !== null) files[p] = text;
  }
  const fileFlags: Record<string, string> = {}; const acls: string[] = []; // Node shows neither; stat and ls, with no -L, read the path's own
  for (const p of LOCKED_FILES) {
    if (stats[p] === undefined) continue;
    fileFlags[p] = (await d.run([T.stat, '-f', '%Sf', p])).out.trim();
    if (await hasAcl(d, p)) acls.push(p);
  }
  const loaded: string[] = []; let firewallRan = false;
  for (const label of [CP, CF, RUNNER_LABEL, PF_LABEL]) {
    const r = await d.run([T.launchctl, 'print', `system/${label}`]);
    if (r.code === 0) loaded.push(label);
    if (label === PF_LABEL) firewallRan = r.code === 0 && lastExit(r.out) === '0';
  }
  const hostKeys = files[KNOWN_HOSTS] === undefined ? await githubHostKeys(d) : [];
  const firewall = await firewallLoaded(d.run);
  // The same commit, built again: the copy is not made again, and a rebuilt site would not show. Said, not done.
  const appDrift = stats[app] !== undefined && (d.fs.read(`${app}/packages/site/dist/index.html`) !== d.fs.read(`${d.checkout}/packages/site/dist/index.html`, true)
    || d.fs.stat(`${app}/node_modules/.package-lock.json`)?.size !== d.fs.stat(`${d.checkout}/node_modules/.package-lock.json`, true)?.size);

  let adminHome: Have['adminHome'] = null;
  if (d.sudoUser !== null && d.sudoUser !== 'root' && SUDO_USER.test(d.sudoUser)) {
    const read = (await d.run([T.dscl, '.', '-read', `/Users/${d.sudoUser}`, 'NFSHomeDirectory', 'UniqueID'])).out;
    const home = attr(read, 'NFSHomeDirectory');
    if (home !== null && /^\/Users\/[^/]+$/.test(home) && IN_A_HOME.test(`${home}/`)) {
      // a home named .. is the folder above the homes, and one that is a link leads elsewhere: root would close the wrong folder
      const real = d.fs.realpath(home);
      if (/^\/Users\/\.{1,2}$/.test(home) || (real !== null && real !== home)) throw new Error(`The home folder of ${d.sudoUser} is given as ${home}, which is not a folder of its own under /Users. Nothing was changed.`);
      const st = real === null ? null : d.fs.stat(home);
      if (st?.kind === 'dir') {
        // closing a home that another user owns, or that _unknown (uid 99) owns, keeps nobody out: macOS lets an owner and _unknown's "owner" in whatever the mode says
        const id = num(attr(read, 'UniqueID'));
        if (st.uid === UNKNOWN_UID || (id !== null && st.uid !== id)) {
          const owner = st.uid === UNKNOWN_UID ? `_unknown (uid ${UNKNOWN_UID}), which macOS treats as owned by whoever asks` : `uid ${st.uid}, not by ${d.sudoUser}`;
          throw new Error(`The home folder ${home} is owned by ${owner}, so closing it would not keep other users out of it. Nothing was changed. Give it back to its user, then run this again: sudo chown ${d.sudoUser} ${home}`);
        }
        adminHome = { path: home, mode: st.mode };
      }
    }
  }
  const have: Have = { checkout: d.checkout, commit, node, cloudflared, cloudflaredSha256, account, groupGid, freeId, owner, loaded, hostKeys, files, stats, fileFlags, acls, adminHome, appDrift,
    firewall, firewallRan,
    runner: { ...runner, freeId: runnerFreeId, claude } };
  return { o, have, ignored };
}

type Perform = Pick<InstallDeps, 'run' | 'fs' | 'out' | 'wait'>;
async function perform(s: Step, d: Perform, who: (name: string) => Promise<{ uid: number; gid: number }>): Promise<void> {
  if ('say' in s) {
    d.out(s.say.replace(/\{pub:(\/[^}]+\.pub)\}/g, (_, p: string) => { const k = d.fs.read(p); if (k === null) throw new Error(`the public key ${p} is not there`); return k.trim(); }));
    return;
  }
  if ('file' in s) { d.fs.write(s.file, s.text, s.mode, await who(s.owner)); return; }
  if ('noEscapingLinks' in s) {
    const root = d.fs.realpath(s.noEscapingLinks) ?? s.noEscapingLinks;
    const found = await d.run([T.find, s.noEscapingLinks, '-type', 'l', '-print0']);
    if (found.code !== 0) throw new Error(`cannot list the links in the copy (find exited ${found.code}): ${found.out.trim().slice(-INSTALL_FAIL_CHARS)}`);
    for (const link of found.out.split('\0').filter(Boolean)) {
      // A link that points nowhere is refused too: judged by its text it may look inside, and a link on its way (d/..) can climb out, to a file whoever can write there makes later.
      const to = d.fs.realpath(link);
      if (to === null) throw new Error(`the copy holds a link that leads nowhere: ${link}. Nothing was installed from it.`);
      if (to !== root && !to.startsWith(`${root}/`)) throw new Error(`the copy holds a link that leaves the copy: ${link} points to ${to}. Nothing was installed from it.`);
    }
    return;
  }
  if ('checkLocks' in s) { // the runner's own check, so its job starts again only on locks it will take
    const seen = new Map<string, Seen | null | 'other'>();
    for (const p of LOCKED_FILES) {
      const st = d.fs.stat(p);
      seen.set(p, st === null ? null : st.kind !== 'file' && st.kind !== 'dir' ? 'other' : { owner: st.uid === 0 ? 'root' : `uid ${st.uid}`,
        flags: (await d.run([T.stat, '-f', '%Sf', p])).out.trim(), kind: st.kind, text: st.kind === 'dir' ? (d.fs.list(p) ?? []).sort().join('\n') : d.fs.read(p),
        acl: await hasAcl(d, p) });
    }
    const problems = lockProblems({ claude: { configDir: CLAUDE_CONFIG_DIR } }, (p) => { const v = seen.get(p) ?? null; if (v === 'other') throw new Error('not a file or a folder'); return v; });
    if (problems.length > 0) throw new Error(`The settings files Claude Code reads are not all locked, so the runner is not started again. ${problems.join(' ')} Run this again.`);
    return;
  }
  if ('endProcesses' in s) { // the user's own launchd domain first, which could start a process again; then pkill until pgrep finds none
    // The runner's job, just booted out, may still be ending its sessions in order while launchd lists it: the kill waits for that, a while.
    for (let look = 1; (await d.run([T.launchctl, 'print', `system/${RUNNER_LABEL}`])).code === 0 && look < BOOTSTRAP_TRIES; look++) await d.wait(BOOTSTRAP_WAIT_MS);
    await d.run([T.launchctl, 'bootout', `user/${s.uid}`]); // a domain that is not there, or any other failure here, is no error: the passes are the check
    for (let pass = 0; ; pass++) {
      const found = await d.run([T.pgrep, '-U', s.endProcesses]);
      if (found.code === 1 && found.out.trim() === '') return; // none runs. A pgrep that cannot start gives 1 too, with its reason (runCommand)
      if (found.code !== 0) throw new Error(`${T.pgrep} -U ${s.endProcesses} failed (exit ${found.code}): ${found.out.trim().slice(-INSTALL_FAIL_CHARS)}`); // an error is no process
      if (pass === KILL_PASSES) throw new Error(`${s.endProcesses} still has a process after ${KILL_PASSES} passes of pkill, so the settings files are not locked. Find what starts it again (ps -U ${s.endProcesses}) and stop it.`);
      await d.run([T.pkill, '-KILL', '-U', s.endProcesses]); // its exit is not judged: the next pgrep is
      await d.wait(KILL_WAIT_MS);
    }
  }
  const bootstrap = s.run[0] === T.launchctl && s.run[1] === 'bootstrap'; // a job just booted out may not be gone yet
  for (let tries = 1; ; tries++) {
    const r = await d.run(s.run);
    if (r.code === 0) return;
    if (!bootstrap || tries >= BOOTSTRAP_TRIES) throw new Error(`${s.run.join(' ')} failed (exit ${r.code}): ${r.out.trim().slice(-INSTALL_FAIL_CHARS)}`);
    await d.wait(BOOTSTRAP_WAIT_MS);
  }
}

export async function install(flags: Partial<InstallOptions>, d: InstallDeps): Promise<void> {
  d.out(`The site's socket is ${SOCKET}. In Cloudflare, give the tunnel's public name this service: unix:${SOCKET}`);
  const { o, have, ignored } = await inspect(flags, d);
  if (ignored.length > 0) {
    d.out(`The owner is already set, so ${ignored.join(', ')} ${ignored.length === 1 ? 'was' : 'were'} not applied: the installer never changes an owner. Changing it means a new database, which loses this machine's record of what ${o.agentName} did, `
      + `so it is for you to decide. To do it, stop the control plane, move ${DB} aside (and keep it), and run the installer again with the new owner's values.`);
  }
  const steps = installSteps(o, have);
  const who = async (name: string) => (name === 'root' ? { uid: 0, gid: 0 } : name === RUNNER_USER ? accountIds(have.runner) : accountIds(have));
  // A step that fails between the runner's bootout and its bootstrap leaves the runner stopped, and the site does not say so. So does one
  // that fails before the bootstrap of a runner installed before and stopped, as an earlier run that failed leaves it.
  const [stop, start] = [`${T.launchctl} bootout system/${RUNNER_LABEL}`, `${T.launchctl} bootstrap system ${plistFile(RUNNER_LABEL)}`];
  let stopped = !have.loaded.includes(RUNNER_LABEL) && have.files[plistFile(RUNNER_LABEL)] !== undefined;
  for (const s of steps) {
    try { await perform(s, d, who); } catch (e) {
      if (stopped && e instanceof Error) e.message += " The runner's job is stopped; run the installer again once this is fixed.";
      throw e;
    }
    if ('run' in s && [stop, start].includes(s.run.join(' '))) stopped = s.run.join(' ') === stop;
  }
  if (steps.length === 0 && ignored.length === 0) d.out('Nothing to change: this machine already matches these options.');
}

// The tunnel token is read without echo, written straight to a file only _dulystaff can read, and never shown or put on a command line.
export async function tunnelToken(read: () => Promise<string>, d: Perform): Promise<void> {
  if (d.fs.read(plistFile(CF)) === null) throw new Error('Run the installer first: cloudflared\'s job is not set up yet.');
  const token = (await read()).trim();
  if (!TUNNEL_TOKEN_PATTERN.test(token)) throw new Error('That does not look like a tunnel token: nothing was saved. Copy it again from the tunnel\'s page in Cloudflare.');
  const who = async (name: string) => {
    if (name === 'root') return { uid: 0, gid: 0 };
    const [u, g] = [await d.run([T.id, '-u', name]), await d.run([T.id, '-g', name])];
    if (u.code !== 0 || g.code !== 0) throw new Error(`cannot find the user ${name}: run the installer first`);
    return { uid: Number(u.out.trim()), gid: Number(g.out.trim()) };
  };
  await perform({ file: TOKEN_FILE, mode: 0o600, owner: USER, text: token }, d, who);
  const running = (await d.run([T.launchctl, 'print', `system/${CF}`])).code === 0;
  await perform({ run: running ? [T.launchctl, 'kickstart', '-k', `system/${CF}`] : [T.launchctl, 'bootstrap', 'system', plistFile(CF)] }, d, who);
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
    read: readSmall, stat: statOf, write: writeFileSafe,
    realpath: (p) => { try { return realpathSync(p); } catch { return null; } },
    readlink: (p) => { try { return readlinkSync(p); } catch { return null; } },
    list: (p) => { try { return readdirSync(p); } catch { return null; } },
  },
  fetch, out: (line) => { console.log(line); }, wait: (ms) => new Promise((done) => { setTimeout(done, ms); }),
  node: { path: process.execPath, version: process.versions.node },
  checkout: resolve(import.meta.dirname, '../../..'),
  sudoUser: process.env['SUDO_USER'] ?? null,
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
