// Prototype tier (README "Prototype"): about 60 s (cap 90 s) to orient while trying an idea. It never gives a time
// verdict.
//  - Sizes (S pass) of the rows the change can move: bytes per update and the stored doc, one seeded pass. They are
//    exact, so they decide for the measured input.
//  - Up to 5 paired rounds of thread instructions, DocNode BASE against DocNode NEW, on the short B1 rows the change can
//    move (the B1 rows of the list, else its first row), with the same two warm-up passes as the other tiers and the
//    machine-wide lock. Instructions orient ("ran fewer instructions in this test — orients, does not decide"). The
//    time of the same rounds is shown as a number only, with no verdict, so that no signal is hidden.
//
// usage: node scripts/fair/prototype.ts <base> <new> [--rows "[B1.8],[B1.9]"]
//   <base>, <new>: a git ref of the DocuKit repository or a DocuKit checkout directory.
// env: OUT_DIR (default out/prototype/<date>).
import { mkdirSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { acquireLock } from "./machine.ts";
import { bimodal } from "./publish.ts";
import { med } from "./stats.ts";
import {
  SIZE_COLS,
  W,
  bundle,
  changedFiles,
  log,
  rowsFor,
  runRounds,
  sizeOf,
  sizes,
  treeOf,
  valuesOf,
  type Store,
} from "./quick.ts";

const START = Date.now();
/** Target and cap of the whole command. The instruction rounds stop starting at DEADLINE. */
const TARGET_MS = 60_000,
  CAP_MS = 90_000,
  DEADLINE = START + 75_000;
const MAX_PAIRS = 5;
const args = process.argv.slice(2);
const at = args.indexOf("--rows");
const rowsFlag = at < 0 ? undefined : args.splice(at, 2)[1];
const [baseArg, newArg] = args;
if (!baseArg || !newArg)
  throw new Error(
    'usage: node scripts/fair/prototype.ts <base> <new> [--rows "[B1.8],[B1.9]"]',
  );
const base = treeOf(baseArg),
  next = treeOf(newArg);
const changed = changedFiles(base, next);
const rows = rowsFlag ? rowsFlag.split(",") : rowsFor(changed);
if (rows.length === 0) {
  console.log("No row can move: nothing to measure.");
  process.exit(0);
}
const icRows = rows.filter((r) => r.startsWith("[B1."));
if (icRows.length === 0) icRows.push(rows[0]!);
const stamp = new Date().toISOString().replace(/[:.]/g, "-");
const DIR = resolve(process.env.OUT_DIR ?? `${W}/out/prototype/${stamp}`);
mkdirSync(DIR, { recursive: true });
acquireLock("prototype");
const BASE = "pt-base",
  NEW = "pt-new";
bundle(BASE, base);
bundle(NEW, next);

log(`sizes: ${rows.join(",")}`);
const sized = sizes(`${DIR}/sizes.json`, [BASE, NEW], rows);
log(`instructions, up to ${MAX_PAIRS} pairs: ${icRows.join(",")}`);
const store: Store = new Map();
const run = runRounds(
  `${DIR}/ic.json`,
  [BASE, NEW],
  icRows,
  MAX_PAIRS,
  store,
  0,
  { FAIR_IC: "1", DEADLINE: String(DEADLINE) },
);

const pct = (v: number) => `${v > 0 ? "+" : ""}${v.toFixed(1)} %`;
const out: {
  sizes: Record<string, { base: number; new: number }>;
  instructions: Record<
    string,
    {
      median: number;
      range: [number, number];
      pairs: number;
      timeMedian: number | undefined;
    }
  >;
  elapsedMs?: number;
  capReached?: boolean;
} & Record<string, unknown> = {
  mode: "prototype",
  date: new Date().toISOString(),
  base: { ref: base.label, commit: base.commit },
  new: { ref: next.label, commit: next.commit },
  rows,
  icRows,
  sizes: {},
  instructions: {},
};
console.log(
  `\nPROTOTYPE: ${next.label} (${next.commit}) against ${base.label} (${base.commit}) · orients, does not decide time\n`,
);
console.log("Sizes (exact for the seeded input: they decide for it):\n");
console.log("| Row | Column | BASE | NEW | % |");
console.log("|---|---|---|---|---|");
for (const row of rows) {
  const b = sized.get(row)?.get(BASE),
    n = sized.get(row)?.get(NEW);
  if (!b || !n) {
    console.log(`| ${row} | — | not measured | | |`);
    continue;
  }
  for (const col of SIZE_COLS) {
    const bv = sizeOf(b, col),
      nv = sizeOf(n, col);
    if (!Number.isFinite(bv) || !Number.isFinite(nv) || !bv) continue;
    out.sizes[`${row} ${col}`] = { base: bv, new: nv };
    console.log(
      `| ${row} | ${col} | ${bv.toFixed(1)} | ${nv.toFixed(1)} | ${pct((nv / bv - 1) * 100)} |`,
    );
  }
}

// save and load: the repeated windows (README rule 18); "once": the single window of each process, shown too.
const COLS = [
  ["time", "time"],
  ["save", "saveRep"],
  ["load", "loadRep"],
  ["save once", "encodeTime"],
  ["loadNoGc", "loadNoGc"],
] as const;
/** Per pair (round): NEW / BASE - 1, in %. */
const ratios = (row: string, key: string) => {
  const n = valuesOf(store, row, NEW, key),
    b = valuesOf(store, row, BASE, key);
  const r: number[] = [];
  for (const [round, x] of n) {
    const y = b.get(round);
    if (y) r.push((x / y - 1) * 100);
  }
  return { r, n: [...n.values()], b: [...b.values()] };
};
console.log(
  "\nInstructions, NEW against BASE (per pair; orients, does not decide):\n",
);
console.log(
  "| Row | Column | Instructions (median, range) | Reading | Time (no verdict) | Pairs |",
);
console.log("|---|---|---|---|---|---|");
for (const row of icRows)
  for (const [col, key] of COLS) {
    const ins = ratios(row, `${key} ins`),
      time = ratios(row, `${key} exact`);
    if (!ins.r.length) {
      console.log(`| ${row} | ${col} | no data | | | 0 |`);
      continue;
    }
    const m = med(ins.r),
      lo = Math.min(...ins.r),
      hi = Math.max(...ins.r);
    // Instructions in two groups (a JIT or GC state, seen even with the same tree on both sides) give no direction.
    const twoGroups = !!(bimodal(ins.n) ?? bimodal(ins.b));
    const reading = twoGroups
      ? `⚠ instructions in two groups (alert) — no direction`
      : lo > 0
        ? "ran more instructions in this test — orients, does not decide"
        : hi < 0
          ? "ran fewer instructions in this test — orients, does not decide"
          : "the pairs disagree in sign — orients, does not decide";
    const alert =
      !twoGroups && (bimodal(time.n) || bimodal(time.b))
        ? ` · ⚠ time samples in two groups (alert)`
        : "";
    out.instructions[`${row} ${col}`] = {
      median: m,
      range: [lo, hi],
      pairs: ins.r.length,
      timeMedian: time.r.length ? med(time.r) : undefined,
    };
    console.log(
      `| ${row} | ${col} | ${pct(m)} (${pct(lo)} to ${pct(hi)}) | ${reading}${alert} | ${time.r.length ? pct(med(time.r)) : "—"} | ${ins.r.length} |`,
    );
  }
const elapsed = Date.now() - START;
out.elapsedMs = elapsed;
out.capReached = run.capReached;
writeFileSync(`${DIR}/prototype-summary.json`, JSON.stringify(out, null, 2));
console.log(
  `\n${(elapsed / 1000).toFixed(0)} s (target ${TARGET_MS / 1000} s, cap ${CAP_MS / 1000} s)${elapsed > CAP_MS ? " · ⚠ OVER THE CAP: use fewer rows (--rows)" : ""}${run.capReached ? " · ⚠ busy machine: replacement cap reached" : ""} · for a verdict run quick-compare.ts (per change)`,
);
