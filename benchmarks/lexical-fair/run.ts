// The timings of the Lexical benchmark: DocNode (docnode + docnode-lexical of any tree) against @lexical/y, or two
// DocNode trees against each other. Correctness and sizes are the CI tests of tests/docnode-lexical/benchmarks. See
// README.md.
//
//   node benchmarks/lexical-fair/run.ts trees/<name>                      timings, vs @lexical/y
//   node benchmarks/lexical-fair/run.ts --base trees/a --new trees/b      BASE / NEW: paired timings (no @lexical/y)
//   options: --rounds N (timing rounds, default 5)
//            --crdt: the DocNode subjects use `mode: crdt()` (adapters/docnode-crdt.ts)
//            --yjs13: against @lexical/yjs (Yjs 13) instead of @lexical/y (Yjs 14)
//            --report: measure nothing; rewrite results.md from the saved results.json
//
// A tree is a DocuKit checkout, usually `git worktree add --detach benchmarks/kevin-fair/trees/<name> <ref>`. A relative
// path is looked up from the current folder, then from benchmarks/kevin-fair. Output: benchmarks/lexical-fair/out/.
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { availableParallelism, loadavg } from "node:os";
import { basename, join, resolve } from "node:path";

import * as v from "valibot";

import {
  acquireLock,
  machineState,
} from "../kevin-fair/scripts/fair/machine.ts";
import {
  buildSubject,
  folder,
  hashTree,
  type SubjectSpec,
} from "./src/build.ts";
import {
  Results,
  writeCompareReport,
  writeReport,
  type ChildRun,
  type TreeInfo,
} from "./src/report.ts";

const TIMING_GROUPS = [
  "doc1000",
  "doc10000",
  "stored1000",
  "stored10000",
  "march",
] as const;
/** The anonymized March document of the CI tests (the real one is private). */
const MARCH = resolve(
  folder,
  "../../tests/docnode-lexical/benchmarks/march.json.gz",
);
const NODE_FLAGS = ["--max-old-space-size=2048"];
const CHILD_TIMEOUT_MS = 30 * 60_000;

