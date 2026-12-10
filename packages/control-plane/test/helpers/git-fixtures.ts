import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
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
