// App-shaped documents probe runner (Lexical-shaped and file-explorer-shaped docs), same shape as run.ts: one fresh
// process per measurement, rounds interleave the libraries and alternate their order, one process at a time, under the
// machine-wide lock (machine.ts).
//  - Each document is made once per subject and kind, with seeded ids (seeded-random.ts), so its size is the same in
//    every run (S).
//  - Each round runs, per subject: the timing process (T: load and save, no --expose-gc, no forced GC) and then the
//    memory process (M: its own process, forced GC allowed). Their results go into the same sample.
//  - Rounds 2k and 2k+1 form a paired block; machine.ts's fixed rule may replace a whole block, up to +25 % of the
//    planned blocks. Reaching the cap stops the run, keeps `meta.repeat` (its cells give no verdict) and exits with 3.
// env: W (work folder, default: benchmarks/kevin-fair), OUT, SUBJECTS (required: yjs13, yjs14 and DocNode trees in
//      $W/trees/<name>; <name>-crdt is the same tree with `mode: crdt()`), KINDS (explorer,lexical), ROUNDS (15),
//      FAIR_IC (0/1: instructions, DocNode libraries only), REBUILD (1 = rebuild the probe bundles; they are also
//      rebuilt when docs-entry.ts is newer than the bundle)
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { writeFileSync, mkdirSync, existsSync, statSync } from "node:fs";
import { loadavg } from "node:os";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  REPLACE_CAP,
  acquireLock,
  blockInvalid,
  machineState,
} from "./machine.ts";
import { DocsOut } from "./files.ts";

const W =
  process.env.W ?? resolve(fileURLToPath(new URL("../..", import.meta.url)));
const OUT = process.env.OUT,
  ROUNDS = Number(process.env.ROUNDS ?? 15);
if (!OUT || !process.env.SUBJECTS) throw new Error("set OUT and SUBJECTS");
const SUBJECTS = process.env.SUBJECTS.split(","),
  KINDS = (process.env.KINDS ?? "explorer,lexical").split(",");
const DATA = `${W}/tmp/docs-data`;
mkdirSync(DATA, { recursive: true });
acquireLock("docs.ts");
const SEEDED = ["--import", `${W}/scripts/fair/seeded-random.ts`];
const node = (
  flags: string[],
  args: string[],
  env: Record<string, string> = {},
) =>
  spawnSync(
    process.execPath,
    ["--max-old-space-size=2048", ...flags, ...args],
    { env: { ...process.env, W, ...env }, stdio: "ignore", timeout: 300_000 },
  );
const isYjs = (s: string) => s === "yjs13" || s === "yjs14";
const entry = `${W}/scripts/fair/docs-entry.ts`;
for (const s of SUBJECTS)
  if (!isYjs(s)) {
    const bundle = `${W}/bundles/docs-${s}.mjs`;
    if (
      !existsSync(bundle) ||
      process.env.REBUILD ||
      statSync(bundle).mtimeMs < statSync(entry).mtimeMs
    )
      spawnSync(
        process.execPath,
        [
          `${W}/scripts/fair/build-docs.ts`,
          `${W}/trees/${s.replace(/-crdt$/, "")}`,
          bundle,
          ...(s.endsWith("-crdt") ? ["--crdt"] : []),
        ],
        { stdio: "inherit" },
      );
  }
const script = (s: string) =>
  isYjs(s) ? [`${W}/scripts/fair/docs-yjs.ts`] : [`${W}/bundles/docs-${s}.mjs`];
const lib = (s: string) => (isYjs(s) ? [s] : []);
const fileOf = (s: string, k: string) => `${DATA}/${s}-${k}.json`;
// S: each document once, seeded.
for (const s of SUBJECTS)
  for (const k of KINDS)
    node(SEEDED, [...script(s), "make", ...lib(s), k, fileOf(s, k)]);
const measure = (s: string, k: string, o: string) =>
  node([], [...script(s), "measure", ...lib(s), k, fileOf(s, k), o], {
    FAIR_IC: isYjs(s) ? "0" : (process.env.FAIR_IC ?? "0"),
  });
