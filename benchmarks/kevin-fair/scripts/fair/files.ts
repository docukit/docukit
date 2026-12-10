// The JSON files the scripts hand to each other, and how they are read back: parsed and checked (valibot), never
// trusted as they are. The scripts that write them build the same shapes. Files made before the scripts were typed
// wrote `null` where they now leave a key out, so the readers accept both.
//
// Never imported by a measured process (child.ts, docs-entry.ts, docs-yjs.ts): loading valibot there would change the
// heap and the code the measurement runs with.
import { existsSync, readFileSync } from "node:fs";

import * as v from "valibot";

const jsonFile = <S extends v.GenericSchema>(schema: S) => {
  const read = (path: string): v.InferOutput<S> => {
    const json: unknown = JSON.parse(readFileSync(path, "utf8"));
    return v.parse(schema, json);
  };
  return {
    schema,
    read,
    /** undefined when there is no such file. */
    readIf: (path: string | undefined) =>
      path !== undefined && existsSync(path) ? read(path) : undefined,
  };
};

/** The values of one process, keyed by `<row> (<window>)` (the harness) or by name (the app-shaped documents). */
const Raw = v.record(v.string(), v.unknown());
const Interval = v.tuple([v.number(), v.number()]);
/** A value that JSON may have turned into `null` (NaN, Infinity), or that an older file wrote as `null`: undefined. */
const maybe = <S extends v.GenericSchema>(schema: S) =>
  v.pipe(
    v.nullish(schema),
    v.transform((value) => value ?? undefined),
  );
const Num = maybe(v.number());

/** What one measured process writes (child.ts, and the app-shaped documents' probes). */
export const ChildOut = jsonFile(
  v.object({
    status: v.string(),
    message: v.optional(v.string()),
    results: v.optional(Raw),
    extra: v.optional(Raw),
  }),
);
/** The output of one app-shaped documents process (docs-entry.ts, docs-yjs.ts): name -> value. */
export const DocsOut = jsonFile(Raw);

const LoadSummary = v.looseObject({
  min: Num,
  max: Num,
  median: Num,
  fractionAbove6: Num,
  replacedBlocks: v.optional(v.number()),
});
const Sample = v.looseObject({
  round: v.number(),
  load1min: v.number(),
  raw: Raw,
  /** The run the sample comes from (quick.ts): a timing comparison pairs samples of one run only. */
  runId: v.optional(v.string()),
});
/** A run of run.ts or docs.ts: row (or document kind) -> subject -> samples. */
export const RunFile = jsonFile(
  v.object({
    meta: v.looseObject({
      runId: v.optional(v.string()),
      node: v.optional(v.string()),
      rounds: v.optional(v.number()),
      started: v.optional(v.string()),
      ended: v.optional(v.string()),
      repeat: v.optional(v.boolean()),
      capReached: v.optional(v.boolean()),
      loads: v.optional(v.array(v.looseObject({ load1min: v.number() }))),
      replaced: v.optional(v.array(v.unknown())),
      loadSummary: v.optional(LoadSummary),
    }),
    timing: v.record(
      v.string(),
      v.record(v.string(), v.looseObject({ samples: v.array(Sample) })),
    ),
  }),
);
export type RunFile = v.InferOutput<typeof RunFile.schema>;

/** all.ts -> compare.ts: the run files of every set. */
export const CompareConfig = jsonFile(
  v.object({
    sets: v.array(
      v.object({
        id: v.string(),
        A: v.optional(v.string()),
        B: v.optional(v.string()),
        x: v.optional(v.string()),
        xA: v.optional(v.string()),
        xB: v.optional(v.string()),
        mem: v.optional(v.string()),
        gc: v.optional(v.string()),
        h2A: v.optional(v.string()),
        h2B: v.optional(v.string()),
        cA: v.optional(v.string()),
        cB: v.optional(v.string()),
        yjs: v.array(v.string()),
        rename: v.optional(v.record(v.string(), v.string())),
      }),
    ),
    confirm: v.optional(v.string()),
  }),
);
/** all.ts `confirm`: the cells of the confirmation run. */
export const Confirm = jsonFile(
  v.looseObject({ cells: v.array(v.string()), rounds: v.number() }),
);

