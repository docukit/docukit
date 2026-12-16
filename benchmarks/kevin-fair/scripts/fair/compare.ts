// Statistics of the Kevin rows: reads the config written by all.ts and writes the summary JSON.
// usage: node compare.ts <config.json> <summary.json>
// config: { sets: [{ id, A, B, x (or xA, xB), mem, gc?, h2A?, h2B?, cA?, cB?, yjs: [the two Yjs of that set],
//           rename?: {rowTitle: newTitle} }], confirm?: <confirm.json> }
// For every library x row x column: mean and median, min/max, % against the better Yjs (13 or 14, the lowest mean).
//  - Sizes (S pass, exact): the % of the seeded input; with several seeds, the mean and the range. Better / worse beyond
//    +-2 %, else equivalent.
//  - Timing (T pass, runs A and B): the pooled interval, the outcome and its flags (stats.ts), then the publishing rules
//    (publish.ts): a pairing record (the reference must come from the same runs, same rounds; else "no verdict:
//    unpaired reference"), the margin a verdict needs (+-2 points for high-relevance cells, +-5 for the rest; else
//    inconclusive) and the bimodality alert. Also the GC diagnostics of the separate FAIR_GC=1 pass and, when those
//    runs exist, the second heap history and the confirmation run of the named cells.
//  - Save and load decide with the repeated windows (`load` = loadRep, `save` = saveRep: the mean of up to 50 runs in
//    each process, README rule 18). The single windows (`loadNoGc`, `saveOnce` = upstream encodeTime, `loadKevin` =
//    upstream parseTime) are computed the same way and marked `shownOnly`: tables show them, never as a verdict.
//  - Memory (M pass, its own run): memFairWarm, the same interval with one run; the byte difference is shown too, and
//    "equal (small)" only when MEM_SMALL_BYTES is set and the whole byte interval lies inside +-MEM_SMALL_BYTES.
import { writeFileSync } from "node:fs";

import {
  CompareConfig,
  Confirm,
  RunFile,
  type RunFile as Run,
} from "./files.ts";
import {
  judge,
  roundMap,
  allValues,
  spread,
  num,
  mean,
  med,
  outcomeOf,
  crossHistory,
  DECIDED,
  type Judged,
  type Runs,
} from "./stats.ts";
import {
  FLAG_BIMODAL,
  NO_VERDICT_UNPAIRED,
  bimodal,
  flagMargin,
  fullMargin,
  marginOf,
} from "./publish.ts";

type Col = {
  key: string;
  /** Computed like the others, but tables show it only, never as a verdict. */
  shownOnly?: true | undefined;
  /** The harness window of a timed column (for the GC diagnostics keys). */
  window?: string;
  label: string;
  unit: "ms" | "B";
  src: "run" | "extra" | "mem";
  get: (raw: Record<string, unknown>, row: string) => number | undefined;
};
const rawGet =
  (suffix: string) => (raw: Record<string, unknown>, row: string) => {
    const v = raw[`${row} (${suffix})`];
    return v === undefined ? undefined : num(v);
  };
