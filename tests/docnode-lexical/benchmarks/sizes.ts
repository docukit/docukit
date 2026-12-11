import { readFileSync } from "node:fs";
import { gunzipSync, gzipSync } from "node:zlib";
import {
  $getRoot,
  $isElementNode,
  $parseSerializedNode,
  type SerializedPartialNode,
} from "lexical";
import * as v from "valibot";
import { withSeededIds } from "../../docnode/benchmarks/kevin/seeded.js";
import {
  type SessionEdit,
  makeDocument,
  makeRandom,
  makeSession,
  textOfLength,
} from "./documents.js";
import { $alignSelectionFormat, $locateIn } from "./editing.js";
import type { Replica, Subject } from "./subject.js";

/**
 * The size rows, measured as the benchmark's sizes pass
 * (`src/child.ts`). Each runs with seeded ids (`withSeededIds`), so DocNode
 * gives the same bytes in every run; `@lexical/y`'s client id is fixed.
 * DocNode's bytes are the JSON it sends (the operations of one transaction)
 * and stores (`doc.toJSON()`); `@lexical/y`'s are its binary update and the
 * document as a server stores it.
 */
const gzip = (bytes: Uint8Array, level?: number) =>
  gzipSync(bytes, level === undefined ? {} : { level }).length;
const stored = (replica: Replica) => {
  const bytes = replica.stored();
  return { raw: bytes.length, gzip: gzip(bytes, 9) };
};
const sum = (batches: Uint8Array[]) =>
  batches.reduce((total, batch) => total + batch.length, 0);
const median = (values: number[]) =>
  [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)]!;

function $nthBlock(index: number) {
  const node = $getRoot().getChildAtIndex(index);
  if (!$isElementNode(node)) throw new Error(`no block ${index}`);
  return node;
}

/** Runs `edit` once per sample: the median bytes of a sample, and the gzip of all the batches as one stream, per sample. */
function perEdit(replica: Replica, edits: (() => void)[]) {
  const samples: number[] = [];
  const stream: Uint8Array[] = [];
  for (const edit of edits) {
    replica.takeBatches();
    replica.update(edit);
    const batches = replica.takeBatches();
    stream.push(...batches);
    samples.push(sum(batches));
  }
  replica.dispose();
  return {
    raw: median(samples),
    gzip: gzip(Buffer.concat(stream)) / edits.length,
  };
}

/** 20 paragraphs of `length` letters, one letter typed in the middle of each. */
export const keystroke = (subject: Subject, length: number) =>
  withSeededIds(() => {
    const replica = subject.createReplica(
      Array.from({ length: 20 }, (_, i) => textOfLength(length, 1000 + i)),
    );
    return perEdit(
      replica,
      Array.from({ length: 20 }, (_, i) => () => {
        const located = $locateIn($nthBlock(i), Math.floor(length / 2));
        if (!located) throw new Error("no text");
        located[0].select(located[1], located[1]).insertText("x");
      }),
    );
  });

/** 11 seeded moves of a paragraph in a 50-paragraph document. */
export const move = (subject: Subject) =>
  withSeededIds(() => {
    const replica = subject.createReplica(makeDocument(50, 77));
    const random = makeRandom(5);
    const moves = Array.from({ length: 11 }, () => {
      const from = random.int(50);
      let to = random.int(50);
      while (to === from) to = random.int(50);
      return () => void $nthBlock(to).insertAfter($nthBlock(from));
    });
    return perEdit(replica, moves);
  });

export const stored10000 = (subject: Subject) =>
  withSeededIds(() => {
    const replica = subject.createReplica(makeDocument(10_000, 10_001));
    const sizes = stored(replica);
    replica.dispose();
    return sizes;
  });

function $applySessionEdit(edit: SessionEdit) {
  const count = $getRoot().getChildrenSize();
  if (count === 0) return;
  const index = Math.floor(edit.p * count);
  const block = $nthBlock(index);
  const size = block.getTextContentSize();
  if (edit.kind === "backspace") {
    if (index > 0) block.selectStart().deleteCharacter(true);
    return;
  }
  // Typing goes through `$alignSelectionFormat`, as in a browser: Lexical's
  // `select()` keeps the format of the previous selection, so without it a
  // letter typed after a bold edit came out bold (about 4,400 of them).
  if (size === 0) {
    if (edit.kind === "type")
      $alignSelectionFormat(block.selectStart()).insertText(edit.letter);
    return;
  }
  const located = $locateIn(
    block,
    Math.min(size - 1, Math.floor(edit.at * size)),
  );
  if (!located) return;
  const [text, at] = located;
  if (edit.kind === "type")
    $alignSelectionFormat(text.select(at, at)).insertText(edit.letter);
  else if (edit.kind === "delete") text.select(at, at + 1).removeText();
  else if (edit.kind === "enter") text.select(at, at).insertParagraph();
  else {
    const end = Math.min(
      text.getTextContentSize(),
      at + 1 + Math.floor(edit.len * 8),
    );
    $alignSelectionFormat(text.select(at, end)).formatText("bold");
  }
}

