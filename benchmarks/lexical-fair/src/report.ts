// results.json (its shape, shared by run.ts and the reports) and the Markdown reports: results.md of a run against
// @lexical/y, and the BASE / NEW comparison.
import { writeFileSync } from "node:fs";
import { join } from "node:path";

import * as v from "valibot";

import { meanCi, pairedRatio, verdict, type Ratio } from "./stats.ts";

// ---------------------------------------------------------------- shape of results.json

const TreeInfo = v.object({
  path: v.string(),
  head: v.string(),
  subject: v.string(),
  dirty: v.boolean(),
  srcHash: v.string(),
});
const SubjectInfo = v.object({
  kind: v.picklist(["docnode", "yjs", "yjs13"]),
  name: v.string(),
  label: v.string(),
});
const ChildRun = v.object({
  code: v.nullable(v.number()),
  ms: v.number(),
  stderr: v.string(),
});
const Process = v.object({
  ...ChildRun.entries,
  round: v.number(),
  group: v.string(),
  subject: v.string(),
  load1: v.optional(v.number()),
});
export const Results = v.object({
  meta: v.object({
    generatedAt: v.string(),
    mode: v.picklist(["single", "compare"]),
    node: v.string(),
    lexical: v.string(),
    lexicalY: v.string(),
    yjs: v.string(),
    cores: v.number(),
    machineAtStart: v.unknown(),
    rounds: v.number(),
    trees: v.record(v.string(), TreeInfo),
  }),
  subjects: v.array(SubjectInfo),
  stageMs: v.record(v.string(), v.number()),
  timings: v.optional(
    v.object({
      /** subject -> metric -> one value per round */
      samples: v.record(v.string(), v.record(v.string(), v.array(v.number()))),
      processes: v.array(Process),
    }),
  ),
  machineAtEnd: v.optional(v.unknown()),
});
export type Results = v.InferOutput<typeof Results>;
export type TreeInfo = v.InferOutput<typeof TreeInfo>;
export type ChildRun = v.InferOutput<typeof ChildRun>;
type SubjectInfo = v.InferOutput<typeof SubjectInfo>;

// ---------------------------------------------------------------- formatting

const ms = (values: number[] | undefined) => {
  if (values === undefined || values.length === 0) return "—";
  const { mean, half, n } = meanCi(values);
  const digits = mean < 10 ? 2 : mean < 100 ? 1 : 0;
  const fmt = (value: number) =>
    value.toLocaleString("en-US", {
      minimumFractionDigits: digits,
      maximumFractionDigits: digits,
    });
  return Number.isNaN(half)
    ? `${fmt(mean)} ms (n=${n})`
    : `${fmt(mean)} ± ${fmt(half)} ms (n=${n})`;
};
const pct = (ratio: number) =>
  Number.isNaN(ratio)
    ? "?"
    : `${ratio >= 1 ? "+" : "−"}${Math.abs((ratio - 1) * 100).toFixed(1)} %`;
const ratioText = (ratio: Ratio) =>
  Number.isNaN(ratio.ratio)
    ? "—"
    : `${pct(ratio.ratio)} [${pct(ratio.low)}, ${pct(ratio.high)}]`;
const table = (header: string[], rows: string[][]) =>
  [
    `| ${header.join(" | ")} |`,
    `|${header.map(() => "---").join("|")}|`,
    ...rows.map((row) => `| ${row.join(" | ")} |`),
  ].join("\n");

const TIMING_ROWS: [string, string][] = [
  ["keystrokeP50_1000", "Keystroke p50, 1,000 paragraphs"],
  ["keystrokeP50_10000", "Keystroke p50, 10,000 paragraphs †"],
  [
    "keystrokeStoredP50_1000",
    "Keystroke p50, 1,000 paragraphs, editor opened from the stored document",
  ],
  [
    "keystrokeStoredP50_10000",
    "Keystroke p50, 10,000 paragraphs, editor opened from the stored document",
  ],
  ["load10000", "Load 10,000 paragraphs (doc + editor)"],
  ["loadMarch", "Load the March doc (mean of 20 loads)"],
  ["saveAfterSession", "Save after the session (mean of 10 saves)"],
];
const DAGGER =
  '† The editor of this row was built in place. `@lexical/y`\'s load recreates every Lexical node with new keys, so its node Map ends about twice as large and its lookups are shorter; the rows opened from the stored document do not have this effect (README, "Known measurement effects").';

