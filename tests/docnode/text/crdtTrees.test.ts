import type { Doc, DocNode, Operations } from "@docukit/docnode";
import { describe, expect, test } from "vitest";
import { seedCount, seedTimeout } from "../../utils/seeds.js";
import { loadAndSave } from "../utils.js";
import {
  Box,
  Paragraph,
  normalizing,
  orderedServer,
  randomBelow,
  treeOf,
} from "./utils.js";

// Three people edit the same tree at once, without a server: they move
// nodes into each other's boxes, insert, delete and join them, move, type
// and delete letters, undo, redo and abort. After each round each one gets
// some of the others' batches, in any order; after the last, all of them.
// They must end with the same tree (one seed is one document). Once per
// seed, a replica must have the tree that a load makes: a load reads the order
// of all the nodes, and a new node of others is only put in its place.

/** A paragraph with some of "abcdef", not in the document yet. */
function paragraphOf(doc: Doc, random: (n: number) => number) {
  const node = doc.createNode(Paragraph);
  node.state.body.insert(0, "abcdef".slice(random(6)));
  return node;
}

/** Every node of `doc`, but the root. */
function nodesOf(doc: Doc) {
  const nodes: DocNode[] = [];
  doc.root.descendants().forEach((node) => nodes.push(node));
  return nodes;
}

/** A random edit of `doc`, of values too if `withValues`. */
function edit(doc: Doc, random: (n: number) => number, withValues: boolean) {
  const nodes = nodesOf(doc);
  const paragraphs = nodes.filter((node) => node.is(Paragraph));
  const all = paragraphs.map((node) => node.state.body);
  const full = all.filter((text) => text.length > 0);
  const pick = <T>(list: readonly T[]) => list[random(list.length)]!;
  const kind = random(withValues ? 17 : 15);
  if (kind === 15 && paragraphs.length > 0)
    pick(paragraphs).state.bold.set(random(2) === 0);
  else if (kind === 16 && paragraphs.length > 0)
    pick(paragraphs).state.title.set(pick(["", "one", "two"]));
  else if (kind < 2 && full.length > 0) {
    const [source, target] = [pick(full), pick(all)];
    const start = random(source.length);
    const length = 1 + random(source.length - start);
    const left = target === source ? source.length - length : target.length;
    source.moveTo(start, length, target, random(left + 1));
  } else if (kind < 4 && all.length > 0) {
    const text = pick(all);
    text.insert(random(text.length + 1), "xyz".slice(random(3)) || "q");
  } else if (kind < 5 && full.length > 0) {
    const text = pick(full);
    const start = random(text.length);
    text.delete(start, 1 + random(Math.min(3, text.length - start)));
  } else if (kind === 5 && nodes.length > 2) pick(nodes).delete();
  else if (kind === 6 && nodes.length > 0)
    pick(nodes).insertAfter(paragraphOf(doc, random));
  else if (kind < 9 && nodes.length > 1) {
    // A move, never into itself.
    const [node, target] = [pick(nodes), pick(nodes)];
    const position = pick(["append", "prepend", "before", "after"] as const);
    if (target.ancestors({ includeSelf: true }).find((x) => x === node)) return;
    node.move(target, position);
  } else if (kind === 9 && nodes.length > 0) {
    const box = doc.createNode(Box);
    box.append(paragraphOf(doc, random));
    pick(nodes).insertBefore(box);
  } else if (kind === 10 && full.length > 1) {
    // A join: the letters of one paragraph go to the end of another.
    const [into, from] = [pick(full), pick(full)];
    if (into !== from) from.moveTo(0, from.length, into, into.length);
  } else if (kind < 13 && doc.undoManager.canUndo()) doc.undoManager.undo();
  else if (doc.undoManager.canRedo()) doc.undoManager.redo();
}

/** Boxes of two paragraphs, each with a paragraph after it. */
function plant(doc: Doc, random: (n: number) => number) {
  for (let i = 2 + random(3); i > 0; i--) {
    const box = doc.createNode(Box);
    box.append(paragraphOf(doc, random), paragraphOf(doc, random));
    doc.root.append(box, paragraphOf(doc, random));
  }
}

/**
 * A normalize listener: a paragraph with an empty text is not bold. Each
 * replica runs it, also after the batches of others.
 */
