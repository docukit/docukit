import { Doc, type DocNode } from "@docukit/docnode";
import { expect, test } from "vitest";
import { Box, Paragraph, config, textDoc } from "./text/utils.js";

// Transactions of all kinds of changes, at random. Their undo must give the
// document that was before them, and their redo, the one after them.

/** Random numbers below `n`, the same ones for a seed (mulberry32). */
function randomOf(seed: number) {
  let state = seed * 7919;
  return (n: number) => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), state | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) % n;
  };
}
type Random = ReturnType<typeof randomOf>;

/** Two boxes with three paragraphs each. */
function plant(doc: Doc) {
  for (let i = 0; i < 2; i++) {
    const box = doc.createNode(Box);
    doc.root.append(box);
    for (let j = 0; j < 3; j++) {
      const node = doc.createNode(Paragraph);
      node.state.body.insert(0, "abcd");
      box.append(node);
    }
  }
  doc.forceCommit();
}

/** A random node of `doc`, but not the root. */
function pick(doc: Doc, random: Random) {
  const nodes: DocNode[] = [];
  doc.root.descendants().forEach((node) => nodes.push(node));
  return nodes[random(nodes.length || 1)];
}

/** Whether `node` is one of the nodes from `start` to `end`, or is in one. */
function isIn(node: DocNode, start: DocNode, end: DocNode) {
  const isInside = (one: DocNode) =>
    one === node || !!node.ancestors().find((ancestor) => ancestor === one);
  return !!start.to(end).find(isInside);
}

/** Makes a random change of a paragraph. */
function editParagraph(node: DocNode<typeof Paragraph>, random: Random) {
  const { body, title } = node.state;
  const index = random(body.length + 1);
  const length = random(body.length - index + 1);
  switch (random(4)) {
    case 0:
      return title.set(`title ${random(3)}`);
    case 1:
      return body.insert(index, "xy");
    case 2:
      return body.delete(index, length);
    default: {
      const target = pick(node.doc, random);
      if (!target?.is(Paragraph) || target === node) return;
      const to = target.state.body;
      body.moveTo(index, length, to, random(to.length + 1));
    }
  }
}

/** Makes a random change of `doc`. */
function change(doc: Doc, random: Random) {
  const start = pick(doc, random);
  const other = pick(doc, random);
  const kind = start && other ? random(5) : 0;
  if (kind === 0 || !start || !other) {
    const node = doc.createNode(random(2) ? Box : Paragraph);
    if (node.is(Paragraph)) node.state.body.insert(0, "new");
    if (start && random(2)) start.insertAfter(node);
    else (start ?? doc.root).append(node);
    return;
  }
  const end = random(2) ? (start.next ?? start) : start;
  if (kind === 1) start.to(end).delete();
  else if (kind === 2 && !isIn(other, start, end))
    start.to(end).move(other, random(3) ? "append" : "before");
  else if (start.is(Paragraph)) editParagraph(start, random);
}

const base = textDoc();
plant(base);

/** The document as `plant` made it, which undoes all its steps as one. */
function load() {
  const undoManager = { maxUndoSteps: 1, mergeInterval: Infinity };
  const doc = Doc.fromJSON(
    { ...config, undoManager, id: base.root.id },
    base.toJSON(),
  );
  doc.forceCommit();
  return doc;
}

const SEEDS = Array.from({ length: 10 }, (_, i) => i * 100);

test.each(SEEDS)(
  "undo, redo and abort random changes (from seed %i)",
  (from) => {
    const before = base.toJSON();
    for (let seed = from; seed < from + 100; seed++) {
      const random = randomOf(seed);
      const doc = load();
      for (let step = 0; step < 4; step++) {
        for (let i = random(3); i >= 0; i--) change(doc, random);
        doc.forceCommit();
      }
      const after = doc.toJSON();
      doc.undoManager.undo();
      expect(doc.toJSON(), `undo of seed ${seed}`).toStrictEqual(before);
      doc.undoManager.redo();
      expect(doc.toJSON(), `redo of seed ${seed}`).toStrictEqual(after);

      const aborted = load();
      for (let i = 0; i < 6; i++) change(aborted, random);
      aborted.abort();
      expect(aborted.toJSON(), `abort of seed ${seed}`).toStrictEqual(before);
    }
  },
);