const GcDiag = v.looseObject({
  n: v.number(),
  pauseRounds: v.number(),
  pauseShare: v.number(),
  pauseMean: Num,
  noPauseMean: Num,
  allocMB: Num,
  busy: v.boolean(),
});
const Reading = v.looseObject({
  pct: Num,
  ci: maybe(Interval),
  outcome: v.string(),
  flags: v.optional(v.array(v.string())),
});
/** A cell of a summary (stats.ts `Judged` and what compare.ts adds). */
const Cell = v.looseObject({
  mean: Num,
  median: Num,
  n: v.optional(v.number()),
  ref: v.optional(v.string()),
  refMean: Num,
  refMedian: Num,
  pct: Num,
  ci: maybe(Interval),
  pctA: Num,
  pctB: Num,
  absDiff: v.optional(v.number()),
  vs: v.optional(
    v.record(v.string(), maybe(v.object({ pct: v.number(), ci: Interval }))),
  ),
  outcome: v.string(),
  flags: v.optional(v.array(v.string())),
  text: v.optional(v.string()),
  qualifier: v.optional(v.string()),
  pairing: v.optional(
    v.looseObject({ ok: v.boolean(), why: v.optional(v.string()) }),
  ),
  gc: v.optional(GcDiag),
  gcRef: v.optional(GcDiag),
  gcPlacement: v.optional(v.boolean()),
  h2: v.optional(Reading),
  cross: v.optional(v.string()),
  confirm: v.optional(Reading),
});
export type SummaryCell = v.InferOutput<typeof Cell>;
/** row (or kind) -> column -> library -> cell */
const Cells = v.record(
  v.string(),
  v.record(v.string(), v.record(v.string(), Cell)),
);
const RunInfo = v.looseObject({
  rounds: v.optional(v.number()),
  started: v.optional(v.string()),
  node: v.optional(v.string()),
  loadSummary: v.optional(LoadSummary),
});

const FlatRunInfo = v.looseObject({ ...RunInfo.entries, rounds: v.number() });
/**
 * Every run of a summary: `meta.runs` is keyed by set (kevin, g, text) and then by run (A, B, gc, ...); older
 * summaries had the runs at once.
 */
export const runsOf = (runs: Record<string, unknown>) =>
  Object.values(runs).flatMap((r): v.InferOutput<typeof RunInfo>[] => {
    const flat = v.safeParse(FlatRunInfo, r);
    return flat.success
      ? [flat.output]
      : Object.values(v.parse(v.record(v.string(), RunInfo), r));
  });

/** One run of a summary (`meta.runs[set][run]`), or undefined. */
export const runInfo = (
  runs: Record<string, unknown>,
  set: string,
  run: string,
) => {
  const parsed = v.safeParse(v.record(v.string(), RunInfo), runs[set]);
  return parsed.success ? parsed.output[run] : undefined;
};

/** The machine load of a run file in `dir`, or undefined for any other JSON file. */
export const loadSummaryOf = (path: string) => {
  const json: unknown = JSON.parse(readFileSync(path, "utf8"));
  const run = v.safeParse(
    v.looseObject({
      meta: v.looseObject({
        rounds: v.optional(v.number()),
        loadSummary: LoadSummary,
      }),
    }),
    json,
  );
  return run.success ? run.output.meta : undefined;
};

/** compare.ts -> fair-summary.json. */
export const Summary = jsonFile(
  v.looseObject({
    cols: v.array(v.looseObject({ key: v.string(), unit: v.string() })),
    sets: v.record(
      v.string(),
      v.looseObject({ libs: v.array(v.string()), rows: v.array(v.string()) }),
    ),
    cells: Cells,
    meta: v.looseObject({
      // Keyed by set (kevin, g, text) and then by run (A, B, gc, ...); older summaries had the runs at once.
      // Read with runsOf().
      runs: v.record(v.string(), v.unknown()),
      confirm: v.optional(Confirm.schema),
    }),
  }),
);

/** docs-compare.ts -> fair-docs-summary.json. */
export const DocsSummary = jsonFile(v.looseObject({ cells: Cells }));

const Judgement = v.looseObject({
  time: Cell,
  ins: Cell,
  judgement: v.string(),
});
const Judgements = v.record(v.string(), v.record(v.string(), Judgement));
/** ic-compare.ts -> fair-ic-summary.json: NEW against BASE, time and instructions. */
export const IcSummary = jsonFile(
  v.looseObject({
    new: v.string(),
    base: v.string(),
    kevin: Judgements,
    docs: Judgements,
  }),
);

/** wall.ts -> wall.json. */
export const Wall = jsonFile(
  v.object({
    phases: v.record(
      v.string(),
      v.looseObject({ minutes: v.number(), started: v.string() }),
    ),
  }),
);

/** out/measured.json: row -> column -> the latest measurement (quick-compare.ts, and quick-table.ts under `table`). */
export const Ledger = jsonFile(
  v.record(v.string(), v.record(v.string(), v.unknown())),
);
/** The `table` entry of the ledger: `<version> <row>` -> column -> measurement. */
export const ledgerTable = (value: unknown) =>
  v.parse(v.record(v.string(), v.record(v.string(), v.unknown())), value);

const BySubject = <S extends v.GenericSchema>(schema: S) =>
  v.record(v.string(), v.record(v.string(), schema));
/** out/yjs-cache.json (quick-table.ts): fingerprint and rows -> the Yjs samples of a run. */
export const YjsCache = jsonFile(
  v.record(
    v.string(),
    v.object({
      date: v.string(),
      loadMedian: v.number(),
      samples: BySubject(v.array(Sample)),
      mem: v.optional(BySubject(v.array(Sample)), {}),
      extra: BySubject(Raw),
    }),
  ),
);
export type CacheEntry = v.InferOutput<typeof YjsCache.schema>[string];
