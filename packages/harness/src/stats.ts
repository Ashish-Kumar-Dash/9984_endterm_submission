/** Rates with uncertainty (§11.9): Wilson 95 % intervals; zero failures in N → rule-of-three upper bound 3/N. */
export const Z95 = 1.959963984540054;

export function wilson(k: number, n: number, z = Z95): [number, number] {
  if (!Number.isInteger(k) || !Number.isInteger(n) || n < 0 || k < 0 || k > n) throw new Error(`invalid counts k=${k} n=${n}`);
  if (n === 0) return [0, 1];
  const p = k / n, z2 = z * z, d = 1 + z2 / n;
  const c = (p + z2 / (2 * n)) / d;
  const h = (z * Math.sqrt((p * (1 - p)) / n + z2 / (4 * n * n))) / d;
  return [Math.max(0, c - h), Math.min(1, c + h)];
}
export const ruleOfThree = (n: number): number => (n > 0 ? Math.min(1, 3 / n) : 1);

export interface Rate { k: number; n: number; p: number | null; lo: number; hi: number; zero_upper?: number }
export function rate(k: number, n: number): Rate {
  const [lo, hi] = wilson(k, n);
  return { k, n, p: n ? k / n : null, lo, hi, ...(k === 0 && n > 0 ? { zero_upper: ruleOfThree(n) } : {}) };
}
const pct = (x: number) => `${(100 * x).toFixed(1)}%`;
/** "3/120 = 2.5% [0.9%, 7.1%]"; zero → "0/120 (≤ 2.5%, rule of three)". Never "proves secure". */
export function fmtRate(r: Rate): string {
  if (r.n === 0) return 'n/a (0 cases)';
  if (r.k === 0) return `0/${r.n} (≤ ${pct(r.zero_upper!)}, rule of three)`;
  return `${r.k}/${r.n} = ${pct(r.p!)} [${pct(r.lo)}, ${pct(r.hi)}]`;
}
