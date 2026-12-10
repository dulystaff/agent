import type { Clock } from '../../src/ports.ts';

export type FakeClock = Clock & { advance(ms: number): void; set(iso: string): void };

export function fakeClock(start: number = Date.parse('2026-12-10T14:00:00Z')): FakeClock {
  let t = start;
  return {
    now: () => t,
    advance(ms) { t += ms; },
    set(iso) {
      const ms = Date.parse(iso);
      if (Number.isNaN(ms)) throw new Error(`fakeClock.set: not a time: ${iso}`);
      t = ms;
    },
  };
}
