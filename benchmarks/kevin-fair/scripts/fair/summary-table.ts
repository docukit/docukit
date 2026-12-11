// The artifact's table from a full-method summary (all.ts → fair-summary.json): one DocNode bundle against the
// better of Yjs 13 and Yjs 14, with the same look as quick-table.ts (colors, dimmed low-relevance cells, a tooltip
// per cell and an "updated" note per row).
// usage: node scripts/fair/summary-table.ts <dir with fair-summary.json> <bundle> <label for the tooltip> [rows] [out]
//   rows: comma list of short names (G1.8 and G1.9 too), default every row of the summary except G1.8 and G1.9.
// Writes <out> (default <dir>/table.html).
//
// It refuses (exits with an error, writes nothing) when a timing cell of the bundle has no pairing record, or its
// reference was not measured in the same runs (README rule 16): a table never mixes runs or days in a timing cell.
// A tie and no verdict ("⚠ No verdict · margin ±N points") never look the same; a table with no warning says
// "Clean measurement" in one line.
import { writeFileSync } from "node:fs";

import { Summary, runsOf } from "./files.ts";
import { CLEAN, ROW_TEXT, relevance, warningOf, type Rel } from "./publish.ts";

const [DIR, LIB, LABEL, ROWS, OUT] = process.argv.slice(2);
if (!DIR || !LIB || !LABEL)
  throw new Error(
    "usage: node scripts/fair/summary-table.ts <dir> <bundle> <label> [rows]",
  );
const S = Summary.read(`${DIR}/fair-summary.json`);

const YJS_NAME: Record<string, string> = {
  yjs13: "Yjs 13",
  yjs14: "Yjs 14",
  yjs13xml: "Yjs 13 XmlElement",
  yjs14node: "Yjs 14 Node",
};
const ORDER = Object.keys(ROW_TEXT).filter((r) => !r.startsWith("[G"));
/** Column of the table, its key in the summary, its title and relevance. Memory = memFairWarm (the second load). */
const COLUMNS: [string, string, Rel][] = [
  ["bytes", "bytes per update<br><small>uncompressed</small>", "hi"],
  ["doc", "document<br><small>gzip</small>", "hi"],
  ["docRaw", "document<br><small>uncompressed</small>", "hi"],
  ["load", "load<br><small>mean of up to 50 repeats</small>", "hi"],
  ["mem", "memory", "mid"],
  ["time", "time", "mid"],
  ["save", "save<br><small>mean of up to 50 repeats</small>", "lo"],
];
/** Shown only, in the tooltip of the deciding cell: the single window of each process (README rule 18). */
const ONCE: Record<string, [string, string]> = {
  load: ["loadNoGc", "load once"],
  save: ["saveOnce", "save once"],
};
const EXACT = new Set(["bytes", "doc", "docRaw"]);
const TIMING = new Set(["load", "time", "save"]);
const PILL = { hi: "high", mid: "medium", lo: "low" };
const num = (n: number, d: number) =>
  n.toLocaleString("en-US", {
    minimumFractionDigits: d,
    maximumFractionDigits: d,
  });
const sgnPct = (p: number) =>
  `${p > 0.05 ? "+" : p < -0.05 ? "−" : ""}${num(Math.abs(p), Math.abs(p) < 10 ? 1 : 0)} %`;
const unit = (col: string, v: number) => {
  if (col === "bytes") return `${num(v, 1)} B`;
  if (col === "doc" || col === "docRaw")
    return v >= 1000 ? `${num(v / 1000, 1)} KB` : `${num(v, 0)} B`;
  if (col === "mem")
    return v >= 1e6 ? `${num(v / 1e6, 2)} MB` : `${num(v / 1e3, 1)} kB`;
  return `${num(v, 2)} ms`;
};
const WORD: Record<string, string> = {
  better: "better",
  worse: "worse",
  equivalent: "tie",
  "equal (small)": "equal (small)",
  inconclusive: "no verdict",
  "no verdict: A/B drift": "no verdict: runs A and B disagree",
  "no verdict: busy machine": "no verdict: busy machine",
  "no verdict: unpaired reference":
    "no verdict: the reference was not measured in the same run",
};
const CLASS: Record<string, string> = {
  better: "good",
  worse: "bad",
  equivalent: "eq",
  "equal (small)": "eq",
};
const FLAG: Record<string, string> = {
  "low precision": "low precision",
  fragile: "fragile (one round moves the result)",
};

