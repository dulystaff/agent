// The runner's time and timers, one interface so tests can move time by hand (test/helpers.ts, testClock).
export interface Clock {
  now(): number;
  every(ms: number, f: () => unknown): () => void; // calls f every ms until the returned function is called; f never rejects
  after(ms: number, f: () => unknown): () => void; // calls f once after ms, unless the returned function is called first
}

export const systemClock: Clock = {
  now: () => Date.now(),
  every: (ms, f) => { const t = setInterval(f, ms); return () => clearInterval(t); },
  after: (ms, f) => { const t = setTimeout(f, ms); return () => clearTimeout(t); },
};
