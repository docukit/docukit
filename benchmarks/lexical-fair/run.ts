// The Lexical collaboration benchmark: DocNode (docnode + docnode-lexical of any tree) against @lexical/y, in Base
// mode (one central server orders every batch). See README.md.
//
//   node benchmarks/lexical-fair/run.ts trees/<name>                      correctness + sizes + timings, vs @lexical/y
//   node benchmarks/lexical-fair/run.ts --base trees/a --new trees/b      BASE / NEW: per-case changes, size deltas,
//                                                                         paired timings (no @lexical/y)
//   options: --only correctness,sizes,timings   --seeds N (default 40)   --rounds N (timing rounds, default 5)
//            --report: measure nothing; rewrite results.md and lexical-cases.md from the saved results.json (for
//            example after editing classification.ts)
//
// A tree is a DocuKit checkout, usually `git worktree add --detach benchmarks/kevin-fair/trees/<name> <ref>`. A relative
// path is looked up from the current folder, then from benchmarks/kevin-fair. Output: benchmarks/lexical-fair/out/.
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { availableParallelism, loadavg } from "node:os";
import { basename, join, resolve } from "node:path";

import {
  acquireLock,
  machineState,
} from "../kevin-fair/scripts/fair/machine.ts";
import {
  buildSubject,
  bundleSize,
  folder,
  hashTree,
  type SubjectSpec,
} from "./src/build.ts";
import { writeCatalog, writeCompareReport, writeReport } from "./src/report.ts";

const STAGES = ["correctness", "sizes", "timings"] as const;
type Stage = (typeof STAGES)[number];
export const TIMING_GROUPS = [
  "doc1000",
  "doc10000",
  "stored1000",
  "stored10000",
  "march",
] as const;
const SEEDED = resolve(folder, "../kevin-fair/scripts/fair/seeded-random.ts");
const NODE_FLAGS = ["--max-old-space-size=2048"];
const CHILD_TIMEOUT_MS = 30 * 60_000;

function parseArgs(argv: string[]) {
  const options = {
    trees: [] as string[],
    base: undefined as string | undefined,
    next: undefined as string | undefined,
    only: new Set<Stage>(STAGES),
    seeds: 40,
    reportOnly: false,
    rounds: 5,
  };
  for (let index = 0; index < argv.length; index++) {
    const argument = argv[index] as string;
    const value = () => {
      const next = argv[++index];
      if (next === undefined) throw new Error(`missing value for ${argument}`);
      return next;
    };
    if (argument === "--only") {
      const names = value().split(",");
      for (const name of names)
        if (!(STAGES as readonly string[]).includes(name))
          throw new Error(`unknown stage ${name} (${STAGES.join(", ")})`);
      options.only = new Set(names as Stage[]);
    } else if (argument === "--seeds") options.seeds = Number(value());
    else if (argument === "--rounds") options.rounds = Number(value());
    else if (argument === "--base") options.base = value();
    else if (argument === "--new") options.next = value();
    else if (argument === "--report") options.reportOnly = true;
    else if (argument.startsWith("--"))
      throw new Error(`unknown option ${argument}`);
    else options.trees.push(argument);
  }
  return options;
}

function findTree(path: string): string {
  for (const candidate of [
    resolve(path),
    resolve(folder, "../kevin-fair", path),
  ]) {
    if (existsSync(join(candidate, "packages/docnode-lexical/src")))
      return candidate;
  }
  throw new Error(`not a DocuKit tree: ${path}`);
}

function treeInfo(tree: string) {
  const git = (...args: string[]) => {
    try {
      return execFileSync("git", ["-C", tree, ...args], {
        encoding: "utf8",
      }).trim();
    } catch {
      return "unknown";
    }
  };
  return {
    path: tree,
    head: git("rev-parse", "HEAD"),
    subject: git("log", "-1", "--format=%s"),
    dirty:
      git(
        "status",
        "--porcelain",
        "--",
        "packages/docnode",
        "packages/docnode-lexical",
      ) !== "",
    srcHash: hashTree(tree),
  };
}

const log = (...args: unknown[]) =>
  console.log(new Date().toISOString().slice(11, 19), ...args);

