// One measured process for one subject. run.ts bundles this file once per subject (`#subject` resolves to that
// subject's adapter) and starts a fresh process for every command:
//   node child.mjs correctness <out.json> [seeds]   the races, the battery, the Peritext cases and the seeded random histories
//   node child.mjs sizes <out.json>                 exact bytes; run with --import seeded-random.ts (seeded ids)
//   node child.mjs time:<group> <out.json>          one timing round: 2 unrecorded passes, then 1 measured pass
// Measurement definitions are the research harness's (fair-comparison/child.ts).
import { readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { gzipSync } from "node:zlib";

import { subject } from "#subject";
import {
  $getNodeByKey,
  $getRoot,
  $isElementNode,
  $isTextNode,
  $parseSerializedNode,
  type ElementNode,
  type SerializedLexicalNode,
} from "lexical";

import type { PeerHandle, Replica, Session } from "./adapters/types.ts";
import { BATTERY } from "./cases/battery.ts";
import {
  makeDocument,
  makeSession,
  textOfLength,
  type SessionEdit,
} from "./cases/documents.ts";
import {
  $alignSelectionFormat,
  $locateIn,
  type DocumentView,
  type PeerName,
} from "./cases/editing.ts";
import { PERITEXT_CASES } from "./cases/peritext.ts";
import { RACE_CASES } from "./cases/races.ts";
import {
  $execCommand,
  $initHistory,
  RANDOM_PEERS,
  generateHistory,
  makeRandom,
  scoreIntent,
  type History,
} from "./cases/randomized.ts";
import { hasDuplicatedText, matchesPublished } from "./cases/score.ts";
import {
  $execEdit,
  MIXES,
  PARAGRAPHS,
  SEEDS,
  generateSession,
  type GerardSession,
} from "./cases/sessions.ts";
import { expectedText, type CaseDefinition } from "./cases/types.ts";

const message = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

function withTimeout<T>(
  promise: Promise<T>,
  label: string,
  ms: number,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`timeout: ${label}`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

// ---------------------------------------------------------------- correctness: cases

export type OrderOutcome = {
  order: string;
  /** Peer a, in the race page's raw notation. */
  raw: string;
  /** Peer a, neighbour TextNodes of the same format joined. */
  normalized: string;
  /** Every peer has the same normalized document. */
  converged: boolean;
  matched: boolean;
  duplicated?: boolean;
  pass: boolean;
  peers?: Record<string, string>;
  error?: string;
};

const permutations = <T>(items: T[]): T[][] =>
  items.length <= 1
    ? [items]
    : items.flatMap((item, index) =>
        permutations([...items.slice(0, index), ...items.slice(index + 1)]).map(
          (rest) => [item, ...rest],
        ),
      );

const peerOf = (session: Session, name: PeerName): PeerHandle => {
  const peer = session.peers[name];
  if (peer === undefined) throw new Error(`missing peer ${name}`);
  return peer;
};

async function playOrder(
  definition: CaseDefinition,
  order: PeerName[],
): Promise<OrderOutcome> {
  const label = order.join(">");
  let session: Session | undefined;
  try {
    const opened = await subject.createSession(
      definition.init,
      definition.peers,
    );
    session = opened;
    for (const step of definition.steps) {
      if (step === "offline") opened.offline();
      else if (step === "sync") await opened.sync(order);
      else {
        const peer = peerOf(opened, step.peer);
        if ("undo" in step) peer.undo();
        else if ("redo" in step) peer.redo();
        else {
          const edit = definition.edits[step.edit];
          if (edit === undefined) throw new Error(`unknown edit ${step.edit}`);
          peer.edit(edit);
        }
        await opened.settle();
      }
    }
    const views = definition.peers.map((name) => peerOf(opened, name).view());
    const first = views[0] as DocumentView;
    const raw = peerOf(opened, definition.peers[0] as PeerName).describe();
    const converged = views.every((view) => view.describe === first.describe);
    const { expected } = definition;
    const matched =
      expected.kind === "published"
        ? matchesPublished(expected.text, raw)
        : expected.kind === "exact"
          ? first.describe === expected.text
          : expected.test(first);
    const errors = opened.errors();
    return {
      order: label,
      raw,
      normalized: first.describe,
      converged,
      matched,
      ...(expected.kind === "published"
        ? { duplicated: hasDuplicatedText(expected.text, raw) }
        : {}),
      pass: matched && converged && errors.length === 0,
      ...(converged
        ? {}
        : {
            peers: Object.fromEntries(
              definition.peers.map((name, index) => [
                name,
                (views[index] as DocumentView).describe,
              ]),
            ),
          }),
      ...(errors.length > 0 ? { error: errors.join("; ").slice(0, 500) } : {}),
    };
  } catch (error) {
    return {
      order: label,
      raw: "",
      normalized: "",
      converged: false,
      matched: false,
      pass: false,
      error: message(error).slice(0, 500),
    };
  } finally {
    session?.dispose();
  }
}

async function runCase(definition: CaseDefinition) {
  const orders = permutations(definition.peers);
  const outcomes: OrderOutcome[] = [];
  for (const order of orders) {
    outcomes.push(
      await withTimeout(
        playOrder(definition, order),
        `${definition.id} ${order.join(">")}`,
        60_000 + definition.steps.length * 50,
      ).catch(
        (error: unknown): OrderOutcome => ({
          order: order.join(">"),
          raw: "",
          normalized: "",
          converged: false,
          matched: false,
          pass: false,
          error: message(error),
        }),
      ),
    );
  }
  return { id: definition.id, outcomes };
}

// ---------------------------------------------------------------- correctness: random histories

type SeedResult = {
  seed: number;
  converged: boolean;
  lost: number;
  duplicated: number;
  undoneStillPresent: number;
  expected: number;
  error?: string;
  lostTokens?: string[];
  peerTexts?: string[];
};

async function randomSeed(history: History): Promise<SeedResult> {
  const typed = new Set<string>();
  const undone = new Set<string>();
  const stacks: Record<PeerName, ({ token?: string } | null)[]> = {
    a: [],
    b: [],
    c: [],
  };
  const errors: string[] = [];
  const session = await subject.createSession(
    () => $initHistory(history.paragraphs),
    RANDOM_PEERS,
  );
  try {
    const random = makeRandom(history.seed * 31);
    for (const round of history.rounds) {
      session.offline();
      for (const { peer: name, command } of round) {
        const peer = peerOf(session, name);
        try {
          if (command.kind === "undo") {
            const last = stacks[name].pop();
            peer.undo();
            if (last?.token !== undefined) undone.add(last.token);
          } else {
            let result: ReturnType<typeof $execCommand> = { applied: false };
            peer.edit(() => {
              result = $execCommand(command);
            });
            if (result.applied) {
              stacks[name].push(
                result.token === undefined ? null : { token: result.token },
              );
              if (result.token !== undefined) typed.add(result.token);
            }
          }
        } catch (error) {
          errors.push(`${name} ${command.kind}: ${message(error)}`);
        }
        await session.settle();
      }
      await session.sync(random.shuffle(RANDOM_PEERS));
    }
    const views = RANDOM_PEERS.map((name) => peerOf(session, name).view());
    const first = views[0] as DocumentView;
    const text = (view: DocumentView) =>
      view.blocks.map((block) => block.text).join("\n");
    const converged = views.every((view) => view.describe === first.describe);
    const report = scoreIntent(typed, undone, text(first));
    const allErrors = [...errors, ...session.errors()];
    return {
      seed: history.seed,
      converged,
      lost: report.lost.length,
      duplicated: report.duplicated.length,
      undoneStillPresent: report.undoneStillPresent.length,
      expected: report.expected,
      ...(allErrors.length > 0 ? { error: allErrors[0] } : {}),
      ...(report.lost.length > 0
        ? { lostTokens: report.lost.slice(0, 8) }
        : {}),
      ...(converged ? {} : { peerTexts: views.map(text) }),
    };
  } finally {
    session.dispose();
  }
}

// ---------------------------------------------------------------- correctness: Gerard's sessions

/** One session (see `cases/sessions.ts`): how many words it typed, how many are kept, and whether both editors agree. */
async function playSession(
  { paragraphs, edits }: GerardSession,
  order: PeerName[],
) {
  const session = await subject.createSession(
    () => $initHistory(paragraphs),
    ["a", "b"],
  );
  try {
    const typed: string[] = [];
    session.offline();
    for (const name of ["a", "b"] as const)
      for (const edit of edits[name]) {
        peerOf(session, name).edit(() => {
          const word = $execEdit(edit);
          if (word !== undefined) typed.push(word);
        });
        await session.settle();
      }
    await session.sync(order);
    const [a, b] = (["a", "b"] as const).map((name) =>
      peerOf(session, name).view(),
    ) as [DocumentView, DocumentView];
    const text = a.blocks.map((block) => block.text).join("\n");
    return {
      words: typed.length,
      kept: typed.filter((word) => text.split(word).length === 2).length,
      converged: a.describe === b.describe && session.errors().length === 0,
    };
  } finally {
    session.dispose();
  }
}

/** Every point of Gerard's chart: a mix of edits and a number of paragraphs. */
async function gerardSessions() {
  const points = [];
  for (const mix of MIXES)
    for (const paragraphs of PARAGRAPHS) {
      const point = {
        mix,
        paragraphs,
        sessions: 0,
        converged: 0,
        withLoss: 0,
        words: 0,
        kept: 0,
      };
      for (let seed = 1; seed <= SEEDS; seed++)
        for (const order of [
          ["a", "b"],
          ["b", "a"],
        ] satisfies PeerName[][]) {
          point.sessions++;
          try {
            const result = await playSession(
              generateSession(mix, paragraphs, seed),
              order,
            );
            if (result.converged) point.converged++;
            if (result.kept < result.words) point.withLoss++;
            point.words += result.words;
            point.kept += result.kept;
          } catch {
            // It counts as a session that did not converge and lost words.
            point.withLoss++;
          }
        }
      points.push(point);
    }
  return points;
}

/** The steps in one line: consecutive edits of one peer are grouped ("A: 3 edits"). */
function renderSteps(definition: CaseDefinition): string {
  const parts: string[] = [];
  let run: { peer: string; count: number } | undefined;
  const close = () => {
    if (run === undefined) return;
    parts.push(
      `${run.peer.toUpperCase()} ${run.count === 1 ? "edits" : `edits ×${run.count}`}`,
    );
    run = undefined;
  };
  for (const step of definition.steps) {
    if (typeof step === "object" && "edit" in step) {
      if (run?.peer === step.peer) run.count++;
      else {
        close();
        run = { peer: step.peer, count: 1 };
      }
      continue;
    }
    close();
    if (typeof step === "string") parts.push(step);
    else
      parts.push(
        `${step.peer.toUpperCase()} ${"undo" in step ? "undoes" : "redoes"}`,
      );
  }
  close();
  return parts.join(" · ");
}

const CASES = [...RACE_CASES, ...BATTERY, ...PERITEXT_CASES];

async function commandCorrectness(out: string, seeds: number) {
  const started = Date.now();
  const output: Record<string, unknown> = {};
  output.catalog = CASES.map((definition) => ({
    id: definition.id,
    suite: definition.suite,
    title: definition.title,
    source: definition.source,
    story: definition.story,
    steps: renderSteps(definition),
    peers: definition.peers,
    expected: expectedText(definition.expected),
  }));
  const save = () => writeFileSync(out, JSON.stringify(output));
  const cases = [];
  for (const definition of CASES) {
    cases.push(await runCase(definition));
    output.cases = cases;
    save();
  }
  output.casesMs = Date.now() - started;
  const randomStarted = Date.now();
  const random: SeedResult[] = [];
  for (let seed = 1; seed <= seeds; seed++) {
    try {
      random.push(
        await withTimeout(
          randomSeed(generateHistory(seed)),
          `seed ${seed}`,
          120_000,
        ),
      );
    } catch (error) {
      random.push({
        seed,
        converged: false,
        lost: 0,
        duplicated: 0,
        undoneStillPresent: 0,
        expected: 0,
        error: message(error),
      });
    }
    output.random = random;
    save();
  }
  output.randomMs = Date.now() - randomStarted;
  const sessionsStarted = Date.now();
  output.sessions = await gerardSessions();
  output.sessionsMs = Date.now() - sessionsStarted;
  save();
}

// ---------------------------------------------------------------- shared measurement helpers

type Sizes = { raw: number; gzip: number };
const sizesOf = (bytes: Uint8Array): Sizes => ({
  raw: bytes.length,
  gzip: gzipSync(bytes, { level: 9 }).length,
});
const median = (values: number[]): number => {
  const sorted = [...values].sort((left, right) => left - right);
  return sorted[Math.floor(sorted.length / 2)] ?? Number.NaN;
};
const mean = (values: number[]) =>
  values.reduce((sum, value) => sum + value, 0) / values.length;

function $nthBlock(index: number): ElementNode {
  const node = $getRoot().getChildAtIndex(index);
  if (!$isElementNode(node)) throw new Error(`no block ${index}`);
  return node;
}

const bytesOf = (records: unknown[]) =>
  records.reduce<number>(
    (sum, record) => sum + subject.recordBytes(record).length,
    0,
  );
/** The records as one byte stream (what goes over one connection), to measure its gzip. */
const streamOf = (records: unknown[]): Buffer =>
  Buffer.concat(records.map((record) => subject.recordBytes(record)));

function $applySessionEdit(edit: SessionEdit): void {
  const count = $getRoot().getChildrenSize();
  if (count === 0) return;
  const index = Math.floor(edit.p * count);
  const block = $nthBlock(index);
  const size = block.getTextContentSize();
  if (edit.kind === "backspace") {
    if (index === 0) return;
    block.selectStart().deleteCharacter(true);
    return;
  }
  if (size === 0) {
    if (edit.kind === "type") block.selectStart().insertText(edit.letter);
    return;
  }
  const offset = Math.min(size - 1, Math.floor(edit.at * size));
  const located = $locateIn(block, offset);
  if (located === null) return;
  const [text, at] = located;
  if (edit.kind === "type") text.select(at, at).insertText(edit.letter);
  else if (edit.kind === "delete") text.select(at, at + 1).removeText();
  else if (edit.kind === "enter") text.select(at, at).insertParagraph();
  else if (edit.kind === "bold") {
    const end = Math.min(
      text.getTextContentSize(),
      at + 1 + Math.floor(edit.len * 8),
    );
    $alignSelectionFormat(text.select(at, end)).formatText("bold");
  }
}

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
      return located === null
        ? null
        : { key: located[0].getKey(), at: located[1] };
    });
    if (target === null) continue;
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

