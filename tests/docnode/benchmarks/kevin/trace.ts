import { readFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import * as v from "valibot";

/**
 * Martin Kleppmann's editing trace of the LaTeX source of a paper
 * (automerge-perf, CC BY 4.0), as three columns (the position of each edit
 * relative to the previous one, how many letters it deletes and what it
 * inserts) and the final text.
 */
const Trace = v.object({
  positions: v.array(v.number()),
  deletes: v.array(v.number()),
  inserts: v.array(v.string()),
  finalText: v.string(),
});

let trace: v.InferOutput<typeof Trace> | undefined;
/** `file`: where the trace is, when this module is in a bundle. */
export function editingTrace(
  file: string | URL = new URL("automerge-paper.json.gz", import.meta.url),
) {
  const json: unknown = JSON.parse(gunzipSync(readFileSync(file)).toString());
  return (trace ??= v.parse(Trace, json));
}
