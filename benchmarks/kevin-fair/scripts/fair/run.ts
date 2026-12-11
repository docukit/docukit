// The official local runner. One process per library and round, all rows in that process, same rows and order for every
// library, rounds interleave the libraries and alternate their order, one process at a time.
// MODE (README rules 8, 9, 15):
//  - time (T pass): no --expose-gc and no forced GC anywhere (warm-up included); GC the code causes stays in the times.
//  - memory (M pass): its own processes, --expose-gc, memFair / memFairWarm only.
//  - extra (S pass): sizes, one process per row, no warm-up, ids from seeded sources (seeded-random.ts), one round per
//    seed (SEEDS, default "1"); no lock and no blocks (sizes do not depend on the machine).
// T and M take the machine-wide lock (machine.ts; a parent that holds it passes its token). Rounds 2k and 2k+1 form a
// paired block (every subject in both orders). After each block, machine.ts's fixed rule, blind to the measured values,
// may invalidate the whole block: its samples are dropped (meta.replaced keeps the reason) and one more block runs, up
// to +25 % of the planned blocks (REPLACE_CAP). When the cap is reached the run stops at once, says so, sets
// meta.capReached and meta.repeat (no cell of this run decides) and exits with 3.
// Every run gets a runId (meta.runId): a timing comparison pairs subjects of the same run only (README rule 16).
// env: W (work folder, default: benchmarks/kevin-fair), OUT, SUBJECTS (comma list), ROWS (comma list of row prefixes),
//      ROUNDS (30; extra: the number of SEEDS), MODE (time | memory | extra), HARNESS (fair), FAIR_IC (0/1),
//      FAIR_GC (0/1: GC diagnostics, never for an outcome), EXTRA_FLAGS (Node flags, for example the second heap
//      history's `--import .../heap-preload.ts`, or `--trace-deopt --trace-gc` with TRACE_DIR), TRACE_DIR (keep each
//      process's stdout and stderr there, with markers between passes), DEADLINE (epoch ms: start no round after it;
//      the prototype tier's budget), LABEL (free text saved in meta).
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { closeSync, mkdirSync, openSync, writeFileSync } from "node:fs";
import { loadavg } from "node:os";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  REPLACE_CAP,
  REPLACE_LOAD,
  acquireLock,
  blockInvalid,
  machineState,
} from "./machine.ts";
import { ChildOut } from "./files.ts";

const env = (k: string) => {
  const value = process.env[k];
  if (value === undefined) throw new Error(`set ${k}`);
  return value;
};
const W =
  process.env.W ?? resolve(fileURLToPath(new URL("../..", import.meta.url)));
const OUT = env("OUT"),
  MODE = process.env.MODE ?? "time";
const SEEDS = (process.env.SEEDS ?? "1").split(",");
const ROUNDS =
  MODE === "extra" ? SEEDS.length : Number(process.env.ROUNDS ?? 30);
const SUBJECTS = env("SUBJECTS").split(","),
  ROWS = env("ROWS");
const TRACE_DIR = process.env.TRACE_DIR;
const DEADLINE = process.env.DEADLINE ? Number(process.env.DEADLINE) : 0;
if (MODE !== "extra") acquireLock(`run.ts ${MODE} ${process.env.LABEL ?? ""}`);
mkdirSync(`${W}/tmp`, { recursive: true });
if (TRACE_DIR) mkdirSync(TRACE_DIR, { recursive: true });
const tmp = `${W}/tmp/fair-child-${process.pid}.json`;
const extraFlags = process.env.EXTRA_FLAGS
  ? process.env.EXTRA_FLAGS.split(" ")
  : [];
const flags = [
  "--max-old-space-size=2048",
  ...(MODE === "memory" ? ["--expose-gc"] : []),
  ...(MODE === "extra"
    ? ["--import", `${W}/scripts/fair/seeded-random.ts`]
    : []),
  ...extraFlags,
];
type ChildResult = ReturnType<typeof ChildOut.read>;
type Load = {
  round: number;
  s: string;
  row: string | undefined;
  load1min: number;
  load1minAfter: number | undefined;
  status: string;
  message: string | undefined;
};
type Sample = {
  round: number;
  load1min: number;
  seed?: string | undefined;
  raw: Record<string, unknown>;
};
const acc: {
  meta: {
    runId: string;
    loads: Load[];
    replaced: {
      block: number;
      attempt: number;
      reason: string;
      loads: number[];
    }[];
    stoppedAtDeadline?: boolean;
    capReached?: boolean;
    ended?: string;
    machineEnd?: ReturnType<typeof machineState>;
    loadSummary?: {
      min: number;
      max: number;
      median: number | undefined;
      replacedBlocks: number;
    };
    repeat?: boolean;
  } & Record<string, unknown>;
  timing: Record<string, Record<string, { status: "ok"; samples: Sample[] }>>;
} = {
  meta: {
    runId: randomUUID(),
    label: process.env.LABEL ?? "",
    mode: MODE,
    node: process.version,
    rounds: ROUNDS,
    seeds: MODE === "extra" ? SEEDS : undefined,
    subjects: SUBJECTS,
    rows: ROWS.split(","),
    harness: process.env.HARNESS ?? "fair",
    fairIc: process.env.FAIR_IC === "1",
    fairGc: process.env.FAIR_GC === "1",
    flags,
    replaceRule: { load: REPLACE_LOAD, cap: REPLACE_CAP },
    started: new Date().toISOString(),
    machineStart: machineState(),
    loads: [],
    replaced: [],
  },
  timing: {},
};

