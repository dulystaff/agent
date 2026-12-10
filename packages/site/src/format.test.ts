import { expect, it } from 'vitest';
import { clock, httpsOnly, longDay, minutesAgo, passkeyLabel, percent, timeOfDay } from './format';

// The test script sets TZ=UTC.
const now = new Date('2026-12-10T09:12:00Z');
it('clock: a time today, a weekday this week, a date before that', () => {
  expect(clock('2026-12-10T02:14:00Z', now)).toBe('02:14');
  expect(clock('2026-12-09T17:20:00Z', now)).toBe('Wed 17:20');
  expect(clock('2026-12-04T17:20:00Z', now)).toBe('Fri 17:20'); // six days back is still this week
  expect(clock('2026-12-03T17:20:00Z', now)).toBe('3 Dec 17:20'); // seven days back is a date
  expect(clock('2026-12-01T08:00:00Z', now)).toBe('1 Dec 08:00');
  expect(clock('2026-12-11T09:00:00Z', now)).toBe('Fri 09:00'); // a deadline tomorrow
  expect(clock('2026-12-30T09:00:00Z', now)).toBe('30 Dec 09:00'); // far ahead is a date too
  expect(clock('2026-12-10T00:05:00Z', now)).toBe('00:05'); // midnight is 00, never 24
});
it('clock uses the clock that is running when no now is given', () => {
  expect(clock(new Date().toISOString())).toMatch(/^\d\d:\d\d$/);
});
it('timeOfDay', () => expect(timeOfDay('2026-12-10T09:07:12Z')).toBe('09:07:12'));
it('longDay', () => expect(longDay(now)).toBe('Thursday 10 December, 09:12'));
it('minutesAgo', () => {
  expect(minutesAgo('2026-12-10T09:11:40Z', now)).toBe('just now');
  expect(minutesAgo('2026-12-10T09:13:00Z', now)).toBe('just now'); // a clock a little ahead is not "-1 min ago"
  expect(minutesAgo('2026-12-10T09:10:00Z', now)).toBe('2 min ago');
  expect(minutesAgo('2026-12-10T09:10:30Z', now)).toBe('1 min ago');
  expect(minutesAgo('2026-12-10T07:42:00Z', now)).toBe('1 h 30 min ago');
  expect(minutesAgo('2026-12-10T08:12:00Z', now)).toBe('1 h ago');
});
it('percent', () => {
  expect(percent(31)).toBe('31%'); expect(percent(0.4)).toBe('under 1%'); expect(percent(0)).toBe('0%');
  expect(percent(30.6)).toBe('31%'); expect(percent(100)).toBe('100%');
});
it('passkeyLabel', () => {
  expect(passkeyLabel('Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)', 5)).toBe('Face ID');
  expect(passkeyLabel('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)', 5)).toBe('Face ID'); // an iPad
  expect(passkeyLabel('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)', 0)).toBe('Touch ID');
  expect(passkeyLabel('Mozilla/5.0 (Linux; Android 15)', 5)).toBe('your passkey');
});
it('httpsOnly', () => {
  expect(httpsOnly('https://github.com/a/b/pull/12')).toBe('https://github.com/a/b/pull/12');
  for (const bad of ['javascript:alert(1)', 'JAVASCRIPT:alert(1)', 'data:text/html,x', 'http://github.com/', '//evil.test/', 'not a url', '', undefined])
    expect(httpsOnly(bad)).toBeUndefined();
});