const memory = (s: string, k: string, o: string) =>
  node(
    ["--expose-gc"],
    [...script(s), "memory", ...lib(s), k, fileOf(s, k), o],
  );
const readJson = (f: string): Record<string, unknown> => {
  try {
    return DocsOut.read(f);
  } catch {
    return {};
  }
};
type Sample = { round: number; load1min: number; raw: Record<string, unknown> };
const acc: {
  meta: {
    loads: {
      round: number;
      s: string;
      kind: string;
      load1min: number;
      ok: boolean;
    }[];
    replaced: { block: number; attempt: number; reason: string }[];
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
    node: process.version,
    rounds: ROUNDS,
    subjects: SUBJECTS,
    kinds: KINDS,
    fairIc: process.env.FAIR_IC === "1",
    started: new Date().toISOString(),
    machineStart: machineState(),
    loads: [],
    replaced: [],
  },
  timing: {},
};
const planned = Math.ceil(ROUNDS / 2);
const maxAttempts = planned + Math.ceil(planned * REPLACE_CAP);
let valid = 0,
  attempts = 0;
while (valid < planned) {
  if (attempts >= maxAttempts) {
    acc.meta.capReached = true;
    console.log(
      `WARNING: block-replacement cap reached (${attempts - valid} of ${planned} blocks replaced): this run decides nothing`,
    );
    break;
  }
  attempts++;
  const size = Math.min(2, ROUNDS - valid * 2);
  const pending: {
    r: number;
    k: string;
    s: string;
    raw: Record<string, unknown>;
    l0: number;
  }[] = [];
  const entries: { load1min: number; status: string }[] = [];
  for (let i = 0; i < size; i++) {
    const r = valid * 2 + i;
    const order = r % 2 ? [...SUBJECTS].reverse() : SUBJECTS;
    for (const k of KINDS)
      for (const s of order) {
        const o = `${DATA}/m-${process.pid}.json`,
          om = `${DATA}/mm-${process.pid}.json`;
        writeFileSync(o, "{}");
        writeFileSync(om, "{}");
        const l0 = loadavg()[0]!;
        measure(s, k, o);
        const res = readJson(o);
        memory(s, k, om);
        const mem = readJson(om);
        const ok = res.load !== undefined && mem.memWarm !== undefined;
        entries.push({ load1min: l0, status: ok ? "ok" : "error" });
        acc.meta.loads.push({ round: r, s, kind: k, load1min: l0, ok });
        if (!ok) console.error("no result", s, k);
        pending.push({ r, k, s, raw: { ...res, ...mem }, l0 });
      }
  }
  const why = blockInvalid(entries);
  if (why) {
    acc.meta.replaced.push({ block: valid, attempt: attempts, reason: why });
    console.log(new Date().toISOString(), `block ${valid} replaced: ${why}`);
    continue;
  }
  for (const p of pending)
    ((acc.timing[p.k] ??= {})[p.s] ??= {
      status: "ok",
      samples: [],
    }).samples.push({ round: p.r, load1min: p.l0, raw: p.raw });
  valid++;
  writeFileSync(OUT, JSON.stringify(acc));
  if (valid % 3 === 0 || valid === planned)
    console.log(
      new Date().toISOString(),
      "rounds",
      Math.min(valid * 2, ROUNDS),
      "/",
      ROUNDS,
      "load",
      loadavg()[0]!.toFixed(1),
    );
}
const ls = acc.meta.loads.map((l) => l.load1min);
acc.meta.ended = new Date().toISOString();
acc.meta.machineEnd = machineState();
acc.meta.loadSummary = {
  min: Math.min(...ls),
  max: Math.max(...ls),
  median: [...ls].sort((a, b) => a - b)[Math.floor(ls.length / 2)],
  replacedBlocks: acc.meta.replaced.length,
};
acc.meta.repeat = !!acc.meta.capReached;
writeFileSync(OUT, JSON.stringify(acc));
console.log(
  acc.meta.repeat ? "CAP REACHED (decides nothing)" : "ALL DONE",
  JSON.stringify(acc.meta.loadSummary),
);
process.exit(acc.meta.repeat ? 3 : 0);