/** The 300 seeded keystrokes of the timing rows (here only edits, not timed). */
function keystrokes(replica: Replica, paragraphs: number) {
  const random = makeRandom(9001);
  for (let i = 0; i < 300; i++) {
    const index = random.int(paragraphs);
    const fraction = random.next();
    replica.update(() => {
      const block = $nthBlock(index);
      const located = $locateIn(
        block,
        Math.floor(fraction * block.getTextContentSize()),
      );
      if (located) located[0].select(located[1], located[1]).insertText("k");
    });
  }
  replica.takeBatches();
}

/**
 * The 1,000-paragraph document, stored; then its 300 keystrokes and the
 * seeded 10,000-edit session: the bytes of the session (raw sum, and gzip
 * of the whole stream) and the document after it. In steps, so that a test
 * can run a part of it: `start()`, `edit(from, to)` until every edit ran,
 * then `end()`.
 */
export function sessionInSteps(subject: Subject) {
  const edits = makeSession(10_000, 2024);
  const batches: Uint8Array[] = [];
  let started: Replica | undefined;
  const replica = () => {
    if (!started) throw new Error("the session did not start");
    return started;
  };
  return {
    start: () =>
      withSeededIds(() => {
        started = subject.createReplica(makeDocument(1000, 1001));
        const stored1000 = stored(started);
        keystrokes(started, 1000);
        return stored1000;
      }),
    edit: (from: number, to: number) =>
      withSeededIds(() => {
        for (const edit of edits.slice(from, to)) {
          replica().update(() => $applySessionEdit(edit));
          batches.push(...replica().takeBatches());
        }
      }, from + 2),
    end: () =>
      withSeededIds(() => {
        const sizes = {
          session: { raw: sum(batches), gzip: gzip(Buffer.concat(batches)) },
          storedAfterSession: stored(replica()),
        };
        replica().dispose();
        return sizes;
      }),
  };
}

export function session(subject: Subject) {
  const steps = sessionInSteps(subject);
  const stored1000 = steps.start();
  steps.edit(0, 10_000);
  return { stored1000, ...steps.end() };
}

// ---------------------------------------------------------------- the March document

const SerializedNode: v.GenericSchema<SerializedPartialNode> = v.looseObject({
  type: v.string(),
  children: v.exactOptional(v.array(v.lazy(() => SerializedNode))),
});
const MARCH = v.parse(
  v.object({ root: v.object({ children: v.array(SerializedNode) }) }),
  JSON.parse(
    gunzipSync(
      readFileSync(new URL("march.json.gz", import.meta.url)),
    ).toString(),
  ),
);

/**
 * The March document (see README), pasted into an empty editor; then the
 * stored document after 5 paste-and-replace of the same content, as the
 * March report did.
 */
export const march = (subject: Subject) =>
  withSeededIds(() => {
    const replica = subject.createReplica([]);
    const rounds = Array.from({ length: 5 }, () => {
      replica.update(() => {
        const root = $getRoot();
        root.clear();
        for (const child of MARCH.root.children)
          root.append($parseSerializedNode(child));
      });
      replica.takeBatches();
      return stored(replica);
    });
    replica.dispose();
    return { stored: rounds[0]!, afterFivePastes: rounds[4]! };
  });

// ---------------------------------------------------------------- @lexical/y, saved

const Sizes = v.object({ raw: v.number(), gzip: v.number() });
const SavedSizes = v.object({
  keystroke20: Sizes,
  keystroke200: Sizes,
  keystroke2000: Sizes,
  move: Sizes,
  stored1000: Sizes,
  session: Sizes,
  storedAfterSession: Sizes,
  stored10000: Sizes,
  march: Sizes,
  marchAfterFivePastes: Sizes,
  bundle: Sizes,
});

/** `@lexical/y` is measured only on demand (`lexical-y.test.ts`), and saved in this file. */
export const lexicalYFile = (
  name: "cases" | "sizes" | "sessions" | "histories",
) => new URL(`__snapshots__/lexical-y-${name}.json`, import.meta.url).pathname;
export const savedLexicalY = () =>
  v.parse(SavedSizes, JSON.parse(readFileSync(lexicalYFile("sizes"), "utf8")));

/** What a snapshot keeps: bytes per edit with 2 decimals, to read it like the tables. */
export const rounded = ({ raw, gzip }: { raw: number; gzip: number }) => ({
  raw,
  gzip: Math.round(gzip * 100) / 100,
});
