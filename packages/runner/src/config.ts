import { readFileSync } from 'node:fs';
import { isAbsolute } from 'node:path';

// <RUNNER_DIR>/state/config.json, written by the installer. Every path is absolute.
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

// Reads the file and checks all of it. Every problem is named by its path in one error. No secret lives in it.
export function loadConfig(file: string): RunnerConfig {
  let raw: unknown;
  try { raw = JSON.parse(readFileSync(file, 'utf8')); } catch (e) { throw new Error(`config ${file}: cannot read it: ${(e as Error).message}`); }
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
