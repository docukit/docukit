// One measured process for one subject. run.ts bundles this file once per subject (`#subject` resolves to that
// subject's adapter) and starts a fresh process for every timing group:
//   node child.mjs time:<group> <out.json> <march.json.gz>   one timing round: 2 unrecorded passes, then 1 measured pass
// Measurement definitions are the research harness's (fair-comparison/child.ts). The documents, the session and the
// editor helpers are the CI tests' (tests/docnode-lexical/benchmarks), so both measure the same inputs.
import { writeFileSync } from "node:fs";

import { subject } from "#subject";
import {
  makeDocument,
  makeRandom,
  makeSession,
  readMarch,
} from "docnode-tests/docnode-lexical/benchmarks/documents.ts";
import {
  $applySessionEdit,
  $locateIn,
  $nthBlock,
} from "docnode-tests/docnode-lexical/benchmarks/editing.ts";
import {
  $getNodeByKey,
  $getRoot,
  $isTextNode,
  $parseSerializedNode,
} from "lexical";

import type { Replica } from "./adapters/types.ts";

const median = (values: number[]): number => {
  const sorted = [...values].sort((left, right) => left - right);
  return sorted[Math.floor(sorted.length / 2)] ?? Number.NaN;
};
const mean = (values: number[]) =>
  values.reduce((sum, value) => sum + value, 0) / values.length;

const KEYSTROKE_SAMPLES = 300;

/** One keystroke per sample, at a seeded paragraph and offset; returns each sample's ms. */
function keystrokes(
  replica: Pick<Replica, "editor" | "update"> &
    Partial<Pick<Replica, "takeRecords">>,
  paragraphs: number,
): number[] {
  const samples: number[] = [];
  const random = makeRandom(9001);
  for (let index = 0; index < KEYSTROKE_SAMPLES; index++) {
    const blockIndex = random.int(paragraphs);
    const fraction = random.next();
    const target = replica.editor.getEditorState().read(() => {
      const block = $nthBlock(blockIndex);
      const located = $locateIn(
        block,
        Math.floor(fraction * block.getTextContentSize()),
      );
      return located === undefined
        ? undefined
        : { key: located[0].getKey(), at: located[1] };
    });
    if (target === undefined) continue;
    const start = performance.now();
    replica.update(() => {
      const text = $getNodeByKey(target.key);
      if ($isTextNode(text)) text.select(target.at, target.at).insertText("k");
    });
    samples.push(performance.now() - start);
  }
  replica.takeRecords?.();
  return samples;
}

/** The 10,000-edit session on the 1,000-paragraph document (after its keystroke samples). */
function runSession(replica: Replica) {
  const records: unknown[] = [];
  for (const edit of makeSession(10_000, 2024)) {
    replica.update(() => $applySessionEdit(edit));
    records.push(...replica.takeRecords());
  }
  return records;
}

// ---------------------------------------------------------------- timings (one round)

type Pass = Record<string, number>;

async function passDoc1000(): Promise<Pass> {
  const replica = await subject.createReplica(makeDocument(1000, 1001));
  const keystroke = median(keystrokes(replica, 1000));
  runSession(replica);
  const saves: number[] = [];
  for (let index = 0; index < 10; index++) {
    const start = performance.now();
    replica.storedBytes();
    saves.push(performance.now() - start);
  }
  replica.dispose();
  return { keystrokeP50_1000: keystroke, saveAfterSession: mean(saves) };
}

async function passDoc10000(): Promise<Pass> {
  const replica = await subject.createReplica(makeDocument(10_000, 10_001));
  const keystroke = median(keystrokes(replica, 10_000));
  const stored = replica.storedBytes();
  replica.dispose();
  const start = performance.now();
  const loaded = await subject.loadReplica(stored);
  const load = performance.now() - start;
  loaded.dispose();
  return { keystrokeP50_10000: keystroke, load10000: load };
}

/**
 * The keystroke loop in an editor opened from its own stored document, as in production. `@lexical/y`'s
 * `binding.initialize()` recreates every Lexical node with a new key, so an editor that was built and then
 * loaded has a node Map that received about 6x the keys it holds; see README, "Known measurement effects".
 */
async function storedKeystroke(paragraphs: number): Promise<number> {
  const created = await subject.createReplica(
    makeDocument(paragraphs, paragraphs + 1),
  );
  const stored = created.storedBytes();
  created.dispose();
  const loaded = await subject.loadReplica(stored);
  const keystroke = median(
    keystrokes(
      {
        editor: loaded.editor,
        update: (fn) => loaded.editor.update(fn, { discrete: true }),
      },
      paragraphs,
    ),
  );
  loaded.dispose();
  return keystroke;
}

async function passStored1000(): Promise<Pass> {
  return { keystrokeStoredP50_1000: await storedKeystroke(1000) };
}

async function passStored10000(): Promise<Pass> {
  return { keystrokeStoredP50_10000: await storedKeystroke(10_000) };
}

/** The March document (the anonymized copy of the CI tests), pasted; then the mean of 20 loads. */
async function passMarch(): Promise<Pass> {
  const march = readMarch(marchFile);
  const replica = await subject.createReplica([]);
  replica.update(() => {
    const root = $getRoot();
    root.clear();
    for (const child of march.root.children)
      root.append($parseSerializedNode(child));
  });
  const stored = replica.storedBytes();
  replica.dispose();
  const loads: number[] = [];
  for (let index = 0; index < 20; index++) {
    const start = performance.now();
    const loaded = await subject.loadReplica(stored);
    loads.push(performance.now() - start);
    loaded.dispose();
  }
  return { loadMarch: mean(loads) };
}

const PASSES: Record<string, () => Promise<Pass>> = {
  doc1000: passDoc1000,
  doc10000: passDoc10000,
  stored1000: passStored1000,
  stored10000: passStored10000,
  march: passMarch,
};
/** Unrecorded passes before the measured one, as kevin-fair's FAIR_WARM. */
const WARM = Number(process.env.FAIR_WARM ?? 2);

// ---------------------------------------------------------------- dispatch

const [command = "", out = "", marchFile = ""] = process.argv.slice(2);
if (out === "") throw new Error("missing output file");
if (!command.startsWith("time:")) throw new Error(`unknown command ${command}`);
const pass = PASSES[command.slice(5)];
if (pass === undefined) throw new Error(`unknown timing group ${command}`);
for (let index = 0; index < WARM; index++) await pass();
writeFileSync(out, JSON.stringify(await pass()));
process.exit(0);
