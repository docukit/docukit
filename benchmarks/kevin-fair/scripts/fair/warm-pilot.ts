// Pilot: warm measurement. One process: run the selected rows WARM times without keeping results, then MEAS times
// keeping the exact time / save / load-without-forced-GC of each row.
// usage: node --expose-gc --max-old-space-size=2048 warm-pilot.ts <subject> <rows> <out.json>
import { writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { harness, isRecord, newFactory } from "./harness.ts";

const W =
  process.env.W ?? resolve(fileURLToPath(new URL("../..", import.meta.url)));
const [subject = "", rowsArg = "", out = ""] = process.argv.slice(2);
if (!out) throw new Error("usage: warm-pilot.ts <subject> <rows> <out.json>");
const WARM = Number(process.env.WARM ?? 10),
  MEAS = Number(process.env.MEAS ?? 10);
const prefixes = rowsArg.split(",");
const wanted = (n: string) => prefixes.some((p) => n.startsWith(p));
const factory =
  subject === "yjs13"
    ? await newFactory(`${W}/cb/benchmarks/yjs/factory.js`, "YjsFactory")
    : subject === "yjs14"
      ? await newFactory(`${W}/cb/benchmarks/yjs14/factory.js`, "Yjs14Factory")
      : await newFactory(`${W}/bundles/${subject}.mjs`, "DocNodeFactory");
const lib = await harness(`${W}/cb/js-lib-fair/index.js`);
const info = console.info,
  log = console.log;
console.info = () => undefined;
console.log = () => undefined;
const samples: Record<string, number[]> = {};
const settle = async () => {
  await new Promise((r) => setTimeout(r, 0));
  if (process.env.SETTLE) {
    const gc = globalThis.gc;
    if (!gc) throw new Error("SETTLE needs --expose-gc");
    gc();
    gc();
    await new Promise((r) => setTimeout(r, 0));
  }
};
for (let i = 0; i < WARM + MEAS; i++) {
  await settle();
  for (const k of Object.keys(lib.benchmarkResults))
    delete lib.benchmarkResults[k];
  await lib.runBenchmarks(factory, wanted);
  if (i < WARM) continue;
  for (const [k, v] of Object.entries(lib.benchmarkResults)) {
    if (!/\((?:time|encodeTime|loadNoGc) exact\)$/.test(k)) continue;
    const value = isRecord(v) ? Object.values(v)[0] : undefined;
    if (typeof value === "number") (samples[k] ??= []).push(value);
  }
}
console.info = info;
console.log = log;
writeFileSync(out, JSON.stringify({ subject, node: process.version, samples }));