const header = (results: Results) => {
  const { meta } = results;
  const [binding, yjs] = results.subjects.some(({ kind }) => kind === "yjs13")
    ? ["@lexical/yjs", "yjs"]
    : ["@lexical/y", "@y/y"];
  return [
    `Generated ${meta.generatedAt}. Node ${meta.node}, Lexical ${meta.lexical} for every subject, ${binding} ${meta.lexicalY} with ${yjs} ${meta.yjs}. Machine at start: ${JSON.stringify(meta.machineAtStart)}.`,
    "",
    ...Object.entries(meta.trees).map(
      ([name, tree]) =>
        `- Tree \`${name}\`: ${tree.head.slice(0, 8)} "${tree.subject}"${tree.dirty ? " (uncommitted changes in packages/docnode*)" : ""}, sources ${tree.srcHash}.`,
    ),
    "",
  ];
};

const stageTimes = (results: Results) => [
  "## Stage times",
  "",
  ...Object.entries(results.stageMs).map(
    ([stage, value]) => `- ${stage}: ${(value / 1000).toFixed(1)} s`,
  ),
  "",
];

const pairedRows = (
  samples: Record<string, Record<string, number[]>>,
  base: SubjectInfo,
  next: SubjectInfo,
  withMeans: boolean,
) =>
  TIMING_ROWS.map(([metric, label]) => {
    const a = samples[base.name]?.[metric];
    const b = samples[next.name]?.[metric];
    const ratio = pairedRatio(a ?? [], b ?? []);
    return [
      label,
      ...(withMeans ? [ms(a), ms(b)] : []),
      ratioText(ratio),
      Number.isNaN(ratio.ratio) ? "—" : verdict(ratio),
    ];
  });

// ---------------------------------------------------------------- the reports

/** results.md of a run: DocNode against @lexical/y. */
export function writeReport(outDir: string, results: Results) {
  const samples = results.timings?.samples ?? {};
  const yjs = results.subjects.find((subject) => subject.kind !== "docnode");
  const docnode = results.subjects.find(
    (subject) => subject.kind === "docnode",
  );
  const lines = [
    `# Lexical fair benchmark: ${docnode?.label ?? "?"} vs ${yjs?.label ?? "@lexical/y"}`,
    "",
    ...header(results),
    "Times: fresh processes, 2 unrecorded passes then 1 measured pass each, mean ± 95 % interval over rounds; lower is better. Correctness and sizes are the CI tests of tests/docnode-lexical/benchmarks.",
    "",
    "## Timings",
    "",
    table(
      ["Row", yjs?.label ?? "@lexical/y", docnode?.label ?? "DocNode"],
      TIMING_ROWS.map(([metric, label]) => [
        label,
        ...[yjs, docnode].map((subject) =>
          subject ? ms(samples[subject.name]?.[metric]) : "—",
        ),
      ]),
    ),
    "",
  ];
  if (results.timings && yjs && docnode)
    lines.push(
      `Paired timing ratio, ${docnode.label} / ${yjs.label} (geometric mean of the per-round ratios, 95 % interval; "better" / "worse" only when the whole interval is on one side):`,
      "",
      table(
        ["Row", "Ratio", "Verdict"],
        pairedRows(samples, yjs, docnode, false),
      ),
      "",
      DAGGER,
      "",
    );
  lines.push(...stageTimes(results));
  writeFileSync(join(outDir, "results.md"), lines.join("\n"));
}

/** results.md of a BASE / NEW comparison. */
export function writeCompareReport(outDir: string, results: Results) {
  const [base, next] = results.subjects;
  if (base === undefined || next === undefined) return;
  const lines = [
    `# Lexical fair benchmark: ${next.label} against ${base.label}`,
    "",
    ...header(results),
    "@lexical/y is not run in this mode. Correctness and sizes: run the CI tests on both trees (tests/docnode-lexical/benchmarks).",
    "",
  ];
  if (results.timings)
    lines.push(
      "## Timings (paired rounds, lower is better)",
      "",
      "Each round runs BASE and NEW in fresh processes, one after the other, alternating which goes first. Ratio = geometric mean of NEW / BASE per round with its 95 % interval.",
      "",
      table(
        ["Row", base.label, next.label, "NEW / BASE", "Verdict"],
        pairedRows(results.timings.samples, base, next, true),
      ),
      "",
      DAGGER,
      "",
    );
  lines.push(...stageTimes(results));
  writeFileSync(join(outDir, "results.md"), lines.join("\n"));
}