function runChild(args: string[], extraFlags: string[] = []) {
  return new Promise<{ code: number | null; ms: number; stderr: string }>(
    (done) => {
      const started = Date.now();
      const child = spawn(
        process.execPath,
        [...NODE_FLAGS, ...extraFlags, ...args],
        {
          stdio: ["ignore", "ignore", "pipe"],
          env: { ...process.env, NODE_ENV: "production" },
        },
      );
      let stderr = "";
      child.stderr.on("data", (chunk: Buffer) => {
        stderr = (stderr + chunk.toString()).slice(-4000);
      });
      const timer = setTimeout(() => child.kill("SIGKILL"), CHILD_TIMEOUT_MS);
      child.on("exit", (code) => {
        clearTimeout(timer);
        done({
          code,
          ms: Date.now() - started,
          stderr: code === 0 ? "" : stderr,
        });
      });
    },
  );
}

const readJson = (path: string): Record<string, unknown> | undefined =>
  existsSync(path)
    ? (JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>)
    : undefined;

async function main() {
  const options = parseArgs(process.argv.slice(2));
  const compare = options.base !== undefined || options.next !== undefined;
  if (compare && (options.base === undefined || options.next === undefined))
    throw new Error("--base and --new go together");
  if (!compare && options.trees.length !== 1)
    throw new Error("give one tree, or --base <tree> --new <tree>");

  const docnodeSpec = (path: string, role?: string): SubjectSpec => {
    const tree = findTree(path);
    const name = basename(tree);
    return {
      kind: "docnode",
      name,
      label: role ? `${role} (${name})` : `DocNode ${name}`,
      tree,
    };
  };
  const specs: SubjectSpec[] = compare
    ? [
        docnodeSpec(options.base as string, "BASE"),
        docnodeSpec(options.next as string, "NEW"),
      ]
    : [
        { kind: "yjs", name: "lexical-y", label: "@lexical/y" },
        docnodeSpec(options.trees[0] as string),
      ];
  if (compare && specs[0]?.name === specs[1]?.name)
    throw new Error("BASE and NEW trees need different folder names");

  const outDir = join(
    folder,
    "out",
    compare
      ? `compare-${specs[0]?.name}-vs-${specs[1]?.name}`
      : (specs[1]?.name ?? ""),
  );
  const rawDir = join(outDir, "raw");
  mkdirSync(rawDir, { recursive: true });

  if (options.reportOnly) {
    const saved = readJson(join(outDir, "results.json"));
    if (saved === undefined) throw new Error(`no results.json in ${outDir}`);
    if (compare) await writeCompareReport(outDir, saved);
    else {
      await writeReport(outDir, saved);
      await writeCatalog(outDir, saved);
    }
    log(`rewrote the reports in ${outDir}`);
    return;
  }

  // One benchmark at a time on this machine (kevin-fair rule 10): the whole run holds the lock, since the correctness
  // and sizes passes would also disturb another benchmark's timings.
  acquireLock(`lexical-fair ${specs.map((spec) => spec.name).join(" ")}`);

  const versions = (name: string) =>
    (
      JSON.parse(
        readFileSync(
          join(folder, "node_modules", name, "package.json"),
          "utf8",
        ),
      ) as { version: string }
    ).version;
  const results: Record<string, unknown> & { stageMs: Record<string, number> } =
    {
      meta: {
        generatedAt: new Date().toISOString(),
        mode: compare ? "compare" : "single",
        node: process.version,
        lexical: versions("lexical"),
        lexicalY: versions("@lexical/y"),
        yjs: versions("@y/y"),
        cores: availableParallelism(),
        machineAtStart: machineState(),
        options: {
          stages: [...options.only],
          seeds: options.seeds,
          rounds: options.rounds,
        },
        trees: Object.fromEntries(
          specs.flatMap((spec) =>
            spec.kind === "docnode" ? [[spec.name, treeInfo(spec.tree)]] : [],
          ),
        ),
      },
      subjects: specs.map(({ kind, name, label }) => ({ kind, name, label })),
      stageMs: {},
    };
  // A partial run (`--only`) keeps the saved results of the stages it does not run, so `--only correctness` never
  // wipes the sizes and timings.
  const previous = readJson(join(outDir, "results.json"));
  const carried: Record<string, string> = {};
  if (
    previous !== undefined &&
    JSON.stringify(previous.subjects) === JSON.stringify(results.subjects)
  ) {
    const savedAt = String(
      (previous.meta as { generatedAt?: unknown } | undefined)?.generatedAt,
    );
    const savedStageMs = (previous.stageMs ?? {}) as Record<string, number>;
    for (const stage of STAGES) {
      if (options.only.has(stage) || previous[stage] === undefined) continue;
      results[stage] = previous[stage];
      if (savedStageMs[stage] !== undefined)
        results.stageMs[stage] = savedStageMs[stage];
      carried[stage] = savedAt;
    }
  }
  (results.meta as Record<string, unknown>).carriedOver = carried;
  const save = () =>
    writeFileSync(
      join(outDir, "results.json"),
      `${JSON.stringify(results, null, 1)}\n`,
    );

  let started = Date.now();
  const bundles: Record<string, string> = {};
  const bundleSizes: Record<string, unknown> = {};
  for (const spec of specs) {
    log(`build ${spec.label}`);
    bundles[spec.name] = await buildSubject(spec);
    bundleSizes[spec.name] = await bundleSize(spec);
    if (
      spec.kind === "docnode" &&
      hashTree(spec.tree) !== treeInfo(spec.tree).srcHash
    )
      throw new Error(`${spec.tree} changed while it was bundled`);
  }
  results.bundle = bundleSizes;
  results.stageMs.build = Date.now() - started;
  save();

  if (options.only.has("correctness")) {
    started = Date.now();
    const correctness: Record<string, unknown> = {};
    for (const spec of specs) {
      log(`correctness ${spec.label}`);
      const file = join(rawDir, `${spec.name}-correctness.json`);
      const status = await runChild([
        bundles[spec.name] as string,
        "correctness",
        file,
        String(options.seeds),
      ]);
      correctness[spec.name] = { ...readJson(file), run: status };
      if (status.code !== 0) log(`  FAILED: ${status.stderr.slice(-500)}`);
    }
    results.correctness = correctness;
    results.stageMs.correctness = Date.now() - started;
    save();
  }

  if (options.only.has("sizes")) {
    started = Date.now();
    const sizes: Record<string, unknown> = {};
    for (const spec of specs) {
      log(`sizes ${spec.label}`);
      const file = join(rawDir, `${spec.name}-sizes.json`);
      const status = await runChild(
        [bundles[spec.name] as string, "sizes", file],
        ["--import", SEEDED],
      );
      sizes[spec.name] = { ...readJson(file), run: status };
      if (status.code !== 0) log(`  FAILED: ${status.stderr.slice(-500)}`);
    }
    results.sizes = sizes;
    results.stageMs.sizes = Date.now() - started;
    save();
  }

  if (options.only.has("timings")) {
    started = Date.now();
    // Paired rounds: in round r every subject runs every group in a fresh process; the subject order alternates
    // between rounds (A B, B A, ...), so a slow spell of the machine hits both sides.
    const samples: Record<string, Record<string, number[]>> = {};
    const processes: unknown[] = [];
    for (let round = 0; round < options.rounds; round++) {
      const order = round % 2 === 0 ? specs : [...specs].reverse();
      for (const group of TIMING_GROUPS) {
        for (const spec of order) {
          const file = join(rawDir, `${spec.name}-time-${group}-${round}.json`);
          const load1 = loadavg()[0];
          const status = await runChild([
            bundles[spec.name] as string,
            `time:${group}`,
            file,
          ]);
          processes.push({
            round,
            group,
            subject: spec.name,
            load1,
            ...status,
          });
          const values = readJson(file) ?? {};
          const bySubject = (samples[spec.name] ??= {});
          for (const [metric, value] of Object.entries(values))
            if (typeof value === "number")
              (bySubject[metric] ??= []).push(value);
          if (status.code !== 0)
            log(`  FAILED ${spec.name} ${group}: ${status.stderr.slice(-300)}`);
        }
      }
      log(`timings round ${round + 1}/${options.rounds}`);
      results.timings = { samples, processes };
      save();
    }
    results.stageMs.timings = Date.now() - started;
    save();
  }

  results.machineAtEnd = machineState();
  save();
  if (compare) {
    await writeCompareReport(outDir, results);
  } else {
    await writeReport(outDir, results);
    await writeCatalog(outDir, results);
  }
  log(`wrote ${outDir}`);
}

await main();
