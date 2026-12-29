// Fixed statistics for the timing rounds: arithmetic mean with a 95 % Student t interval; paired comparisons as the
// geometric mean of the per-round ratios (mean of ln ratio) with a 95 % t interval, as kevin-fair's quick-compare.

// Two-sided 95 % t quantiles, df 1..30 (df > 30: 1.96).
const T95 = [
  12.706, 4.303, 3.182, 2.776, 2.571, 2.447, 2.365, 2.306, 2.262, 2.228, 2.201,
  2.179, 2.16, 2.145, 2.131, 2.12, 2.11, 2.101, 2.093, 2.086, 2.08, 2.074,
  2.069, 2.064, 2.06, 2.056, 2.052, 2.048, 2.045, 2.042,
];
const t95 = (df: number) => (df < 1 ? Number.NaN : (T95[df - 1] ?? 1.96));

export type MeanCi = { mean: number; half: number; n: number };

export function meanCi(values: number[]): MeanCi {
  const n = values.length;
  const mean = values.reduce((sum, value) => sum + value, 0) / n;
  if (n < 2) return { mean, half: Number.NaN, n };
  const variance =
    values.reduce((sum, value) => sum + (value - mean) ** 2, 0) / (n - 1);
  return { mean, half: t95(n - 1) * Math.sqrt(variance / n), n };
}

export type Ratio = { ratio: number; low: number; high: number; n: number };

/** NEW / BASE per round, pooled as a geometric mean with its 95 % interval. */
export function pairedRatio(base: number[], next: number[]): Ratio {
  const logs = base
    .map((value, index) => Math.log((next[index] ?? Number.NaN) / value))
    .filter(Number.isFinite);
  const { mean, half, n } = meanCi(logs);
  return {
    ratio: Math.exp(mean),
    low: Math.exp(mean - half),
    high: Math.exp(mean + half),
    n,
  };
}

/** "better" / "worse" only when the whole interval is on one side of 1 (lower is better). */
export const verdict = (ratio: Ratio): "better" | "worse" | "no verdict" =>
  ratio.high < 1 ? "better" : ratio.low > 1 ? "worse" : "no verdict";
