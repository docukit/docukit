// DocNode against DocNode (NEW against BASE): time and thread instructions, same statistics.
// A change counts as better / worse only if time and instructions point the same way (both "better" or both "worse").
// A run that reached its block-replacement cap (meta.repeat) gives "no verdict: busy machine". A decided time cell also
// needs its margin (README rule 16: ±2 points for high-relevance cells, ±5 for the rest), else it is inconclusive; the
// bimodality alert is a flag only.
// usage: BASE=<base> NEW=<new> node ic-compare.ts <dir>   (needs kevin-A/B, ic-A/B and, if present, docs-A/B, docs-ic-A/B)
import { writeFileSync } from "node:fs";

import { RunFile, type RunFile as Run } from "./files.ts";
import {
  FLAG_BIMODAL,
  bimodal,
  flagMargin,
  fullMargin,
  marginOf,
} from "./publish.ts";
import {
  judge,
  roundMap,
  num,
  allValues,
  DECIDED,
  NO_OUTCOME_TINY,
  type Judged,
  type Runs,
} from "./stats.ts";
/** The publishing rules on a time cell: margin, then the bimodality alert. */
const publishable = (t: Judged, limit: number, lib: Runs, ref: Runs) => {
  if (t.ci && DECIDED.has(t.outcome) && marginOf(t.ci) > limit) {
    t.outcome = "inconclusive";
    t.flags.push(flagMargin(limit));
  }
  if (bimodal(allValues(lib)) || bimodal(allValues(ref)))
    t.flags.push(FLAG_BIMODAL);
  return t;
};
const [DIR = ""] = process.argv.slice(2),
  NEW = process.env.NEW,
  BASE = process.env.BASE;
if (!NEW || !BASE) throw new Error("set BASE and NEW");
const load = (f: string) => RunFile.readIf(`${DIR}/${f}`);
const series = (
  a: Run | undefined,
  b: Run | undefined,
  row: string,
  lib: string,
  key: string,
) => {
  const get = (run: Run | undefined) =>
    roundMap(run?.timing[row]?.[lib]?.samples, (raw) =>
      raw[`${row} (${key})`] === undefined
        ? undefined
        : num(raw[`${row} (${key})`]),
    );
  return { A: get(a), B: get(b) };
};
const judgement = (t: string, i: string) =>
  t === NO_OUTCOME_TINY
    ? "no outcome (both < 0.1 ms)"
    : t.startsWith("no verdict")
      ? t
      : i.startsWith("no verdict")
        ? `${i} (instructions)`
        : t === "better" && i === "better"
          ? "better"
          : t === "worse" && i === "worse"
            ? "worse"
            : t === "equivalent" && i === "equivalent"
              ? "same"
              : t === "inconclusive" || i === "inconclusive"
                ? "inconclusive"
                : "inconclusive (time and instructions disagree)";
const busy = (...runs: (Run | undefined)[]) => runs.some((r) => r?.meta.repeat);
type Judgement = { time: Judged; ins: Judged; judgement: string };
const out: {
  new: string;
  base: string;
  kevin: Record<string, Record<string, Judgement>>;
  docs: Record<string, Record<string, Judgement>>;
} = { new: NEW, base: BASE, kevin: {}, docs: {} };
const [kA, kB, iA, iB] = [
  load("kevin-A.json"),
  load("kevin-B.json"),
  load("ic-A.json"),
  load("ic-B.json"),
];
// save and load decide with the repeated windows (README rule 18); the single windows (save once = upstream
// encodeTime, loadNoGc, loadKevin = upstream parseTime) are computed too, and shown only.
const KCOLS = [
  ["time", "time exact", "time ins"],
  ["save", "saveRep exact", "saveRep ins"],
  ["load", "loadRep exact", "loadRep ins"],
  ["save once", "encodeTime exact", "encodeTime ins"],
  ["loadNoGc", "loadNoGc exact", "loadNoGc ins"],
  ["loadKevin", "parseTime exact", "parseTime ins"],
] as const;
if (kA && kB && iA && iB)
  for (const row of Object.keys(iA.timing)) {
    const full =
      Object.keys(kA.timing).find((r) =>
        r.startsWith(row.slice(0, row.indexOf("]") + 1)),
      ) ?? row;
    for (const [col, tk, ik] of KCOLS) {
      const lib = series(kA, kB, full, NEW, tk),
        ref = series(kA, kB, full, BASE, tk);
      const t = publishable(
        judge(lib, { [BASE]: ref }, { tiny: true, busy: busy(kA, kB) }),
        fullMargin(full, col),
        lib,
        ref,
      );
      const i = judge(
        series(iA, iB, row, NEW, ik),
        { [BASE]: series(iA, iB, row, BASE, ik) },
        { tiny: false, busy: busy(iA, iB) },
      );
      (out.kevin[row] ??= {})[col] = {
        time: t,
        ins: i,
        judgement: judgement(t.outcome, i.outcome),
      };
    }
  }
const [dA, dB, diA, diB] = [
  load("docs-A.json"),
  load("docs-B.json"),
  load("docs-ic-A.json"),
  load("docs-ic-B.json"),
];
if (dA && dB && diA && diB)
  for (const kind of Object.keys(diA.timing))
    for (const col of ["load", "save", "fromJSON", "toJSON"]) {
      const g = (a: Run, b: Run, lib: string, k: string) => {
        const get = (run: Run) =>
          roundMap(run.timing[kind]?.[lib]?.samples, (raw) => {
            const value = raw[k];
            return typeof value === "number" ? value : undefined;
          });
        return { A: get(a), B: get(b) };
      };
      const lib = g(dA, dB, NEW, col),
        ref = g(dA, dB, BASE, col);
      const t = publishable(
        judge(lib, { [BASE]: ref }, { tiny: true, busy: busy(dA, dB) }),
        5,
        lib,
        ref,
      );
      const i = judge(
        g(diA, diB, NEW, col + "Ins"),
        { [BASE]: g(diA, diB, BASE, col + "Ins") },
        { tiny: false, busy: busy(diA, diB) },
      );
      (out.docs[kind] ??= {})[col] = {
        time: t,
        ins: i,
        judgement: judgement(t.outcome, i.outcome),
      };
    }
writeFileSync(`${DIR}/fair-ic-summary.json`, JSON.stringify(out, null, 1));
console.log("ic summary written");
