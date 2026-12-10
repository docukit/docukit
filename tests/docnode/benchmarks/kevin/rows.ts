import { readFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import * as prng from "lib0/prng";
import * as v from "valibot";
import { expect } from "vitest";
import type { Crdt, CrdtFactory } from "./crdts.js";

/**
 * The rows of crdt-benchmarks (`js-lib/b1.js` to `b4.js`, pinned at
 * `796f7025`) that DocNode supports, in TypeScript. Each row draws its input
 * from the same generator as upstream, `prng.create(42)`, after upstream's
 * module-level draw (`initText` of `b2.js`), so it gets the same input as the
 * sizes pass of `bench/kevin-fair`, which runs one row per process.
 */
export type Row = { id: string; run: (factory: CrdtFactory) => void };

type Generator = ReturnType<typeof prng.create>;

/** The update handler of a replica whose updates nobody receives. */
const ignore = () => undefined;

const N = 6000;
const SQRT_N = Math.floor(Math.sqrt(N)) * 20;

/** A new generator, where a fresh upstream process starts a row. */
function input() {
  const gen = prng.create(42);
  const initText = prng.word(gen, 100, 100);
  return { gen, initText };
}

// ------------------------------------------------------------------ B1

/** One replica edits, the other receives its updates; then load. */
function b1<T>(
  factory: CrdtFactory,
  inputData: T[],
  change: (doc: Crdt, item: T, i: number) => void,
  check: (doc1: Crdt, doc2: Crdt) => void,
) {
  const doc2 = factory.create(ignore);
  const updates: Uint8Array[] = [];
  const doc1 = factory.create((update) => updates.push(update));
  inputData.forEach((item, i) => change(doc1, item, i));
  for (const update of updates) doc2.applyUpdate(update);
  check(doc1, doc2);
  const loaded = factory.load(ignore, doc1.getEncodedState());
  check(doc2, loaded);
}

const sameText = (expected: string) => (doc1: Crdt, doc2: Crdt) => {
  expect(doc2.getText()).toBe(doc1.getText());
  expect(doc1.getText()).toBe(expected);
};

const sameArray = (expected: unknown[]) => (doc1: Crdt, doc2: Crdt) => {
  expect(doc2.getArray()).toStrictEqual(doc1.getArray());
  expect(doc1.getArray()).toStrictEqual(expected);
};

type TextEdit =
  | { index: number; insert: string }
  | { index: number; deleteCount: number };

const applyTextEdit = (doc: Crdt, edit: TextEdit) => {
  if ("insert" in edit) doc.insertText(edit.index, edit.insert);
  else doc.deleteText(edit.index, edit.deleteCount);
};

const numbers = (gen: Generator) =>
  Array.from({ length: N }, () => prng.uint32(gen, 0, 0x7fffffff));

const B1: Row[] = [
  {
    id: "B1.1",
    run: (factory) => {
      const string = prng.word(input().gen, N, N);
      b1(
        factory,
        string.split(""),
        (doc, s, i) => doc.insertText(i, s),
        sameText(string),
      );
    },
  },
  {
    id: "B1.2",
    run: (factory) => {
      const string = prng.word(input().gen, N, N);
      b1(
        factory,
        [string],
        (doc, s, i) => doc.insertText(i, s),
        sameText(string),
      );
    },
  },
  {
    id: "B1.3",
    run: (factory) => {
      const string = prng.word(input().gen, N, N);
      const reversed = string.split("").reverse();
      b1(factory, reversed, (doc, s) => doc.insertText(0, s), sameText(string));
    },
  },
  {
    id: "B1.4",
    run: (factory) => {
      const { gen } = input();
      let string = "";
      const edits: TextEdit[] = [];
      for (let i = 0; i < N; i++) {
        const index = prng.int32(gen, 0, string.length);
        const insert = prng.word(gen, 1, 1);
        string = string.slice(0, index) + insert + string.slice(index);
        edits.push({ index, insert });
      }
      b1(factory, edits, applyTextEdit, sameText(string));
    },
  },
  {
    id: "B1.5",
    run: (factory) => {
      const { gen } = input();
      let string = "";
      const edits: TextEdit[] = [];
      for (let i = 0; i < N; i++) {
        const index = prng.int32(gen, 0, string.length);
        const insert = prng.word(gen, 2, 10);
        string = string.slice(0, index) + insert + string.slice(index);
        edits.push({ index, insert });
      }
      b1(factory, edits, applyTextEdit, sameText(string));
    },
  },
  {
    id: "B1.6",
    run: (factory) => {
      const string = prng.word(input().gen, N, N);
      b1(
        factory,
        [string],
        (doc, s, i) => {
          doc.insertText(i, s);
          doc.deleteText(i, s.length);
        },
        sameText(""),
      );
    },
  },
  {
    id: "B1.7",
    run: (factory) => {
      const { gen } = input();
      let string = "";
      const edits: TextEdit[] = [];
      for (let i = 0; i < N; i++) {
        const index = prng.uint32(gen, 0, string.length);
        if (string.length === index || prng.bool(gen)) {
          const insert = prng.word(gen, 2, 10);
          string = string.slice(0, index) + insert + string.slice(index);
          edits.push({ index, insert });
        } else {
          const deleteCount = prng.uint32(
            gen,
            1,
            Math.min(9, string.length - index),
          );
          string = string.slice(0, index) + string.slice(index + deleteCount);
          edits.push({ index, deleteCount });
        }
      }
      b1(factory, edits, applyTextEdit, sameText(string));
    },
  },
  {
    id: "B1.8",
    run: (factory) => {
      const values = numbers(input().gen);
      b1(
        factory,
        values,
        (doc, n, i) => doc.insertArray(i, [n]),
        sameArray(values),
      );
    },
  },
  {
    id: "B1.9",
    run: (factory) => {
      const values = numbers(input().gen);
      b1(
        factory,
        [values],
        (doc, all, i) => doc.insertArray(i, all),
        sameArray(values),
      );
    },
  },
  {
    id: "B1.10",
    run: (factory) => {
      const values = numbers(input().gen);
      b1(
        factory,
        values,
        (doc, n) => doc.insertArray(0, [n]),
        sameArray(values.slice().reverse()),
      );
    },
  },
  {
    id: "B1.11",
    run: (factory) => {
      const { gen } = input();
      const values: number[] = [];
      const inserts: { index: number; insert: number }[] = [];
      for (let i = 0; i < N; i++) {
        const index = prng.uint32(gen, 0, values.length);
        const insert = prng.uint32(gen, 0, 0x7fffffff);
        values.splice(index, 0, insert);
        inserts.push({ index, insert });
      }
      b1(
        factory,
        inserts,
        (doc, { index, insert }) => doc.insertArray(index, [insert]),
        sameArray(values),
      );
    },
  },
];

// ------------------------------------------------------------------ B2

/** Two replicas edit at the same time, each in one transaction. */
function b2(
  factory: CrdtFactory,
  initText: string,
  change1: (doc: Crdt) => void,
  change2: (doc: Crdt) => void,
  check: (doc1: Crdt, doc2: Crdt) => void,
) {
  // Upstream's mutex: an update applied while another is being delivered is
  // not sent back.
  let delivering = false;
  const deliver = (to: () => Crdt) => (update: Uint8Array) => {
    if (delivering) return;
    delivering = true;
    try {
      to().applyUpdate(update);
    } finally {
      delivering = false;
    }
  };
  const doc1: Crdt = factory.create(deliver(() => doc2));
  const doc2: Crdt = factory.create(deliver(() => doc1));
  doc1.insertText(0, initText);
  doc1.transact(() => change1(doc1));
  doc2.transact(() => change2(doc2));
  check(doc1, doc2);
  const loaded = factory.load(ignore, doc1.getEncodedState());
  check(loaded, doc2);
}

const sameTextOf = (length?: number) => (doc1: Crdt, doc2: Crdt) => {
  expect(doc2.getText()).toBe(doc1.getText());
  if (length !== undefined) expect(doc1.getText()).toHaveLength(length);
};

const randomInserts = (
  gen: Generator,
  initText: string,
  min: number,
  max: number,
) => {
  let string = initText;
  const edits: TextEdit[] = [];
  for (let i = 0; i < N; i++) {
    const index = prng.uint32(gen, 0, string.length);
    const insert = prng.word(gen, min, max);
    string = string.slice(0, index) + insert + string.slice(index);
    edits.push({ index, insert });
  }
  return edits;
};

const randomInsertsAndDeletes = (gen: Generator, initText: string) => {
  let string = initText;
  const edits: TextEdit[] = [];
  for (let i = 0; i < N; i++) {
    const index = prng.uint32(gen, 0, string.length);
    const insert = prng.word(gen, 3, 9);
    string = string.slice(0, index) + insert + string.slice(index);
    edits.push({ index, insert });
    if (string.length === index || prng.bool(gen)) {
      const insert = prng.word(gen, 2, 10);
      string = string.slice(0, index) + insert + string.slice(index);
      edits.push({ index, insert });
    } else {
      const deleteCount = prng.uint32(
        gen,
        1,
        Math.min(9, string.length - index),
      );
      string = string.slice(0, index) + string.slice(index + deleteCount);
      edits.push({ index, deleteCount });
    }
  }
  return edits;
};

const applyAll = (edits: TextEdit[]) => (doc: Crdt) => {
  for (const edit of edits) applyTextEdit(doc, edit);
};

const B2: Row[] = [
  {
    id: "B2.1",
    run: (factory) => {
      const { gen, initText } = input();
      const string1 = prng.word(gen, N, N);
      const string2 = prng.word(gen, N, N);
      b2(
        factory,
        initText,
        (doc) => doc.insertText(0, string1),
        (doc) => doc.insertText(0, string2),
        sameTextOf(N * 2 + 100),
      );
    },
  },
  {
    id: "B2.2",
    run: (factory) => {
      const { gen, initText } = input();
      const edits1 = randomInserts(gen, initText, 1, 1);
      const edits2 = randomInserts(gen, initText, 1, 1);
      b2(
        factory,
        initText,
        applyAll(edits1),
        applyAll(edits2),
        sameTextOf(N * 2 + 100),
      );
    },
  },
  {
    id: "B2.3",
    run: (factory) => {
      const { gen, initText } = input();
      const edits1 = randomInserts(gen, initText, 3, 9);
      const edits2 = randomInserts(gen, initText, 3, 9);
      b2(factory, initText, applyAll(edits1), applyAll(edits2), sameTextOf());
    },
  },
  {
    id: "B2.4",
    run: (factory) => {
      const { gen, initText } = input();
      const edits1 = randomInsertsAndDeletes(gen, initText);
      const edits2 = randomInsertsAndDeletes(gen, initText);
      b2(factory, initText, applyAll(edits1), applyAll(edits2), sameTextOf());
    },
  },
];

// ------------------------------------------------------------------ B3

/**
 * 20√N replicas each make one change; two of them receive every update, and
 * the first one is saved and loaded.
 */
function b3(
  factory: CrdtFactory,
  change: (doc: Crdt, i: number) => void,
  read: (doc: Crdt) => unknown,
) {
  const updates: Uint8Array[] = [];
  let delivering = false;
  const docs = Array.from({ length: SQRT_N }, () =>
    factory.create((update) => {
      if (!delivering) updates.push(update);
    }),
  );
  docs.forEach((doc, i) => change(doc, i));
  expect(updates.length).toBeGreaterThanOrEqual(SQRT_N);
  const receive = (doc: Crdt) => {
    delivering = true;
    try {
      doc.transact(() => {
        for (const update of updates) doc.applyUpdate(update);
      });
    } finally {
      delivering = false;
    }
  };
  const [first, second] = [docs[0]!, docs[1]!];
  receive(first);
  receive(second);
  expect(read(second)).toStrictEqual(read(first));
  const loaded = factory.load(ignore, first.getEncodedState());
  expect(read(loaded)).toStrictEqual(read(first));
}

const B3: Row[] = [
  {
    id: "B3.1",
    run: (factory) =>
      b3(
        factory,
        (doc, i) => doc.setMap("v", i),
        (doc) => doc.getMap(),
      ),
  },
  {
    id: "B3.2",
    run: (factory) =>
      b3(
        factory,
        (doc, i) => doc.setMap("v", { name: i.toString(), address: "here" }),
        (doc) => doc.getMap(),
      ),
  },
  {
    id: "B3.3",
    run: (factory) =>
      b3(
        factory,
        (doc, i) => doc.setMap("v", i.toString().repeat(SQRT_N)),
        (doc) => doc.getMap(),
      ),
  },
  {
    id: "B3.4",
    run: (factory) =>
      b3(
        factory,
        (doc, i) => doc.insertArray(0, [i.toString()]),
        (doc) => doc.getArray(),
      ),
  },
  {
    id: "B3.5",
    run: (factory) =>
      b3(
        factory,
        (doc, i) => doc.insertText(0, i.toString()),
        (doc) => doc.getText(),
      ),
  },
];

// ------------------------------------------------------------------ B4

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
function editingTrace() {
  const file = new URL("automerge-paper.json.gz", import.meta.url);
  const json: unknown = JSON.parse(gunzipSync(readFileSync(file)).toString());
  return (trace ??= v.parse(Trace, json));
}

const B4: Row = {
  id: "B4",
  run: (factory) => {
    const { positions, deletes, inserts, finalText } = editingTrace();
    const doc = factory.create(ignore);
    let index = 0;
    for (let i = 0; i < positions.length; i++) {
      index += positions[i]!;
      if (deletes[i]! > 0) doc.deleteText(index, deletes[i]!);
      if (inserts[i]) doc.insertText(index, inserts[i]!);
    }
    expect(doc.getText()).toBe(finalText);
    const loaded = factory.load(ignore, doc.getEncodedState());
    expect(loaded.getText()).toBe(finalText);
  },
};

const byId = new Map([...B1, ...B2, ...B3, B4].map((row) => [row.id, row]));
const row = (id: string) => byId.get(id)!;

/** Hito 1: lists and trees. G1.8 and G1.9 are B1.8 and B1.9 with Yjs storing one element per number. */
export const TREE_ROWS = [
  "B1.8",
  "B1.9",
  "B1.10",
  "B1.11",
  "B3.1",
  "B3.2",
  "B3.3",
  "B3.4",
].map(row);
export const G_ROWS = ["B1.8", "B1.9"].map(row);
/** Hito 2: text. */
export const TEXT_ROWS = [
  ...["B1.1", "B1.2", "B1.3", "B1.4", "B1.5", "B1.6", "B1.7"],
  ...["B2.1", "B2.2", "B2.3", "B2.4", "B3.5"],
].map(row);
export { B4 };
