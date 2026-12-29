import { type Doc } from "@docukit/docnode";
import { describe, expect, test } from "vitest";
import { first, paragraph, paragraphs, textDoc } from "../text/utils.js";
import { checkUndoManager } from "../utils.js";

describe("a node that comes back", () => {
  const undoManager = { maxUndoSteps: 20, mergeInterval: 0 };
  const newDoc = () => textDoc({ undoManager });
  const undo = (doc: Doc) => doc.undoManager.undo();

  test("has its id after an undo of its delete", () => {
    const doc = newDoc();
    let id = "";
    checkUndoManager(2, doc, () => {
      id = paragraph(doc, "a").id;
      doc.forceCommit();
      first(doc).delete();
    });
    undo(doc);
    expect(paragraphs(doc).map((node) => node.id)).toStrictEqual([id]);
    doc.undoManager.redo();
    undo(doc);
    expect(paragraphs(doc).map((node) => node.id)).toStrictEqual([id]);
  });

  test("has its id after an undo of its insert and a redo", () => {
    const doc = newDoc();
    doc.forceCommit();
    const { id } = paragraph(doc, "a");
    doc.forceCommit();
    undo(doc);
    expect(paragraphs(doc)).toStrictEqual([]);
    doc.undoManager.redo();
    expect(paragraphs(doc).map((node) => node.id)).toStrictEqual([id]);
    expect(first(doc).state.body.get()).toBe("a");
  });

  test("has its id when the app inserts it again, somewhere else", () => {
    const doc = newDoc();
    const [a, b] = [paragraph(doc, "a"), paragraph(doc, "b")];
    doc.forceCommit();
    const ids = [a.id, b.id];
    a.delete();
    doc.forceCommit();
    b.insertAfter(a);
    doc.forceCommit();
    const now = () => paragraphs(doc).map((node) => node.id);
    expect(now()).toStrictEqual([ids[1], ids[0]]);
    undo(doc);
    expect(now()).toStrictEqual([ids[1]]);
    undo(doc);
    expect(now()).toStrictEqual(ids);
  });
});
