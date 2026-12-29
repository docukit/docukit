// What the quick commands share (quick-compare.ts, quick-table.ts): trees from git refs, bundles, paired rounds and
// the paired statistic. See the README ("Quick check").
import { execFileSync, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  statSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { RunFile } from "./files.ts";
import { num, quantile } from "./stats.ts";

export const W = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
/** The root of the repository W is in: paths like packages/docnode are read from there. */
const TOP = execFileSync("git", ["-C", W, "rev-parse", "--show-toplevel"], {
  encoding: "utf8",
}).trim();
const git = (...a: string[]) =>
  execFileSync("git", ["-C", TOP, ...a], { encoding: "utf8" }).trim();
export const log = (...a: unknown[]) =>
  console.log(new Date().toISOString(), ...a);

const MIN_PCT = 2;
export const TINY_MS = 0.1;
/** ln Γ(x) (Lanczos, g = 7), for the Student t distribution below. */
function lnGamma(x: number): number {
  const c = [
    0.99999999999980993, 676.5203681218851, -1259.1392167224028,
    771.32342877765313, -176.61502916214059, 12.507343278686905,
    -0.13857109526572012, 9.9843695780195716e-6, 1.5056327351493116e-7,
  ];
  if (x < 0.5)
    return Math.log(Math.PI / Math.sin(Math.PI * x)) - lnGamma(1 - x);
  x -= 1;
  let a = c[0]!;
  const t = x + 7.5;
  for (let i = 1; i < 9; i++) a += c[i]! / (x + i);
  return (
    0.5 * Math.log(2 * Math.PI) + (x + 0.5) * Math.log(t) - t + Math.log(a)
  );
}
/** The continued fraction of the regularized incomplete beta function (Numerical Recipes, betacf). */
function betaFraction(a: number, b: number, x: number) {
  const TINY = 1e-300;
  let c = 1,
    d = 1 - ((a + b) * x) / (a + 1);
  if (Math.abs(d) < TINY) d = TINY;
  d = 1 / d;
  let h = d;
  for (let m = 1; m <= 300; m++) {
    const m2 = 2 * m;
    for (const aa of [
      (m * (b - m) * x) / ((a - 1 + m2) * (a + m2)),
      (-(a + m) * (a + b + m) * x) / ((a + m2) * (a + 1 + m2)),
    ]) {
      d = 1 + aa * d;
      if (Math.abs(d) < TINY) d = TINY;
      c = 1 + aa / c;
      if (Math.abs(c) < TINY) c = TINY;
      d = 1 / d;
      h *= d * c;
    }
    if (Math.abs(d * c - 1) < 3e-14) break;
  }
  return h;
}
/** The regularized incomplete beta function I_x(a, b). */
function incompleteBeta(x: number, a: number, b: number) {
  if (x <= 0) return 0;
  if (x >= 1) return 1;
  const front = Math.exp(
    lnGamma(a + b) -
      lnGamma(a) -
      lnGamma(b) +
      a * Math.log(x) +
      b * Math.log(1 - x),
  );
  return x < (a + 1) / (a + b + 2)
    ? (front * betaFraction(a, b, x)) / a
    : 1 - (front * betaFraction(b, a, 1 - x)) / b;
}
/** The two-sided Student t quantile: P(|T| <= t) = level with `df` degrees of freedom (bisection). */
function tQuantile(level: number, df: number) {
  const tail = (t: number) => incompleteBeta(df / (df + t * t), df / 2, 0.5);
  let lo = 0,
    hi = 1e4;
  for (let i = 0; i < 200; i++) {
    const mid = (lo + hi) / 2;
    if (tail(mid) > 1 - level) lo = mid;
    else hi = mid;
  }
  return (lo + hi) / 2;
}

/** The fair harness rows DocNode runs, by kind. */
const TREE_ROWS = [
  "[B1.8]",
  "[B1.9]",
  "[B1.10]",
  "[B1.11]",
  "[B3.1]",
  "[B3.2]",
  "[B3.3]",
  "[B3.4]",
];
const TEXT_ROWS = [
  "[B1.1]",
  "[B1.2]",
  "[B1.3]",
  "[B1.4]",
  "[B1.5]",
  "[B1.6]",
  "[B1.7]",
  "[B2.1]",
  "[B2.2]",
  "[B2.3]",
  "[B2.4]",
  "[B3.5]",
  "[B4]",
];
/**
 * Which rows a changed file of packages/docnode/src can move. A file that is not listed moves every tree row. Text rows
 * run only where the adapter finds the tree's text (otherwise the child reports "not supported" and they are skipped).
 */
const ROW_MAP: [RegExp, string[]][] = [
  // The text API (text/) and the letters of each mode (modes/<mode>/text.ts, letters.ts).
  [/\/(text\/[^/]+|modes\/[^/]+\/(text|letters))\.ts$/, TEXT_ROWS],
  [/\/exports\/compat\.ts$/, []],
  [/\/types\.ts$/, []],
];
/** The rows the changed files can move, in the harness order. */
export function rowsFor(changed: string[]) {
  const picked = new Set<string>();
  for (const file of changed) {
    const hit = ROW_MAP.find(([re]) => re.test(file));
    for (const row of hit ? hit[1] : TREE_ROWS) picked.add(row);
  }
  return [...TREE_ROWS, ...TEXT_ROWS].filter((r) => picked.has(r));
}

export type Tree = {
  label: string;
  dir: string;
  commit: string;
  sha: string | undefined;
};

/** A tree to bundle from a git ref (exported with git archive, no checkout) or a checkout directory. */
export function treeOf(arg: string): Tree {
  if (existsSync(arg) && statSync(arg).isDirectory()) {
    const dir = resolve(arg);
    let commit = "";
    try {
      commit = execFileSync(
        "git",
        ["-C", dir, "rev-parse", "--short", "HEAD"],
        { encoding: "utf8" },
      ).trim();
      const dirty = execFileSync(
        "git",
        ["-C", dir, "status", "--porcelain", "--", "packages/docnode/src"],
        { encoding: "utf8" },
      ).trim();
      if (dirty) commit += "+dirty";
    } catch {
      commit = "(no git)";
    }
    return { label: arg, dir, commit, sha: undefined };
  }
  const sha = git("rev-parse", "--verify", `${arg}^{commit}`);
  const dir = `${W}/tmp/quick-trees/${sha}`;
  if (!existsSync(`${dir}/packages/docnode/src`)) {
    mkdirSync(dir, { recursive: true });
    const tar = spawnSync(
      "git",
      ["-C", TOP, "archive", sha, "packages/docnode"],
      { maxBuffer: 1 << 30 },
    );
    if (tar.status !== 0) throw new Error(`git archive ${arg} failed`);
    spawnSync("tar", ["-x", "-C", dir], { input: tar.stdout });
  }
  return { label: arg, dir, commit: sha.slice(0, 8), sha };
}

/** The files of packages/docnode/src that differ between two trees. */
export function changedFiles(a: Tree, b: Tree) {
  const src = "packages/docnode/src";
  if (a.sha && b.sha)
    return git("diff", "--name-only", a.sha, b.sha, "--", src)
      .split("\n")
      .filter(Boolean);
  const list = (root: string, at = ""): string[] =>
    readdirSync(join(root, at), { withFileTypes: true }).flatMap((e) =>
      e.isDirectory() ? list(root, join(at, e.name)) : [join(at, e.name)],
    );
  const files = new Set([...list(join(a.dir, src)), ...list(join(b.dir, src))]);
  return [...files]
    .filter((f) => {
      const x = join(a.dir, src, f),
        y = join(b.dir, src, f);
      return (
        !existsSync(x) ||
        !existsSync(y) ||
        !readFileSync(x).equals(readFileSync(y))
      );
    })
    .map((f) => `${src}/${f}`);
}

/**
 * Whether a tree has the `text()` state (milestone 2), so it can run the text
 * rows: in `src/text.ts` until 0.6, in `src/text/` from then on.
 */
export const hasText = (tree: Tree) =>
  ["text.ts", "text/index.ts"].some((file) =>
    existsSync(`${tree.dir}/packages/docnode/src/${file}`),
  );

/** Bundles a tree with the crdt-benchmarks adapter into bundles/<name>.mjs. `FAIR_CRDT=1`: in `crdt()` mode. */
export function bundle(name: string, tree: Tree) {
  mkdirSync(`${W}/bundles`, { recursive: true });
  const status = spawnSync(
    process.execPath,
    [
      `${W}/scripts/build.ts`,
      tree.dir,
      `${W}/scripts/docnodeAdapter.ts`,
      `${W}/bundles/${name}.mjs`,
      ...(process.env.FAIR_CRDT === "1" ? ["--crdt"] : []),
    ],
    { env: { ...process.env, W }, stdio: ["ignore", "ignore", "inherit"] },
  ).status;
  if (status !== 0) throw new Error(`could not bundle ${tree.label}`);
}

export type Sample = {
  round: number;
  load1min: number;
  raw: Record<string, unknown>;
  /** The run.ts run the sample comes from: a timing comparison pairs samples of one run only. */
  runId?: string | undefined;
};
/** row (short name, `[B1.8]`) -> library -> samples, with rounds numbered across runs. */
export type Store = Map<string, Map<string, Sample[]>>;

/**
 * Runs `count` rounds of `rows` for `subjects` with run.ts (each round runs every subject once, in alternating
 * order, with two warm-up passes) and adds the samples to `store`, numbering rounds from `offset`. Returns the
 * loads seen and whether run.ts reached its block-replacement cap (then nothing of this run may decide). `env`: more
 * variables for run.ts (FAIR_IC, MODE, DEADLINE).
 */
export function runRounds(
  out: string,
  subjects: string[],
  rows: string[],
  count: number,
  store: Store,
  offset: number,
  env: Record<string, string> = {},
) {
  const status = spawnSync(process.execPath, [`${W}/scripts/fair/run.ts`], {
    env: {
      ...process.env,
      W,
      OUT: out,
      SUBJECTS: subjects.join(","),
      ROWS: rows.join(","),
      ROUNDS: String(count),
      FAIR_WARM: process.env.FAIR_WARM ?? "2",
      ...env,
    },
    stdio: ["ignore", "inherit", "inherit"],
  }).status;
  // 3 = the block-replacement cap was reached (README rule 10): the samples it kept are valid, but too few to decide.
  if (status !== 0 && status !== 3)
    throw new Error(`run.ts failed (${status})`);
  const data = RunFile.read(out);
  for (const [name, byLib] of Object.entries(data.timing)) {
    const row = name.slice(0, name.indexOf("]") + 1);
    const byRow = store.get(row) ?? new Map<string, Sample[]>();
    store.set(row, byRow);
    for (const [lib, value] of Object.entries(byLib)) {
      const list = byRow.get(lib) ?? [];
      byRow.set(lib, list);
      for (const s of value.samples) {
        const raw: Record<string, unknown> = {};
        for (const [k, v] of Object.entries(s.raw))
          raw[k.replace(name, row)] = v;
        list.push({
          ...s,
          round: s.round + offset,
          raw,
          runId: data.meta.runId,
        });
      }
    }
  }
  return {
    loads: (data.meta.loads ?? []).map((l) => l.load1min),
    capReached: !!data.meta.capReached,
    replaced: (data.meta.replaced ?? []).length,
  };
}

/**
 * The sizes pass (S, README rule 9): one process per subject and row, no warm-up, ids from the seeded sources
 * (seeded-random.ts), so the same trees give the same bytes in every run. Returns row -> subject -> raw sizes.
 */
export function sizes(out: string, subjects: string[], rows: string[]) {
  const store: Store = new Map();
  runRounds(out, subjects, rows, 1, store, 0, {
    MODE: "extra",
    FAIR_WARM: "0",
  });
  const bySubject = new Map<string, Map<string, Record<string, unknown>>>();
  for (const [row, byLib] of store)
    for (const [lib, list] of byLib)
      if (list[0]) {
        const byRow =
          bySubject.get(row) ?? new Map<string, Record<string, unknown>>();
        bySubject.set(row, byRow);
        byRow.set(lib, list[0].raw);
      }
  return bySubject;
}
/** The exact size columns of the S pass: bytes per update (uncompressed) and the stored doc (gzip, uncompressed). */
export const SIZE_COLS = ["bytes", "docGzip", "docRaw"] as const;
export const sizeOf = (raw: Record<string, unknown>, col: string) =>
  col === "bytes"
    ? Number(raw.updates)
      ? Number(raw.bytes) / Number(raw.updates)
      : NaN
    : Number(raw[col]);

/** The values of one library in one cell, by round. */
export function valuesOf(store: Store, row: string, lib: string, key: string) {
  const m = new Map<number, number>();
  for (const s of store.get(row)?.get(lib) ?? []) {
    const v = s.raw[`${row} (${key})`];
    if (v !== undefined) m.set(s.round, num(v));
  }
  return m;
}

export type Paired = {
  pct: number;
  ci: [number, number];
  level: number;
  rounds: number;
  libMean: number;
  refMean: number;
  /** How much the pairs disagree: the 10-90 % range of the block ratios, in points. */
  spread: number;
};

/**
 * `lib` against `ref`, paired by round: the mean of ln(lib / ref) over two-round blocks (a block holds both orders
 * of the pair), with a Student t interval at `level`. undefined with fewer than two full blocks.
 */
export function paired(
  lib: Map<number, number>,
  ref: Map<number, number>,
  level: number,
): Paired | undefined {
  const blocks = new Map<number, { l: number; r: number; k: number }>();
  for (const [round, x] of lib) {
    const y = ref.get(round);
    if (y === undefined) continue;
    const k = Math.floor(round / 2);
    const b = blocks.get(k) ?? { l: 0, r: 0, k: 0 };
    blocks.set(k, b);
    b.l += x;
    b.r += y;
    b.k++;
  }
  const full = [...blocks.values()].filter(
    (b) => b.k === 2 && b.l > 0 && b.r > 0,
  );
  if (full.length < 2) return undefined;
  const logs = full.map((b) => Math.log(b.l / b.r));
  const mean = logs.reduce((a, c) => a + c, 0) / logs.length;
  const sd = Math.sqrt(
    logs.reduce((a, c) => a + (c - mean) ** 2, 0) / (logs.length - 1),
  );
  const t = tQuantile(level, logs.length - 1);
  const half = (t * sd) / Math.sqrt(logs.length);
  const ratios = full.map((b) => (b.l / b.r - 1) * 100);
  const avg = (m: Map<number, number>) =>
    [...m.values()].reduce((a, c) => a + c, 0) / m.size;
  return {
    pct: (Math.exp(mean) - 1) * 100,
    ci: [(Math.exp(mean - half) - 1) * 100, (Math.exp(mean + half) - 1) * 100],
    level,
    rounds: full.length * 2,
    libMean: avg(lib),
    refMean: avg(ref),
    spread: quantile(ratios, 0.9) - quantile(ratios, 0.1),
  };
}

/** better / worse / same / inconclusive from an interval, with the ±2 % band of the full method. */
export const outcomeOf = (ci: [number, number]) =>
  ci[1] < -MIN_PCT
    ? "better"
    : ci[0] > MIN_PCT
      ? "worse"
      : ci[0] >= -MIN_PCT && ci[1] <= MIN_PCT
        ? "same"
        : "inconclusive";

/**
 * `lib` against `ref` measured in another run (Welch's interval on the mean of ln values): for Yjs values reused from
 * the cache. Not paired, so load that differs between the two runs moves it; quick-table prints the cache's date.
 */
export function unpaired(
  lib: Map<number, number>,
  ref: Map<number, number>,
  level: number,
): Paired | undefined {
  const x = [...lib.values()].filter((v) => v > 0).map(Math.log);
  const y = [...ref.values()].filter((v) => v > 0).map(Math.log);
  if (x.length < 2 || y.length < 2) return undefined;
  const mean = (a: number[]) => a.reduce((s, v) => s + v, 0) / a.length;
  const variance = (a: number[], m: number) =>
    a.reduce((s, v) => s + (v - m) ** 2, 0) / (a.length - 1);
  const mx = mean(x),
    my = mean(y);
  const vx = variance(x, mx) / x.length,
    vy = variance(y, my) / y.length;
  const se = Math.sqrt(vx + vy);
  const df =
    se === 0
      ? 29
      : (vx + vy) ** 2 / (vx ** 2 / (x.length - 1) + vy ** 2 / (y.length - 1));
  const t = tQuantile(level, Math.max(1, df));
  const avg = (m: Map<number, number>) =>
    [...m.values()].reduce((a, c) => a + c, 0) / m.size;
  const ratios = [...lib.values()].map((v) => (v / Math.exp(my) - 1) * 100);
  return {
    pct: (Math.exp(mx - my) - 1) * 100,
    ci: [
      (Math.exp(mx - my - t * se) - 1) * 100,
      (Math.exp(mx - my + t * se) - 1) * 100,
    ],
    level,
    rounds: Math.min(x.length, y.length),
    libMean: avg(lib),
    refMean: avg(ref),
    spread: quantile(ratios, 0.9) - quantile(ratios, 0.1),
  };
}
