import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync } from 'node:fs';
import { dirname, isAbsolute } from 'node:path';

// RUNNER_CONFIG_FILE, written by the installer, root's, beside the hook's config. Every path is absolute.
export interface RunnerConfig {
  socket: string; // the control plane connects here
  workDir: string; stateDir: string;
  policySocket: string; // the policy hook asks here
  outboundDir: string; inboundDir: string;
  claude: { bin: string; configDir: string; auth: { mode: 'plan' } }; // auth: the seam for the API-key mode, which is planned, not built
  nodeBin: string; // the folder of the Node the installer found
  logDir: string; usageLog: string;
}

const isMap = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

type Seen = { uid: number; mode: number; isFile(): boolean; isDirectory(): boolean };
// Why a file is not one that only `owner` can change, or null: it must be a regular file `owner` owns, that no group or other user can
// write, in a folder `owner` owns that no group or other user can write, so nobody else can put another file in its place.
export function untrusted(file: Seen, folder: Seen, owner: number): string | null {
  const who = owner === 0 ? 'root' : `uid ${owner}`;
  if (!file.isFile() || file.uid !== owner) return `it is not a file owned by ${who}`;
  if ((file.mode & 0o022) !== 0) return 'it is writable by its group or other users';
  if (!folder.isDirectory() || folder.uid !== owner || (folder.mode & 0o022) !== 0) return `its folder is not owned by ${who}, or is writable by its group or other users`;
  return null;
}

// The text of a config the runner or the hook trusts. Sessions run as dulywork, so it reads only what root alone can change: the file is
// opened without following a link, and checked through that descriptor, and its folder by lstat. `owner` is root; a test passes its own uid.
export function readTrusted(file: string, owner = 0): string {
  let fd: number;
  try { fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    throw new Error(code === 'ELOOP' || code === 'EMLINK' ? 'it is a link, which is not followed' : `cannot read it: ${(e as Error).message}`);
  }
  try {
    const why = untrusted(fstatSync(fd), lstatSync(dirname(file)), owner);
    if (why !== null) throw new Error(why);
    return readFileSync(fd, 'utf8');
  } finally {
    closeSync(fd);
  }
}

// Reads the file, if only root can change it (readTrusted), and checks all of it. Every problem is named by its path in one error. No
// secret lives in it. `owner` is root; a test passes its own uid.
export function loadConfig(file: string, owner = 0): RunnerConfig {
  let text: string;
  try { text = readTrusted(file, owner); } catch (e) { throw new Error(`config ${file}: ${(e as Error).message}`); }
  let raw: unknown;
  try { raw = JSON.parse(text); } catch (e) { throw new Error(`config ${file}: cannot read it: ${(e as Error).message}`); }
  if (!isMap(raw)) throw new Error(`config ${file}: must be a JSON object`);
  const problems: string[] = [];
  const path = (from: unknown, key: string, at: string): string => {
    const v = isMap(from) ? from[key] : undefined;
    if (v === undefined) problems.push(`${at} is required (a path)`);
    else if (typeof v !== 'string' || !isAbsolute(v)) problems.push(`${at} must be an absolute path`);
    return typeof v === 'string' ? v : '';
  };
  const claude = raw['claude'];
  const auth = isMap(claude) ? claude['auth'] : undefined;
  const mode = isMap(auth) ? auth['mode'] : undefined;
  if (!isMap(auth)) problems.push('claude.auth is required (a mapping with a mode)');
  else if (mode === 'api_key') problems.push('claude.auth.mode: API-key mode is planned, not built');
  else if (mode !== 'plan') problems.push('claude.auth.mode must be "plan"');
  const config: RunnerConfig = {
    socket: path(raw, 'socket', 'socket'), workDir: path(raw, 'workDir', 'workDir'), stateDir: path(raw, 'stateDir', 'stateDir'),
    policySocket: path(raw, 'policySocket', 'policySocket'), outboundDir: path(raw, 'outboundDir', 'outboundDir'), inboundDir: path(raw, 'inboundDir', 'inboundDir'),
    claude: { bin: path(claude, 'bin', 'claude.bin'), configDir: path(claude, 'configDir', 'claude.configDir'), auth: { mode: 'plan' } },
    nodeBin: path(raw, 'nodeBin', 'nodeBin'), logDir: path(raw, 'logDir', 'logDir'), usageLog: path(raw, 'usageLog', 'usageLog'),
  };
  if (problems.length > 0) throw new Error(`config ${file}: ${problems.join('; ')}`);
  return config;
}
