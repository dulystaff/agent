// The reporter's support folder on the Mac (docs/design.md, "Your own sessions on the record"): its config, a journal for each session,
// the items waiting to go out, the marks of what the sender has sent, and the sender's lock.
import { createHash } from 'node:crypto';
import { appendFileSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import {
  CONTROL_CHARS, LOOPBACK_HOSTS, REPORTED_CLIENT_ID_PATTERN, REPORTED_DEVICE_PATTERN, REPORTED_SESSION_PATTERN, redact, type Iso, type OwnSubagent, type ReportedItem,
} from '@dulystaff/contract';
import { LOCK_STALE_MS } from './constants.ts';

export const supportDir = (home: string): string => join(home, 'Library', 'Application Support', 'dulystaff', 'reporter');
export const UNNAMED = 'a folder with no name'; // the folder of a session at the top folder, or of a journal with no start line
const CONTROL = new RegExp(`[${CONTROL_CHARS}]`, 'g');
export const cleanFolder = (name: string): string => name.replace(CONTROL, ' ');

// reporter.json, written by the installer. The Client ID is not a secret; the secret is in the Keychain. The URL is https, or plain http to
// this machine only, as the secret goes out in a header.
export interface ReporterConfig { url: string; clientId: string; device: string }
export const readConfig = (dir: string): ReporterConfig => checkConfig(JSON.parse(readFileSync(join(dir, 'reporter.json'), 'utf8')) as Partial<ReporterConfig>);
// The installer runs the same check before it writes reporter.json.
export function checkConfig(c: Partial<ReporterConfig>): ReporterConfig {
  const url = new URL(String(c.url));
  if (!(url.protocol === 'https:' || (url.protocol === 'http:' && LOOPBACK_HOSTS.includes(url.hostname)))) throw new Error('reporter.json: the url must be https');
  // It goes in a header and is the Keychain item's account name: the pattern the agent's machine takes it with too.
  if (typeof c.clientId !== 'string' || !REPORTED_CLIENT_ID_PATTERN.test(c.clientId)) throw new Error('reporter.json: the clientId must be letters, digits, dots, hyphens and underscores, as Cloudflare makes it');
  // A bad device name would get every batch refused, and its items set aside, so it stops the sender instead.
  if (typeof c.device !== 'string' || !REPORTED_DEVICE_PATTERN.test(c.device)) throw new Error('reporter.json: the device must be set, as the control plane takes it');
  return { url: String(c.url), clientId: c.clientId, device: c.device };
}

// One line of a session's journal. Only the hook writes them, one per event; the sender reads them for snapshots and the summary.
export type JournalLine = {
  at: Iso; ev: 'start' | 'prompt' | 'tool' | 'stop' | 'sub_start' | 'sub_stop' | 'end'; root?: string; folder?: string; repo?: string | null;
  agent?: OwnSubagent; count?: 'read' | 'edit' | 'other'; file?: string; commit?: string;
};

// A session's name on disk and on the record: its own ID when the contract's pattern takes it and redact leaves it as it is, else its
// SHA-256. So a journal's name never holds a path, starts like an option, or shows a token.
export const sessionKey = (id: string): string =>
  (REPORTED_SESSION_PATTERN.test(id) && redact(id) === id ? id : createHash('sha256').update(id).digest('hex'));
export const journalFile = (dir: string, session: string): string => join(dir, 'journal', `${sessionKey(session)}.jsonl`);

// One write in append mode, so the lines of hooks running at once never mix.
export function appendLine(file: string, line: JournalLine): void {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  appendFileSync(file, `${JSON.stringify(line)}\n`, { mode: 0o600 });
}

// To out/, named by the item's time, then by when it was written, so the names sort oldest first. Through a temp file and a rename, so the
// sender never reads half an item.
export function writeItem(dir: string, item: ReportedItem): void {
  const out = join(dir, 'out');
  mkdirSync(out, { recursive: true, mode: 0o700 });
  const name = `${String(Date.parse(item.at)).padStart(15, '0')}-${String(process.hrtime.bigint()).padStart(20, '0')}-${item.id}.json`;
  writeFileSync(join(out, `${name}.tmp`), JSON.stringify(item), { mode: 0o600 });
  renameSync(join(out, `${name}.tmp`), join(out, name));
}

// The sender's lock: a file that holds its pid, made with wx, and touched at each look.
const lockFile = (dir: string) => join(dir, 'sender.lock');
// The sender always runs as the owner, so a pid this process may not signal (EPERM) is another user's: not a sender.
const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
// The pid in the lock, when that process still runs and has touched the lock within LOCK_STALE_MS. A lock left by a crash, whose pid
// another process of the owner now has, is stale once it is that old.
export function lockHolder(dir: string): number | null {
  let pid: number;
  try {
    if (statSync(lockFile(dir)).mtimeMs < Date.now() - LOCK_STALE_MS) return null;
    pid = Number(readFileSync(lockFile(dir), 'utf8'));
  } catch {
    return null;
  }
  return Number.isInteger(pid) && pid > 0 && alive(pid) ? pid : null;
}
export function touchLock(dir: string): void {
  const now = new Date();
  utimesSync(lockFile(dir), now, now);
}
export function takeLock(dir: string): boolean {
  for (let k = 0; k < 2; k++) {
    try {
      writeFileSync(lockFile(dir), String(process.pid), { flag: 'wx', mode: 0o600 });
      return true;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST' || lockHolder(dir) !== null) return false;
      rmSync(lockFile(dir), { force: true }); // its process is gone: take it over
    }
  }
  return false;
}
export function releaseLock(dir: string): void {
  if (lockHolder(dir) === process.pid) rmSync(lockFile(dir), { force: true });
}
