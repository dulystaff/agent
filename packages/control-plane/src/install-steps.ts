// What both parts of the installer build their steps with (install.ts, and the runner's in install-runner.ts): the folders and the user they
// share, the system tools by their full names, a command as another user, the IDs of a user of ours, a launchd job's plist, a list of steps
// that leaves out what is there, and a user record made whole. Both import this, so neither imports the other.
import { dirname } from 'node:path';
import type { Have, Stat, Step } from './install.ts';

export const APP_DIR = '/usr/local/lib/dulystaff'; // one folder per commit, and `current`, a link to the one in use
export const STATE_DIR = '/var/db/dulystaff'; // no space, so the tunnel's unix: service needs no quoting
export const USER = '_dulystaff'; // the control plane's user

// The system tools by their full names: this runs as root, and a PATH an attacker can write to must not pick them.
export const T = { dscl: '/usr/bin/dscl', sudo: '/usr/bin/sudo', install: '/usr/bin/install', chown: '/usr/sbin/chown', chmod: '/bin/chmod', mv: '/bin/mv', rm: '/bin/rm',
  mkdir: '/bin/mkdir', ln: '/bin/ln', cp: '/bin/cp', tar: '/usr/bin/tar', git: '/usr/bin/git', keygen: '/usr/bin/ssh-keygen', launchctl: '/bin/launchctl', which: '/usr/bin/which',
  find: '/usr/bin/find', id: '/usr/bin/id', chflags: '/usr/bin/chflags', stat: '/usr/bin/stat', pkill: '/usr/bin/pkill', pgrep: '/usr/bin/pgrep', pfctl: '/sbin/pfctl', ls: '/bin/ls',
  shasum: '/usr/bin/shasum' };

// The command as that user, from the root folder: a folder the user cannot enter makes node fail at start, and the installer's own may be one.
export const runAs = (user: string, ...cmd: string[]): string[] => [T.sudo, '-u', user, '/bin/sh', '-c', 'cd / && exec "$@"', 'sh', ...cmd];
export const asUser = (...cmd: string[]): string[] => runAs(USER, ...cmd); // as _dulystaff

// The IDs a user of ours has, or will have: the ones it has, else the group's, else a free one. A user and its group share one.
export const accountIds = (have: Pick<Have, 'account' | 'groupGid' | 'freeId'>): { uid: number; gid: number } => {
  const uid = have.account.uid ?? have.groupGid ?? have.freeId;
  return { uid, gid: have.account.gid ?? have.groupGid ?? uid };
};

type PlistValue = string | boolean | PlistValue[] | { [key: string]: PlistValue };
const esc = (s: string) => s.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
const xml = (v: PlistValue): string => (typeof v === 'string' ? `<string>${esc(v)}</string>` : typeof v === 'boolean' ? `<${v}/>`
  : Array.isArray(v) ? `<array>${v.map(xml).join('')}</array>` : `<dict>${Object.entries(v).map(([k, x]) => `<key>${esc(k)}</key>${xml(x)}`).join('')}</dict>`);
// A job that runs as _dulystaff, unless `as` names another user. The control plane stays alive, started at once: launchd starts it again
// whenever it stops. cloudflared's job runs while its token file is there, so it does not fail again and again until the tunnel-token
// command has made the file. Its environment is HOME and PATH, and `env`, which names no secret: the plist is readable by everyone.
export const job = (label: string, args: string[], node: string, errFile: string, when: { RunAtLoad: boolean; KeepAlive: PlistValue; SessionCreate?: boolean },
  as: { user: string; group?: string; home: string; cwd: string } = { user: USER, home: STATE_DIR, cwd: STATE_DIR }, env: Record<string, string> = {}): string => `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
${xml({ Label: label, ProgramArguments: args, UserName: as.user, GroupName: as.group ?? as.user, WorkingDirectory: as.cwd, ...when,
  EnvironmentVariables: { HOME: as.home, PATH: `${dirname(node)}:/usr/bin:/bin:/usr/sbin:/sbin`, ...env }, StandardErrorPath: errFile })}
</plist>
`;

// A list of steps. A folder or a file is as it should be, or it is made so: a mode or an owner that drifted is put right, and a file that
// holds the text already is left.
export function stepper(have: Have) {
  const steps: Step[] = [];
  const run = (...args: string[]) => { steps.push({ run: args }); };
  const say = (text: string) => { steps.push({ say: text }); };
  const file = (path: string, mode: number, owner: string, text: string) => { if (have.files[path] !== text) steps.push({ file: path, mode, owner, text }); };
  const is = (p: string, kind: Stat['kind'], mode: number, uid: number, gid: number) => { const s = have.stats[p]; return s?.kind === kind && (s.mode & 0o7777) === mode && s.uid === uid && s.gid === gid; };
  // By root, by path: only in a folder that only root can write.
  const folder = (p: string, mode: string, who: string, g: string, uid: number, gid: number) => { if (!is(p, 'dir', parseInt(mode, 8), uid, gid)) run(T.install, '-d', '-m', mode, '-o', who, '-g', g, p); };
  // A job's error file: its user can write it, in a folder of root's, so it cannot swap it for a link.
  const errors = (p: string, who: string, uid: number, gid: number) => { if (!is(p, 'file', 0o600, uid, gid)) run(T.install, '-m', '0600', '-o', who, '-g', who, '/dev/null', p); };
  return { steps, run, say, file, is, folder, errors };
}

// A user and its group of the same name, whole: what a run that stopped left is made again, and the ID it has is kept. `attrs` are the
// rest of the record; a Password of * is no password: nothing logs in as it.
export function makeUser(run: (...args: string[]) => void, name: string, ids: { uid: number; gid: number }, has: Pick<Have, 'account' | 'groupGid'>, attrs: [string, string][]): void {
  const make = (...a: string[]) => { run(T.dscl, '.', '-create', ...a); };
  const group = `/Groups/${name}`; const user = `/Users/${name}`;
  if (has.groupGid === null) { make(group); make(group, 'PrimaryGroupID', String(ids.gid)); }
  if (!has.account.exists) make(user);
  const a = has.account;
  const now: Record<string, unknown> = { UniqueID: a.uid, PrimaryGroupID: a.gid, UserShell: a.shell, NFSHomeDirectory: a.home, IsHidden: a.hidden, Password: a.password, RealName: a.realName };
  for (const [key, want] of [['UniqueID', String(ids.uid)], ['PrimaryGroupID', String(ids.gid)], ...attrs] as [string, string][]) if (String(now[key]) !== want) make(user, key, want);
}
