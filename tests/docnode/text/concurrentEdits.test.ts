import type { Doc, DocNode, Operations } from "@docukit/docnode";
import { describe, expect, test } from "vitest";
import { seedCount, seedTimeout } from "../../utils/seeds.js";
import { Box, Pair, Paragraph, orderedServer, texts } from "./utils.js";

// Two people edit the same document at once, at random, for some rounds:
// they move, type and delete letters, undo and redo, and with a server also
// insert and delete nodes. After each round they get each other's changes,
// and must end with the same document (one seed is one document).

/** Random numbers below `n`, the same ones for a seed. */
function randomOf(seed: number) {
  let state = seed;
  return (n: number) => {
    state = (Math.imul(state, 1103515245) + 12345) >>> 0;
    return (state >>> 8) % n;
  };
}
type Random = ReturnType<typeof randomOf>;

/** A paragraph or a pair, with up to seven letters in each of its texts. */
function textNode(doc: Doc, random: Random) {
  const letters = () => "abcdefg".slice(random(7));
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

/** Three boxes of two nodes with texts, each with a node after it. */
function plant(doc: Doc, random: Random) {
  for (let i = 0; i < 3; i++) {
    const box = doc.createNode(Box);
    box.append(textNode(doc, random), textNode(doc, random));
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

/** A random edit: of letters, or of nodes if `withNodes`. */
function edit(doc: Doc, random: Random, withNodes: boolean) {
  const all = textsOf(doc);
  const full = all.filter((text) => text.length > 0);
  const nodes = nodesOf(doc);
  const kind = random(12);
  if (kind < 3 && full.length > 0) {
    const source = full[random(full.length)]!;
    const target = all[random(all.length)]!;
    const start = random(source.length);
    const length = 1 + random(source.length - start);
    const left = target === source ? source.length - length : target.length;
    source.moveTo(start, length, target, random(left + 1));
  } else if (kind < 6 && all.length > 0) {
    const text = all[random(all.length)]!;
    text.insert(random(text.length + 1), "xyz".slice(random(3)) || "q");
  } else if (kind < 8 && full.length > 0) {
    const text = full[random(full.length)]!;
    const start = random(text.length);
    text.delete(start, 1 + random(Math.min(3, text.length - start)));
  } else if (kind === 8 && withNodes && nodes.length > 3)
    nodes[random(nodes.length)]!.delete();
  else if (kind === 9 && withNodes && nodes.length > 0)
    nodes[random(nodes.length)]!.insertAfter(textNode(doc, random));
  else if (kind === 10 && doc.undoManager.canUndo()) doc.undoManager.undo();
  else if (kind === 11 && doc.undoManager.canRedo()) doc.undoManager.redo();
}

/** The JSON that `doc` saves. */
const saved = (doc: Doc) => JSON.stringify(doc.toJSON());

/**
 * Two people, A and B, edit at once from a document planted with `seed`,
 * for four rounds. The server gets A's changes first, then B's. A gets B's;
 * without a server, B gets A's too. Throws unless all end with the same
 * texts, and without a server, save the same document.
 */
function edits(seed: number, isCrdt: boolean, withNodes: boolean) {
  const random = randomOf(seed);
  const { server, replica, send } = orderedServer(
    (doc) => plant(doc, random),
    isCrdt,
  );
  const undoManager = { maxUndoSteps: 50, mergeInterval: 0 };
  const [a, b] = [replica({ undoManager }), replica({ undoManager })];
  for (let round = 0; round < 4; round++) {
    const [byA, byB] = [a, b].map((doc) => {
      const batches: Operations[] = [];
      const stop = doc.onChange(({ operations }) => batches.push(operations));
      for (let count = 1 + random(5); count > 0; count--) {
        edit(doc, random, withNodes);
        if (random(2)) doc.forceCommit();
      }
      doc.forceCommit();
      stop();
      return batches;
    });
    send([...byA!, ...byB!]);
    for (const batch of byB!) a.applyOperations(batch);
    a.forceCommit();
    expect(texts(a), `seed ${seed}`).toStrictEqual(texts(server));
    if (!isCrdt) continue;
    for (const batch of byA!) b.applyOperations(batch);
    b.forceCommit();
    expect(texts(b), `seed ${seed}`).toStrictEqual(texts(server));
  }
  // Without a server, all save the same: also the hidden letters.
  if (!isCrdt) return;
  expect(saved(a), `seed ${seed}`).toBe(saved(server));
  expect(saved(b), `seed ${seed}`).toBe(saved(server));
}

// CI runs a few hundred seeds per mode, and named seeds: ones that once
// failed, and ones that reach rare paths of undo. A big run is
// `SEEDS=50000` (see `seedCount`).
describe.each([
  // Seeds 716 and 1094: a redo restores letters whose next letter is gone,
  // from the start of the text or after a letter. Seed 460: a move of
  // letters whose text is gone.
  ["with a server", false, true, seedCount(400), [716, 1094, 460]],
  // Seed 2543: a piece of a move that goes on as typed keeps no link.
  ["without a server", true, false, seedCount(500), [2543]],
  // Seed 2690: a node made and deleted in one edit, in a box deleted at the
  // same time, leaves its letters hidden where the box is deleted first.
  // Seeds 598 and 1667: an undo puts back letters of no node, and nodes in a
  // box that is gone. Seed 11451: a Backspace of the last of the letters
  // that an undo copied leaves a mark that copies it. Seed 13561: two copies
  // of the same letter, which rank as it, hang from the same one (see
  // `goesFirst`).
  [
    "without a server, with nodes",
    true,
    true,
    seedCount(500),
    [2690, 598, 1667, 11451, 13561],
  ],
])("%s", (name, isCrdt, withNodes, seeds, named) => {
  // In parts of 500 seeds, so that each test stays short.
  const starts = Array.from(
    { length: Math.ceil(seeds / 500) },
    (_, i) => i * 500,
  );
  test.each(starts)(
    `two people end with the same texts, ${name}, seeds from %i`,
    { timeout: seedTimeout(6000) },
    (from) => {
      const to = Math.min(from + 500, seeds);
      for (let seed = from; seed < to; seed++) edits(seed, isCrdt, withNodes);
    },
  );
  test(`two people end with the same texts, ${name}, named seeds`, () => {
    for (const seed of named) edits(seed, isCrdt, withNodes);
  });
});