const emptyIsNotBold = normalizing((doc) =>
  nodesOf(doc).forEach((node) => {
    if (!node.is(Paragraph) || node.state.body.length > 0) return;
    if (node.state.bold.get()) node.state.bold.set(false);
  }),
);

/**
 * Throws unless three people who edit at once from `seed` end the same. With
 * `withValues`, they set values too, a normalize listener changes them, and
 * they must save the same.
 */
function edits(seed: number, withValues = false) {
  const random = randomBelow(seed);
  const { replica } = orderedServer((doc) => plant(doc, random), true);
  const undoManager = { maxUndoSteps: 50, mergeInterval: 0 };
  const docs = [0, 1, 2].map(() =>
    replica(withValues ? { undoManager, ...emptyIsNotBold } : { undoManager }),
  );
  const pending: Operations[][] = docs.map(() => []);
  // Each one sends what it changes, also what normalize changes after the
  // batches of others. A transaction of only theirs has nothing to send.
  docs.forEach((doc, i) =>
    doc.onChange(({ operations }) => {
      if (operations[0] === "") return;
      docs.forEach((_, j) => j !== i && pending[j]!.push(operations));
    }),
  );
  for (let round = 0; round < 5; round++) {
    docs.forEach((doc) => {
      for (let count = 1 + random(4); count > 0; count--) {
        edit(doc, random, withValues);
        if (random(3) === 0) doc.forceCommit();
        if (random(12) === 0) doc.abort();
      }
      doc.forceCommit();
    });
    docs.forEach((doc, j) => {
      const list = pending[j]!;
      const batches = list.splice(
        0,
        round === 4 ? list.length : random(list.length + 1),
      );
      if (random(2) === 0) batches.reverse();
      for (const batch of batches) doc.applyOperations(batch);
      doc.forceCommit();
      if (round === seed % 5 && j === seed % 3)
        expect(loadAndSave(doc), `seed ${seed}`).toStrictEqual(doc.toJSON());
    });
  }
  // What normalize changed in the last round goes to the others too.
  while (pending.some((list) => list.length > 0))
    docs.forEach((doc, j) => {
      for (const batch of pending[j]!.splice(0)) doc.applyOperations(batch);
      doc.forceCommit();
    });
  for (const doc of docs.slice(1))
    expect(treeOf(doc), `seed ${seed}`).toStrictEqual(treeOf(docs[0]!));
  // The same text, also in the order of the keys.
  const saved = (doc: Doc) => JSON.stringify(doc.toJSON());
  if (withValues)
    for (const doc of docs.slice(1))
      expect(saved(doc), `seed ${seed}`).toBe(saved(docs[0]!));
}

// CI runs 500 seeds; a big run is `SEEDS=50000` (see `seedCount`).
describe("three people edit a tree at once, without a server", () => {
  const seeds = seedCount(500);
  const starts = Array.from(
    { length: Math.ceil(seeds / 500) },
    (_, i) => i * 500,
  );
  test.each(starts)(
    "they end with the same tree, seeds from %i",
    { timeout: seedTimeout(6000) },
    (from) => {
      const to = Math.min(from + 500, seeds);
      for (let seed = from; seed < to; seed++) edits(seed);
    },
  );
});

describe("three people set values too, with a normalize listener", () => {
  const seeds = seedCount(500);
  const starts = Array.from(
    { length: Math.ceil(seeds / 500) },
    (_, i) => i * 500,
  );
  test.each(starts)(
    "they save the same document, seeds from %i",
    { timeout: seedTimeout(6000) },
    (from) => {
      const to = Math.min(from + 500, seeds);
      for (let seed = from; seed < to; seed++) edits(seed, true);
    },
  );
});

// Seeds past the CI range that once ended apart, each by a cause of its own:
// hidden letters dropped for a node that was out only because its box was
// deleted (21505, 43071), an undo that moved a deleted node and the nodes
// that hang from it (2430), the link of a deleted node dropped while another
// hung from it (4236), an undo that put a node back out of the order of the
// links (6936), nodes kept in place in the order of the stamps (23156), and
// a stale box after a move of this replica (25926).
const apart = [
  2430, 4236, 6936, 17715, 19166, 19730, 21505, 23156, 24336, 25926, 29316,
  30980, 43071,
];
test.each(apart)("seed %i ends with the same tree", (seed) => edits(seed));
