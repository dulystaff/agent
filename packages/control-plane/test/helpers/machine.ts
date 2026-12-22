import { createHash } from 'node:crypto';
import { dirname, resolve } from 'node:path';
import { APP_DIR, STATE_DIR, type InstallDeps } from '../../src/install.ts';
import { email } from './example.ts';

// A pretend agent machine for the installer: a map of paths to text (a folder is '', a link is its target) with a mode, an owner and file flags
// for each, the user records of dscl, the launchd jobs, and the few commands that change anything. It never touches this machine. Every run call is kept,
// and the ones that change something are kept apart.
export const USERS = '/Users'; // dscl's folder of user records; kept apart so the publish guard does not take a record path for a home folder
export const CHECKOUT = '/work/agent';
export const COMMIT = 'c'.repeat(40);
export const SIGNING_FILE = '/home/alex/signing.pub';
export const PUB = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOZFKxdrNBho9/VWJjvoAtzpoP+VDOmaUgr8+GTNwnOn';
export const OTHER_PUB = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIEoLlZS4gFnuHHwKQ3dX5mFnbxIYnuZbmRr5V7xZeYT2';
export const PRIVATE_BODY = 'the-private-half-of-a-deploy-key'; // what a made private key holds: it must never be read or shown
export const HOST_KEYS = ['ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl', 'ecdsa-sha2-nistp256 AAAAE2VjZHNhLXNoYTItbmlzdHAyNTYAAAAIbmlzdHAyNTYAAABBBEmKSENjQEezOmxkZMy7opKgwFB9nkt5YRrYMjNuG5N87uRgg6CLrbo5wAdT'];
export const CELLAR_NODE = '/opt/homebrew/Cellar/node/26.14.0/bin/node'; // what the running Node calls itself
export const STABLE_NODE = '/opt/homebrew/bin/node'; // what the PATH calls it, and survives an upgrade
export const CLAUDE = '/opt/homebrew/bin/claude'; // where the PATH finds Claude Code
// macOS's own /etc/pf.conf, as it ships: its anchor point com.apple/* is where the installer's firewall rule goes.
export const MAC_PF_CONF = '#\n# com.apple anchor point\n#\nscrub-anchor "com.apple/*"\nnat-anchor "com.apple/*"\nrdr-anchor "com.apple/*"\n'
  + 'dummynet-anchor "com.apple/*"\nanchor "com.apple/*"\nload anchor "com.apple" from "/etc/pf.anchors/com.apple"\n';

interface Meta { mode: number; uid: number; gid: number }
interface Options {
  cloudflared?: string | null; nodeVersion?: string; site?: boolean; meta?: unknown; failOn?: (args: string[]) => boolean; usedIds?: number[];
  dirty?: boolean; sudoUser?: string | null; adminHomeMode?: number; execPath?: string; whichNode?: string | null;
  account?: Record<string, string> | null; // a user record that exists, with only these attributes
  group?: number | null; // a group record that exists, with this gid
  ownerSet?: { githubId: number; accessEmail: string; name: string; signingKey: string; trustedCharter: string } | null;
  modes?: Record<string, number>; // modes of folders that are there before the install (the folders above the app folder)
  bootstrapFailures?: number; // the first N bootstraps of a job fail, as one just booted out does
  checkoutLinks?: Record<string, string>; // links in the checkout's built site: path under the checkout -> target
  committedLinks?: Record<string, string>; // links in the commit itself, made by tar: path under the app folder -> target
  privateKeysWithoutPub?: boolean; // the deploy keys are there with no .pub
  emptyPubs?: boolean; // ... or with a .pub that holds nothing, as a failed ssh-keygen -y left it
  homeText?: string; // what dscl says the administrator's home is, when it is not /Users/<name>
  adminUid?: number; // the administrator's own user ID, as dscl has it (default 501)
  adminHomeOwner?: number; // the user ID that owns the administrator's home folder (default 501); 99 is macOS's _unknown
  failNth?: number; // the Nth command that changes something fails, as one does when the machine stops there
  claudeVersion?: string; // what `claude --version` says (default 2.1.345)
  whichClaude?: string | null; // where the PATH finds claude (default CLAUDE); null: not there
}
const READ_ONLY = [/^shasum -a 256 /, /^\/sbin\/pfctl (?:-a \S+ )?-s /, /^stat -f %Sf /, /^ls -lde /, /^pgrep /, /^dscl \. -(read|list) /, /^which /, / --version$/, /rev-parse HEAD$/, /status --porcelain$/, /^launchctl print /, /^id -[ug] /, /^find .* -type l -print0$/, /admin\.ts owner --state-dir=/];

