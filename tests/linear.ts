// How the timing tests judge linear time, so a slower or busier machine does not fail them and a pattern that goes quadratic does.
// Test code only. The same shape is timed at two sizes on the same machine, the larger four times the smaller. Linear growth gives a
// ratio of about 4 and quadratic about 16, so RATIO_MAX sits far from both: noise on a shared runner, which reached 2.8 at twice the
// size, cannot pass for quadratic growth. CAP_MS at the larger size is the backstop for a shape that is slow at every size.
// Two choices keep a busy machine, as when other test files run beside this one, from failing a linear shape. CI timed one at 12.6 ms,
// then 153.2 ms, when the machine got busy between the two sizes.
// First, a run is timed by the CPU time of this thread, so time spent waiting for the CPU is not counted. Waiting does not slow two
// sizes alike: a short run can end before the CPU is taken from it, and a long one cannot.
// Second, the sizes take turns: RUNS rounds of one small run and then one large run, and the ratio is the median of the rounds' ratios.
// A stretch that slows the CPU itself, as on a shared core, then slows both runs of a round alike. Only the rounds where it starts and
// ends can be skewed, and the median sets those two aside.
export const RATIO_MAX = 7;
export const CAP_MS = 1_000;
export const RUNS = 5;
// Under this at the larger size, a ratio is mostly timer and garbage collector noise: a shape that fast is judged by the cap alone.
// A shared CI runner gave 0.8 ms then 6.1 ms (7.5 times) on a linear shape, so 5 ms was too low; a quadratic shape at 1 MB takes seconds.
export const NOISE_MS = 20;

const cpu = () => { const u = process.threadCpuUsage(); return (u.user + u.system) / 1_000; }; // ms
const timed = (run: () => void): number => { const t = cpu(); run(); return cpu() - t; };

// small and large are the fastest run of each size, in ms of CPU time; ratio is the median round's.
export interface Linearity { small: number; large: number; ratio: number; problem: string | null }
// make(k) builds the shape at k times a size; the larger is four times the smaller. The inputs are made before the clock starts.
export function linearity<T>(make: (k: number) => T, run: (input: T) => void, small: number, large = 4 * small): Linearity {
  const [a, b] = [make(small), make(large)];
  const rounds = Array.from({ length: RUNS }, () => [timed(() => run(a)), timed(() => run(b))] as const);
  const [ms1, ms2] = [Math.min(...rounds.map((r) => r[0])), Math.min(...rounds.map((r) => r[1]))];
  const ratio = rounds.map(([s, l]) => l / s).sort((x, y) => x - y)[RUNS >> 1]!;
  const said = `${ms1.toFixed(1)} ms, then ${ms2.toFixed(1)} ms at ${(large / small).toFixed(0)} times the size, each its fastest run; `
    + `the median round took ${ratio.toFixed(2)} times as long`;
  const problem = ms2 >= CAP_MS ? `${said}, and the large run is over the ${CAP_MS} ms cap`
    : ms2 >= NOISE_MS && ratio > RATIO_MAX ? `${said}, over ${RATIO_MAX}: not linear` : null;
  return { small: ms1, large: ms2, ratio, problem };
}
