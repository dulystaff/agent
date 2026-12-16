import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs, { appendFileSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { encodeRunnerLine, parseRunnerLine, type FromRunner, type Unenveloped } from '@dulystaff/contract/runner';
import { NO_USAGE_NOTICE_MS, USAGE_LOG_MAX_BYTES, USAGE_POLL_MS, USAGE_READ_MAX_BYTES } from '../src/constants.ts';
import type { Log } from '../src/log.ts';
import { recordStatus } from '../src/statusline.ts';
import { atLimit, createUsage, readUsage } from '../src/usage.ts';
import { tempDir, testClock } from './helpers.ts';

const WEEK_END = 1738857600; // 2025-02-06T16:00:00Z, in epoch seconds as the status line gives it
const win = (percent: unknown, resets: unknown = WEEK_END) => ({ used_percentage: percent, resets_at: resets });
const line = (rateLimits: unknown) => `${JSON.stringify({ ts: '2026-12-16T10:00:00.000Z', session_id: 's1', rate_limits: rateLimits })}\n`;
// A log file holding these readings, as the status line writes them, and its path.
function log(readings: unknown[]): string {
  const file = join(tempDir(), 'usage.log');
  writeFileSync(file, readings.map(line).join(''));
  return file;
}

test('a status line reading becomes usage: 41.2 percent and epoch seconds become 0.412 and an ISO time', () => {
  assert.deepEqual(readUsage(log([{ seven_day: win(41.2) }]), 0).readings[0],
    { weekly: { used: 0.412, resetsAt: '2025-02-06T16:00:00.000Z' }, fiveHour: null });
  assert.deepEqual(readUsage(log([{ seven_day: win(41.2), five_hour: win(7, WEEK_END - 3_600) }]), 0).readings[0]!.fiveHour,
    { used: 0.07, resetsAt: '2025-02-06T15:00:00.000Z' });
});

test('a share above 100 percent counts as 100, a full window, and a negative one is unreadable and never taken as 0', () => {
  for (const [percent, used] of [[0, 0], [100, 1], [99.9, 0.999], [0.0001, 0.000001], [100.0001, 1], [100.4, 1], [250, 1]] as const) {
    const r = readUsage(log([{ seven_day: win(percent), five_hour: win(percent) }]), 0).readings[0]!;
    assert.equal(r.weekly.used, used, `weekly ${percent}`);
    assert.equal(r.fiveHour!.used, used, `five-hour ${percent}`);
  }
  for (const percent of [-0.0001, -1, -40]) {
    for (const rateLimits of [{ seven_day: win(percent) }, { seven_day: win(5), five_hour: win(percent) }]) {
      const r = readUsage(log([rateLimits]), 0);
      assert.deepEqual(r.readings, [], `${percent} percent`); assert.equal(r.skipped, 1, `${percent} percent`);
    }
  }
  const file = join(tempDir(), 'big.log'); // 1e999 is JSON for a number past what a double holds: it reads as infinity, which is above 100
  writeFileSync(file, `{"rate_limits":{"seven_day":{"used_percentage":1e999,"resets_at":${WEEK_END}}}}\n`);
  assert.equal(readUsage(file, 0).readings[0]?.weekly.used, 1);
});

test('a reading that cannot be read is skipped and counted, never taken as zero', () => {
  const unreadable = [
    { seven_day: win('41') }, { seven_day: win(null) }, { seven_day: { resets_at: WEEK_END } }, { seven_day: win(5, null) }, { seven_day: win(5, '2025-02-06T16:00:00Z') },
    { seven_day: win(5, -1) }, { seven_day: win(5, 1e12) }, { seven_day: win(5, Number.MAX_SAFE_INTEGER) }, { seven_day: 7 }, { seven_day: [] },
    { seven_day: win(5), five_hour: win('x') }, { seven_day: win(5), five_hour: 3 }, { seven_day: win(-1) }, { seven_day: win(5), five_hour: win(-1) },
  ];
  const r = readUsage(log(unreadable), 0);
  assert.deepEqual(r.readings, []);
  assert.equal(r.skipped, unreadable.length);
  const file = join(tempDir(), 'junk.log');
  writeFileSync(file, `not json\n[1]\n"text"\n${line({ seven_day: win(5) })}`);
  const mixed = readUsage(file, 0);
  assert.equal(mixed.readings.length, 1); assert.equal(mixed.skipped, 3);
});

test('a line with no weekly window is not a reading, and is not an error: a session starts before its first answer carries the limits', () => {
  const r = readUsage(log([null, {}, { five_hour: win(10) }, { seven_day: null }, 'text']), 0);
  assert.deepEqual(r.readings, []); assert.equal(r.skipped, 0);
  const file = join(tempDir(), 'blank.log');
  writeFileSync(file, `\n\r\n${JSON.stringify({ ts: 'x', session_id: 's' })}\n`);
  assert.deepEqual(readUsage(file, 0), { readings: [], next: Buffer.byteLength('\n\r\n') + Buffer.byteLength(JSON.stringify({ ts: 'x', session_id: 's' })) + 1, skipped: 0, empty: false });
});

test('only whole lines are read: a line still being written waits, and the next read starts after the last whole one', () => {
  const file = join(tempDir(), 'torn.log');
  const whole = line({ seven_day: win(10) });
  writeFileSync(file, whole + whole.slice(0, 25));
  const a = readUsage(file, 0);
  assert.equal(a.readings.length, 1); assert.equal(a.next, Buffer.byteLength(whole));
  assert.deepEqual(readUsage(file, a.next), { readings: [], next: a.next, skipped: 0, empty: false });
  appendFileSync(file, whole.slice(25));
  const b = readUsage(file, a.next);
  assert.equal(b.readings.length, 1); assert.equal(b.next, 2 * Buffer.byteLength(whole));
});

test('a log that is not there has no readings and is empty, and a new one is read from its start; one that cannot be read throws; a replaced, shorter log is read from its start', () => {
  const dir = tempDir();
  assert.deepEqual(readUsage(join(dir, 'none.log'), 7), { readings: [], next: 0, skipped: 0, empty: true });
  writeFileSync(join(dir, 'empty.log'), '');
  assert.deepEqual(readUsage(join(dir, 'empty.log'), 0), { readings: [], next: 0, skipped: 0, empty: true });
  assert.throws(() => readUsage(dir, 0), (e: NodeJS.ErrnoException) => e.code === 'ENOTFILE');
  const file = log([{ seven_day: win(10) }]);
  const r = readUsage(file, 100_000); // the old log was longer
  assert.equal(r.readings.length, 1); assert.equal(r.next, Buffer.byteLength(line({ seven_day: win(10) })));
});

test('a long log is read in parts, with no line lost or doubled at a boundary, and a line longer than a part is dropped whole', () => {
  const one = line({ seven_day: win(10) });
  const count = Math.ceil(USAGE_READ_MAX_BYTES / Buffer.byteLength(one)) * 2 + 5;
  const file = join(tempDir(), 'long.log');
  writeFileSync(file, one.repeat(count));
  let total = 0, from = 0, calls = 0;
  for (let r = readUsage(file, from); r.next !== from; r = readUsage(file, from)) { total += r.readings.length; from = r.next; calls++; }
  assert.equal(total, count); assert.ok(calls >= 2 && calls <= 4);
  assert.equal(from, Buffer.byteLength(one) * count);
  const huge = join(tempDir(), 'huge.log'); // one line with no end for 3 parts, then a good line
  writeFileSync(huge, `${'x'.repeat(USAGE_READ_MAX_BYTES * 3)}\n${one}`);
  total = 0; from = 0; let skipped = 0;
  for (let r = readUsage(huge, from); r.next !== from; r = readUsage(huge, from)) { total += r.readings.length; skipped += r.skipped; from = r.next; }
  assert.equal(total, 1); assert.ok(skipped >= 1); assert.equal(from, USAGE_READ_MAX_BYTES * 3 + 1 + Buffer.byteLength(one));
});

test('atLimit: a window at 100 percent counts until its reset, and not after', () => {
  const reading = (week: number, five: number | null, fiveEnd = '2026-12-16T12:00:00.000Z') =>
    ({ weekly: { used: week, resetsAt: '2026-12-20T00:00:00.000Z' }, fiveHour: five === null ? null : { used: five, resetsAt: fiveEnd } });
  const now = Date.parse('2026-12-16T10:00:00.000Z');
  assert.equal(atLimit(reading(0.5, 1), now), true);
  assert.equal(atLimit(reading(1, null), now), true);
  assert.equal(atLimit(reading(0.99, 0.999), now), false);
  assert.equal(atLimit(reading(0.5, 1), Date.parse('2026-12-16T12:00:00.000Z')), false, 'at the reset, the window is open again');
  assert.equal(atLimit(reading(0.5, null), now), false);
});

// A usage with a log in a folder of its own, a clock, and what it sent, stopped and logged. `running` is what the sessions would list.
function setup(file = join(tempDir(), 'usage.log')) {
  const sent: Unenveloped<FromRunner>[] = [];
  const stopped: [number, string][] = [];
  const logged: { level: string; msg: string; fields?: Record<string, unknown> }[] = [];
  const logger: Log = { info: (msg, fields) => { logged.push({ level: 'info', msg, fields }); }, warn: (msg, fields) => { logged.push({ level: 'warn', msg, fields }); },
    error: (msg, fields) => { logged.push({ level: 'error', msg, fields }); } };
  const clock = testClock();
  const state = { running: [] as number[] };
  const usage = createUsage({ file, send: (m) => { sent.push(m); }, running: () => state.running, stop: (id, why) => { stopped.push([id, why]); }, clock, log: logger });
  const usageMessages = () => sent.filter((m) => m.type === 'usage');
  return { file, usage, sent, stopped, logged, clock, state, usageMessages, append: (rl: unknown) => { appendFileSync(file, line(rl)); },
    poll: () => clock.advance(USAGE_POLL_MS) };
}
const reading = (week: number) => ({ seven_day: win(week) });

test('a reading is sent once: the log is read on from where it was, and a reading equal to the last is not sent again', async (t) => {
  const u = setup(); t.after(() => { u.usage.close(); });
  u.append(reading(40)); u.append(reading(40));
  await u.poll();
  assert.deepEqual(u.usageMessages(), [{ type: 'usage', weekly: { used: 0.4, resetsAt: '2025-02-06T16:00:00.000Z' }, fiveHour: null }]);
  await u.poll();
  assert.equal(u.usageMessages().length, 1);
  u.append(reading(40));
  await u.poll();
  assert.equal(u.usageMessages().length, 1, 'the same values are not news');
  u.append(reading(41)); u.append(reading(42));
  await u.poll();
  assert.equal(u.usageMessages().length, 2);
  assert.equal(u.usageMessages().at(-1)!.type === 'usage' && u.usageMessages().at(-1)!.weekly.used, 0.42, 'the newest of the new ones');
});

test('every usage message it sends passes the contract\'s check, whatever the status line gave: the control plane drops one with a share outside 0 to 1', async (t) => {
  for (const percent of [0, 0.0001, 41.2, 99.9999, 100, 100.0001, 250]) {
    const u = setup(); t.after(() => { u.usage.close(); });
    u.append({ seven_day: win(percent), five_hour: win(percent, WEEK_END + 0.5) });
    await u.poll();
    const m = u.usageMessages()[0]!;
    const parsed = parseRunnerLine(encodeRunnerLine({ v: 1, id: 'u1', ...m } as FromRunner).trimEnd(), 'runner');
    assert.equal(parsed.ok, true, `${percent} percent`);
  }
});

test('lines from sessions that run at once go up and down: only a rise above the highest reading counts, and the reading sent is that highest', async (t) => {
  const u = setup(); t.after(() => { u.usage.close(); });
  u.state.running = [1]; u.usage.start(1, 1);
  u.append(reading(40)); u.append(reading(38)); await u.poll(); // 38 is a session that has not seen the newest answer
  u.append(reading(42)); u.append(reading(41)); await u.poll();
  u.append(reading(44)); await u.poll();
  assert.deepEqual(u.usageMessages().map((m) => m.type === 'usage' && m.weekly.used), [0.4, 0.42, 0.44], 'never a lower reading than one already sent');
  assert.equal(u.usage.end(1), 0.04); // 40 to 44, whatever the order of the lines
});

test('lines in one poll in the order 40, 42, 41, 43, 42, 44 are a rise of 0.04, not 0.06', async (t) => {
  const u = setup(); t.after(() => { u.usage.close(); });
  u.state.running = [1]; u.usage.start(1, 1);
  for (const p of [40, 42, 41, 43, 42, 44]) u.append(reading(p));
  await u.poll();
  assert.equal(u.usage.end(1), 0.04);
  assert.equal(u.usage.check().newest?.weekly.used, 0.44);
});

test('each window keeps its highest reading for its reset: a stale line changes neither, and a window that has reset starts again', async (t) => {
  const u = setup(); t.after(() => { u.usage.close(); });
  const five = (p: number, end = WEEK_END - 7_200) => ({ seven_day: win(50), five_hour: win(p, end) });
  u.append(five(100)); u.append(five(60)); u.append({ seven_day: win(50) }); await u.poll(); // the last two know less than the first
  assert.deepEqual(u.usage.check().newest?.fiveHour, { used: 1, resetsAt: '2025-02-06T14:00:00.000Z' });
  assert.equal(u.usageMessages().length, 1);
  u.append(five(20, WEEK_END - 7_200 + 18_000)); await u.poll(); // the next five-hour window
  assert.deepEqual(u.usage.check().newest?.fiveHour, { used: 0.2, resetsAt: '2025-02-06T19:00:00.000Z' });
  u.append(five(100)); await u.poll(); // a session still on the old window
  assert.equal(u.usage.check().newest?.fiveHour?.used, 0.2);
  const w = setup(); t.after(() => { w.usage.close(); });
  w.state.running = [1]; w.usage.start(1, 1);
  w.append({ seven_day: win(90) }); w.append({ seven_day: win(3, WEEK_END + 604_800) }); w.append({ seven_day: win(95) }); w.append({ seven_day: win(4, WEEK_END + 604_800) });
  await w.poll(); // the week has reset: its first reading is where it starts, a stale line of the old week is nothing, and 3 to 4 is a rise
  assert.equal(w.usage.end(1), 0.01);
  assert.deepEqual(w.usage.check().newest?.weekly, { used: 0.04, resetsAt: '2025-02-13T16:00:00.000Z' });
});

test('a negative reading is not a reading: 40, -40, 41 is a rise of 0.01, and no zero is sent', async (t) => {
  const u = setup(); t.after(() => { u.usage.close(); });
  u.state.running = [1]; u.usage.start(1, 1);
  u.append(reading(40)); await u.poll();
  u.append(reading(-40)); await u.poll();
  u.append(reading(41)); await u.poll();
  assert.equal(u.usage.end(1), 0.01);
  assert.deepEqual(u.usageMessages().map((m) => m.type === 'usage' && m.weekly.used), [0.4, 0.41]);
});

test('a rise is split evenly among the sessions that ran since the last reading', async (t) => {
  const u = setup(); t.after(() => { u.usage.close(); });
  u.state.running = [1, 2]; u.usage.start(1, 0.5); u.usage.start(2, 0.5);
  u.append(reading(40)); await u.poll(); // the first reading is the start: it has no rise
  u.append(reading(42)); await u.poll();
  assert.equal(u.usage.end(1), 0.01); assert.equal(u.usage.end(2), 0.01);
});

test('a session that ended since the last reading still has its part of that rise counted among the sessions', async (t) => {
  const u = setup(); t.after(() => { u.usage.close(); });
  u.state.running = [1, 2]; u.usage.start(1, 0.5); u.usage.start(2, 0.5);
  u.append(reading(40)); await u.poll();
  u.state.running = [2]; u.usage.end(1); // 1 ended between the two readings
  u.append(reading(42)); await u.poll();
  assert.equal(u.usage.end(2), 0.01, 'the rise is shared by the two that ran, so 2 has half of it');
});

test('a share that cannot be known is null, not zero: a step that saw no reading while it ran, or ended before one', async (t) => {
  const u = setup(); t.after(() => { u.usage.close(); });
  u.state.running = [1]; u.usage.start(1, 0.5);
  assert.equal(u.usage.end(1), null);
  assert.equal(u.usage.end(99), null, 'a step it never saw');
  u.state.running = [2]; u.usage.start(2, 0.5);
  u.append(reading(40)); await u.poll(); // the first reading of all: nothing to take a rise from
  assert.equal(u.usage.end(2), null);
  u.state.running = [3]; u.usage.start(3, 0.5);
  u.append(reading(40)); await u.poll(); // a reading with no rise is still a reading
  assert.equal(u.usage.end(3), 0);
});

test('a week that resets counts no rise, and a falling share never takes anything away', async (t) => {
  const u = setup(); t.after(() => { u.usage.close(); });
  u.state.running = [1]; u.usage.start(1, 0.5);
  u.append(reading(95)); await u.poll();
  u.append({ seven_day: win(2, WEEK_END + 7 * 86_400) }); await u.poll();
  assert.equal(u.usage.end(1), 0);
});

test('a step at its plan-share budget is stopped and ends over budget, once, and one below it is not', async (t) => {
  const u = setup(); t.after(() => { u.usage.close(); });
  u.state.running = [1, 2]; u.usage.start(1, 0.01); u.usage.start(2, 0.5);
  u.append(reading(40)); await u.poll();
  u.append(reading(40.8)); await u.poll(); // 0.008 split in two: 0.004 each
  assert.deepEqual(u.stopped, []);
  u.append(reading(42.2)); await u.poll(); // 0.014 more: 0.011 for each, which is over the first's budget and far from the second's
  assert.deepEqual(u.stopped, [[1, 'over_budget']]);
  u.append(reading(42.4)); await u.poll();
  assert.deepEqual(u.stopped, [[1, 'over_budget']], 'a step is stopped once');
  assert.equal(u.usage.end(1), 0.012); assert.equal(u.usage.end(2), 0.012);
});

test('a step reaches a budget exactly when its share does, whatever the float error of the readings: 0.40 to 0.42 is 0.01 each for two sessions', async (t) => {
  const u = setup(); t.after(() => { u.usage.close(); });
  u.state.running = [1, 2]; u.usage.start(1, 0.01); u.usage.start(2, 0.01);
  u.append(reading(40)); await u.poll();
  u.append(reading(42)); await u.poll();
  assert.deepEqual(u.stopped, [[1, 'over_budget'], [2, 'over_budget']]);
  assert.equal(u.usage.end(1), 0.01);
});

test('a session that starts after a reading shares the rise to the next one: the start reads the log first, so it has a fresh baseline', async (t) => {
  const u = setup(); t.after(() => { u.usage.close(); });
  u.append(reading(40));
  assert.equal(u.usage.check().newest?.weekly.used, 0.4); // what sessions do at a step's start, before start()
  u.state.running = [1]; u.usage.start(1, 0.5);
  u.append(reading(41)); await u.poll();
  assert.equal(u.usage.end(1), 0.01);
});

test('usage that cannot be read is said so in the log once, sends no reading, and holds new starts, until it can be read again', async (t) => {
  const dir = tempDir();
  const file = join(dir, 'usage.log');
  mkdirSync(file); // a folder where the log should be
  const u = setup(file); t.after(() => { u.usage.close(); });
  assert.equal(u.usage.check().readable, false);
  await u.poll(); await u.poll(); await u.poll();
  assert.deepEqual(u.usageMessages(), [], 'no reading, and above all no reading of zero');
  assert.deepEqual(u.sent.map((m) => m.type), ['notice'], 'one notice for the whole outage, and no reading');
  assert.deepEqual(u.sent[0], { type: 'notice', kind: 'usage_unreadable', key: 'usage', text: "The plan usage log can't be read, so new sessions wait." });
  const warns = u.logged.filter((l) => l.level === 'warn');
  assert.equal(warns.length, 1);
  assert.match(warns[0]!.msg, /cannot be read/); assert.equal(warns[0]!.fields?.['code'], 'ENOTFILE');
  rmSync(file, { recursive: true }); writeFileSync(file, line(reading(30)));
  await u.poll();
  assert.equal(u.usage.check().readable, true);
  assert.equal(u.usageMessages().length, 1);
  assert.deepEqual(u.sent.map((m) => m.type), ['notice', 'usage'], 'the next good reading is what clears the notice');
  assert.equal(u.logged.filter((l) => l.level === 'info' && /can be read again/.test(l.msg)).length, 1);
});

test('a log that is fixed clears the notice with the newest reading, even one equal to the last sent; a second outage is a new notice', async (t) => {
  const u = setup(); t.after(() => { u.usage.close(); });
  u.append(reading(40)); await u.poll();
  assert.deepEqual(u.sent.map((m) => m.type), ['usage']);
  const lines = fs.readFileSync(u.file, 'utf8');
  rmSync(u.file); mkdirSync(u.file); await u.poll(); // the log becomes a folder
  rmSync(u.file, { recursive: true }); writeFileSync(u.file, lines); await u.poll(); // and a log again, holding what it held
  assert.deepEqual(u.sent.map((m) => m.type), ['usage', 'notice', 'usage'], 'the reading is sent again: the control plane clears the notice on it');
  rmSync(u.file); writeFileSync(u.file, 'garbage\n'); await u.poll();
  assert.deepEqual(u.sent.map((m) => m.type), ['usage', 'notice', 'usage', 'notice']);
});

test('sessions that run NO_USAGE_NOTICE_MS with no reading raise one usage_missing notice, and starts go on; a reading clears it, even one equal to the last', async (t) => {
  const u = setup(); t.after(() => { u.usage.close(); });
  const polls = NO_USAGE_NOTICE_MS / USAGE_POLL_MS;
  const notices = () => u.sent.filter((m) => m.type === 'notice');
  for (let i = 0; i < polls + 1; i++) await u.poll(); // no session runs: no notice, however long
  assert.equal(u.sent.length, 0);
  u.state.running = [1];
  for (let i = 0; i < polls - 1; i++) await u.poll();
  assert.deepEqual(notices(), [], 'not before the time');
  await u.poll(); await u.poll();
  assert.deepEqual(notices(), [{ type: 'notice', kind: 'usage_missing', key: 'usage',
    text: `Plan usage is not being read: no reading came in ${NO_USAGE_NOTICE_MS / 60_000} minutes of sessions. The plan-share budgets can't be enforced until one does. Sessions still start.` }], 'once');
  assert.equal(u.usage.check().readable, true, 'no start waits for it');
  u.append(reading(40)); await u.poll();
  assert.deepEqual(u.sent.map((m) => m.type), ['notice', 'usage'], 'the reading clears it');
  for (let i = 0; i < polls; i++) await u.poll();
  u.append(reading(40)); await u.poll(); // a second spell, ended by a reading equal to the last sent
  assert.deepEqual(u.sent.map((m) => m.type), ['notice', 'usage', 'notice', 'usage']);
});

test('a log read at start-up that cannot be read raises the notice at once, and a log that is merely not there yet raises none', async (t) => {
  const file = join(tempDir(), 'usage.log');
  writeFileSync(file, 'garbage\n');
  const u = setup(file); t.after(() => { u.usage.close(); });
  u.usage.check();
  assert.deepEqual(u.sent.map((m) => m.type), ['notice']);
  const none = setup(); t.after(() => { none.usage.close(); });
  none.usage.check();
  assert.deepEqual(none.sent, []);
});

test('a log that holds only lines it cannot read is unreadable too, until a reading comes; one bad line among good ones is not', async (t) => {
  const u = setup(); t.after(() => { u.usage.close(); });
  appendFileSync(u.file, `not json\n${line({ seven_day: win('lots') })}`);
  await u.poll();
  assert.equal(u.usage.check().readable, false);
  assert.deepEqual(u.usageMessages(), []);
  assert.equal(u.logged.filter((l) => l.level === 'warn').length, 1);
  await u.poll(); assert.equal(u.usage.check().readable, false, 'nothing new has made it readable');
  assert.equal(u.logged.filter((l) => l.level === 'warn').length, 1);
  appendFileSync(u.file, `${line(reading(10))}garbage\n${line(reading(11))}`);
  await u.poll();
  assert.equal(u.usage.check().readable, true);
  assert.equal(u.usageMessages().length, 1);
  assert.equal(u.usage.check().newest?.weekly.used, 0.11);
});

test('a log that held only lines it cannot read ends its outage when the log is deleted or emptied, as a log that is not there yet: sessions start, and the newest reading is sent to clear the notice', async (t) => {
  for (const fix of [(f: string) => rmSync(f), (f: string) => writeFileSync(f, '')]) {
    const u = setup(); t.after(() => { u.usage.close(); });
    u.append(reading(40)); await u.poll();
    appendFileSync(u.file, 'garbage\n'); await u.poll();
    assert.equal(u.usage.check().readable, false);
    fix(u.file); await u.poll();
    assert.equal(u.usage.check().readable, true);
    assert.deepEqual(u.sent.map((m) => m.type), ['usage', 'notice', 'usage'], 'the reading again: the control plane clears the notice on it');
    assert.equal(u.logged.filter((l) => l.level === 'info' && /can be read again/.test(l.msg)).length, 1);
    appendFileSync(u.file, 'garbage\n'); await u.poll(); // a later outage is a new one
    assert.deepEqual(u.sent.map((m) => m.type), ['usage', 'notice', 'usage', 'notice']);
  }
});

test('with no reading ever, a log that held only garbage and is deleted is readable again too, and one that is then written is read from its start', async (t) => {
  const u = setup(); t.after(() => { u.usage.close(); });
  writeFileSync(u.file, 'garbage\n'.repeat(5)); await u.poll();
  assert.equal(u.usage.check().readable, false);
  rmSync(u.file); await u.poll();
  assert.equal(u.usage.check().readable, true);
  assert.deepEqual(u.sent.map((m) => m.type), ['notice'], 'no reading to send: the control plane clears the notice when a session starts');
  writeFileSync(u.file, line(reading(10)).repeat(3) + line(reading(11))); await u.poll(); // longer than the old log, so read from its start
  assert.deepEqual(u.usageMessages().map((m) => m.type === 'usage' && m.weekly.used), [0.11]);
});

test('a log that is not there yet, or has lines with no limits, is no usage yet and not an error: nothing is sent and nothing is held', async (t) => {
  const u = setup(); t.after(() => { u.usage.close(); });
  await u.poll();
  assert.deepEqual(u.usage.check(), { newest: null, readable: true });
  appendFileSync(u.file, line(null));
  await u.poll();
  assert.deepEqual(u.usage.check(), { newest: null, readable: true });
  assert.deepEqual(u.sent, []); assert.deepEqual(u.logged, []);
});

test('usage reads only its own log', (t) => {
  const file = log([{ seven_day: win(5) }]);
  const opened: string[] = [];
  const open = fs.openSync;
  t.mock.method(fs, 'openSync', (...args: Parameters<typeof fs.openSync>) => { opened.push(String(args[0])); return open(...args); });
  readUsage(file, 0);
  const u = setup(file);
  u.usage.check(); u.usage.close();
  assert.ok(opened.length >= 2);
  assert.deepEqual([...new Set(opened)], [file]);
});

test('close stops the poll', async () => {
  const u = setup();
  u.usage.close();
  u.append(reading(40));
  await u.poll();
  assert.deepEqual(u.sent, []);
});

// The status line command, the writer of the log.
const STATUS = {
  session_id: 'abc-123', cwd: '/work/task-1/repo', transcript_path: '/home/x/.claude/projects/p/abc-123.jsonl', model: { id: 'claude-opus-5-5' },
  workspace: { current_dir: '/work/task-1/repo' }, cost: { total_cost_usd: 1.2 },
  rate_limits: { five_hour: win(12.3, WEEK_END - 7_200), seven_day: win(41.2), other: { used_percentage: 5, resets_at: 1 } },
};
const NOW = Date.parse('2026-12-16T10:00:00.000Z');

test('the status line command appends only the time, the session and the two windows to the log, prints one short line, and the runner reads it back', () => {
  const file = join(tempDir(), 'usage.log');
  const printed = recordStatus(JSON.stringify(STATUS), file, NOW);
  assert.equal(printed, 'week 41%, 5h 12%');
  const text = fs.readFileSync(file, 'utf8');
  assert.deepEqual(JSON.parse(text), { ts: '2026-12-16T10:00:00.000Z', session_id: 'abc-123',
    rate_limits: { seven_day: win(41.2), five_hour: win(12.3, WEEK_END - 7_200) } });
  assert.ok(!/work|transcript|opus|cost/.test(text), 'nothing else of the input is kept');
  recordStatus(JSON.stringify({ ...STATUS, rate_limits: { seven_day: win(42) } }), file, NOW);
  assert.equal(fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).length, 2);
  const read = readUsage(file, 0);
  assert.deepEqual(read.readings.map((r) => [r.weekly.used, r.fiveHour?.used ?? null]), [[0.412, 0.123], [0.42, null]]);
});