type Result = {
  round: number;
  s: string;
  row: string | undefined;
  load1min: number;
  res: ChildResult;
};
/** One process: subject `s`, rows `rowArg`, round `round`. */
function spawnOne(round: number, s: string, rowArg: string): Result {
  writeFileSync(tmp, "{}");
  const l0 = loadavg()[0]!;
  let stdio: "ignore" | ["ignore", number, number] = "ignore";
  let fd = -1;
  if (TRACE_DIR) {
    fd = openSync(`${TRACE_DIR}/r${round}-${s}.log`, "w");
    stdio = ["ignore", fd, fd];
  }
  spawnSync(
    process.execPath,
    [...flags, `${W}/scripts/fair/child.ts`, MODE, s, rowArg, tmp],
    {
      env: {
        ...process.env,
        W,
        FAIR_TRACE: TRACE_DIR ? "1" : "0",
        ...(MODE === "extra"
          ? { FAIR_SEED: SEEDS[round]!, FAIR_WARM: "0" }
          : {}),
      },
      stdio,
      timeout: 900_000,
    },
  );
  if (fd >= 0) closeSync(fd);
  let res: ChildResult;
  try {
    res = ChildOut.read(tmp);
  } catch {
    res = { status: "error", message: "no output" };
  }
  acc.meta.loads.push({
    round,
    s,
    row: MODE === "extra" ? rowArg : undefined,
    load1min: l0,
    load1minAfter: loadavg()[0],
    status: res.status,
    message: res.message,
  });
  if (res.status !== "ok") console.error(s, rowArg, res.message);
  return {
    round,
    s,
    row: MODE === "extra" ? rowArg : undefined,
    load1min: l0,
    res,
  };
}
/** Adds a valid result to the samples. */
function commit(p: Result) {
  const { res, round, s, load1min } = p;
  if (res.status !== "ok") return;
  if (MODE === "extra") {
    ((acc.timing[p.row ?? ""] ??= {})[s] ??= {
      status: "ok",
      samples: [],
    }).samples.push({
      round,
      load1min,
      seed: SEEDS[round],
      raw: res.extra ?? {},
    });
    return;
  }
  const results = res.results ?? {};
  const rows = new Set(
    Object.keys(results)
      .filter((k) => k.endsWith("(time)") || k.endsWith("(memFairWarm)"))
      .map((k) => k.slice(0, k.lastIndexOf(" ("))),
  );
  for (const row of rows) {
    const raw: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(results))
      if (k.startsWith(row + " (")) raw[k] = v;
    ((acc.timing[row] ??= {})[s] ??= {
      status: "ok",
      samples: [],
    }).samples.push({ round, load1min, raw });
  }
}

if (MODE === "extra") {
  // S pass: one process per row; no blocks, no lock.
  for (let r = 0; r < ROUNDS; r++)
    for (const s of SUBJECTS)
      for (const rowArg of ROWS.split(",")) commit(spawnOne(r, s, rowArg));
  writeFileSync(OUT, JSON.stringify(acc));
} else {
  const planned = Math.ceil(ROUNDS / 2);
  const maxAttempts = planned + Math.ceil(planned * REPLACE_CAP);
  let valid = 0,
    attempts = 0;
  while (valid < planned) {
    if (DEADLINE && Date.now() > DEADLINE) {
      acc.meta.stoppedAtDeadline = true;
      break;
    }
    if (attempts >= maxAttempts) {
      acc.meta.capReached = true;
      console.log(
        `WARNING: block-replacement cap reached (${attempts - valid} of ${planned} blocks replaced): this run decides nothing`,
      );
      break;
    }
    attempts++;
    const size = Math.min(2, ROUNDS - valid * 2);
    const pending: Result[] = [];
    for (let i = 0; i < size; i++) {
      const r = valid * 2 + i;
      if (i > 0 && DEADLINE && Date.now() > DEADLINE) break;
      const order = r % 2 ? [...SUBJECTS].reverse() : SUBJECTS;
      for (const s of order) pending.push(spawnOne(r, s, ROWS));
    }
    const why = blockInvalid(
      pending.map((p) => ({ load1min: p.load1min, status: p.res.status })),
    );
    if (why) {
      acc.meta.replaced.push({
        block: valid,
        attempt: attempts,
        reason: why,
        loads: pending.map((p) => p.load1min),
      });
      console.log(new Date().toISOString(), `block ${valid} replaced: ${why}`);
      continue;
    }
    for (const p of pending) commit(p);
    valid++;
    writeFileSync(OUT, JSON.stringify(acc));
    const done = Math.min(valid * 2, ROUNDS);
    if (done % 10 === 0 || done === ROUNDS)
      console.log(
        new Date().toISOString(),
        "round",
        done,
        "/",
        ROUNDS,
        "load",
        loadavg()[0]!.toFixed(1),
      );
  }
}
const ls = acc.meta.loads.map((l) => l.load1min);
acc.meta.ended = new Date().toISOString();
const machineEnd = machineState();
acc.meta.machineEnd = machineEnd;
acc.meta.loadSummary = {
  min: Math.min(...ls),
  max: Math.max(...ls),
  median: [...ls].sort((a, b) => a - b)[Math.floor(ls.length / 2)],
  replacedBlocks: acc.meta.replaced.length,
};
acc.meta.repeat = !!acc.meta.capReached;
writeFileSync(OUT, JSON.stringify(acc));
if (MODE !== "extra")
  console.log(
    acc.meta.repeat ? "CAP REACHED (decides nothing)" : "ALL DONE",
    JSON.stringify(acc.meta.loadSummary),
    `thermal ${machineEnd.thermal}`,
  );
process.exit(acc.meta.repeat ? 3 : 0);