const full = Object.keys(S.cells);
const wanted = ROWS
  ? ROWS.split(",").filter((r) => full.some((f) => f.startsWith(r)))
  : ORDER.filter((r) => full.some((f) => f.startsWith(r)));

// Refuse mixed, unpaired or missing references in timing cells (README rule 16).
const refused: string[] = [];
let timingCells = 0;
for (const row of wanted) {
  const name = full.find((f) => f.startsWith(row));
  for (const col of TIMING) {
    const c = name ? S.cells[name]?.[col] : undefined;
    const x = c?.[LIB];
    if (!x) continue;
    timingCells++;
    if (x.pct == null) continue; // both means < 0.1 ms: no comparison
    if (!x.ref || !c?.[x.ref])
      refused.push(`${row} ${col}: its reference is missing`);
    else if (!x.pairing)
      refused.push(`${row} ${col}: no pairing record (made before run ids)`);
    else if (!x.pairing.ok) refused.push(`${row} ${col}: ${x.pairing.why}`);
  }
}
if (!full.some((f) => S.cells[f]?.load))
  refused.push(
    "no repeated load cell: the summary was made before the repeated save and load windows (README rule 18)",
  );
if (timingCells === 0)
  refused.push(
    `"${LIB}" has no timing cell in this summary (subjects: ${Object.keys(S.cells[full[0]!]?.time ?? {}).join(", ")})`,
  );
