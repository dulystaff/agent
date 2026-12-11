import { APP_DIR, STATE_DIR, type InstallDeps } from '../../src/install.ts';
import { dbFile } from '../../src/db.ts';
import { email } from './example.ts';

// A pretend agent machine for the installer: a map of paths to text (a folder is '', a link is its target) and the few commands that change
// anything. It never touches this machine. Every run call is kept, and the ones that change something are kept apart.
export const USERS = '/Users'; // dscl's folder of user records; kept apart so the publish guard does not take a record path for a home folder
export const CHECKOUT = '/work/agent';
export const COMMIT = 'c'.repeat(40);
export const SIGNING_FILE = '/home/alex/signing.pub';
export const PUB = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOZFKxdrNBho9/VWJjvoAtzpoP+VDOmaUgr8+GTNwnOn';
export const PRIVATE_BODY = 'the-private-half-of-a-deploy-key'; // what a made private key holds: it must never be read or shown
export const HOST_KEYS = ['ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl', 'ecdsa-sha2-nistp256 AAAAE2VjZHNhLXNoYTItbmlzdHAyNTYAAAAIbmlzdHAyNTYAAABBBEmKSENjQEezOmxkZMy7opKgwFB9nkt5YRrYMjNuG5N87uRgg6CLrbo5wAdT'];

interface Options { cloudflared?: string | null; nodeVersion?: string; node?: string; usedIds?: number[]; site?: boolean; meta?: unknown; failOn?: (args: string[]) => boolean }
const READ_ONLY = [/^dscl \. -(read|list) /, /^which /, / --version$/, /rev-parse HEAD$/, /^launchctl print /];

