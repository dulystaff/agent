// The locked settings files (docs/design.md, "The Claude config folder"). Before every session the runner checks that the CLAUDE_CONFIG_DIR
// it passes is the locked config folder, and that each of LOCKED_FILES is as the installer left it: root's, immutable, with no ACL and an
// empty object, and ~/.claude a folder holding only its settings.json. The check is the contract's, which the installer runs too; the look is here.
// Node does not show a file's flags, so stat reads them.
import { execFileSync } from 'node:child_process';
import { closeSync, constants, fstatSync, openSync, readdirSync, readFileSync } from 'node:fs';
import type { Seen } from '@dulystaff/contract/runner';

export { lockProblems, type Seen } from '@dulystaff/contract/runner';
const TEXT_MAX = 4_096;

// The path is opened without following a link (O_NONBLOCK: a pipe is not waited on), and stat reads the owner and flags of that
// descriptor, given as its standard input, as readTrusted checks a config through its descriptor. Not there: null. A link, or anything
// else that cannot be opened or is neither a file nor a folder, throws.
export function lookAt(path: string): Seen | null {
  let fd: number;
  try { fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw e;
  }
  try {
    const [owner = '', flags = ''] = execFileSync('/usr/bin/stat', ['-f', '%Su %Sf'], { stdio: [fd, 'pipe', 'ignore'], encoding: 'utf8' }).trim().split(' ');
    const st = fstatSync(fd);
    // A folder's names and the ACL are read by the path, as no command reads them from a descriptor. That counts only once the path is
    // root's and immutable, and then nobody can put another in its place. ls -e prints each entry of an ACL on a line of its own.
    const acl = /^ \d+: /m.test(execFileSync('/bin/ls', ['-lde', path], { stdio: ['ignore', 'pipe', 'ignore'], encoding: 'utf8' }));
    if (st.isDirectory()) return { owner, flags, kind: 'dir', text: readdirSync(path).sort().join('\n'), acl };
    if (!st.isFile()) throw new Error('neither a file nor a folder');
    return { owner, flags, kind: 'file', text: st.size <= TEXT_MAX ? readFileSync(fd, 'utf8') : null, acl };
  } finally { closeSync(fd); }
}
