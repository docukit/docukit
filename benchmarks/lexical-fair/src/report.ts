// Writes results.md, the case catalog (lexical-cases.md) and the BASE / NEW comparison from results.json.
import { copyFileSync, existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

import { folder } from "./build.ts";
import { meanCi, pairedRatio, verdict, type Ratio } from "./stats.ts";

// ---------------------------------------------------------------- shapes of results.json

type Outcome = {
  order: string;
  raw: string;
  normalized: string;
  converged: boolean;
  matched: boolean;
  duplicated?: boolean;
  pass: boolean;
  peers?: Record<string, string>;
  error?: string;
};
type CaseResult = { id: string; outcomes: Outcome[] };
type CatalogEntry = {
  id: string;
  suite: "races" | "battery" | "peritext";
  title: string;
  source: string;
  story: string;
  steps: string;
  peers: string[];
  expected: string;
};
type Seed = {
  seed: number;
  converged: boolean;
  lost: number;
  duplicated: number;
  undoneStillPresent: number;
  expected: number;
  error?: string;
  lostTokens?: string[];
};
/** A point of Gerard's chart (see `cases/sessions.ts`). */
type SessionsPoint = {
  mix: string;
  paragraphs: number;
  sessions: number;
  converged: number;
  withLoss: number;
  words: number;
  kept: number;
};
type Correctness = {
  cases?: CaseResult[];
  catalog?: CatalogEntry[];
  random?: Seed[];
  sessions?: SessionsPoint[];
  run?: { code: number | null; ms: number; stderr: string };
};
type Sizes = { raw: number; gzip: number };
type SizeResult = {
  keystroke20?: { rawMedian: number; streamGzipPerKey: number };
  keystroke200?: { rawMedian: number; streamGzipPerKey: number };
  keystroke2000?: { rawMedian: number; streamGzipPerKey: number };
  move?: { rawMedian: number; streamGzipPer: number };
  stored1000?: Sizes;
  sessionWire?: Sizes;
  storedAfterSession?: Sizes;
  stored10000?: Sizes;
  march?: { stored?: Sizes; afterFivePastes?: Sizes; missing?: string };
};
type Subject = { kind: "docnode" | "yjs"; name: string; label: string };
type Results = Record<string, unknown> & {
  meta?: Record<string, unknown>;
  subjects?: Subject[];
  correctness?: Record<string, Correctness>;
  sizes?: Record<string, SizeResult>;
  bundle?: Record<string, { minified: number; gzip: number }>;
  timings?: { samples: Record<string, Record<string, number[]>> };
  stageMs?: Record<string, number>;
};

type Kind = "objective" | "subjective" | "not-base";
type Classification = Record<string, { kind: Kind; why: string }>;

async function loadClassification(): Promise<Classification> {
  const file = join(folder, "classification.ts");
  if (!existsSync(file)) return {};
  const module = (await import(pathToFileURL(file).href)) as {
    classification?: Classification;
  };
  return module.classification ?? {};
}

// ---------------------------------------------------------------- formatting

const int = (value: number) => Math.round(value).toLocaleString("en-US");
const bytes = (value: number | undefined) =>
  value === undefined
    ? "—"
    : value >= 10_240
      ? `${(value / 1024).toLocaleString("en-US", { maximumFractionDigits: 1 })} KB`
      : `${int(value)} B`;
const pair = (sizes: Sizes | undefined) =>
  sizes === undefined ? "—" : `${bytes(sizes.raw)} / ${bytes(sizes.gzip)}`;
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
const ratioText = (ratio: Ratio) =>
  Number.isNaN(ratio.ratio)
    ? "—"
    : `${pct(ratio.ratio)} [${pct(ratio.low)}, ${pct(ratio.high)}]`;
const pct = (ratio: number) =>
  Number.isNaN(ratio)
    ? "?"
    : `${ratio >= 1 ? "+" : "−"}${Math.abs((ratio - 1) * 100).toFixed(1)} %`;
const delta = (base: number | undefined, next: number | undefined) =>
  base === undefined || next === undefined
    ? "—"
    : base === next
      ? "same"
      : pct(next / base);
const code = (text: string) =>
  text === ""
    ? "(empty)"
    : `\`${text.replaceAll("`", "'").replaceAll("|", "\\|")}\``;
const table = (header: string[], rows: string[][]) =>
  [
    `| ${header.join(" | ")} |`,
    `|${header.map(() => "---").join("|")}|`,
    ...rows.map((row) => `| ${row.join(" | ")} |`),
  ].join("\n");

// ---------------------------------------------------------------- verdicts

const POLICY_CASE = "races/delete-paragraph-type-in-it";
const casePass = (result: CaseResult) =>
  result.outcomes.length > 0 &&
  result.outcomes.every((outcome) => outcome.pass);
/** The race page's rule: matches in both orders (no error); the policy case counts for nobody. */
const racePagePass = (result: CaseResult) =>
  result.id !== POLICY_CASE &&
  result.outcomes.every((outcome) => outcome.matched && !outcome.error);
const outcomeCell = (outcome: Outcome) =>
  (outcome.pass ? "pass" : outcome.matched ? "fail (no convergence)" : "fail") +
  (outcome.error ? " (error)" : "");
/** The text a human should judge: the raw page notation for races, the normalized one for the battery. */
const shownText = (id: string, outcome: Outcome) =>
  id.startsWith("races/") ? outcome.raw : outcome.normalized;

function correctnessRows(
  correctness: Correctness | undefined,
  classification: Classification,
) {
  const cases = correctness?.cases ?? [];
  const races = cases.filter((result) => result.id.startsWith("races/"));
  const battery = cases.filter((result) => result.id.startsWith("battery/"));
  const peritext = cases.filter((result) => result.id.startsWith("peritext/"));
  const random = correctness?.random ?? [];
  const sessions = correctness?.sessions ?? [];
  const total = (
    points: SessionsPoint[],
    key: "sessions" | "converged" | "withLoss" | "words" | "kept",
  ) => points.reduce((sum, point) => sum + point[key], 0);
  const wordsKept = (mix: string) => {
    const points = sessions.filter((point) => point.mix === mix);
    const words = total(points, "words");
    if (words === 0) return "—";
    return `${((100 * total(points, "kept")) / words).toFixed(2)} % (${words - total(points, "kept")} of ${words} words wrong, ${total(points, "withLoss")} of ${total(points, "sessions")} sessions)`;
  };
  const intentOk = (seed: Seed) =>
    seed.lost === 0 && seed.duplicated === 0 && seed.undoneStillPresent === 0;
  const kindOf = (id: string): Kind => classification[id]?.kind ?? "objective";
  const objective = cases.filter((result) => kindOf(result.id) === "objective");
  const peritextObjective = peritext.filter(
    (result) => kindOf(result.id) === "objective",
  );
  return {
    races: `${races.filter(racePagePass).length}/${races.length}`,
    battery: `${battery.filter(casePass).length}/${battery.length}`,
    batteryConverged: `${battery.filter((result) => result.outcomes.every((o) => o.converged)).length}/${battery.length}`,
    sessionsConverged: `${total(sessions, "converged")}/${total(sessions, "sessions")}`,
    sessionsTyping: wordsKept("typing"),
    sessionsStructure: wordsKept("typing, Enter and bold"),
    randomConverged: `${random.filter((seed) => seed.converged).length}/${random.length}`,
    randomIntent: `${random.filter(intentOk).length}/${random.length}`,
    randomLost: `${random.reduce((sum, seed) => sum + seed.lost, 0)} lost, ${random.reduce((sum, seed) => sum + seed.duplicated, 0)} duplicated (of ${random.reduce((sum, seed) => sum + seed.expected, 0)} typed)`,
    peritext: `${peritext.filter(casePass).length}/${peritext.length}`,
    peritextObjective: `${peritextObjective.filter(casePass).length}/${peritextObjective.length}`,
    objective: `${objective.filter(casePass).length}/${objective.length}`,
  };
}

// ---------------------------------------------------------------- single report

export async function writeReport(outDir: string, results: Results) {
  const classification = await loadClassification();
  const subjects = results.subjects ?? [];
  const meta = results.meta ?? {};
  const correctness = results.correctness ?? {};
  const sizes = results.sizes ?? {};
  const samples = results.timings?.samples ?? {};
  const yjs = subjects.find((subject) => subject.kind === "yjs");
  const docnode = subjects.find((subject) => subject.kind === "docnode");
  const lines: string[] = [];
  const trees = (meta.trees ?? {}) as Record<
    string,
    { head: string; subject: string; dirty: boolean; srcHash: string }
  >;

  lines.push(
    `# Lexical fair benchmark: ${docnode?.label ?? "?"} vs @lexical/y`,
    "",
    `Generated ${String(meta.generatedAt)}. Node ${String(meta.node)}, Lexical ${String(meta.lexical)} for every subject, @lexical/y ${String(meta.lexicalY)} with @y/y ${String(meta.yjs)}. Machine at start: ${JSON.stringify(meta.machineAtStart)}.`,
    "",
    ...Object.entries(trees).map(
      ([name, tree]) =>
        `- Tree \`${name}\`: ${tree.head.slice(0, 8)} "${tree.subject}"${tree.dirty ? " (uncommitted changes in packages/docnode*)" : ""}, sources ${tree.srcHash}.`,
    ),
    "",
    ...Object.entries(
      (meta.carriedOver ?? {}) as Record<string, string>,
    ).flatMap(([stage, savedAt], index, all) => [
      `- The ${stage} results are carried over from the run of ${savedAt}; they were not measured again in this run.`,
      ...(index === all.length - 1 ? [""] : []),
    ]),
    "Base mode: one emulated central server orders every batch (README, How delivery works). Bytes: DocNode = the JSON it stores and sends; Yjs = its binary update, stored as a server stores it (gc on). Sizes are exact for these seeded inputs. Times: fresh processes, 2 unrecorded passes then 1 measured pass each, mean ± 95 % interval over rounds; lower is better.",
    "",
    "## Summary",
    "",
  );
  const rows: string[][] = [];
  const add = (label: string, pick: (subject: Subject) => string) =>
    rows.push([
      label,
      ...[yjs, docnode].map((subject) => (subject ? pick(subject) : "—")),
    ]);
  const rowsFor = (subject: Subject) =>
    correctnessRows(correctness[subject.name], classification);
  if (results.correctness) {
    add(
      "Races (page rule: matches in both orders; the policy case never counts)",
      (s) => rowsFor(s).races,
    );
    add("Battery: pass in every order", (s) => rowsFor(s).battery);
    add("Battery: converge in every order", (s) => rowsFor(s).batteryConverged);
    add("Peritext: pass in every order", (s) => rowsFor(s).peritext);
    add(
      "Peritext: objective cases (classification.ts): pass",
      (s) => rowsFor(s).peritextObjective,
    );
    add("Gerard's sessions: converge", (s) => rowsFor(s).sessionsConverged);
    add(
      "Gerard's sessions, typing only: words kept",
      (s) => rowsFor(s).sessionsTyping,
    );
    add(
      "Gerard's sessions, typing, Enter and bold: words kept",
      (s) => rowsFor(s).sessionsStructure,
    );
    add("Random histories: converge", (s) => rowsFor(s).randomConverged);
    add(
      "Random histories: intention respected (shown, not counted)",
      (s) => rowsFor(s).randomIntent,
    );
    add(
      "Random histories: words (shown, not counted)",
      (s) => rowsFor(s).randomLost,
    );
    add(
      "Objective cases (classification.ts): pass",
      (s) => rowsFor(s).objective,
    );
  }
  if (results.sizes) {
    const size = (subject: Subject) => sizes[subject.name] ?? {};
    add(
      "Bytes per keystroke, 200-letter paragraph (raw median / gzip of a 20-keystroke stream ÷ 20)",
      (s) => {
        const k = size(s).keystroke200;
        return k ? `${bytes(k.rawMedian)} / ${bytes(k.streamGzipPerKey)}` : "—";
      },
    );
    add(
      "Bytes per keystroke, 20 / 2,000-letter paragraph (raw median)",
      (s) =>
        `${bytes(size(s).keystroke20?.rawMedian)} / ${bytes(size(s).keystroke2000?.rawMedian)}`,
    );
    add(
      "Bytes of the 10,000-edit session (raw / gzip of the whole stream)",
      (s) => pair(size(s).sessionWire),
    );
    add("Stored doc, 1,000 paragraphs (raw / gzip)", (s) =>
      pair(size(s).stored1000),
    );
    add("Stored doc, 10,000 paragraphs (raw / gzip)", (s) =>
      pair(size(s).stored10000),
    );
    add("Stored doc after the session (raw / gzip)", (s) =>
      pair(size(s).storedAfterSession),
    );
    add("March doc, stored (raw / gzip)", (s) =>
      size(s).march?.missing ? "fixture missing" : pair(size(s).march?.stored),
    );
    add("March doc after 5 paste-and-replace (raw / gzip)", (s) =>
      size(s).march?.missing
        ? "fixture missing"
        : pair(size(s).march?.afterFivePastes),
    );
    add(
      "Bytes to move a paragraph (raw median / gzip of 11 moves ÷ 11)",
      (s) => {
        const m = size(s).move;
        return m ? `${bytes(m.rawMedian)} / ${bytes(m.streamGzipPer)}` : "—";
      },
    );
  }
  if (results.bundle) {
    add(
      "Bundle, binding + library, Lexical excluded (minified / gzip)",
      (s) => {
        const b = results.bundle?.[s.name];
        return b ? `${bytes(b.minified)} / ${bytes(b.gzip)}` : "—";
      },
    );
  }
  const timingRows: [string, string][] = [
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
  if (results.timings) {
    for (const [metric, label] of timingRows)
      add(label, (s) => ms(samples[s.name]?.[metric]));
  }
  lines.push(
    table(
      ["Row", yjs?.label ?? "@lexical/y", docnode?.label ?? "DocNode"],
      rows,
    ),
    "",
  );
  if (results.timings && yjs && docnode) {
    lines.push(
      `Paired timing ratio, ${docnode.label} / @lexical/y (geometric mean of the per-round ratios, 95 % interval; "better" / "worse" only when the whole interval is on one side):`,
      "",
      table(
        ["Row", "Ratio", "Verdict"],
        timingRows.map(([metric, label]) => {
          const ratio = pairedRatio(
            samples[yjs.name]?.[metric] ?? [],
            samples[docnode.name]?.[metric] ?? [],
          );
          return [
            label,
            ratioText(ratio),
            Number.isNaN(ratio.ratio) ? "—" : verdict(ratio),
          ];
        }),
      ),
      "",
      '† The editor of this row was built in place. `@lexical/y`\'s load recreates every Lexical node with new keys, so its node Map ends about twice as large and its lookups are shorter; the rows opened from the stored document do not have this effect (README, "Known measurement effects").',
      "",
    );
  }

  if (results.correctness) {
    lines.push(...classificationSection(subjects, correctness, classification));
    lines.push(...casesTable(subjects, correctness, classification));
    lines.push(...randomSection(subjects, correctness));
  }
  lines.push(
    "## Stage times",
    "",
    ...Object.entries(results.stageMs ?? {}).map(
      ([stage, value]) => `- ${stage}: ${(value / 1000).toFixed(1)} s`,
    ),
    "",
  );
  writeFileSync(join(outDir, "results.md"), lines.join("\n"));
}

function classificationSection(
  subjects: Subject[],
  correctness: Record<string, Correctness>,
  classification: Classification,
): string[] {
  const catalog =
    subjects
      .map((subject) => correctness[subject.name]?.catalog)
      .find(Boolean) ?? [];
  const kindOf = (id: string): Kind => classification[id]?.kind ?? "objective";
  const unclassified = catalog.filter(
    (entry) => classification[entry.id] === undefined,
  );
  const todo = catalog.filter(
    (entry) => classification[entry.id]?.why === "TODO",
  );
  const lines = ["## Classification", ""];
  for (const subject of subjects) {
    const cases = correctness[subject.name]?.cases ?? [];
    const objective = cases.filter(
      (result) => kindOf(result.id) === "objective",
    );
    const subjective = cases.filter(
      (result) => kindOf(result.id) === "subjective",
    );
    const notBase = cases.filter((result) => kindOf(result.id) === "not-base");
    lines.push(
      `- ${subject.label}: objective: ${objective.filter(casePass).length}/${objective.length} pass; subjective: ${subjective.length} cases, shown only; not-base: ${notBase.length} cases, shown only.`,
    );
  }
  if (unclassified.length > 0)
    lines.push(
      `- WARNING: ${unclassified.length} case ids are not in classification.ts; they count as objective: ${unclassified.map((entry) => entry.id).join(", ")}.`,
    );
  if (todo.length > 0)
    lines.push(
      `- ${todo.length} of ${catalog.length} cases still have \`why: "TODO"\` in classification.ts.`,
    );
  lines.push("", "### Failing objective cases", "");
  const byId = new Map(catalog.map((entry) => [entry.id, entry]));
  // DocNode first: those are the ones to act on.
  for (const subject of [...subjects].sort((a, b) =>
    a.kind === "docnode" ? -1 : b.kind === "docnode" ? 1 : 0,
  )) {
    const failing = (correctness[subject.name]?.cases ?? []).filter(
      (result) => kindOf(result.id) === "objective" && !casePass(result),
    );
    lines.push(`**${subject.label}** (${failing.length}):`, "");
    for (const result of failing) {
      const entry = byId.get(result.id);
      lines.push(
        `- \`${result.id}\`: ${entry?.title ?? ""}. Expected ${code(entry?.expected ?? "")}.`,
      );
      for (const outcome of result.outcomes.filter((o) => !o.pass))
        lines.push(
          `  - ${outcome.order}: ${code(shownText(result.id, outcome))}${
            outcome.converged
              ? ""
              : ` (peers differ: ${Object.entries(outcome.peers ?? {})
                  .map(([peer, text]) => `${peer} ${code(text)}`)
                  .join(", ")})`
          }${outcome.error ? ` error: ${outcome.error.slice(0, 200)}` : ""}`,
        );
    }
    lines.push("");
  }
  return lines;
}

function casesTable(
  subjects: Subject[],
  correctness: Record<string, Correctness>,
  classification: Classification,
): string[] {
  const catalog =
    subjects
      .map((subject) => correctness[subject.name]?.catalog)
      .find(Boolean) ?? [];
  const rows = catalog.map((entry) => [
    `\`${entry.id}\``,
    classification[entry.id]?.kind ?? "objective",
    ...subjects.map((subject) => {
      const result = correctness[subject.name]?.cases?.find(
        (c) => c.id === entry.id,
      );
      return result
        ? result.outcomes
            .map((outcome) => `${outcome.order} ${outcomeCell(outcome)}`)
            .join("<br>")
        : "—";
    }),
  ]);
  return [
    "## Every case",
    "",
    "Final texts are in lexical-cases.md.",
    "",
    table(["Case", "Kind", ...subjects.map((subject) => subject.label)], rows),
    "",
  ];
}

function randomSection(
  subjects: Subject[],
  correctness: Record<string, Correctness>,
): string[] {
  const lines = ["## Random histories", ""];
  lines.push(
    "Each seed: 3 peers, 5 rounds; in a round every peer goes offline, runs 1-3 seeded commands (type a unique word, delete, bold, Enter, Backspace, move a paragraph, undo), then all sync in a seeded order. Intention: every typed word not undone is in the result exactly once, and every undone word is gone.",
    "",
  );
  for (const subject of subjects) {
    const random = correctness[subject.name]?.random ?? [];
    const failing = random.filter(
      (seed) =>
        !seed.converged ||
        seed.lost > 0 ||
        seed.duplicated > 0 ||
        seed.undoneStillPresent > 0 ||
        seed.error,
    );
    lines.push(
      `- ${subject.label}: ${failing.length} of ${random.length} seeds with a problem${
        failing.length
          ? `: ${failing
              .slice(0, 12)
              .map(
                (seed) =>
                  `seed ${seed.seed} (${[!seed.converged && "no convergence", seed.lost && `${seed.lost} lost`, seed.duplicated && `${seed.duplicated} duplicated`, seed.undoneStillPresent && `${seed.undoneStillPresent} undone still there`, seed.error && "error"].filter(Boolean).join(", ")})`,
              )
              .join("; ")}${failing.length > 12 ? "; …" : ""}`
          : ""
      }.`,
    );
  }
  lines.push("");
  return lines;
}

// ---------------------------------------------------------------- the case catalog

export async function writeCatalog(outDir: string, results: Results) {
  const classification = await loadClassification();
  const subjects = results.subjects ?? [];
  const correctness = results.correctness ?? {};
  const catalog =
    subjects
      .map((subject) => correctness[subject.name]?.catalog)
      .find(Boolean) ?? [];
  if (catalog.length === 0) return;
  const lines = [
    "# Lexical fair benchmark: case catalog",
    "",
    `Generated ${String(results.meta?.generatedAt)} for ${subjects.map((subject) => subject.label).join(" and ")}. One section per case: what the peers do, the expected result as the case states it, and each subject's final document in each server order ("a>b" = A's batches reach the server first). Races show the race page's raw notation; battery and Peritext cases show neighbour text nodes of the same format joined. "pass" = matches the expected result, every peer has the same document, and no error.`,
    "",
  ];
  for (const entry of catalog) {
    const kind = classification[entry.id];
    lines.push(
      `## ${entry.id}`,
      "",
      `- Title: ${entry.title}`,
      `- Suite: ${entry.suite} (source: ${entry.source}). Classification: ${kind ? `${kind.kind} (${kind.why})` : "not classified"}.`,
      `- What happens: ${entry.story}.`,
      `- Steps: ${entry.steps}.`,
      `- Expected: ${code(entry.expected)}`,
      "",
    );
    const rows: string[][] = [];
    for (const subject of subjects) {
      const result = correctness[subject.name]?.cases?.find(
        (c) => c.id === entry.id,
      );
      for (const outcome of result?.outcomes ?? []) {
        const peers = outcome.converged
          ? ""
          : `<br>peers differ: ${Object.entries(outcome.peers ?? {})
              .map(([peer, text]) => `${peer} ${code(text)}`)
              .join("<br>")}`;
        rows.push([
          subject.label,
          outcome.order,
          outcomeCell(outcome),
          code(shownText(entry.id, outcome)) +
            peers +
            (outcome.error ? `<br>error: ${outcome.error.slice(0, 200)}` : ""),
        ]);
      }
    }
    lines.push(
      table(["Subject", "Order", "Result", "Final document"], rows),
      "",
    );
  }
  const file = join(outDir, "lexical-cases.md");
  writeFileSync(file, lines.join("\n"));
  copyFileSync(file, join(folder, "out", "lexical-cases.md"));
}

// ---------------------------------------------------------------- BASE / NEW

export async function writeCompareReport(outDir: string, results: Results) {
  const classification = await loadClassification();
  const [base, next] = results.subjects ?? [];
  if (base === undefined || next === undefined) return;
  const correctness = results.correctness ?? {};
  const lines = [
    `# Lexical fair benchmark: ${next.label} against ${base.label}`,
    "",
    `Generated ${String(results.meta?.generatedAt)}. @lexical/y is not run in this mode. Trees: ${JSON.stringify(results.meta?.trees)}.`,
    "",
  ];
  if (results.correctness) {
    const baseRows = correctnessRows(correctness[base.name], classification);
    const nextRows = correctnessRows(correctness[next.name], classification);
    lines.push(
      "## Correctness",
      "",
      table(
        ["Row", base.label, next.label],
        (
          [
            ["Races (page rule)", "races"],
            ["Battery: pass in every order", "battery"],
            ["Peritext: pass in every order", "peritext"],
            ["Peritext: objective cases: pass", "peritextObjective"],
            ["Gerard's sessions: converge", "sessionsConverged"],
            ["Gerard's sessions, typing only: words kept", "sessionsTyping"],
            [
              "Gerard's sessions, typing, Enter and bold: words kept",
              "sessionsStructure",
            ],
            ["Random histories: converge", "randomConverged"],
            [
              "Random histories: intention respected (shown, not counted)",
              "randomIntent",
            ],
            ["Random histories: words (shown, not counted)", "randomLost"],
            ["Objective cases: pass", "objective"],
          ] as const
        ).map(([label, key]) => [label, baseRows[key], nextRows[key]]),
      ),
      "",
    );
    const baseCases = new Map(
      (correctness[base.name]?.cases ?? []).map((c) => [c.id, c]),
    );
    const changes: string[] = [];
    for (const result of correctness[next.name]?.cases ?? []) {
      const before = baseCases.get(result.id);
      if (before === undefined) continue;
      for (const outcome of result.outcomes) {
        const old = before.outcomes.find((o) => o.order === outcome.order);
        if (old === undefined || old.pass === outcome.pass) continue;
        changes.push(
          `- ${outcome.pass ? "newly passing" : "NEWLY FAILING"}: \`${result.id}\` ${outcome.order} (${classification[result.id]?.kind ?? "objective"}): ${code(shownText(result.id, old))} → ${code(shownText(result.id, outcome))}`,
        );
      }
    }
    changes.sort(
      (a, b) =>
        (a.includes("NEWLY FAILING") ? -1 : 0) -
        (b.includes("NEWLY FAILING") ? -1 : 0),
    );
    lines.push(
      "### Per-case changes",
      "",
      ...(changes.length ? changes : ["None."]),
      "",
    );
  }
  if (results.sizes || results.bundle) {
    const s = (name: string) => results.sizes?.[name] ?? {};
    const rows: [string, (r: SizeResult) => number | undefined][] = [
      [
        "Bytes per keystroke, 200 letters (raw median)",
        (r) => r.keystroke200?.rawMedian,
      ],
      [
        "Bytes per keystroke, 200 letters (gzip of the stream ÷ 20)",
        (r) => r.keystroke200?.streamGzipPerKey,
      ],
      ["Session bytes (raw)", (r) => r.sessionWire?.raw],
      ["Session bytes (gzip)", (r) => r.sessionWire?.gzip],
      ["Stored doc, 10,000 paragraphs (raw)", (r) => r.stored10000?.raw],
      ["Stored doc, 10,000 paragraphs (gzip)", (r) => r.stored10000?.gzip],
      ["Stored doc after the session (raw)", (r) => r.storedAfterSession?.raw],
      [
        "Stored doc after the session (gzip)",
        (r) => r.storedAfterSession?.gzip,
      ],
      ["March doc stored (raw)", (r) => r.march?.stored?.raw],
      ["March doc stored (gzip)", (r) => r.march?.stored?.gzip],
      [
        "March after 5 paste-and-replace (raw)",
        (r) => r.march?.afterFivePastes?.raw,
      ],
      [
        "March after 5 paste-and-replace (gzip)",
        (r) => r.march?.afterFivePastes?.gzip,
      ],
      ["Bytes to move a paragraph (raw median)", (r) => r.move?.rawMedian],
    ];
    const tableRows = results.sizes
      ? rows.map(([label, pick]) => [
          label,
          bytes(pick(s(base.name))),
          bytes(pick(s(next.name))),
          delta(pick(s(base.name)), pick(s(next.name))),
        ])
      : [];
    const bundle = results.bundle ?? {};
    tableRows.push(
      [
        "Bundle minified",
        bytes(bundle[base.name]?.minified),
        bytes(bundle[next.name]?.minified),
        delta(bundle[base.name]?.minified, bundle[next.name]?.minified),
      ],
      [
        "Bundle gzip",
        bytes(bundle[base.name]?.gzip),
        bytes(bundle[next.name]?.gzip),
        delta(bundle[base.name]?.gzip, bundle[next.name]?.gzip),
      ],
    );
    lines.push(
      "## Sizes (exact, seeded ids)",
      "",
      table(["Row", base.label, next.label, "NEW vs BASE"], tableRows),
      "",
    );
  }
  if (results.timings) {
    const samples = results.timings.samples;
    lines.push(
      "## Timings (paired rounds, lower is better)",
      "",
      "Each round runs BASE and NEW in fresh processes, one after the other, alternating which goes first. Ratio = geometric mean of NEW / BASE per round with its 95 % interval.",
      "",
      table(
        ["Row", base.label, next.label, "NEW / BASE", "Verdict"],
        [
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
          ["load10000", "Load 10,000 paragraphs"],
          ["loadMarch", "Load the March doc"],
          ["saveAfterSession", "Save after the session"],
        ].map(([metric, label]) => {
          const a = samples[base.name]?.[metric as string];
          const b = samples[next.name]?.[metric as string];
          const ratio = pairedRatio(a ?? [], b ?? []);
          return [
            label as string,
            ms(a),
            ms(b),
            ratioText(ratio),
            Number.isNaN(ratio.ratio) ? "—" : verdict(ratio),
          ];
        }),
      ),
      "",
      '† The editor of this row was built in place. `@lexical/y`\'s load recreates every Lexical node with new keys, so its node Map ends about twice as large and its lookups are shorter; the rows opened from the stored document do not have this effect (README, "Known measurement effects").',
      "",
    );
  }
  writeFileSync(join(outDir, "results.md"), lines.join("\n"));
}