export function machine(o: Options = {}) {
  const files = new Map<string, string>([
    [`${CHECKOUT}/.node-version`, '26.14.0\n'], [`${CHECKOUT}/node_modules/typescript/bin/tsc`, '#!node'], [`${CHECKOUT}/node_modules/.package-lock.json`, '{"packages":{}}'],
    [SIGNING_FILE, `${PUB} ${email('alex')}\n`],
  ]);
  const links = new Map<string, string>();
  const dirs = new Set<string>(['/', '/usr', '/usr/local', '/usr/local/lib', '/Library', '/Library/LaunchDaemons', '/etc', '/var', '/var/root', CHECKOUT, `${CHECKOUT}/node_modules`, `${CHECKOUT}/packages/site/dist`]);
  const meta = new Map<string, Meta>();
  const fileFlags = new Map<string, string>(); // a path's file flags, as stat's %Sf shows them; the installer sets only uchg, and none is '-'
  const acls = new Set<string>(); // the paths that have an ACL, as one taken from a folder of dulywork's
  const immutable = (p: string) => fileFlags.get(p) === 'uchg'; // what macOS refuses for it: a write, a rename, a delete, and a new name in a folder
  const link = (path: string, target: string) => { files.set(path, target); links.set(path, target); };
  link(`${CHECKOUT}/node_modules/.bin/tsc`, '../typescript/bin/tsc'); // a link inside the tree, as npm makes
  if (o.site !== false) files.set(`${CHECKOUT}/packages/site/dist/index.html`, '<!doctype html>');
  for (const [p, target] of Object.entries(o.checkoutLinks ?? {})) link(`${CHECKOUT}/${p}`, target);
  for (const [p, mode] of Object.entries(o.modes ?? {})) meta.set(p, { mode, uid: 0, gid: 0 });
  const users = { exists: o.account !== null && o.account !== undefined, attrs: { ...(o.account ?? {}) } as Record<string, string> };
  const group = { exists: o.group !== null && o.group !== undefined, gid: o.group ?? null } as { exists: boolean; gid: number | null }; // a record just made has no gid yet
  const runnerUser = { exists: false, attrs: {} as Record<string, string> }; // dulywork, the runner's user
  const runnerGroup = { exists: false, gid: null } as { exists: boolean; gid: number | null };
  const records: Record<string, { user: typeof users; group: typeof group }> = { _dulystaff: { user: users, group }, dulywork: { user: runnerUser, group: runnerGroup } };
  const sudoUser = o.sudoUser === undefined ? null : o.sudoUser;
  let owner = o.ownerSet ?? null;
  const loaded = new Set<string>();
  const exits = new Map<string, string>(); // a loaded job's last exit code, as launchctl print shows it, when it is not 0
  const pf = { enabled: false, anchors: new Map<string, string>() }; // pf's state: on or off, and the rules loaded in each anchor
  const procs: { lives: number }[] = []; // dulywork's processes: each comes back after this many more kills, as one a parent starts again does
  const calls: string[][] = []; const events: string[] = []; const out: string[] = []; const waits: number[] = [];
  const writes: { path: string; mode: number; text: string; owner: { uid: number; gid: number } }[] = [];
  const cloudflared = o.cloudflared === undefined ? '2025.4.0' : o.cloudflared;
  const fetched: string[] = [];
  const state = { head: COMMIT, bootstrapFailures: o.bootstrapFailures ?? 0, failNth: o.failNth, changed: 0 };
  if (sudoUser !== null) { dirs.add(`${USERS}/${sudoUser}`); meta.set(`${USERS}/${sudoUser}`, { mode: o.adminHomeMode ?? 0o40755, uid: o.adminHomeOwner ?? 501, gid: 20 }); }
  files.set('/etc/hosts', 'a hosts file'); // somewhere outside any copy that does exist
  files.set('/etc/pf.conf', MAC_PF_CONF);
  if (cloudflared !== null) files.set('/opt/homebrew/bin/cloudflared', `cloudflared ${cloudflared}, the binary`);
  if (o.privateKeysWithoutPub || o.emptyPubs) for (const k of ['ledger', 'charter']) files.set(`${STATE_DIR}/${k}-deploy-key`, PRIVATE_BODY);
  if (o.emptyPubs) for (const k of ['ledger', 'charter']) files.set(`${STATE_DIR}/${k}-deploy-key.pub`, '');

  const unwrap = (args: string[]) => (args[0] === '/usr/bin/sudo' ? args.slice(args.indexOf('sh') + 1) : args); // what asUser wrapped
  const labelOf = (plist: string) => /\/([^/]+)\.plist$/.exec(plist)![1]!;
  const under = (p: string, root: string) => p === root || p.startsWith(`${root}/`);
  const subtree = (root: string) => [...new Set([...files.keys(), ...dirs])].filter((p) => under(p, root));
  const first = (name: string) => (name === 'dulywork' ? 402 : 401); // the ID a user of ours has before dscl gives it one
  const uidOf = (name: string) => (name === 'root' ? 0 : records[name] ? Number(records[name].user.attrs['UniqueID'] ?? first(name)) : 501);
  const gidOf = (name: string) => (name === 'wheel' || name === 'root' ? 0 : records[name] ? Number(records[name].user.attrs['PrimaryGroupID'] ?? first(name)) : 20);
  const remove = (root: string) => { for (const p of subtree(root)) { files.delete(p); dirs.delete(p); links.delete(p); meta.delete(p); fileFlags.delete(p); acls.delete(p); } };
  const copy = (from: string, to: string) => {
    for (const p of subtree(from)) {
      const q = to + p.slice(from.length);
      if (dirs.has(p)) dirs.add(q);
      if (files.has(p)) files.set(q, files.get(p)!);
      if (links.has(p)) links.set(q, links.get(p)!);
    }
  };
  const keep = (from: string, to: string) => { // a move keeps each path's mode, owner and flags
    for (const p of subtree(from)) { const q = to + p.slice(from.length); if (meta.has(p)) meta.set(q, meta.get(p)!); if (fileFlags.has(p)) fileFlags.set(q, fileFlags.get(p)!); }
  };
  // Every link on the way is followed, the last one too: the first folder or file on the path that is a link is replaced by where it points.
  const realpath = (p: string): string | null => {
    let at = resolve(p);
    for (let i = 0; i < 40; i++) {
      const parts = at.split('/');
      let next: string | null = null;
      for (let j = 1; j < parts.length && next === null; j++) {
        const prefix = parts.slice(0, j + 1).join('/');
        const t = links.get(prefix);
        if (t !== undefined) next = resolve(t.startsWith('/') ? t : resolve(dirname(prefix), t), ...parts.slice(j + 1));
      }
      if (next === null) return files.has(at) || dirs.has(at) ? at : null;
      at = next;
    }
    return null;
  };
  const stat = (p: string, follow: boolean) => {
    let at = resolve(p); // the kernel reads . and .. in a path, and so does this
    if (follow) { const r = realpath(p); if (r === null) return null; at = r; }
    const m = meta.get(at);
    if (links.has(at)) return { kind: 'link' as const, mode: 0o120755, uid: 0, gid: 0, size: 0 };
    if (dirs.has(at)) return { kind: 'dir' as const, mode: m?.mode ?? 0o40755, uid: m?.uid ?? 0, gid: m?.gid ?? 0, size: 0 };
    if (files.has(at)) return { kind: 'file' as const, mode: m?.mode ?? 0o100644, uid: m?.uid ?? 0, gid: m?.gid ?? 0, size: files.get(at)!.length };
    return null;
  };
  const accountText = (u: typeof users) => Object.entries(u.attrs).map(([k, v]) => (k === 'RealName' ? `${k}:\n ${v}` : `${k}: ${v}`)).join('\n'); // a name with spaces goes on the next line, as dscl prints it
  const ownerLine = () => `OWNER ${JSON.stringify(owner)}`;

  const run: InstallDeps['run'] = async (args) => {
    calls.push(args); events.push(`run: ${args.join(' ')}`);
    if (o.failOn?.(args)) return { code: 1, out: 'refused by the fake machine' };
    if (state.failNth !== undefined && isChange(args) && ++state.changed === state.failNth) return { code: 1, out: 'the fake machine stopped here' };
    const a = unwrap(args); const line = a.join(' ');
    const as = args[0] === '/usr/bin/sudo' ? args[2]! : 'root'; // who runs it
    const readUser = new RegExp(`^/usr/bin/dscl \\. -read ${USERS}/(_dulystaff|dulywork)$`).exec(line);
    if (readUser) { const u = records[readUser[1]!]!.user; return u.exists ? { code: 0, out: `${accountText(u)}\n` } : { code: 56, out: '<dscl_cmd> DS Error: -14136 (eDSRecordNotFound)' }; }
    const readGroup = /^\/usr\/bin\/dscl \. -read \/Groups\/(_dulystaff|dulywork)$/.exec(line);
    if (readGroup) { const g = records[readGroup[1]!]!.group; return g.exists ? { code: 0, out: g.gid === null ? `RecordName: ${readGroup[1]}\n` : `PrimaryGroupID: ${g.gid}\n` } : { code: 56, out: '' }; }
    const adminRead = sudoUser === null ? null : new RegExp(`^/usr/bin/dscl \\. -read ${USERS}/${sudoUser}((?: (?:NFSHomeDirectory|UniqueID))+)$`).exec(line);
    if (adminRead) return { code: 0, out: adminRead[1]!.trim().split(' ').map((k) => (k === 'UniqueID' ? `UniqueID: ${o.adminUid ?? 501}` : `NFSHomeDirectory: ${o.homeText ?? `${USERS}/${sudoUser}`}`)).join('\n') + '\n' };
    if (line === '/usr/bin/dscl . -list /Users UniqueID') return { code: 0, out: ['root 0', '_www 70', ...(o.usedIds ?? []).map((n) => `_x${n} ${n}`)].join('\n') + '\n' };
    if (line === '/usr/bin/dscl . -list /Groups PrimaryGroupID') return { code: 0, out: 'wheel 0\nstaff 20\n' };
    const makeUser = new RegExp(`^/usr/bin/dscl \\. -create ${USERS}/(_dulystaff|dulywork)(?: (\\S+) (.*))?$`).exec(line);
    if (makeUser) { const u = records[makeUser[1]!]!.user; u.exists = true; if (makeUser[2]) u.attrs[makeUser[2]] = makeUser[3]!; }
    const makeGroup = /^\/usr\/bin\/dscl \. -create \/Groups\/(_dulystaff|dulywork)(?: PrimaryGroupID (\d+))?$/.exec(line);
    if (makeGroup) { const g = records[makeGroup[1]!]!.group; g.exists = true; if (makeGroup[2]) g.gid = Number(makeGroup[2]); }
    if (line === '/usr/bin/id -u _dulystaff') return users.attrs['UniqueID'] ? { code: 0, out: `${users.attrs['UniqueID']}\n` } : { code: 1, out: 'id: _dulystaff: no such user' };
    if (line === '/usr/bin/id -g _dulystaff') return users.attrs['PrimaryGroupID'] ? { code: 0, out: `${users.attrs['PrimaryGroupID']}\n` } : { code: 1, out: 'id: _dulystaff: no such user' };
    if (line === '/usr/bin/which cloudflared') return cloudflared === null ? { code: 1, out: '' } : { code: 0, out: '/opt/homebrew/bin/cloudflared\n' };
    if (line === '/usr/bin/which claude') return o.whichClaude === null ? { code: 1, out: '' } : { code: 0, out: `${o.whichClaude ?? CLAUDE}\n` };
    if (/^\/\S*\/claude --version$/.test(line)) return { code: 0, out: `${o.claudeVersion ?? '2.1.345'} (Claude Code)\n` };
    if (line === '/usr/bin/which node') return o.whichNode === null ? { code: 1, out: '' } : { code: 0, out: `${o.whichNode ?? STABLE_NODE}\n` };
    const shasum = /^\/usr\/bin\/shasum -a 256 (\S+)$/.exec(line);
    if (shasum) { const text = files.get(shasum[1]!); return text === undefined ? { code: 1, out: `shasum: ${shasum[1]}: No such file or directory\n` }
      : { code: 0, out: `${createHash('sha256').update(text).digest('hex')}  ${shasum[1]}\n` }; }
    if (line === '/opt/homebrew/bin/cloudflared --version') return { code: 0, out: `cloudflared version ${cloudflared} (built 2025-04-03-1111 UTC)\n` };
    if (/^\/\S*\/node --version$/.test(line)) return { code: 0, out: `v${o.nodeVersion ?? '26.14.0'}\n` };
    if (line === `/usr/bin/git -C ${CHECKOUT} rev-parse HEAD`) return { code: 0, out: `${state.head}\n` };
    if (line === `/usr/bin/git -C ${CHECKOUT} status --porcelain`) return { code: 0, out: o.dirty ? ' M packages/site/src/main.tsx\n' : '' };
    const archive = /^\/usr\/bin\/git -C \S+ archive --format=tar -o (\S+) /.exec(line);
    if (archive) files.set(archive[1]!, '');
    const untar = /^\/usr\/bin\/tar -xf \S+ -C (\S+)$/.exec(line);
    if (untar) {
      const root = untar[1]!; dirs.add(root);
      for (const f of ['control-plane/src/admin.ts', 'control-plane/src/main.ts', 'control-plane/src/install.ts', 'site/package.json']) files.set(`${root}/packages/${f}`, 'committed');
      for (const d of ['packages', 'packages/site', 'packages/control-plane', 'packages/control-plane/src']) dirs.add(`${root}/${d}`);
      for (const [p, target] of Object.entries(o.committedLinks ?? {})) link(`${root}/${p}`, target);
    }
    const cp = /^\/bin\/cp -R (\S+) (\S+)$/.exec(line);
    if (cp) copy(cp[1]!, cp[2]!);
    const mkdir = /^\/bin\/mkdir (\S+)$/.exec(line);
    if (mkdir) dirs.add(mkdir[1]!);
    const rm = /^\/bin\/rm (?:-rf )?(.+)$/.exec(line);
    if (rm && rm[1]!.split(' ').some((p) => subtree(p).some(immutable))) return { code: 1, out: 'rm: Operation not permitted' };
    if (rm) for (const p of rm[1]!.split(' ')) remove(p);
    const move = /^\/bin\/mv (?:-h )?(\S+) (\S+)$/.exec(line);
    if (move && immutable(move[1]!)) return { code: 1, out: `mv: rename ${move[1]} to ${move[2]}: Operation not permitted` };
    if (move) { keep(move[1]!, move[2]!); copy(move[1]!, move[2]!); remove(move[1]!); dirs.add(move[2]!); }
    const readFlags = /^\/usr\/bin\/stat -f %Sf (.+)$/.exec(line);
    if (readFlags) return stat(readFlags[1]!, false) === null ? { code: 1, out: 'stat: No such file or directory' } : { code: 0, out: `${fileFlags.get(readFlags[1]!) ?? '-'}\n` };
    // chflags follows a link at the path unless -h; -R takes a folder and everything in it, and follows no link.
    const chflags = /^\/usr\/bin\/chflags (-h |-R )?(no)?uchg (.+)$/.exec(line);
    if (chflags) {
      const at = chflags[1] === undefined ? realpath(chflags[3]!) : chflags[3]!;
      if (at === null || stat(at, false) === null) return { code: 1, out: 'chflags: No such file or directory' };
      for (const p of chflags[1] === '-R ' ? subtree(at) : [at]) { if (chflags[2]) fileFlags.delete(p); else fileFlags.set(p, 'uchg'); }
    }
    // chmod -h -N takes any ACL off the path itself, a link too, and macOS refuses it on an immutable file.
    const acl = /^\/bin\/chmod -h -N (.+)$/.exec(line);
    if (acl && (stat(acl[1]!, false) === null || immutable(acl[1]!))) return { code: 1, out: `chmod: Failed to clear ACL on file ${acl[1]}: Operation not permitted` };
    if (acl) acls.delete(acl[1]!);
    // ls -lde: the path itself, a link too, then each entry of its ACL on a line of its own
    const ls = /^\/bin\/ls -lde (.+)$/.exec(line);
    if (ls) {
      const s = stat(ls[1]!, false);
      return s === null ? { code: 1, out: `ls: ${ls[1]}: No such file or directory\n` }
        : { code: 0, out: `${s.kind === 'dir' ? 'd' : '-'}rw-r--r--  1 root  wheel  3 Dec 16 10:00 ${ls[1]}\n${acls.has(ls[1]!) ? ' 0: user:dulywork allow writesecurity\n' : ''}` };
    }
    if (line === '/usr/bin/pgrep -U dulywork') return procs.length > 0 ? { code: 0, out: `${procs.map((_, i) => 600 + i).join('\n')}\n` } : { code: 1, out: '' };
    if (line === '/usr/bin/pkill -KILL -U dulywork') {
      if (procs.length === 0) return { code: 1, out: '' };
      for (const p of procs) p.lives--;
      procs.splice(0, procs.length, ...procs.filter((p) => p.lives >= 0));
    }
    const ln = /^\/bin\/ln -sfn (\S+) (\S+)$/.exec(line);
    if (ln) link(ln[2]!, ln[1]!);
    const dir = /^\/usr\/bin\/install -d -m (\d+) -o (\S+) -g (\S+) (.+)$/.exec(line);
    if (dir) { dirs.add(dir[4]!); meta.set(dir[4]!, { mode: 0o40000 | parseInt(dir[1]!, 8), uid: uidOf(dir[2]!), gid: gidOf(dir[3]!) }); }
    // A folder made by the user who runs install, with no -o or -g: it is theirs, and takes the group of the folder it is in, as macOS does.
    const own = dir ? null : /^\/usr\/bin\/install -d -m (\d+) (.+)$/.exec(line);
    if (own) {
      const [mode, p] = [parseInt(own[1]!, 8), own[2]!];
      const there = meta.get(p);
      if (dirs.has(p) && there && there.uid !== uidOf(as)) return { code: 71, out: `install: ${p}: Operation not permitted` }; // not theirs to change
      dirs.add(p); meta.set(p, { mode: 0o40000 | mode, uid: uidOf(as), gid: there?.gid ?? meta.get(dirname(p))?.gid ?? 0 });
    }
    const touch = /^\/usr\/bin\/install -m (\d+) -o (\S+) -g (\S+) \/dev\/null (.+)$/.exec(line);
    if (touch) { files.set(touch[4]!, ''); meta.set(touch[4]!, { mode: 0o100000 | parseInt(touch[1]!, 8), uid: uidOf(touch[2]!), gid: gidOf(touch[3]!) }); }
    const closeHome = /^\/bin\/chmod go-rwx (\S+)$/.exec(line);
    if (closeHome) { const m = meta.get(closeHome[1]!); if (m) m.mode &= ~0o077; }
    const find = /^\/usr\/bin\/find (\S+) -type l -print0$/.exec(line);
    if (find) return { code: 0, out: [...links.keys()].filter((p) => under(p, find[1]!)).map((p) => `${p}\0`).join('') };
    const keygen = /^\/usr\/bin\/ssh-keygen .* -f (\S+)$/.exec(line);
    if (keygen) { files.set(keygen[1]!, PRIVATE_BODY); files.set(`${keygen[1]}.pub`, `${PUB} dulystaff\n`); }
    if (a[0] === '/bin/sh' && a[1] === '-c' && a[2]!.includes(' -y ') && a[4] === '/usr/bin/ssh-keygen') files.set(a[7] ?? a[6]!, `${PUB}\n`); // the .pub made again from the key
    if (a[1]?.endsWith('admin.ts') && a[2] === 'owner') return { code: 0, out: `${ownerLine()}\n` };
    if (a[1]?.endsWith('admin.ts') && a[2] === 'init') {
      const flag = (n: string) => a.find((x) => x.startsWith(`--${n}=`))!.slice(n.length + 3);
      owner = { githubId: Number(flag('owner-github-id')), accessEmail: flag('owner-access-email'), name: flag('owner-name'), signingKey: files.get(flag('signing-key'))!.trim(), trustedCharter: flag('trusted-charter') };
      files.set(`${STATE_DIR}/control-plane.db`, '');
    }
    // pfctl prints its ALTQ warnings on every call, as macOS's does. A rule set loads as its file's text.
    const altq = 'No ALTQ support in kernel\nALTQ related functions disabled\n';
    if (line === '/sbin/pfctl -s info') return { code: 0, out: `${altq}Status: ${pf.enabled ? 'Enabled' : 'Disabled'} for 0 days 00:00:01           Debug: Urgent\n` };
    const pfShow = /^\/sbin\/pfctl -a (\S+) -s rules$/.exec(line);
    if (pfShow) return { code: 0, out: `${altq}${pf.anchors.get(pfShow[1]!) ?? ''}` };
    const pfLoad = /^\/sbin\/pfctl -E -a (\S+) -f (\S+)$/.exec(line);
    if (pfLoad) {
      const text = files.get(pfLoad[2]!);
      if (text === undefined) return { code: 1, out: `pfctl: ${pfLoad[2]}: No such file or directory\n` };
      pf.enabled = true; pf.anchors.set(pfLoad[1]!, text); return { code: 0, out: `${altq}pf enabled\nToken : 1\n` };
    }
    const print = /^\/bin\/launchctl print system\/(\S+)$/.exec(line);
    if (print) return loaded.has(print[1]!) ? { code: 0, out: `state = running\nlast exit code = ${exits.get(print[1]!) ?? 0}\n` } : { code: 113, out: 'Could not find service\n' };
    const boot = /^\/bin\/launchctl bootstrap system (\S+)$/.exec(line);
    if (boot) {
      if (!files.has(boot[1]!)) return { code: 1, out: 'no such plist' };
      if (state.bootstrapFailures > 0) { state.bootstrapFailures--; return { code: 5, out: 'Bootstrap failed: 5: Input/output error' }; }
      loaded.add(labelOf(boot[1]!)); exits.delete(labelOf(boot[1]!));
    }
    if (/^\/bin\/launchctl bootout user\/\d+$/.test(line)) return { code: 3, out: 'Boot-out failed: 3: No such process\n' }; // no user of ours has a launchd domain here
    const out_ = /^\/bin\/launchctl bootout system\/(\S+)$/.exec(line);
    if (out_) loaded.delete(out_[1]!);
    const kick = /^\/bin\/launchctl kickstart -k system\/(\S+)$/.exec(line);
    if (kick && !loaded.has(kick[1]!)) return { code: 113, out: 'Could not find service\n' };
    if (kick) exits.delete(kick[1]!); // it ran again, and ended well
    return { code: 0, out: '' };
  };

  const deps: InstallDeps = {
    run,
    fs: {
      read(path, follow = false) {
        if (/deploy-key$/.test(path)) throw new Error(`the installer read a private key: ${path}`);
        if (follow) { const r = realpath(path); return r === null ? null : (files.get(r) ?? ''); }
        return files.get(path) ?? (dirs.has(path) ? '' : null);
      },
      stat: (path, follow = false) => stat(path, follow),
      write(path, text, mode, who = { uid: 0, gid: 0 }) {
        if (immutable(path) || immutable(dirname(path))) throw Object.assign(new Error(`EPERM: operation not permitted, rename '${path}'`), { code: 'EPERM' });
        files.set(path, text); meta.set(path, { mode: 0o100000 | mode, uid: who.uid, gid: who.gid }); acls.delete(path); writes.push({ path, mode, text, owner: who }); events.push(`write: ${path}`); },
      realpath,
      readlink: (path) => links.get(path) ?? null,
      list: (path) => (dirs.has(path) ? subtree(path).filter((p) => dirname(p) === path).map((p) => p.slice(path.length + 1)) : null),
    },
    fetch: (async (url: string | URL | Request) => {
      fetched.push(String(url));
      return String(url) === 'https://api.github.com/meta' ? Response.json(o.meta ?? { ssh_keys: HOST_KEYS }) : new Response('no', { status: 404 });
    }) as typeof fetch,
    out: (line) => { out.push(line); events.push(`out: ${line}`); },
    wait: async (ms) => { waits.push(ms); },
    node: { path: o.execPath ?? CELLAR_NODE, version: o.nodeVersion ?? '26.14.0' },
    checkout: CHECKOUT,
    sudoUser,
  };
  // The folders above the app folder: as macOS makes them, unless the test says otherwise.
  for (const p of ['/usr/local/lib', '/usr/local', '/usr', '/']) if (!meta.has(p)) meta.set(p, { mode: 0o40755, uid: 0, gid: 0 });
  const isChange = (args: string[]) => !READ_ONLY.some((re) => re.test(unwrap(args).join(' ').replace(/^\/(usr\/bin|bin|usr\/sbin)\//, '')));
  return {
    deps, files, links, dirs, meta, fileFlags, acls, loaded, exits, pf, procs, users, group, runnerUser, runnerGroup, calls, events, out, writes, fetched, waits,
    get changes() { return calls.filter(isChange); },
    get owner() { return owner; },
    // What the machine did so far is forgotten, to look at what the next run does.
    forget() { calls.length = 0; events.length = 0; out.length = 0; writes.length = 0; fetched.length = 0; waits.length = 0; },
    // The checkout is now at another commit.
    head(commit: string) { state.head = commit; },
    // The machine is up again: nothing fails any more.
    heal() { state.failNth = undefined; },
    appFolder: `${APP_DIR}/${COMMIT}`,
    stat, subtree,
  };
}
export type Machine = ReturnType<typeof machine>;
