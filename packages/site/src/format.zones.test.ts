import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { clock, longDay, timeOfDay } from './format';

// The test script runs with TZ=UTC, which hides every time-zone and DST mistake. Each block below runs under a real
// zone: the guard test proves the zone took hold, so a worker that ignored TZ would fail here instead of passing by luck.
const inZone = (tz: string, offsetMinutes: number, cases: () => void) =>
  describe(tz, () => {
    let before: string | undefined;
    beforeAll(() => { before = process.env.TZ; process.env.TZ = tz; });
    afterAll(() => { if (before === undefined) delete process.env.TZ; else process.env.TZ = before; });
    it('is really in force', () => expect(new Date('2026-12-10T12:00:00Z').getTimezoneOffset()).toBe(offsetMinutes));
    cases();
  });

// Paris: UTC+1 in winter, UTC+2 in summer. 2026-03-29 has 23 hours, 2026-10-25 has 25.
inZone('Europe/Paris', -60, () => {
  const now = new Date('2026-12-10T08:12:00Z'); // 09:12 in Paris
  it('shows local times, not UTC', () => {
    expect(timeOfDay('2026-12-10T09:07:12Z')).toBe('10:07:12');
    expect(longDay(now)).toBe('Thursday 10 December, 09:12');
    expect(clock('2026-12-10T01:14:00Z', now)).toBe('02:14');
  });
  it('a time whose local date differs from its UTC date is judged by the local date', () => {
    expect(clock('2026-12-09T23:30:00Z', now)).toBe('00:30'); // 00:30 today in Paris, yesterday in UTC
    expect(clock('2026-12-10T23:30:00Z', now)).toBe('Fri 00:30'); // tomorrow in Paris, today in UTC
  });
  it('23 hours back on the previous local day is a weekday, not a bare time', () => {
    expect(clock('2026-12-09T09:12:00Z', now)).toBe('Wed 10:12'); // exactly 23 h before now
  });
  it('the 23-hour spring-forward day: a time 23 h back is still yesterday', () => {
    const sunNoon = new Date('2026-03-29T10:00:00Z'); // 12:00 CEST
    expect(clock('2026-03-28T11:00:00Z', sunNoon)).toBe('Sat 12:00'); // 12:00 CET the day before, 23 h earlier
  });
  it('the 25-hour fall-back day: a time 24 h back is still today', () => {
    const sunLate = new Date('2026-10-25T22:30:00Z'); // 23:30 CET
    expect(clock('2026-10-24T22:30:00Z', sunLate)).toBe('00:30'); // 00:30 CEST the same day, 24 h earlier
  });
  it('a week across the spring change is seven days, not six and a bit', () => {
    const mon = new Date('2026-03-30T21:00:00Z'); // 23:00 CEST
    expect(clock('2026-03-23T22:00:00Z', mon)).toBe('23 Mar 23:00'); // 23:00 CET, 167 h earlier
    expect(clock('2026-03-24T22:00:00Z', mon)).toBe('Tue 23:00'); // six days
  });
});

// New York: UTC-5 in winter, UTC-4 in summer. 2026-03-08 has 23 hours, 2026-11-01 has 25.
inZone('America/New_York', 300, () => {
  const now = new Date('2026-12-10T14:12:00Z'); // 09:12 in New York
  it('shows local times, not UTC', () => {
    expect(timeOfDay('2026-12-10T09:07:12Z')).toBe('04:07:12');
    expect(longDay(now)).toBe('Thursday 10 December, 09:12');
  });
  it('a time late yesterday in New York that is still today in UTC is yesterday', () => {
    expect(clock('2026-12-10T03:30:00Z', now)).toBe('Wed 22:30');
  });
  it('the 23-hour spring-forward day: a time 23 h back is still yesterday', () => {
    const sunNoon = new Date('2026-03-08T16:00:00Z'); // 12:00 EDT
    expect(clock('2026-03-07T17:00:00Z', sunNoon)).toBe('Sat 12:00'); // 12:00 EST the day before
  });
  it('the 25-hour fall-back day: a time 24 h back is still today', () => {
    const sunLate = new Date('2026-11-02T04:30:00Z'); // 23:30 EST on Sunday 1 Nov
    expect(clock('2026-11-01T04:30:00Z', sunLate)).toBe('00:30'); // 00:30 EDT the same day, 24 h earlier
  });
});
