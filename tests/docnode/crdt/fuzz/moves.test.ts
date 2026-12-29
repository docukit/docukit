import type { Doc, DocNode, Operations } from "@docukit/docnode";
import { describe, expect, test } from "vitest";
import { randomBelow } from "../../../utils/random.js";
import { seedCount, seedTimeout } from "../../../utils/seeds.js";
import { reloaded } from "../../utils.js";
import {
  Paragraph,
  byText,
  enter,
  exchange,
  orderedServer,
  paragraph,
  paragraphs,
  texts,
} from "../../text/utils.js";

// Three people of `crdt()` move the same few nodes and letters at once, so many
// of their moves meet, also in circles. What one does is what its document shows:
// after each edit, the ids of its nodes and letters must be where a plain tree,
// which knows nothing of `crdt()`, puts them.

/** A node: its id, the ids of its letters, and what is in it. */
type Plain = { id: string; letters: string[]; nodes: Plain[] };
type Node = DocNode<typeof Paragraph>;
type Random = (n: number) => number;

const plainOf = (parent: DocNode) => {
  const plain: Plain[] = [];
  parent.children().forEach((node) => {
    if (!node.is(Paragraph)) return;
    const { body } = node.state;
    const letters = Array.from({ length: body.length }, (_, i) => body.idAt(i));
    plain.push({ id: node.id, letters, nodes: plainOf(node) });
  });
  return plain;
};

/** The list of `tree` that has the node `id`, and its place there. */
function placeOf(tree: Plain[], id: string): [Plain[], number] | undefined {
  const at = tree.findIndex((node) => node.id === id);
  if (at >= 0) return [tree, at];
  for (const { nodes } of tree) {
    const found = placeOf(nodes, id);
    if (found) return found;
  }
  return undefined;
}

const takeOut = (tree: Plain[], id: string) => {
  const [list, at] = placeOf(tree, id)!;
  return list.splice(at, 1)[0]!;
};

const lettersOf = (tree: Plain[], id: string) => {
  const [list, at] = placeOf(tree, id)!;
  return list[at]!.letters;
};

/** Moves a node in `doc` and in `tree`. */
function moveNode(tree: Plain[], node: Node, target: Node, random: Random) {
  if (target.ancestors({ includeSelf: true }).find((at) => at === node)) return;
  const position = (["append", "before", "after"] as const)[random(3)]!;
  node.move(target, position);
  const taken = takeOut(tree, node.id);
  const [list, at] = placeOf(tree, target.id)!;
  if (position === "append") list[at]!.nodes.push(taken);
  else list.splice(position === "before" ? at : at + 1, 0, taken);
}

/** Moves letters in `doc` and in `tree`. */
function moveLetters(tree: Plain[], node: Node, target: Node, random: Random) {
  const [from, to] = [node.state.body, target.state.body];
  if (from.length === 0) return;
  const start = random(from.length);
  const length = 1 + random(from.length - start);
  const index = random(to.length + 1 - (node === target ? length : 0));
  from.moveTo(start, length, to, index);
  const taken = lettersOf(tree, node.id).splice(start, length);
  lettersOf(tree, target.id).splice(index, 0, ...taken);
}

/** Inserts a node or letters: their ids are the ones that `doc` gives them. */
function insert(tree: Plain[], doc: Doc, node: Node, random: Random) {
  if (random(3) === 0) {
    const { body } = node.state;
    const index = random(body.length + 1);
    body.insert(index, "x");
    lettersOf(tree, node.id).splice(index, 0, body.idAt(index));
    return;
  }
  const added = doc.createNode(Paragraph);
  added.state.body.insert(0, "n");
  node.insertAfter(added);
  const [list, at] = placeOf(tree, node.id)!;
  const letters = [added.state.body.idAt(0)];
  list.splice(at + 1, 0, { id: added.id, letters, nodes: [] });
}

function moves(seed: number) {
  const random = randomBelow(seed);
  const { replica } = orderedServer((doc) => {
    for (const value of ["abc", "de", "fg", "h"]) paragraph(doc, value);
  });
  const docs = [replica(), replica(), replica()];
  const all: Operations[] = [];
  const pending: Operations[][] = docs.map(() => []);
  docs.forEach((doc, i) =>
    doc.onChange(({ operations }) => {
      if (operations[0] === "") return;
      all.push(operations);
      pending.forEach((list, j) => j !== i && list.push(operations));
    }),
  );
  for (let count = 5 + random(18); count > 0; count--) {
    const at = random(3);
    const doc = docs[at]!;
    const list = pending[at]!;
    for (let get = random(list.length + 1); get > 0; get--)
      exchange([doc, list.splice(random(list.length), 1)]);
    const nodes: Node[] = [];
    doc.root.descendants().forEach((node) => {
      if (node.is(Paragraph)) nodes.push(node);
    });
    const node = nodes[random(nodes.length)]!;
    const target = nodes[random(nodes.length)]!;
    const tree = plainOf(doc.root);
    const kind = random(9);
    if (kind < 5) moveNode(tree, node, target, random);
    else if (kind < 7) moveLetters(tree, node, target, random);
    else insert(tree, doc, node, random);
    doc.forceCommit();
    expect(plainOf(doc.root), `seed ${seed}`).toStrictEqual(tree);
    expect(reloaded(doc).toJSON(), `seed ${seed}`).toStrictEqual(doc.toJSON());
  }
  docs.forEach((doc, i) => exchange([doc, pending[i]!]));
  for (const batches of [all, [...all].reverse()]) {
    const late = replica();
    exchange([late, batches]);
    docs.push(late);
  }
  for (const doc of docs) {
    expect(doc.toJSON(), `seed ${seed}`).toStrictEqual(docs[0]!.toJSON());
    expect(plainOf(doc.root)).toStrictEqual(plainOf(docs[0]!.root));
  }
}

describe("moves of the same nodes and letters at once, in crdt()", () => {
  const starts = Array.from(
    { length: Math.ceil(seedCount(300) / 100) },
    (_, i) => i * 100,
  );
  test.each(starts)(
    "each one puts them where a plain tree does, 100 seeds from %i",
    { timeout: seedTimeout(6000) },
    (start) => {
      for (let seed = start; seed < start + 100; seed++) moves(seed);
    },
  );

  test("a letter moved after the last one of an older move goes before what is after that", () => {
    const { replica, edit } = orderedServer((doc) => {
      paragraph(doc, "abjk");
      paragraph(doc, "notes");
    });
    const [a, b] = [replica(), replica()];
    const byA = [
      edit(a, (doc) => byText(doc, "notes").state.body.insert(5, " of Ana")),
      edit(a, (doc) => enter(doc, byText(doc, "abjk"), 2)),
    ].flat();
    const byB = edit(b, (doc) => byText(doc, "abjk").state.body.insert(4, "D"));
    exchange([a, byB], [b, byA]);
    const move = edit(a, (doc) => {
      const [from, to] = paragraphs(doc);
      from!.state.body.moveTo(0, 1, to!.state.body, 2);
    });
    exchange([b, move]);
    expect(texts(a)).toStrictEqual(["b", "jkaD", "notes of Ana"]);
    expect(texts(b)).toStrictEqual(texts(a));
  });
});