const COLS: Col[] = [
  {
    // Uncompressed: DocSync (Socket.IO) sends updates as they are, and gzip on a single small update makes it bigger.
    key: "bytes",
    label: "bytes/update (uncompressed)",
    unit: "B",
    src: "extra",
    get: (r) =>
      typeof r.bytes === "number" && typeof r.updates === "number" && r.updates
        ? r.bytes / r.updates
        : undefined,
  },
  {
    key: "doc",
    label: "stored doc (gzip)",
    unit: "B",
    src: "extra",
    get: (r) => (typeof r.docGzip === "number" ? r.docGzip : undefined),
  },
  {
    key: "docRaw",
    label: "stored doc (uncompressed)",
    unit: "B",
    src: "extra",
    get: (r) => (typeof r.docRaw === "number" ? r.docRaw : undefined),
  },
  {
    key: "load",
    window: "loadRep",
    label: "load (repeated, mean per process)",
    unit: "ms",
    src: "run",
    get: rawGet("loadRep exact"),
  },
  {
    key: "loadNoGc",
    shownOnly: true,
    window: "loadNoGc",
    label: "load once, without forced GC (shown only)",
    unit: "ms",
    src: "run",
    get: rawGet("loadNoGc exact"),
  },
  {
    key: "loadKevin",
    shownOnly: true,
    window: "parseTime",
    label: "load, Kevin (parseTime)",
    unit: "ms",
    src: "run",
    get: rawGet("parseTime exact"),
  },
  {
    key: "mem",
    label: "memory (memFairWarm)",
    unit: "B",
    src: "mem",
    get: rawGet("memFairWarm"),
  },
  {
    key: "time",
    window: "time",
    label: "time",
    unit: "ms",
    src: "run",
    get: rawGet("time exact"),
  },
  {
    key: "save",
    window: "saveRep",
    label: "save (repeated, mean per process)",
    unit: "ms",
    src: "run",
    get: rawGet("saveRep exact"),
  },
  {
    key: "saveOnce",
    shownOnly: true,
    window: "encodeTime",
    label: "save once, upstream encodeTime (shown only)",
    unit: "ms",
    src: "run",
    get: rawGet("encodeTime exact"),
  },
  // Kept in the raw data and in the summary, not in the main tables.
  {
    key: "memFair",
    label: "memFair (1st load)",
    unit: "B",
    src: "mem",
    get: rawGet("memFair"),
  },
  {
    key: "avgUpdate",
    label: "avgUpdateSize / updateSize (raw)",
    unit: "B",
    src: "run",
    get: (raw, row) => {
      const v = raw[`${row} (avgUpdateSize)`] ?? raw[`${row} (updateSize)`];
      return v === undefined ? undefined : num(v);
    },
  },
];

// A GC pause inside the window in more rounds of one library than of its reference, by more than this many points,
// qualifies the outcome (README rule 13).
const GC_SHARE_POINTS = 20;
// "higher allocation during load" when the load allocates at least this many times the reference's bytes.
const ALLOC_RATIO = 2;
const QUALIFIER =
  "in the fixed benchmark sequence; size sensitive to GC placement";
/** "equal (small)" threshold for memory, in bytes; unset = off until calibrated (README rule 8). */
const MEM_SMALL = process.env.MEM_SMALL_BYTES
  ? Number(process.env.MEM_SMALL_BYTES)
  : undefined;
/** The run ids a timing cell compares, and whether both subjects have exactly the same rounds in each run. */
function pairingOf(
  a: Run | undefined,
  b: Run | undefined,
  row: string,
  lib: string,
  ref: string,
) {
  const rounds = (run: Run | undefined, l: string) =>
    (run?.timing[row]?.[l]?.samples ?? [])
      .map((s) => s.round)
      .sort((x, y) => x - y)
      .join(",");
  const A = a?.meta.runId,
    B = b?.meta.runId;
  let why: string | undefined;
  if (!A || !B) why = "a run has no run id (made before 2026-11-29)";
  else if (
    rounds(a, lib) !== rounds(a, ref) ||
    rounds(b, lib) !== rounds(b, ref)
  )
    why = "the subjects do not have the same rounds";
  return { A, B, ok: !why, why };
}
const [configFile = "", summaryFile = ""] = process.argv.slice(2);
const cfg = CompareConfig.read(configFile);
/** GC diagnostics of one library in one window, from the FAIR_GC=1 pass. */
const gcDiag = (
  run: Run | undefined,
  row: string,
  lib: string,
  window: string,
) => {
  const s = run?.timing[row]?.[lib]?.samples ?? [];
  const k = (suffix: string) =>
    s
      .map((x) => x.raw[`${row} (${window} ${suffix})`])
      .filter((v): v is number => typeof v === "number");
  const pause = k("gc"),
    noPause = k("noGcPause"),
    alloc = k("alloc"),
    exact = k("exact");
  if (!pause.length) return undefined;
  const busy = !!run?.meta.repeat;
  const pauseRounds = pause.filter((v) => v > 0).length;
  return {
    n: pause.length,
    pauseRounds,
    pauseShare: pauseRounds / pause.length,
    pauseMean: mean(pause),
    noPauseMean: mean(noPause),
    mean: mean(exact),
    allocMB: mean(alloc) / 1e6,
    busy,
  };
};

