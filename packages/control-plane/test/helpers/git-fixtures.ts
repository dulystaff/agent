import { execFileSync } from 'node:child_process';
import { cpSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { git } from '../../src/git.ts';
import { email } from './example.ts';
import { tempDir } from './tmp.ts';

// The author and committer for test commits: git has no global identity here.
export const identity = {
  GIT_AUTHOR_NAME: 'Otto', GIT_AUTHOR_EMAIL: email('otto'),
  GIT_COMMITTER_NAME: 'Otto', GIT_COMMITTER_EMAIL: email('otto'),
};

// A bare repo with one commit on main, standing in for a GitHub remote. `url` is a file URL: no network.
// `empty: true` leaves it with no commit and no main, as GitHub makes a new repo with no README.
export async function bareRemote(o: { empty?: boolean } = {}): Promise<{ dir: string; url: string }> {
  const parent = tempDir('remote');
  const dir = join(parent, 'remote.git');
  await git(['init', '--bare', '-b', 'main', dir], { cwd: parent });
  const url = `file://${dir}`;
  if (o.empty) return { dir, url };
  const seed = join(parent, 'seed');
  await git(['clone', url, seed], { cwd: parent });
  writeFileSync(join(seed, 'README.md'), '# Larch site\n');
  await git(['add', 'README.md'], { cwd: seed });
  await git(['commit', '-m', 'First commit'], { cwd: seed, env: identity });
  await git(['push', 'origin', 'HEAD:main'], { cwd: seed });
  return { dir, url };
}

// A working clone of `url` in a fresh folder. Returns the clone's path.
export async function workClone(url: string): Promise<string> {
  const parent = tempDir('work');
  const work = join(parent, 'work');
  await git(['clone', url, work], { cwd: parent });
  return work;
}

let keys = 0;
// A new ed25519 key pair in `dir`. `file` is the private key, to sign with; `public` is the key as it is pinned: type and base64, no comment.
export function sshKeyPair(dir: string): { file: string; public: string } {
  const file = join(dir, `key-${++keys}`);
  execFileSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-C', '', '-f', file]);
  return { file, public: readFileSync(`${file}.pub`, 'utf8').trim().split(' ').slice(0, 2).join(' ') };
}

// The settings that make `git commit -S` or `git merge -S` sign with the SSH key in `keyFile`. git.ts takes no -c, so they go in the environment.
export const signingEnv = (keyFile: string): Record<string, string> => ({
  GIT_CONFIG_COUNT: '2', GIT_CONFIG_KEY_0: 'gpg.format', GIT_CONFIG_VALUE_0: 'ssh', GIT_CONFIG_KEY_1: 'user.signingkey', GIT_CONFIG_VALUE_1: keyFile,
});

// An OpenPGP signature block that verifies against nothing, in the form GitHub's web editor puts on the commits it signs.
const FAKE_GPG = 'gpgsig -----BEGIN PGP SIGNATURE-----\n \n wsBcBAABCAAQBQJnWFcACRBK7hj4Ov3rIwAAdHIIAKDkb2N1bWVudGVk\n =fake\n -----END PGP SIGNATURE-----';

// Writes `files` in the clone `work`, commits them (signed with the SSH key file `signWith`, or carrying a fake GPG signature), and pushes
// to main. Returns the new commit.
export async function commitFiles(work: string, files: Record<string, string>, o: { signWith?: string; fakeGpgSignature?: boolean } = {}): Promise<string> {
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(work, path)), { recursive: true });
    writeFileSync(join(work, path), text);
  }
  await git(['add', '-A'], { cwd: work });
  await git(['commit', '-q', '-m', 'Change the Charter', ...(o.signWith ? ['-S'] : [])], { cwd: work, env: { ...identity, ...(o.signWith ? signingEnv(o.signWith) : {}) } });
  if (o.fakeGpgSignature) {
    const signed = (await git(['cat-file', 'commit', 'HEAD'], { cwd: work })).replace('\n\n', `\n${FAKE_GPG}\n\n`);
    await git(['update-ref', 'HEAD', (await git(['hash-object', '-t', 'commit', '-w', '--stdin'], { cwd: work, input: signed })).trim()], { cwd: work });
  }
  await git(['push', '-q', 'origin', 'HEAD:main'], { cwd: work });
  return (await git(['rev-parse', 'HEAD'], { cwd: work })).trim();
}

const EXAMPLE_CHARTER = fileURLToPath(new URL('../../../../examples/charter/', import.meta.url));

// The owner's private Charter repo, as a bare repo with a file URL: examples/charter as its first commit, signed with the key file `signWith`.
// `work` is a clone to commit more from; `head` is that first commit.
export async function charterRemote(signWith: string): Promise<{ dir: string; url: string; work: string; head: string }> {
  const parent = tempDir('charter');
  const dir = join(parent, 'charter.git');
  await git(['init', '-q', '--bare', '-b', 'main', dir], { cwd: parent });
  const url = `file://${dir}`;
  const work = join(parent, 'work');
  await git(['clone', '-q', url, work], { cwd: parent });
  cpSync(EXAMPLE_CHARTER, work, { recursive: true });
  return { dir, url, work, head: await commitFiles(work, {}, { signWith }) };
}