export function machine(o: Options = {}) {
  const files = new Map<string, string>([
    [`${CHECKOUT}/.node-version`, '26.14.0\n'], [`${CHECKOUT}/node_modules`, ''],
    [SIGNING_FILE, `${PUB} ${email('alex')}\n`],
  ]);
  if (o.site !== false) files.set(`${CHECKOUT}/packages/site/dist/index.html`, '<!doctype html>');
  const users = new Set<string>(); const loaded = new Set<string>();
  const calls: string[][] = []; const events: string[] = []; const out: string[] = []; const writes: { path: string; mode: number; text: string }[] = [];
  const cloudflared = o.cloudflared === undefined ? '2025.4.0' : o.cloudflared;
  const node = o.node ?? '/usr/local/bin/node';
  const fetched: string[] = [];
  const state = { head: COMMIT };

  const unwrap = (args: string[]) => (args[0] === '/usr/bin/sudo' ? args.slice(args.indexOf('sh') + 1) : args); // what asUser wrapped
  const labelOf = (plist: string) => /\/([^/]+)\.plist$/.exec(plist)![1]!;
  const run: InstallDeps['run'] = async (args) => {
    calls.push(args); events.push(`run: ${args.join(' ')}`);
    if (o.failOn?.(args)) return { code: 1, out: 'refused by the fake machine' };
    const a = unwrap(args); const line = a.join(' ');
    if (line.startsWith(`/usr/bin/dscl . -read ${USERS}/_dulystaff`)) return { code: users.has('_dulystaff') ? 0 : 56, out: '' };
    if (line === '/usr/bin/dscl . -list /Users UniqueID') return { code: 0, out: ['root 0', '_www 70', ...(o.usedIds ?? []).map((n) => `_x${n} ${n}`)].join('\n') + '\n' };
    if (line === '/usr/bin/dscl . -list /Groups PrimaryGroupID') return { code: 0, out: 'wheel 0\nstaff 20\n' };
    if (line === `/usr/bin/dscl . -create ${USERS}/_dulystaff`) users.add('_dulystaff');
    if (line === '/usr/bin/which cloudflared') return cloudflared === null ? { code: 1, out: '' } : { code: 0, out: '/opt/homebrew/bin/cloudflared\n' };
    if (line === '/opt/homebrew/bin/cloudflared --version') return { code: 0, out: `cloudflared version ${cloudflared} (built 2025-04-03-1111 UTC)\n` };
    if (line === `/usr/bin/git -C ${CHECKOUT} rev-parse HEAD`) return { code: 0, out: `${state.head}\n` };
    const archive = /^\/usr\/bin\/git -C \S+ archive --format=tar -o (\S+) /.exec(line);
    if (archive) files.set(archive[1]!, '');
    const untar = /^\/usr\/bin\/tar -xf \S+ -C (\S+)$/.exec(line);
    if (untar) files.set(untar[1]!, '');
    const move = /^\/bin\/mv (\S+) (\S+)$/.exec(line);
    if (move) { files.delete(move[1]!); files.set(move[2]!, ''); }
    const link = /^\/bin\/ln -sfn (\S+) (\S+)$/.exec(line);
    if (link) files.set(link[2]!, link[1]!);
    const dir = /^\/usr\/bin\/install -d .* (\S+)$/.exec(line);
    if (dir) files.set(dir[1]!, '');
    const keygen = /^\/usr\/bin\/ssh-keygen .* -f (\S+)$/.exec(line);
    if (keygen) { files.set(keygen[1]!, PRIVATE_BODY); files.set(`${keygen[1]}.pub`, `${PUB} dulystaff\n`); }
    if (a[0] === node && a[2] === 'init') files.set(dbFile(STATE_DIR), '');
    const print = /^\/bin\/launchctl print system\/(\S+)$/.exec(line);
    if (print) return loaded.has(print[1]!) ? { code: 0, out: 'state = running\n' } : { code: 113, out: 'Could not find service\n' };
    const boot = /^\/bin\/launchctl bootstrap system (\S+)$/.exec(line);
    if (boot) { if (!files.has(boot[1]!)) return { code: 1, out: 'no such plist' }; loaded.add(labelOf(boot[1]!)); }
    const out_ = /^\/bin\/launchctl bootout system\/(\S+)$/.exec(line);
    if (out_) loaded.delete(out_[1]!);
    const kick = /^\/bin\/launchctl kickstart -k system\/(\S+)$/.exec(line);
    if (kick && !loaded.has(kick[1]!)) return { code: 113, out: 'Could not find service\n' };
    if (a[0] === node && a[1] === '--version') return { code: 0, out: 'v26.14.0\n' };
    return { code: 0, out: '' };
  };
  const deps: InstallDeps = {
    run,
    fs: {
      read(path) {
        if (/deploy-key$/.test(path)) throw new Error(`the installer read a private key: ${path}`);
        return files.get(path) ?? null;
      },
      write(path, text, mode) { files.set(path, text); writes.push({ path, mode, text }); events.push(`write: ${path}`); },
    },
    fetch: (async (url: string | URL | Request) => {
      fetched.push(String(url));
      return String(url) === 'https://api.github.com/meta' ? Response.json(o.meta ?? { ssh_keys: HOST_KEYS }) : new Response('no', { status: 404 });
    }) as typeof fetch,
    out: (line) => { out.push(line); events.push(`out: ${line}`); },
    node: { path: node, version: o.nodeVersion ?? '26.14.0' },
    checkout: CHECKOUT,
  };
  const isChange = (args: string[]) => !READ_ONLY.some((re) => re.test(unwrap(args).join(' ').replace(/^\/(usr\/bin|bin)\//, '')));
  return {
    deps, files, users, loaded, calls, events, out, writes, fetched,
    get changes() { return calls.filter(isChange); },
    // What the machine did so far is forgotten, to look at what the next run does.
    forget() { calls.length = 0; events.length = 0; out.length = 0; writes.length = 0; fetched.length = 0; },
    // The checkout is now at another commit.
    head(commit: string) { state.head = commit; },
  };
}
export type Machine = ReturnType<typeof machine>;