type GcDiag = NonNullable<ReturnType<typeof gcDiag>>;
type Reading = Pick<Judged, "pct" | "ci" | "outcome" | "flags">;
/** A timed or memory cell: the statistics (stats.ts) and what the publishing rules add. */
type Cell = Judged & {
  min: number;
  max: number;
  spread: number;
  pairing?: ReturnType<typeof pairingOf>;
  diffBytes?: { mean: number; ci: [number, number] };
  gc?: GcDiag;
  gcRef?: GcDiag;
  gcPlacement?: true;
  qualifier?: string;
  shownOnly?: true;
  text?: string;
  h2?: Reading & Pick<Judged, "mean" | "ref" | "refMean">;
  cross?: string;
  confirm?: Reading & Pick<Judged, "n" | "mean" | "ref" | "refMean" | "level">;
};
/** A size cell: exact for the seeded input(s). */
type ExactCell = {
  mean: number;
  median: number;
  n: number;
  min: number;
  max: number;
  spread: number;
  ref: string;
  refMean: number;
  pct: number;
  exact: true;
  outcome: string;
  flags: string[];
  text: string;
};
type RunInfo = Pick<
  Run["meta"],
  "node" | "rounds" | "started" | "ended" | "loadSummary" | "repeat"
>;
const confirm = Confirm.readIf(cfg.confirm);
const confirmCells = new Set<string>(confirm?.cells ?? []);
const out: {
  method: "fair";
  cols: Pick<Col, "key" | "label" | "unit" | "shownOnly">[];
  sets: Record<
    string,
    {
      yjs: string[];
      libs: string[];
      rows: string[];
      gcPass: boolean;
      secondHistory: boolean;
    }
  >;
  cells: Record<string, Record<string, Record<string, Cell | ExactCell>>>;
  meta: {
    runs: Record<string, Record<string, RunInfo>>;
    confirm: typeof confirm;
  };
} = {
  method: "fair",
  cols: COLS.map(({ key, label, unit, shownOnly }) => ({
    key,
    label,
    unit,
    shownOnly,
  })),
  sets: {},
  cells: {},
  meta: { runs: {}, confirm },
};

