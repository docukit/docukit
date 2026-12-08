import { type Doc, type DocNode } from "@docukit/docnode";
import { describe, expect, test } from "vitest";
import { Box, Paragraph, textDoc } from "./text/utils.js";
import { checkUndoManager } from "./utils.js";

// The undo of a transaction deletes the nodes it inserted, so what changes in
// them needs no inverse of its own. Not if something that was in the document
// moves into them.

/** A paragraph with `letters`, not in the document yet. */
function paragraph(doc: Doc, letters: string) {
  const node = doc.createNode(Paragraph);
  node.state.body.insert(0, letters);
  return node;
}

/** A new box in `parent`. */
function newBox(parent: DocNode) {
  const box = parent.doc.createNode(Box);
  parent.append(box);
  return box;
}

/** The text of a paragraph. */
function bodyOf(node: DocNode | undefined) {
  if (!node?.is(Paragraph)) throw new Error("Not a paragraph");
  return node.state.body;
}

describe("the undo of a transaction that moves", () => {
  test.each<[string, (doc: Doc, a: DocNode, b: DocNode) => void]>([
    [
      "a node into a new one, and deletes it",
      (doc, a) => {
        a.move(newBox(doc.root), "append");
        a.delete();
      },
    ],
    [
      "a node into a new one, and deletes the new one",
      (doc, a) => {
        const box = newBox(doc.root);
        a.move(box, "append");
        box.delete();
      },
    ],
    [
      "a node into a new one of a new one, and deletes the inner one",
      (doc, a) => {
        const box = newBox(newBox(doc.root));
        a.move(box, "append");
        box.delete();
      },
    ],
    [
      "nodes into a new one, and inserts another between them",
      (doc, a, b) => {
        a.to(b).move(newBox(doc.root), "append");
        a.insertAfter(paragraph(doc, "new"));
      },
    ],
    [
      "letters into a new node of a new one, and deletes the inner one",
      (doc, a) => {
        const node = paragraph(doc, "");
        newBox(doc.root).append(node);
        bodyOf(a).moveTo(0, 2, node.state.body, 0);
        node.delete();
      },
    ],
    [
      "letters out of a new node of a new one, and deletes the inner one",
      (doc, a) => {
        const node = paragraph(doc, "new");
        newBox(doc.root).append(node);
        node.state.body.moveTo(0, 3, bodyOf(a), 1);
        node.delete();
      },
    ],
    [
      "a node to another place, and deletes it",
      (_, a, b) => {
        a.move(b, "append");
        a.delete();
      },
    ],
  ])("%s", (_, change) => {
    const doc = textDoc();
    checkUndoManager(2, doc, () => {
      const [a, b] = [paragraph(doc, "abc"), paragraph(doc, "def")];
      doc.root.append(a, b);
      doc.forceCommit();
      change(doc, a, b);
    });
  });

  // Not with `checkUndoManager`: the change event of a node that is deleted
  // and inserted again is not the same when its undo is redone.
  test("a node into a new one, by deleting it and inserting it again", () => {
    const doc = textDoc({
      undoManager: { maxUndoSteps: 10, mergeInterval: 0 },
    });
    const a = paragraph(doc, "abc");
    doc.root.append(a, paragraph(doc, "def"));
    doc.forceCommit();
    const before = doc.toJSON();
    const box = newBox(doc.root);
    a.delete();
    box.append(a);
    doc.forceCommit();
    const after = doc.toJSON();
    doc.undoManager.undo();
    expect(doc.toJSON()).toStrictEqual(before);
    doc.undoManager.redo();
    expect(doc.toJSON()).toStrictEqual(after);
  });
});