function parseArgs(argv: string[]) {
  const options: {
    trees: string[];
    base?: string;
    next?: string;
    reportOnly: boolean;
    rounds: number;
    crdt: boolean;
    yjs13: boolean;
  } = { trees: [], reportOnly: false, rounds: 5, crdt: false, yjs13: false };
  for (let index = 0; index < argv.length; index++) {
    const argument = argv[index]!;
    const value = () => {
      const next = argv[++index];
      if (next === undefined) throw new Error(`missing value for ${argument}`);
      return next;
    };
    if (argument === "--rounds") options.rounds = Number(value());
    else if (argument === "--base") options.base = value();
    else if (argument === "--new") options.next = value();
    else if (argument === "--report") options.reportOnly = true;
    else if (argument === "--crdt") options.crdt = true;
    else if (argument === "--yjs13") options.yjs13 = true;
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

function treeInfo(tree: string): TreeInfo {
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

function runChild(args: string[]) {
  return new Promise<ChildRun>((done) => {
    const started = Date.now();
    const child = spawn(process.execPath, [...NODE_FLAGS, ...args], {
      stdio: ["ignore", "ignore", "pipe"],
      env: { ...process.env, NODE_ENV: "production" },
    });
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
  });
}

/** The output of one timing process: metric -> value. */
const readPass = (path: string): Record<string, unknown> => {
  if (!existsSync(path)) return {};
  const json: unknown = JSON.parse(readFileSync(path, "utf8"));
  return v.parse(v.record(v.string(), v.unknown()), json);
};

const versionOf = (name: string) => {
  const json: unknown = JSON.parse(
    readFileSync(join(folder, "../node_modules", name, "package.json"), "utf8"),
  );
  return v.parse(v.object({ version: v.string() }), json).version;
};

async function main() {
  const options = parseArgs(process.argv.slice(2));
  const compare = options.base !== undefined || options.next !== undefined;
  if (compare && (options.base === undefined || options.next === undefined))
    throw new Error("--base and --new go together");
  if (!compare && options.trees.length !== 1)
    throw new Error("give one tree, or --base <tree> --new <tree>");

  const docnodeSpec = (path: string, role?: string): SubjectSpec => {
    const tree = findTree(path);
    const name = basename(tree) + (options.crdt ? "-crdt" : "");
    return {
      kind: "docnode",
      name,
      label: role ? `${role} (${name})` : `DocNode ${name}`,
      tree,
      crdt: options.crdt,
    };
  };
  const specs: SubjectSpec[] =
    options.base !== undefined && options.next !== undefined
      ? [docnodeSpec(options.base, "BASE"), docnodeSpec(options.next, "NEW")]
      : [
          options.yjs13
            ? { kind: "yjs13", name: "lexical-yjs", label: "@lexical/yjs" }
            : { kind: "yjs", name: "lexical-y", label: "@lexical/y" },
          docnodeSpec(options.trees[0]!),
        ];
  if (compare && specs[0]?.name === specs[1]?.name)
    throw new Error("BASE and NEW trees need different folder names");

  const outDir = join(
    folder,
    "out",
    compare
      ? `compare-${specs[0]?.name}-vs-${specs[1]?.name}`
      : `${specs[1]?.name ?? ""}${options.yjs13 ? "-vs-yjs13" : ""}`,
  );
  const rawDir = join(outDir, "raw");
  mkdirSync(rawDir, { recursive: true });
  const write = (results: Results) =>
    compare
      ? writeCompareReport(outDir, results)
      : writeReport(outDir, results);

  if (options.reportOnly) {
    const file = join(outDir, "results.json");
    if (!existsSync(file)) throw new Error(`no results.json in ${outDir}`);
    const json: unknown = JSON.parse(readFileSync(file, "utf8"));
    write(v.parse(Results, json));
    log(`rewrote the report in ${outDir}`);
    return;
  }

  // One benchmark at a time on this machine (kevin-fair rule 10): the whole run holds the lock.
  acquireLock(`lexical-fair ${specs.map((spec) => spec.name).join(" ")}`);

  const results: Results = {
    meta: {
      generatedAt: new Date().toISOString(),
      mode: compare ? "compare" : "single",
      node: process.version,
      lexical: versionOf("lexical"),
      // The binding and Yjs that the run measures (see `header` in report.ts).
      lexicalY: versionOf(options.yjs13 ? "@lexical/yjs" : "@lexical/y"),
      yjs: versionOf(options.yjs13 ? "yjs" : "@y/y"),
      cores: availableParallelism(),
      machineAtStart: machineState(),
      rounds: options.rounds,
      trees: Object.fromEntries(
        specs.flatMap((spec) =>
          spec.kind === "docnode" ? [[spec.name, treeInfo(spec.tree)]] : [],
        ),
      ),
    },
    subjects: specs.map(({ kind, name, label }) => ({ kind, name, label })),
    stageMs: {},
  };
  const save = () =>
    writeFileSync(
      join(outDir, "results.json"),
      `${JSON.stringify(results, null, 1)}\n`,
    );

  let started = Date.now();
  const bundles: Record<string, string> = {};
  for (const spec of specs) {
    log(`build ${spec.label}`);
    bundles[spec.name] = await buildSubject(spec);
    if (
      spec.kind === "docnode" &&
      hashTree(spec.tree) !== results.meta.trees[spec.name]?.srcHash
    )
      throw new Error(`${spec.tree} changed while it was bundled`);
  }
  results.stageMs.build = Date.now() - started;
  save();

  started = Date.now();
  // Paired rounds: in round r every subject runs every group in a fresh process; the subject order alternates
  // between rounds (A B, B A, ...), so a slow spell of the machine hits both sides.
  const timings: NonNullable<Results["timings"]> = {
    samples: {},
    processes: [],
  };
  results.timings = timings;
  for (let round = 0; round < options.rounds; round++) {
    const order = round % 2 === 0 ? specs : [...specs].reverse();
    for (const group of TIMING_GROUPS) {
      for (const spec of order) {
        const file = join(rawDir, `${spec.name}-time-${group}-${round}.json`);
        const load1 = loadavg()[0];
        const status = await runChild([
          bundles[spec.name]!,
          `time:${group}`,
          file,
          MARCH,
        ]);
        timings.processes.push({
          round,
          group,
          subject: spec.name,
          ...(load1 === undefined ? {} : { load1 }),
          ...status,
        });
        const bySubject = (timings.samples[spec.name] ??= {});
        for (const [metric, value] of Object.entries(readPass(file)))
          if (typeof value === "number") (bySubject[metric] ??= []).push(value);
        if (status.code !== 0)
          log(`  FAILED ${spec.name} ${group}: ${status.stderr.slice(-300)}`);
      }
    }
    log(`timings round ${round + 1}/${options.rounds}`);
    save();
  }
  results.stageMs.timings = Date.now() - started;
  results.machineAtEnd = machineState();
  save();
  write(results);
  log(`wrote ${outDir}`);
}

await main();
