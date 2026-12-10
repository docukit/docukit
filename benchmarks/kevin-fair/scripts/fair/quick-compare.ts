// Per-change tier (README "Per change"): the default way to check a DocNode change, 3-5 minutes. The full method
// (docnode-compare.ts, all.ts) is for important changes, when asked, and to close a milestone.
//
// What it does, and why it stays honest:
//  - Rows: only the rows the change can move, picked from the files it changes (quick.ts rowsFor). `--rows` overrides.
//  - The machine-wide lock (machine.ts) for the whole command, so no other benchmark runs between its looks.
//  - Sizes (S pass): bytes per update and stored doc, one seeded pass, exact for that input.
//  - Time (T pass): paired BASE/NEW rounds, no forced GC, no waiting for a quiet machine: every round runs BASE and NEW
//    one after the other (run.ts alternates their order) and the statistic uses each round's pair, so load that hits
//    both cancels out. run.ts replaces a whole paired block when its fixed rule says so (README rule 10).
//  - Looks at 10, 20 and 40 pairs, with 99 %, 99 % and 97 % intervals, so that looking three times does not make a
//    wrong verdict much more likely than one look. A cell decides only when its interval is wholly beyond -2 % / +2 %
//    (better / worse) or wholly inside +-2 % (same) AND its margin is at most +-5 points. Rows whose cells are all
//    decided leave the next looks. An undecided cell says how far its interval reaches.
//  - The same two warm-up passes as the full method (one pass left code unoptimized: B1.9 save +129 %).
//  - Statistic: the mean of ln(NEW / BASE) over two-round blocks (a block holds both orders), Student t interval.
//  - Instructions: after the time rounds, 10 paired rounds count the thread's instructions (FAIR_IC=1). The verdict is
//    "better" / "worse" / "same" only when time and instructions agree; otherwise both readings are shown.
//  - Bimodality alert (README rule 13) on every time cell; it never changes the verdict.
//  - Save and load decide with the repeated windows (saveRep, loadRep: the mean of up to 50 runs in each process,
//    README rule 18). The upstream save window (encodeTime) and the single load window (loadNoGc) are shown only.
//
// usage: node scripts/fair/quick-compare.ts <base> <new> [--rows "[B1.8],[B3.1]"] [--smoke]
//   <base>, <new>: a git ref of the DocuKit repository (a branch, a tag, a commit) or a DocuKit checkout directory.
// env: OUT_DIR (default out/quick-compare/<date>), FAIR_WARM (2).
// Writes OUT_DIR/quick-summary.json and adds every cell to out/measured.json (date, commit, mode, rounds, interval,
// spread, load), which the artifact's "updated" column reads.
import { mkdirSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";

import { Ledger } from "./files.ts";
import { acquireLock, machineState } from "./machine.ts";
import {
  CHANGE_MARGIN,
  CLEAN,
  FLAG_BIMODAL,
  bimodal,
  flagMargin,
  marginOf,
  warningOf,
} from "./publish.ts";
import { med } from "./stats.ts";
import {
  SIZE_COLS,
  W,
  bundle,
  changedFiles,
  log,
  outcomeOf,
  paired,
  rowsFor,
  runRounds as runPaired,
  sizeOf,
  sizes,
  treeOf,
  valuesOf,
  TINY_MS,
  type Store,
} from "./quick.ts";

const args = process.argv.slice(2);
const flag = (name: string) => {
  const at = args.indexOf(name);
  return at < 0 ? undefined : args.splice(at, 2)[1];
};
const rowsFlag = flag("--rows");
// --smoke: proves the command works (4 pairs = 2 blocks, the fewest the statistic needs; 4 instruction rounds); prints "not a result" and writes no ledger.
const smokeAt = args.indexOf("--smoke");
const SMOKE = smokeAt >= 0;
if (SMOKE) args.splice(smokeAt, 1);
const [baseArg, newArg] = args;
if (!baseArg || !newArg)
  throw new Error(
    'usage: node scripts/fair/quick-compare.ts <base> <new> [--rows "[B1.8],[B3.1]"]',
  );

/** Deciding columns: name, time key and instruction key. save and load are the repeated windows (README rule 18). */
const COLS = [
  ["time", "time exact", "time ins"],
  ["save", "saveRep exact", "saveRep ins"],
  ["load", "loadRep exact", "loadRep ins"],
] as const;
/** Shown only, never a verdict: the upstream save window and the single load window of each process. */
const SECONDARY = [
  ["save once", "encodeTime exact"],
  ["loadNoGc", "loadNoGc exact"],
] as const;
/** Repetitions per process of the repeated windows (recorded by the harness). */
const COUNTS = [
  ["save", "saveRep count"],
  ["load", "loadRep count"],
] as const;
/** Rounds of the instruction pass. */
const IC_ROUNDS = SMOKE ? 4 : 10;
/** Cumulative pairs of each look, and the interval level used there. */
const LOOKS = SMOKE
  ? [{ rounds: 4, level: 0.99 }]
  : [
      { rounds: 10, level: 0.99 },
      { rounds: 20, level: 0.99 },
      { rounds: 40, level: 0.97 },
    ];
const base = treeOf(baseArg);
const next = treeOf(newArg);
const changed = changedFiles(base, next);
const rows = rowsFlag ? rowsFlag.split(",") : rowsFor(changed);
log(
  `changed: ${changed.length ? changed.join(", ") : "nothing in packages/docnode/src"}`,
);
if (rows.length === 0) {
  console.log("\nNo row can move: nothing to measure.");
  process.exit(0);
}
log(`rows: ${rows.join(",")}`);

const stamp = new Date().toISOString().replace(/[:.]/g, "-");
const DIR = resolve(process.env.OUT_DIR ?? `${W}/out/quick-compare/${stamp}`);
mkdirSync(DIR, { recursive: true });
// The lock first: the bundles below have fixed names that another session's run would overwrite.
acquireLock("quick-compare");
const machineStart = machineState();
const BASE = "qc-base",
  NEW = "qc-new";
bundle(BASE, base);
bundle(NEW, next);

// Sizes: exact for the seeded input.
log(`sizes: ${rows.join(",")}`);
const sized = sizes(`${DIR}/sizes.json`, [BASE, NEW], rows);
const sizeCells: Record<
  string,
  Record<string, { base: number; new: number; pct: number; verdict: string }>
> = {};
for (const row of rows) {
  const b = sized.get(row)?.get(BASE),
    n = sized.get(row)?.get(NEW);
  if (!b || !n) continue;
  for (const col of SIZE_COLS) {
    const bv = sizeOf(b, col),
      nv = sizeOf(n, col);
    if (!Number.isFinite(bv) || !Number.isFinite(nv) || !bv) continue;
    const pct = (nv / bv - 1) * 100;
    (sizeCells[row] ??= {})[col] = {
      base: bv,
      new: nv,
      pct,
      verdict: outcomeOf([pct, pct]),
    };
  }
}

const samples: Store = new Map();
/** The same for the instruction pass. */
const icSamples: Store = new Map();
const loads: number[] = [];
let replaced = 0;
let capReached = false;
let done = 0;
let active = [...rows];
type Cell = {
  verdict: string;
  pct: number;
  ci: [number, number];
  level: number;
  rounds: number;
  baseMs: number;
  newMs: number;
  spread: number;
  maxLoad: number;
  flags: string[];
};
const cells: Record<string, Record<string, Cell>> = {};
const secondaryCells: Record<string, Record<string, Cell>> = {};
const icCells: Record<string, Record<string, Cell>> = {};

/**
 * The cell of one row and column from the samples so far. `time`: the time pass, where two means under 0.1 ms give no
 * outcome, a margin above ±5 points gives no verdict, and the bimodality alert is checked.
 */
function judgeCell(
  store: Store,
  row: string,
  key: string,
  level: number,
  time: boolean,
): Cell | undefined {
  const nv = valuesOf(store, row, NEW, key),
    bv = valuesOf(store, row, BASE, key);
  const p = paired(nv, bv, level);
  if (!p) return undefined;
  const roundLoads = (store.get(row)?.get(NEW) ?? []).map((s) => s.load1min);
  const flags: string[] = [];
  let verdict =
    time && p.refMean < TINY_MS && p.libMean < TINY_MS
      ? "no outcome (both < 0.1 ms)"
      : outcomeOf(p.ci);
  if (time) {
    if (verdict !== "inconclusive" && marginOf(p.ci) > CHANGE_MARGIN) {
      verdict = "inconclusive";
      flags.push(flagMargin(CHANGE_MARGIN));
    }
    if (bimodal([...nv.values()]) || bimodal([...bv.values()]))
      flags.push(FLAG_BIMODAL);
    if (capReached && verdict !== "no outcome (both < 0.1 ms)")
      verdict = "no verdict: busy machine";
  }
  return {
    verdict,
    pct: p.pct,
    ci: p.ci,
    level,
    rounds: p.rounds,
    baseMs: p.refMean,
    newMs: p.libMean,
    spread: p.spread,
    maxLoad: Math.max(...roundLoads),
    flags,
  };
}
const decided = (c: Cell | undefined) =>
  !!c && c.verdict !== "inconclusive" && !c.verdict.startsWith("no verdict");

/** Runs `count` paired rounds of `list` (`ic`: the instruction pass, apart from the time pass as in the full method). */
function runRounds(
  out: string,
  list: string[],
  count: number,
  store: Store,
  offset: number,
  ic: boolean,
) {
  const r = runPaired(out, [BASE, NEW], list, count, store, offset, {
    FAIR_IC: ic ? "1" : "0",
  });
  replaced += r.replaced;
  if (r.capReached) {
    capReached = true;
    log(
      "WARNING: run.ts reached its block-replacement cap (busy machine): no cell of this check decides",
    );
  }
  if (!ic) loads.push(...r.loads);
}

for (const look of LOOKS) {
  log(`pairs ${done + 1}-${look.rounds}: ${active.join(",")}`);
  runRounds(
    `${DIR}/look-${look.rounds}.json`,
    active,
    look.rounds - done,
    samples,
    done,
    false,
  );
  done = look.rounds;
  for (const row of active) {
    const byCol = (cells[row] ??= {});
    for (const [col, key] of COLS) {
      const cell = judgeCell(samples, row, key, look.level, true);
      if (cell) byCol[col] = cell;
    }
  }
  for (const row of active) {
    const byCol = (secondaryCells[row] ??= {});
    for (const [col, key] of SECONDARY) {
      const cell = judgeCell(samples, row, key, look.level, true);
      if (cell)
        byCol[col] = {
          ...cell,
          verdict: cell.verdict.startsWith("no outcome")
            ? cell.verdict
            : "shown only",
        };
    }
  }
  if (capReached) break;
  active = active.filter(
    (row) =>
      samples.has(row) && !COLS.every(([col]) => decided(cells[row]?.[col])),
  );
  if (active.length === 0) break;
}

// Instructions: the thread's instruction count does not move with the machine's load, so a few rounds give a narrow
// interval where time cannot. A cell is "better" / "worse" / "same" only when time and instructions agree.
const measured = rows.filter((row) => samples.has(row));
if (measured.length > 0 && !capReached) {
  log(`instructions, ${IC_ROUNDS} rounds: ${measured.join(",")}`);
  runRounds(`${DIR}/ic.json`, measured, IC_ROUNDS, icSamples, 0, true);
  for (const row of measured) {
    const byCol: Record<string, Cell> = {};
    icCells[row] = byCol;
    for (const [col, , icKey] of COLS) {
      const cell = judgeCell(icSamples, row, icKey, 0.95, false);
      if (cell) byCol[col] = cell;
    }
  }
}

/** One verdict from time and instructions. */
function verdictOf(time: Cell | undefined, ins: Cell | undefined) {
  if (!time) return "no data";
  if (time.verdict.startsWith("no ")) return time.verdict;
  if (time.verdict === ins?.verdict && time.verdict !== "inconclusive")
    return time.verdict;
  return "inconclusive";
}

const date = new Date().toISOString();
const loadMedian = loads.length ? med(loads) : 0;
const warm = Number(process.env.FAIR_WARM ?? 2);
const machineEnd = machineState();
const results: Record<string, Record<string, unknown>> = {};
for (const row of rows)
  for (const [col] of COLS) {
    const time = cells[row]?.[col];
    if (!time) continue;
    const ins = icCells[row]?.[col];
    (results[row] ??= {})[col] = { verdict: verdictOf(time, ins), time, ins };
  }
/** Repetitions per process: min and max over every sample of the row (BASE and NEW). */
const repetitions: Record<string, Record<string, [number, number]>> = {};
for (const row of rows)
  for (const [col, key] of COUNTS) {
    const all = [NEW, BASE].flatMap((l) => [
      ...valuesOf(samples, row, l, key).values(),
    ]);
    if (all.length)
      (repetitions[row] ??= {})[col] = [Math.min(...all), Math.max(...all)];
  }
const summary = {
  mode: "per change",
  date,
  base: { ref: base.label, commit: base.commit },
  new: { ref: next.label, commit: next.commit },
  changed,
  rows,
  warm,
  icRounds: IC_ROUNDS,
  load: { median: loadMedian, max: loads.length ? Math.max(...loads) : 0 },
  machine: { start: machineStart, end: machineEnd },
  replacedBlocks: replaced,
  capReached,
  sizes: sizeCells,
  cells: results,
  repetitions,
  secondary: secondaryCells,
};
writeFileSync(`${DIR}/quick-summary.json`, JSON.stringify(summary, null, 2));

// The ledger of the artifact's "updated" column: the latest measurement of each row and column.
const ledgerFile = `${W}/out/measured.json`;
const ledger = Ledger.readIf(ledgerFile) ?? {};
for (const [row, byCol] of Object.entries(cells))
  for (const [col, c] of Object.entries(byCol)) {
    const ins = icCells[row]?.[col];
    (ledger[row] ??= {})[col] = {
      date,
      mode: "per change",
      key: COLS.find(([name]) => name === col)?.[1],
      base: base.commit,
      new: next.commit,
      verdict: verdictOf(c, ins),
      time: {
        verdict: c.verdict,
        pct: c.pct,
        ci: c.ci,
        level: c.level,
        rounds: c.rounds,
        spread: c.spread,
        flags: c.flags,
      },
      ins: ins && {
        verdict: ins.verdict,
        pct: ins.pct,
        ci: ins.ci,
        rounds: ins.rounds,
        spread: ins.spread,
      },
      loadMedian,
      maxLoad: c.maxLoad,
      warm,
    };
  }
if (!SMOKE) writeFileSync(ledgerFile, JSON.stringify(ledger, null, 2));

const pct = (v: number) => `${v > 0 ? "+" : ""}${v.toFixed(1)} %`;
/** A reading of one cell: its change when decided, else how far it can have moved or which way it leans. */
const reading = (c: Cell | undefined) => {
  if (!c) return "no data";
  if (c.verdict === "better" || c.verdict === "worse")
    return `${c.verdict} ${pct(c.pct)}`;
  if (c.verdict !== "inconclusive") return c.verdict;
  const [lo, hi] = c.ci;
  if (lo <= 0 && hi >= 0)
    return `no change beyond ±${Math.ceil(Math.max(-lo, hi))} %`;
  return lo > 0
    ? `leans worse (${pct(lo)} to ${pct(hi)})`
    : `leans better (${pct(hi)} to ${pct(lo)})`;
};
console.log(
  `\n${SMOKE ? "SMOKE (4 pairs, not a result) · " : ""}PER CHANGE: ${next.label} (${next.commit}) against ${base.label} (${base.commit})`,
);
console.log(
  `load median ${loadMedian.toFixed(1)} · thermal ${machineEnd.thermal} · warm-up ${warm} · time up to ${LOOKS[LOOKS.length - 1]!.rounds} pairs, instructions ${IC_ROUNDS} · replaced blocks ${replaced}${capReached ? " (CAP REACHED)" : ""}\n`,
);
if (Object.keys(sizeCells).length) {
  console.log("Sizes (exact for the seeded input):\n");
  console.log("| Row | Column | BASE | NEW | % |");
  console.log("|---|---|---|---|---|");
  for (const [row, byCol] of Object.entries(sizeCells))
    for (const [col, v] of Object.entries(byCol))
      console.log(
        `| ${row} | ${col} | ${v.base.toFixed(1)} | ${v.new.toFixed(1)} | ${pct(v.pct)} |`,
      );
  console.log("");
}
console.log(
  "| Row | Column | Verdict | Time | Time interval | Instructions | Pairs |",
);
console.log("|---|---|---|---|---|---|---|");
const warnings: string[] = [];
for (const row of rows)
  for (const [col] of COLS) {
    const c = cells[row]?.[col];
    const ins = icCells[row]?.[col];
    if (!c) {
      console.log(`| ${row} | ${col} | no data | | | | |`);
      continue;
    }
    const verdict = verdictOf(c, ins);
    const w = warningOf({ outcome: verdict, ci: c.ci, flags: c.flags }, "en");
    if (w) warnings.push(`${row} ${col}: ${w}`);
    console.log(
      `| ${row} | ${col} | ${verdict} | ${reading(c)} | [${pct(c.ci[0])}, ${pct(c.ci[1])}] ${Math.round(c.level * 100)} % | ${reading(ins)} | ${c.rounds} + ${ins?.rounds ?? 0} |`,
    );
  }
if (Object.keys(secondaryCells).length) {
  console.log(
    "\nShown only, no verdict (save once = upstream encodeTime; loadNoGc = the single load window):\n",
  );
  console.log("| Row | Column | Time | Time interval | Pairs |");
  console.log("|---|---|---|---|---|");
  for (const row of rows)
    for (const [col] of SECONDARY) {
      const c = secondaryCells[row]?.[col];
      if (!c) continue;
      const [lo, hi] = c.ci;
      console.log(
        `| ${row} | ${col} | ${c.verdict.startsWith("no outcome") ? c.verdict : `${pct(c.pct)}, margin ±${marginOf(c.ci).toFixed(1)} points`} | [${pct(lo)}, ${pct(hi)}] ${Math.round(c.level * 100)} % | ${c.rounds} |`,
      );
    }
}
if (Object.keys(repetitions).length)
  console.log(
    `\nRepetitions per process (save, load): ${Object.entries(repetitions)
      .map(
        ([row, r]) =>
          `${row} ${Object.values(r)
            .map(([a, b]) => (a === b ? `${a}` : `${a}-${b}`))
            .join(" / ")}`,
      )
      .join(" · ")}`,
  );
console.log(warnings.length ? `\n${warnings.join("\n")}` : `\n${CLEAN.en}`);