// ---------------------------------------------------------------- the March document

const MARCH_FIXTURE =
  process.env.LEXICAL_FAIR_MARCH ??
  `${homedir()}/Documents/git/DocuKit/docnode-yjs-bench/src/data/editorState-min.json`;

function marchPaste(): (() => void) | undefined {
  let fixture: { root: { children: SerializedLexicalNode[] } };
  try {
    fixture = JSON.parse(readFileSync(MARCH_FIXTURE, "utf8")) as typeof fixture;
  } catch {
    return undefined;
  }
  return () => {
    const root = $getRoot();
    root.clear();
    for (const child of fixture.root.children)
      root.append($parseSerializedNode(child));
  };
}

// ---------------------------------------------------------------- sizes (exact, seeded ids)

async function commandSizes(out: string) {
  const output: Record<string, unknown> = {};
  const save = () => writeFileSync(out, JSON.stringify(output));

  // Bytes per keystroke: 20 paragraphs of 20 / 200 / 2,000 letters, one keystroke in the middle of each.
  for (const length of [20, 200, 2000]) {
    const replica = await subject.createReplica(
      Array.from({ length: 20 }, (_, index) =>
        textOfLength(length, 1000 + index),
      ),
    );
    const singles: number[] = [];
    const stream: unknown[] = [];
    for (let index = 0; index < 20; index++) {
      replica.takeRecords();
      replica.update(() => {
        const located = $locateIn($nthBlock(index), Math.floor(length / 2));
        if (located === null) throw new Error("no text");
        located[0].select(located[1], located[1]).insertText("x");
      });
      const records = replica.takeRecords();
      stream.push(...records);
      singles.push(bytesOf(records));
    }
    replica.dispose();
    output[`keystroke${length}`] = {
      rawMedian: median(singles),
      streamGzipPerKey: gzipSync(streamOf(stream)).length / 20,
    };
    save();
  }

  // Bytes to move a paragraph: 11 seeded moves in a 50-paragraph document.
  {
    const replica = await subject.createReplica(makeDocument(50, 77));
    const samples: number[] = [];
    const stream: unknown[] = [];
    const random = makeRandom(5);
    for (let index = 0; index < 11; index++) {
      const from = random.int(50);
      let to = random.int(50);
      while (to === from) to = random.int(50);
      replica.takeRecords();
      replica.update(() => void $nthBlock(to).insertAfter($nthBlock(from)));
      const records = replica.takeRecords();
      stream.push(...records);
      samples.push(bytesOf(records));
    }
    replica.dispose();
    output.move = {
      rawMedian: median(samples),
      streamGzipPer: gzipSync(streamOf(stream)).length / 11,
    };
    save();
  }

  // The 1,000-paragraph document, its keystroke samples, then the 10,000-edit session.
  {
    const replica = await subject.createReplica(makeDocument(1000, 1001));
    output.stored1000 = sizesOf(replica.storedBytes());
    keystrokes(replica, 1000);
    const records = runSession(replica);
    output.sessionWire = {
      raw: bytesOf(records),
      gzip: gzipSync(streamOf(records)).length,
    };
    output.storedAfterSession = sizesOf(replica.storedBytes());
    replica.dispose();
    save();
  }

  // The 10,000-paragraph document.
  {
    const replica = await subject.createReplica(makeDocument(10_000, 10_001));
    output.stored10000 = sizesOf(replica.storedBytes());
    replica.dispose();
    save();
  }

  // The March document, then paste-and-replace of the same content (5 rounds in all), as the March report did.
  const paste = marchPaste();
  if (paste === undefined) output.march = { missing: MARCH_FIXTURE };
  else {
    const replica = await subject.createReplica([]);
    const rounds: Sizes[] = [];
    for (let round = 0; round < 5; round++) {
      replica.update(paste);
      replica.takeRecords();
      rounds.push(sizesOf(replica.storedBytes()));
    }
    const text = replica.editor
      .getEditorState()
      .read(() => $getRoot().getTextContent());
    replica.dispose();
    output.march = {
      stored: rounds[0],
      afterFivePastes: rounds[4],
      rounds,
      chars: text.length,
    };
  }
  save();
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

async function passMarch(): Promise<Pass> {
  const paste = marchPaste();
  if (paste === undefined) return {};
  const replica = await subject.createReplica([]);
  replica.update(paste);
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

async function commandTime(group: string, out: string) {
  const pass = PASSES[group];
  if (pass === undefined) throw new Error(`unknown timing group ${group}`);
  for (let index = 0; index < WARM; index++) await pass();
  writeFileSync(out, JSON.stringify(await pass()));
}

// ---------------------------------------------------------------- dispatch

const [command = "", out = "", extra = ""] = process.argv.slice(2);
if (out === "") throw new Error("missing output file");
if (command === "correctness")
  await commandCorrectness(out, Number(extra) || 40);
else if (command === "sizes") await commandSizes(out);
else if (command.startsWith("time:")) await commandTime(command.slice(5), out);
else throw new Error(`unknown command ${command}`);
process.exit(0);
