import { Doc, type DocConfig, type DocNode, crdt } from "@docukit/docnode";
import { describe, expect, test } from "vitest";
import { seedCount, seedTimeout } from "../../utils/seeds.js";
import { Box, Pair, Paragraph, config, textDoc } from "./utils.js";

// A move writes an end of its letters as `0` (the edge) only if the edge
// gives exactly the letters it moves (see `moveLetters`). Here an author
// moves letters at random, and a replica that applies its batches must
// always end with the same document.

/** Random numbers below `n`, the same ones for a seed. */
function randomOf(seed: number) {
  let state = seed;
  return (n: number) => {
    state = (Math.imul(state, 1103515245) + 12345) >>> 0;
    return (state >>> 8) % n;
  };
}
type Random = ReturnType<typeof randomOf>;

/** A paragraph or a pair, with up to four letters in each of its texts. */
function textNode(doc: Doc, random: Random) {
  const letters = () => "abcd".slice(random(5));
  if (random(3) === 0) {
    const pair = doc.createNode(Pair);
    pair.state.a.insert(0, letters());
    pair.state.b.insert(0, letters());
    return pair;
  }
  const node = doc.createNode(Paragraph);
  node.state.body.insert(0, letters());
  return node;
}

/**
 * Three boxes of three nodes with texts, the second node of each with a
 * child, and between the boxes a node with texts next to them.
 */
function plant(doc: Doc, random: Random) {
  for (let i = 0; i < 3; i++) {
    const box = doc.createNode(Box);
    const nodes = [1, 2, 3].map(() => textNode(doc, random));
    nodes[1]!.append(textNode(doc, random));
    box.append(...nodes);
    doc.root.append(box, textNode(doc, random));
  }
}

/** Every node of `doc`, but the root. */
function nodesOf(doc: Doc) {
  const nodes: DocNode[] = [];
  doc.root.descendants().forEach((node) => nodes.push(node));
  return nodes;
}

/** Every text of `doc`. */
const textsOf = (doc: Doc) =>
  nodesOf(doc).flatMap((node) => {
    if (node.is(Paragraph)) return [node.state.body];
    return node.is(Pair) ? [node.state.a, node.state.b] : [];
  });

/** Moves letters at random: from anywhere in a text, from its start or to its end. */
function move(doc: Doc, random: Random) {
  const all = textsOf(doc);
  const full = all.filter((text) => text.length > 0);
  const source = full[random(full.length)]!;
  const target = all[random(all.length)]!;
  const start = random(2) ? 0 : random(source.length);
  const end = random(2)
    ? source.length
    : start + 1 + random(source.length - start);
  const length = end - start;
  const left = target === source ? source.length - length : target.length;
  source.moveTo(start, length, target, random(left + 1));
}

/** A change of another kind: new nodes, letters or a delete of letters. */
function change(doc: Doc, random: Random) {
  const nodes = nodesOf(doc);
  const texts = textsOf(doc);
  const text = texts[random(texts.length)]!;
  switch (random(3)) {
    case 0:
      nodes[random(nodes.length)]!.insertAfter(textNode(doc, random));
      break;
    case 1:
      text.insert(random(text.length + 1), "xy");
      break;
    default:
      if (text.length > 1) text.delete(random(text.length - 1), 1);
  }
}

/**
 * An author with undo, and a replica that applies each of its batches: in
 * `ordered()`, or in `crdt()` (`isCrdt`).
 */
function authorAndReplica(random: Random, isCrdt: boolean) {
  const start = textDoc({}, isCrdt);
  plant(start, random);
  start.forceCommit();
  const load = (options?: Partial<DocConfig>) => {
    const own = { ...config, ...options, id: start.root.id };
    const doc = Doc.fromJSON(
      isCrdt ? { ...own, mode: crdt() } : own,
      start.toJSON(),
    );
    doc.forceCommit();
    return doc;
  };
  const undoManager = { maxUndoSteps: 100, mergeInterval: 0 };
  const [author, replica] = [load({ undoManager }), load()];
  author.onChange(({ operations }) => {
    replica.applyOperations(operations);
    replica.forceCommit();
  });
  const expectEqual = () =>
    expect(replica.toJSON()).toStrictEqual(author.toJSON());
  return { author, expectEqual };
}

/**
 * Six steps of random moves and changes, then every undo gives the first
 * texts and every redo the last ones, with the replica equal all along.
 */
function undoAndRedo(seed: number, isCrdt: boolean, isExported = false) {
  const random = randomOf(seed);
  const { author, expectEqual } = authorAndReplica(random, isCrdt);
  const values = () => textsOf(author).map((text) => text.get());
  const states = [values()];
  for (let step = 0; step < 6; step++) {
    for (let i = random(3); i >= 0; i--)
      if (random(4) === 0) change(author, random);
      else move(author, random);
    author.forceCommit();
    states.push(values());
  }
  // The history keeps the steps as batches.
  if (isExported)
    author.undoManager.importHistory(author.undoManager.exportHistory());
  while (author.undoManager.canUndo()) {
    author.undoManager.undo();
    expectEqual();
  }
  expect(values()).toStrictEqual(states[0]);
  while (author.undoManager.canRedo()) {
    author.undoManager.redo();
    expectEqual();
  }
  expect(values()).toStrictEqual(states.at(-1));
}

/**
 * Each test runs 10 groups of seeds: 30 seeds from 0, 1000, … 9000 in CI.
 * `SEEDS=n` runs n seeds in all, n / 10 per group (see
 * `tests/utils/seeds.ts`).
 */
const PER_GROUP = Math.ceil(seedCount(300) / 10);
const SEEDS = Array.from(
  { length: 10 },
  (_, group) => group * Math.max(1000, PER_GROUP),
);

describe.each([
  ["in ordered()", false],
  ["in crdt()", true],
])(
  "random moves of letters, %s",
  { timeout: seedTimeout(2000) },
  (_, isCrdt) => {
    test.each(SEEDS)(
      "an author and a replica end equal, with undo and redo (from seed %i)",
      (from) => {
        for (let seed = from; seed < from + PER_GROUP; seed++) {
          const random = randomOf(seed);
          const { author, expectEqual } = authorAndReplica(random, isCrdt);
          for (let step = 0; step < 12; step++) {
            const kind = random(6);
            if (kind === 0) author.undoManager.undo();
            else if (kind === 1) author.undoManager.redo();
            else
              for (let i = random(3); i >= 0; i--)
                if (random(4) === 0) change(author, random);
                else move(author, random);
            author.forceCommit();
            expectEqual();
          }
        }
      },
    );

    test.each(SEEDS)(
      "an undo of them gives the first texts (from seed %i)",
      (from) => {
        for (let seed = from; seed < from + PER_GROUP; seed++)
          undoAndRedo(seed, isCrdt);
      },
    );

    // A redo moves letters into their node, which came back (its insert was
    // undone): they keep their place among the letters that came with it.
    test("a redo of a move into a node that came back (seed 16870)", () => {
      undoAndRedo(16870, isCrdt);
    });

    // A redo moves letters into a node that came back two redos before:
    // the move keeps its place among the letters typed with it, which come
    // back with their own ids.
    test("a redo of a move into a node back for longer (seed 2905)", () => {
      undoAndRedo(2905, isCrdt);
    });

    // Its undo has a move whose letters all moved again since: only what
    // `keepMove` keeps is left of it.
    test("an undo of a move with nothing left to move (seed 20970)", () => {
      undoAndRedo(20970, isCrdt);
      undoAndRedo(20970, isCrdt, true);
    });
  },
);
