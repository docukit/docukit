// What a table or a summary may publish, and how it says it (README rules 7, 13 and 16): the relevance of every row and
// column, the margin a verdict needs in each tier, the bimodality alert and the short warning of a cell. Shared by
// compare.ts, ic-compare.ts, quick-compare.ts, quick-table.ts and summary-table.ts, so they all follow the same rules.

export type Rel = "hi" | "mid" | "lo";
/** Row -> short description for the artifact's tables, and its relevance. */
export const ROW_TEXT: Record<string, [string, Rel]> = {
  "[B4]": ["edit a real paper (260,000 edits)", "hi"],
  "[B1.1]": ["type at the end", "mid"],
  "[B1.2]": ["paste a text", "mid"],
  "[B1.3]": ["type backwards", "lo"],
  "[B1.4]": ["random letters", "mid"],
  "[B1.5]": ["random words", "mid"],
  "[B1.6]": ["paste and delete everything", "mid"],
  "[B1.7]": ["random inserts and deletes", "mid"],
  "[B2.1]": ["two type at the start at once", "lo"],
  "[B2.2]": ["two type random letters", "mid"],
  "[B2.3]": ["two type random words", "mid"],
  "[B2.4]": ["two insert and delete", "mid"],
  "[B3.5]": ["465 type text at once", "mid"],
  "[B1.8]": ["append numbers", "lo"],
  "[B1.9]": ["paste a list", "lo"],
  "[B1.10]": ["prepend numbers", "lo"],
  "[B1.11]": ["random numbers", "lo"],
  "[B3.1]": ["465 write a number", "lo"],
  "[B3.2]": ["465 write an object", "lo"],
  "[B3.3]": ["465 write a string", "lo"],
  "[B3.4]": ["465 insert into a list", "lo"],
  "[G1.8]": ["append numbers, fair", "lo"],
  "[G1.9]": ["paste a list, fair", "lo"],
};
/** Column key (any of the names the scripts use) -> relevance. */
const COL_REL: Record<string, Rel> = {
  bytes: "hi",
  doc: "hi",
  docGzip: "hi",
  docRaw: "hi",
  load: "hi",
  loadNoGc: "hi",
  mem: "mid",
  memFair: "mid",
  time: "mid",
  save: "lo",
  saveOnce: "lo",
  loadKevin: "lo",
};
const RANK: Record<Rel, number> = { hi: 2, mid: 1, lo: 0 };
/** "[B1.8] Append N numbers" or "[B1.8]" -> "[B1.8]". */
const shortRow = (row: string) => row.slice(0, row.indexOf("]") + 1);
/** A cell's relevance: the lower of its row's and its column's. */
export function relevance(row: string, col: string): Rel {
  const r = ROW_TEXT[shortRow(row)]?.[1] ?? "lo";
  const c = COL_REL[col] ?? "lo";
  return RANK[r] <= RANK[c] ? r : c;
}

/** Half the width of an interval, in points: the "±N" of a cell. */
export const marginOf = (ci: [number, number]) => (ci[1] - ci[0]) / 2;
/** Per change: a verdict needs a margin of at most ±5 points (±3 is the goal). */
export const CHANGE_MARGIN = 5;
/** Full method: ±2 points for high-relevance timing cells, ±5 for the rest. */
export const fullMargin = (row: string, col: string) =>
  relevance(row, col) === "hi" ? 2 : 5;
export const flagMargin = (limit: number) => `margin above ±${limit} points`;

/**
 * Bimodality alert (README rule 13): sorted samples with a jump larger than 30 % of the median between two neighbours,
 * and at least 10 % of the samples on each side. An alert to look at, never a veto and never a cause.
 */
export function bimodal(values: number[]) {
  const s = values.filter((v) => Number.isFinite(v)).sort((a, b) => a - b);
  const n = s.length;
  if (n < 4) return undefined;
  const median = n % 2 ? s[(n - 1) / 2]! : (s[n / 2 - 1]! + s[n / 2]!) / 2;
  const side = Math.ceil(0.1 * n);
  let best: { low: number; high: number; jumpPct: number } | undefined;
  for (let i = side; i <= n - side; i++) {
    const jumpPct = ((s[i]! - s[i - 1]!) / Math.abs(median)) * 100;
    if (jumpPct > 30 && (!best || jumpPct > best.jumpPct))
      best = { low: i, high: n - i, jumpPct };
  }
  return best;
}
export const FLAG_BIMODAL = "bimodal samples (alert)";

export const NO_VERDICT_UNPAIRED = "no verdict: unpaired reference";
export const CLEAN = "Clean measurement";

/**
 * The short warning of a cell, or undefined when noise does not change its reading. It names a cause only when the
 * benchmark has evidence for it (the GC pass, the replacement cap, the pairing check).
 */
export function warningOf(c: {
  outcome: string;
  ci?: [number, number] | undefined;
  flags?: string[] | undefined;
  qualifier?: string | undefined;
}) {
  const parts: string[] = [];
  const m = c.ci ? Math.ceil(marginOf(c.ci)) : undefined;
  if (c.outcome === "inconclusive")
    parts.push(`⚠ No verdict · margin ±${m} points`);
  else if (c.outcome === "no verdict: A/B drift")
    parts.push("⚠ No verdict · runs A and B disagree");
  else if (c.outcome === "no verdict: busy machine")
    parts.push("⚠ No verdict · busy machine (replacement cap reached)");
  else if (c.outcome === NO_VERDICT_UNPAIRED)
    parts.push("⚠ No verdict · the reference was not measured in the same run");
  else if (c.qualifier && (c.outcome === "better" || c.outcome === "worse"))
    parts.push(
      c.outcome === "better"
        ? "⚠ Better in this sequence · the gap depends on where the GC lands"
        : "⚠ Worse in this sequence · the gap depends on where the GC lands",
    );
  if (c.flags?.includes(FLAG_BIMODAL))
    parts.push("⚠ Samples in two groups (alert, no confirmed cause)");
  return parts.length ? parts.join(" · ") : undefined;
}