for (const set of cfg.sets) {
  const files = {
    A: RunFile.readIf(set.A),
    B: RunFile.readIf(set.B),
    xA: RunFile.readIf(set.x ?? set.xA),
    xB: RunFile.readIf(set.x ? undefined : set.xB),
    mem: RunFile.readIf(set.mem),
    gc: RunFile.readIf(set.gc),
    h2A: RunFile.readIf(set.h2A),
    h2B: RunFile.readIf(set.h2B),
    cA: RunFile.readIf(set.cA),
    cB: RunFile.readIf(set.cB),
  };
  out.meta.runs[set.id] = Object.fromEntries(
    Object.entries(files).flatMap(([k, v]) =>
      v
        ? [
            [
              k,
              {
                node: v.meta.node,
                rounds: v.meta.rounds,
                started: v.meta.started,
                ended: v.meta.ended,
                loadSummary: v.meta.loadSummary,
                repeat: v.meta.repeat,
              },
            ],
          ]
        : [],
    ),
  );
  const { A, B, xA, xB, gc } = files;
  if (!A) throw new Error(`set ${set.id}: no run A (${set.A})`);
  const rows = Object.keys(A.timing);
  const libs = Object.keys(A.timing[rows[0]!] ?? {});
  out.sets[set.id] = {
    yjs: set.yjs,
    libs,
    rows: rows.map((r) => set.rename?.[r] ?? r),
    gcPass: !!gc,
    secondHistory: !!(files.h2A && files.h2B),
  };
  for (const row of rows) {
    const title = set.rename?.[row] ?? row;
    const id = title.slice(1, title.indexOf("]"));
    for (const col of COLS) {
      // The bytes pass runs one row per process and keys the rows by their prefix, e.g. "[B1.8]".
      const key =
        col.src === "extra" ? row.slice(0, row.indexOf("]") + 1) : row;
      const series = (
        a: Run | undefined,
        b: Run | undefined,
        lib: string,
      ): Runs => ({
        A: roundMap(a?.timing[key]?.[lib]?.samples, (raw) => col.get(raw, row)),
        B: roundMap(b?.timing[key]?.[lib]?.samples, (raw) => col.get(raw, row)),
      });
      const [a, b] =
        col.src === "extra"
          ? [xA, xB]
          : col.src === "mem"
            ? [files.mem, undefined]
            : [A, B];
      const busy = !!a?.meta.repeat || !!b?.meta.repeat;
      const all = Object.fromEntries(libs.map((l) => [l, series(a, b, l)]));
      const yjs = set.yjs.filter((y) => all[y] && allValues(all[y]).length);
      if (!yjs.length) continue;
      if (col.src === "extra") {
        // Exact for the seeded input(s): no interval, no rounds.
        const bestX = yjs.reduce((x, y) =>
          mean(allValues(all[y]!)) < mean(allValues(all[x]!)) ? y : x,
        );
        const refMean = mean(allValues(all[bestX]!));
        for (const lib of libs) {
          const p = allValues(all[lib]!);
          if (!p.length) continue;
          const isYjs = yjs.includes(lib);
          const m = mean(p);
          const pct = (m / refMean - 1) * 100;
          ((out.cells[title] ??= {})[col.key] ??= {})[lib] = {
            mean: m,
            median: med(p),
            n: p.length,
            min: Math.min(...p),
            max: Math.max(...p),
            spread: spread(p),
            ref: bestX,
            refMean,
            pct,
            exact: true,
            outcome: isYjs
              ? lib === bestX
                ? "reference"
                : "other Yjs"
              : outcomeOf(pct, pct),
            flags: [],
            text: isYjs ? "" : outcomeOf(pct, pct),
          };
        }
        continue;
      }
      const refs = (src: Record<string, Runs>) =>
        Object.fromEntries(yjs.map((y) => [y, src[y]!]));
      const best = yjs.reduce((x, y) =>
        mean(allValues(all[y]!)) < mean(allValues(all[x]!)) ? y : x,
      );
      for (const lib of libs) {
        const p = allValues(all[lib]!);
        if (!p.length) continue;
        const isYjs = yjs.includes(lib);
        const j = judge(all[lib]!, isYjs ? { [best]: all[best]! } : refs(all), {
          tiny: col.unit === "ms",
          busy,
        });
        const cell: Cell = {
          ...j,
          min: Math.min(...p),
          max: Math.max(...p),
          spread: spread(p),
        };
        if (isYjs) {
          cell.outcome = lib === best ? "reference" : "other Yjs";
          cell.flags = [];
        }
        if (!isYjs && col.src === "run" && col.window && j.ref) {
          // Publishing rules (README rule 16): same runs, margin, bimodality alert.
          cell.pairing = pairingOf(a, b, key, lib, j.ref);
          if (!cell.pairing.ok) cell.outcome = NO_VERDICT_UNPAIRED;
          const limit = fullMargin(title, col.key);
          if (j.ci && DECIDED.has(cell.outcome) && marginOf(j.ci) > limit) {
            cell.outcome = "inconclusive";
            cell.flags.push(flagMargin(limit));
          }
          if (
            bimodal(p) ||
            bimodal(allValues(all[j.ref] ?? { A: new Map(), B: new Map() }))
          )
            cell.flags.push(FLAG_BIMODAL);
        }
        if (!isYjs && col.src === "mem" && j.ci && j.refMean) {
          // Bytes too: for small memory cells a % says little.
          const diff: [number, number] = [
            (j.ci[0] / 100) * j.refMean,
            (j.ci[1] / 100) * j.refMean,
          ];
          cell.diffBytes = { mean: j.mean - j.refMean, ci: diff };
          if (
            MEM_SMALL !== undefined &&
            diff[0] >= -MEM_SMALL &&
            diff[1] <= MEM_SMALL
          )
            cell.outcome = "equal (small)";
        }
        if (col.window && !isYjs) {
          // GC diagnostics: shown, never change the outcome; only qualify it.
          const g = gcDiag(gc, row, lib, col.window),
            gr = gcDiag(gc, row, j.ref ?? best, col.window);
          if (g && gr) {
            cell.gc = g;
            cell.gcRef = gr;
            const points = Math.abs(g.pauseShare - gr.pauseShare) * 100;
            if (points > GC_SHARE_POINTS) {
              cell.gcPlacement = true;
              if (DECIDED.has(cell.outcome)) cell.qualifier = QUALIFIER;
              else cell.flags.push("GC placement differs");
            }
            if (
              (col.key === "load" || col.key === "loadNoGc") &&
              g.allocMB >= ALLOC_RATIO * gr.allocMB
            )
              cell.flags.push("higher allocation during load");
          }
        }
        if (col.shownOnly) cell.shownOnly = true;
        cell.text = cell.qualifier
          ? `${cell.outcome} ${cell.qualifier}`
          : cell.outcome;
        if (col.window && !isYjs) {
          // Second predefined heap history (16 MB of short-lived garbage at process start).
          if (files.h2A && files.h2B) {
            const h = Object.fromEntries(
              libs.map((l) => [l, series(files.h2A, files.h2B, l)]),
            );
            const hBusy = !!files.h2A.meta.repeat || !!files.h2B.meta.repeat;
            const j2 = judge(h[lib]!, refs(h), { tiny: true, busy: hBusy });
            cell.h2 = {
              mean: j2.mean,
              ref: j2.ref,
              refMean: j2.refMean,
              pct: j2.pct,
              ci: j2.ci,
              outcome: j2.outcome,
              flags: j2.flags,
            };
            if (j2.pct !== undefined && j.pct !== undefined)
              cell.cross = crossHistory(cell.outcome, j2.outcome);
          }
          // Confirmation run of a named cell: 60 + 60 rounds, decides on its own, with 97.5 % intervals.
          if (confirmCells.has(`${id}:${col.key}`) && files.cA && files.cB) {
            const c = Object.fromEntries(
              libs.map((l) => [l, series(files.cA, files.cB, l)]),
            );
            const cBusy = !!files.cA.meta.repeat || !!files.cB.meta.repeat;
            const j3 = judge(c[lib]!, refs(c), {
              tiny: true,
              busy: cBusy,
              level: 0.975,
            });
            cell.confirm = {
              n: j3.n,
              mean: j3.mean,
              ref: j3.ref,
              refMean: j3.refMean,
              pct: j3.pct,
              ci: j3.ci,
              level: j3.level,
              outcome: j3.outcome,
              flags: j3.flags,
            };
          }
        }
        ((out.cells[title] ??= {})[col.key] ??= {})[lib] = cell;
      }
    }
  }
}

writeFileSync(summaryFile, JSON.stringify(out, null, 1));
console.log(
  "summary written:",
  summaryFile,
  Object.keys(out.cells).length,
  "rows",
);
