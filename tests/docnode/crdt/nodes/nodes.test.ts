import { type Doc } from "@docukit/docnode";
import { describe, expect, test } from "vitest";
import { detached } from "./utils.js";
import { crdtDoc } from "../utils.js";
import {
  batchOf,
  Box,
  byText,
  exchange,
  orderedServer,
  paragraph,
  Paragraph,
  texts,
  treeOf,
} from "../../text/utils.js";
import { checkUndoManager } from "../../utils.js";

describe("crdt(), nodes", () => {
  test("a deleted box goes back with the box that it was in now in it", () => {
    const { replica } = orderedServer((doc) => {
      const outer = doc.createNode(Box);
      outer.append(doc.createNode(Box), doc.createNode(Box));
      doc.root.append(outer);
      paragraph(doc, "a");
    }, true);
    const [author, other] = [replica(), replica()];
    const inner = author.root.first!.first!;
    const mine = batchOf(author, () => inner.delete());
    // At the same time, another one turns them inside out.
    const theirs = batchOf(other, () => {
      const outer = other.root.first!;
      const box = outer.first!;
      box.move(other.root, "append");
      outer.move(box, "append");
    });
    exchange([author, [theirs]], [other, [mine]]);
    expect(treeOf(author)).toStrictEqual(["a"]);
    const back = batchOf(author, () => author.root.append(inner));
    exchange([other, [back]]);
    // With the other box that was in the outer one.
    expect(treeOf(author)).toStrictEqual(["a", [[[]]]]);
    expect(other.toJSON()).toStrictEqual(author.toJSON());
  });

  test("a box filled before its insert goes where it says", () => {
    const doc = crdtDoc();
    checkUndoManager(1, doc, () => {
      const box = doc.createNode(Box);
      const inside = doc.createNode(Paragraph);
      box.prepend(inside);
      inside.insertAfter(doc.createNode(Paragraph));
      const node = paragraph(doc, "a");
      doc.root.append(box);
      expect(doc.root.last).toBe(box);
      expect(node.next).toBe(box);
      expect(box.last!.prev).toBe(inside);
    });
  });

  test("a node added at the start goes before what was there", () => {
    const doc = crdtDoc();
    checkUndoManager(3, doc, () => {
      const [b, c] = [doc.createNode(Paragraph), doc.createNode(Paragraph)];
      paragraph(doc, "a");
      doc.forceCommit();
      doc.root.prepend(b);
      doc.forceCommit();
      doc.root.prepend(c);
      expect(doc.root.first).toBe(c);
      expect(c.next).toBe(b);
    });
  });

  test("two nodes inserted at once are undone as one range", () => {
    const doc = crdtDoc();
    checkUndoManager(1, doc, () => {
      doc.root.append(doc.createNode(Paragraph), doc.createNode(Paragraph));
    });
  });

  test("a node deleted and inserted again in one transaction", () => {
    const doc = crdtDoc();
    checkUndoManager(2, doc, () => {
      const [a, b] = [paragraph(doc, "a"), paragraph(doc, "b")];
      doc.forceCommit();
      a.delete();
      b.append(a);
    });
  });

  test("a node deleted, inserted again and deleted again in one transaction", () => {
    const doc = crdtDoc();
    checkUndoManager(2, doc, () => {
      const [a, b] = [paragraph(doc, "a"), paragraph(doc, "b")];
      doc.forceCommit();
      a.delete();
      b.append(a);
      b.delete();
    });
  });

  test("a new box with a node in it, deleted in the same transaction", () => {
    const doc = crdtDoc();
    checkUndoManager(1, doc, () => {
      paragraph(doc, "a");
      const box = doc.createNode(Box);
      box.append(doc.createNode(Paragraph));
      doc.root.append(box);
      box.delete();
    });
  });

  test("nodes put into a node that is not in the document yet", () => {
    const doc = crdtDoc();
    checkUndoManager(1, doc, () => {
      const box = doc.createNode(Box);
      const [a, b] = [doc.createNode(Paragraph), doc.createNode(Paragraph)];
      box.prepend(a);
      a.insertAfter(b);
      box.prepend(doc.createNode(Paragraph));
      doc.root.append(box);
    });
  });
});

describe("crdt(), places in one transaction", () => {
  test("a node inserted right before one where the transaction moved another", () => {
    const doc = crdtDoc();
    checkUndoManager(2, doc, () => {
      const [p, q] = [paragraph(doc, "p"), paragraph(doc, "q")];
      const r = paragraph(doc, "r");
      // "x" hangs right before "q".
      q.insertBefore(detached(doc, "x"));
      doc.forceCommit();
      r.move(byText(doc, "x"), "before");
      byText(doc, "x").insertBefore(detached(doc, "n"));
      expect(texts(doc)).toStrictEqual(["p", "r", "n", "x", "q"]);
      expect(p.parent).toBe(doc.root);
    });
  });
  test("a node inserted before one that another put a node before, at once", () => {
    const setup = (doc: Doc) => {
      for (const text of ["l", "p", "x"]) paragraph(doc, text);
    };
    const { replica, edit } = orderedServer(setup, true);
    const [a, b] = [replica(), replica()];
    // Each moves "x" after "l", and then puts a node right before it.
    const byA = edit(a, (doc) => {
      byText(doc, "l").insertAfter(detached(doc, "j"));
      byText(doc, "x").move(byText(doc, "l"), "after");
      byText(doc, "l").insertAfter(detached(doc, "n"));
    });
    const byB = edit(b, (doc) => {
      byText(doc, "x").move(byText(doc, "l"), "after");
      byText(doc, "p").move(byText(doc, "l"), "after");
      byText(doc, "p").insertBefore(detached(doc, "q"));
    });
    exchange([a, byB], [b, byA]);
    expect(texts(b)).toStrictEqual(["l", "n", "j", "q", "p", "x"]);
    expect(a.toJSON()).toStrictEqual(b.toJSON());
  });
});