test('the status line command never fails a session: input it cannot read, no limits, or a log it cannot write', () => {
  const file = join(tempDir(), 'usage.log');
  assert.equal(recordStatus('not json', file, NOW), 'plan usage not shown yet');
  assert.equal(recordStatus('[1]', file, NOW), 'plan usage not shown yet');
  assert.equal(recordStatus(JSON.stringify({ session_id: 's' }), file, NOW), 'plan usage not shown yet');
  assert.equal(recordStatus(JSON.stringify({ session_id: 's', rate_limits: {} }), file, NOW), 'plan usage not shown yet');
  assert.equal(fs.existsSync(file), false, 'nothing to log, nothing written');
  assert.equal(recordStatus(JSON.stringify(STATUS), join(tempDir(), 'no-such-folder', 'usage.log'), NOW), 'week 41%, 5h 12%');
  assert.equal(recordStatus(JSON.stringify({ ...STATUS, session_id: 5 }), file, NOW), 'week 41%, 5h 12%');
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).session_id, null, 'a session that is not text is not kept');
});

test('a log at its size cap is moved to <log>.1, in place of the one before, and the reading starts a new log, which the runner reads from its start', (t) => {
  const u = setup(); t.after(() => { u.usage.close(); });
  const file = u.file; const cap = 300;
  for (let i = 0; i < 2; i++) recordStatus(JSON.stringify(STATUS), file, NOW, cap); // a line is about 170 bytes
  const before = fs.statSync(file).size;
  assert.ok(before >= cap, 'the log reached its cap');
  assert.equal(u.usage.check().newest?.weekly.used, 0.412); // read to its end
  recordStatus(JSON.stringify({ ...STATUS, rate_limits: { seven_day: win(43) } }), file, NOW, cap);
  assert.equal(fs.statSync(`${file}.1`).size, before, 'the full log is kept once, as <log>.1');
  assert.equal(fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).length, 1, 'the new log holds the new reading only');
  assert.equal(u.usage.check().newest?.weekly.used, 0.43, 'the runner reads the new log from its start');
  recordStatus(JSON.stringify(STATUS), file, NOW, 1);
  assert.equal(fs.readFileSync(`${file}.1`, 'utf8').split('\n').filter(Boolean).length, 1, 'the next rotation replaces the old one');
  assert.ok(USAGE_LOG_MAX_BYTES >= 1_048_576 && USAGE_LOG_MAX_BYTES <= 64 * 1_048_576, 'a cap of a few MiB: a week of readings, read at start in a moment');
});

test('run as a command, it reads the status from standard input, appends to the log named on its command line, and exits 0', () => {
  const file = join(tempDir(), 'usage.log');
  const out = execFileSync(process.execPath, [fileURLToPath(new URL('../src/statusline.ts', import.meta.url)), file], { input: JSON.stringify(STATUS), encoding: 'utf8' });
  assert.equal(out, 'week 41%, 5h 12%\n');
  assert.equal(readUsage(file, 0).readings.length, 1);
  const bare = execFileSync(process.execPath, [fileURLToPath(new URL('../src/statusline.ts', import.meta.url))], { input: JSON.stringify(STATUS), encoding: 'utf8' });
  assert.equal(bare, 'week 41%, 5h 12%\n', 'with no log named it prints and writes nothing');
});
