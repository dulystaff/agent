// The managed status line command (docs/design.md, "Processes and users"; spike S1's baseline). Claude Code runs it as dulywork and gives it
// the session's status as JSON on standard input. It appends the time, the session ID and the two plan windows to the usage log, which
// usage.ts reads, and prints one short line. It keeps nothing else of the input: no folder, no transcript path, no model, no cost. It
// never fails a session: what it cannot read or write it skips. It runs from the root-owned copy of the app, and imports only the runner's
// constants. A log at its cap is moved to <log>.1 first; the runner reads a log shorter than where it was from its start.
// usage: node statusline.ts <usage log>
import { appendFileSync, readFileSync, renameSync, statSync } from 'node:fs';
import { USAGE_LOG_MAX_BYTES } from './constants.ts';

const NOT_SHOWN = 'plan usage not shown yet';
const isMap = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
// The two fields of a window, as given: the reader checks them.
const windowOf = (w: unknown) => (isMap(w) ? { used_percentage: w['used_percentage'], resets_at: w['resets_at'] } : null);
const percent = (w: ReturnType<typeof windowOf>) => (typeof w?.used_percentage === 'number' && Number.isFinite(w.used_percentage) ? Math.round(w.used_percentage) : null);

// Returns the line to print. `file` may be empty: the line is printed and nothing is logged.
export function recordStatus(input: string, file: string, now: number, max = USAGE_LOG_MAX_BYTES): string {
  let status: unknown;
  try { status = JSON.parse(input); } catch { return NOT_SHOWN; }
  const limits = isMap(status) ? status['rate_limits'] : undefined;
  if (!isMap(status) || !isMap(limits)) return NOT_SHOWN;
  const week = windowOf(limits['seven_day']), five = windowOf(limits['five_hour']);
  if (week === null && five === null) return NOT_SHOWN;
  const sessionId = status['session_id'];
  try {
    // shortcut: the runner does not read <log>.1, so readings written after its last poll and before the move are lost, and two sessions at
    // the cap at once may each move the log. A later reading is as high or higher, so only the split of a rise among steps blurs.
    if ((statSync(file, { throwIfNoEntry: false })?.size ?? 0) >= max) renameSync(file, `${file}.1`);
    const line = { ts: new Date(now).toISOString(), session_id: typeof sessionId === 'string' ? sessionId : null,
      rate_limits: { ...(week ? { seven_day: week } : {}), ...(five ? { five_hour: five } : {}) } };
    appendFileSync(file, `${JSON.stringify(line)}\n`, { mode: 0o600 });
  } catch { /* the log cannot be written: the runner sees no new reading, and the session goes on */ }
  const parts = [['week', percent(week)], ['5h', percent(five)]].flatMap(([name, p]) => (p === null ? [] : [`${name} ${p}%`]));
  return parts.length > 0 ? parts.join(', ') : NOT_SHOWN;
}

if (import.meta.main) {
  let input = '';
  try { input = readFileSync(0, 'utf8'); } catch { /* no input: nothing to log */ }
  process.stdout.write(`${recordStatus(input, process.argv[2] ?? '', Date.now())}\n`);
}
