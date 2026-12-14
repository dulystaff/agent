// How the timing tests judge linear time, so a slower machine does not fail them and a pattern that goes quadratic does. Test code only.
// The same shape is timed at two sizes on the same machine, each the fastest of RUNS runs, the larger four times the smaller. Linear
// growth gives a ratio of about 4 and quadratic about 16, so RATIO_MAX sits far from both: noise on a shared runner, which reached 2.8
// at twice the size, cannot pass for quadratic growth. A slow machine slows both sizes alike. CAP_MS at the larger size is the backstop
// for a shape that is slow at every size.
export const RATIO_MAX = 7;
export const CAP_MS = 1_000;
export const RUNS = 5;
// Under this at the larger size, a ratio is mostly timer and garbage collector noise: a shape that fast is judged by the cap alone.
// A shared CI runner gave 0.8 ms then 6.1 ms (7.5 times) on a linear shape, so 5 ms was too low; a quadratic shape at 1 MB takes seconds.
export const NOISE_MS = 20;

const fastest = (run: () => void): number => Math.min(...Array.from({ length: RUNS }, () => { const t = performance.now(); run(); return performance.now() - t; }));

export interface Linearity { small: number; large: number; ratio: number; problem: string | null }
// make(k) builds the shape at k times a size; the larger is four times the smaller. The inputs are made before the clock starts.
export function linearity<T>(make: (k: number) => T, run: (input: T) => void, small: number, large = 4 * small): Linearity {
  const [a, b] = [make(small), make(large)];
  const [ms1, ms2] = [fastest(() => run(a)), fastest(() => run(b))];
  const ratio = ms2 / ms1;
  const said = `${ms1.toFixed(1)} ms, then ${ms2.toFixed(1)} ms at ${(large / small).toFixed(0)} times the size: ${ratio.toFixed(2)} times`;
  const problem = ms2 >= CAP_MS ? `${said}, over the ${CAP_MS} ms cap`
    : ms2 >= NOISE_MS && ratio > RATIO_MAX ? `${said}, over ${RATIO_MAX}: not linear` : null;
  return { small: ms1, large: ms2, ratio, problem };
}
