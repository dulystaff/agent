import { ACTIVE_TICK_MS } from '../../src/constants.ts';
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

// Time passing as the real timer sees it: a control tick every ACTIVE_TICK_MS. One clock.advance by more than ACTIVE_GAP_MAX_MS
// is a sleep, and the active clock counts it as at most that gap.
export function runActive(clock: FakeClock, control: { tick(): void }, ms: number): void {
  for (let left = ms; left > 0; left -= ACTIVE_TICK_MS) { clock.advance(Math.min(left, ACTIVE_TICK_MS)); control.tick(); }
}