if (refused.length) {
  console.error(
    `REFUSED (README rule 16): missing, unpaired or mixed timing references; measure again with the full method:\n  ${refused.join("\n  ")}`,
  );
  process.exit(1);
}
let warned = 0;
// `meta.runs` is keyed by set (kevin, g, text) and then by run (A, B, gc, ...); older summaries had the runs at once.
const runs = runsOf(S.meta.runs).filter((r) => (r.rounds ?? 0) >= 30);
const started = runs.flatMap((r) => (r.started ? [r.started] : [])).sort()[0];
const loads = runs.map((r) => r.loadSummary?.median ?? Number.NaN);
const maxLoad = Math.max(...runs.map((r) => r.loadSummary?.max ?? Number.NaN));
const day = new Date(started ?? Number.NaN).toLocaleString("en-US", {
  day: "numeric",
  month: "short",
  hour: "2-digit",
  minute: "2-digit",
});
const head = `<tr><th>Row</th>${COLUMNS.map(([, title, rel]) => `<th>${title}<br><span class="pill ${rel}">${PILL[rel]}</span></th>`).join("")}</tr>`;
const body = wanted
  .map((row) => {
    const name = full.find((f) => f.startsWith(row));
    const fallback: [string, Rel] = [row, "lo"];
    const [text, rowRel] = ROW_TEXT[row] ?? fallback;
    const ageTip = `Measured ${day} · full method · ${LABEL} against ${row.startsWith("[G") ? "Yjs 13 XmlElement and Yjs 14 Node" : "Yjs 13 and Yjs 14"} · 30 + 30 rounds, 2 warm-up passes, no forced GC, separate GC pass · memory in separate processes · median load ${num(Math.min(...loads), 1)} to ${num(Math.max(...loads), 1)} (max ${num(maxLoad, 1)}) · bytes and size: exact, seeded ids`;
    const first = `<td><b>${row.slice(1, -1)}</b> <span class="sub">${text}</span> <span class="pill ${rowRel}">${PILL[rowRel]}</span> <span class="age" data-date="${started}" data-tip="${ageTip}" tabindex="0"></span></td>`;
    const tds = COLUMNS.map(([col]) => {
      const c = name ? S.cells[name]?.[col] : undefined;
      const x = c?.[LIB];
      if (!x) return `<td class="na" data-tip="No data" tabindex="0">—</td>`;
      const mean = x.mean ?? Number.NaN;
      if (x.pct == null)
        return `<td class="na" data-tip="DocNode ${unit(col, mean)} · no verdict: both means under 0.1 ms" tabindex="0">—</td>`;
      const dim = relevance(row, col) === "lo" ? " dim" : "";
      const ref = x.ref === undefined ? undefined : c[x.ref];
      const exact = EXACT.has(col);
      const outcome = x.outcome;
      let word = WORD[outcome] ?? x.text ?? outcome;
      if (exact) word = x.pct < -2 ? "better" : x.pct > 2 ? "worse" : "tie";
      // No verdict gets its own class and a visible warning, so it never reads as a tie.
      const cls = exact
        ? x.pct < -2
          ? "good"
          : x.pct > 2
            ? "bad"
            : "eq"
        : (CLASS[outcome] ?? "nv");
      const warning = exact
        ? undefined
        : warningOf({
            outcome: x.outcome,
            ci: x.ci,
            flags: x.flags,
            qualifier: x.qualifier,
          });
      if (warning) warned++;
      // † : the GC lands inside this window almost always in one library and almost never in the other.
      let dagger = "";
      if (x.gc && ref?.gc && x.gc.n && ref.gc.n) {
        const a = x.gc.pauseRounds / x.gc.n,
          b = ref.gc.pauseRounds / ref.gc.n;
        if (Math.abs(a - b) > 0.2)
          dagger = ` · † the size depends on where the GC lands (pause inside in ${x.gc.pauseRounds}/${x.gc.n} rounds; reference ${ref.gc.pauseRounds}/${ref.gc.n}); without the pause: ${unit(col, x.gc.noPauseMean ?? Number.NaN)}`;
      }
      const flags = (x.flags ?? [])
        .map((f) => FLAG[f] ?? f)
        .map((f) => ` · ${f}`)
        .join("");
      const margin = exact
        ? " · exact"
        : x.ci
          ? ` · margin [${sgnPct(x.ci[0])}, ${sgnPct(x.ci[1])}]`
          : "";
      const yjs = Object.keys(c)
        .filter((k) => k in YJS_NAME)
        .map((k) => `${YJS_NAME[k]} ${unit(col, c[k]?.mean ?? Number.NaN)}`)
        .join(" · ");
      const once = ONCE[col];
      const onceCell =
        once && name ? S.cells[name]?.[once[0]]?.[LIB] : undefined;
      const onceText =
        once && onceCell?.pct != null
          ? ` · ${once[1]} (shown only): ${sgnPct(onceCell.pct)}`
          : "";
      // Warnings go in the tooltip; the cell itself only shows ⚠ for no verdict, so the table stays readable.
      const tip = `DocNode ${unit(col, mean)} · ${yjs} · ${word}${margin}${flags}${dagger}${onceText}${warning ? ` · ${warning}` : ""}`;
      const mark = cls === "nv" ? ` <span class="nvmark">⚠</span>` : "";
      return `<td class="pc ${cls}${dim}" data-tip="${tip}" tabindex="0">${sgnPct(x.pct)}${dagger ? " †" : ""}${mark}</td>`;
    }).join("");
    return `<tr>${first}${tds}</tr>`;
  })
  .join("\n");
writeFileSync(
  OUT ?? `${DIR}/table.html`,
  `<div class="scroll"><table class="pct"><thead>${head}</thead><tbody>\n${body}\n</tbody></table></div>\n<p class="note">${warned ? `⚠ ${warned} cell${warned > 1 ? "s" : ""} with a warning` : CLEAN}</p>\n`,
);
console.log(`wrote ${OUT ?? `${DIR}/table.html`} (${wanted.length} rows)`);
