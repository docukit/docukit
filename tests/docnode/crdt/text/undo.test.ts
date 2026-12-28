import { describe, expect, test } from "vitest";
import { nodeAt } from "./utils.js";
import {
  Box,
  exchange,
  exchangeRounds,
  first,
  oneEdits,
  orderedServer,
  Pair,
  paragraph,
  Paragraph,
  paragraphs,
  texts as textsOf,
} from "../../text/utils.js";

// What `crdt()` does to letters that come back: in a node appended again, with
// an undo, and where a transaction throws. Both replicas end with the same.

describe("crdt(), an undo puts letters back as they were", () => {
  test("letters typed before others, and some deleted", () => {
    const texts = oneEdits(
      (doc) => paragraph(doc, "c"),
      (doc) => {
        const body = first(doc).state.body;
        body.insert(0, "xyz");
        body.delete(2, 1);
        doc.forceCommit();
        doc.undoManager.undo();
      },
      true,
    );
    expect(texts).toStrictEqual([["c"], ["c"]]);
  });

  test("letters moved after others typed there", () => {
    const texts = oneEdits(
      (doc) => {
        paragraph(doc, "bcde");
        paragraph(doc, "efg");
      },
      (doc) => {
        const [from, to] = paragraphs(doc);
        to!.state.body.insert(2, "z");
        from!.state.body.moveTo(1, 3, to!.state.body, 1);
        to!.state.body.insert(5, "z");
        to!.state.body.insert(7, "xyz");
        to!.state.body.insert(9, "z");
        doc.forceCommit();
        doc.undoManager.undo();
      },
      true,
    );
    expect(texts).toStrictEqual([
      ["bcde", "efg"],
      ["bcde", "efg"],
    ]);
  });

  test("letters moved twice, and one deleted", () => {
    const texts = oneEdits(
      (doc) => {
        paragraph(doc, "e");
        paragraph(doc, "bcdefg");
      },
      (doc) => {
        const [to, from] = paragraphs(doc);
        const [a, b] = [to!.state.body, from!.state.body];
        b.moveTo(4, 1, a, 1);
        a.insert(0, "z");
        b.moveTo(3, 2, a, 1);
        a.delete(2, 1);
        doc.forceCommit();
        doc.undoManager.undo();
      },
      true,
    );
    expect(texts).toStrictEqual([
      ["e", "bcdefg"],
      ["e", "bcdefg"],
    ]);
  });

  test("a letter whose letter before it was deleted", () => {
    const texts = oneEdits(
      (doc) => {
        paragraph(doc);
        paragraph(doc, "fg");
      },
      (doc) => {
        const [from, to] = paragraphs(doc);
        const body = from!.state.body;
        body.insert(0, "z");
        body.insert(1, "fg");
        body.insert(2, "yz");
        body.delete(1, 3);
        body.moveTo(1, 1, to!.state.body, 2);
      },
      true,
    );
    expect(texts).toStrictEqual([
      ["z", "fgg"],
      ["z", "fgg"],
    ]);
  });

  test("letters typed together, split by another, and deleted", () => {
    const texts = oneEdits(
      (doc) => paragraph(doc, "c"),
      (doc) => {
        const body = first(doc).state.body;
        body.insert(0, "xy");
        doc.forceCommit();
        body.insert(1, "q");
        doc.forceCommit();
        body.delete(0, 3);
        doc.forceCommit();
        doc.undoManager.undo();
      },
      true,
    );
    expect(texts).toStrictEqual([["xqyc"], ["xqyc"]]);
  });

  test("a redo of letters moved out of a new node", () => {
    const texts = oneEdits(
      (doc) => paragraph(doc, "bcdef"),
      (doc) => {
        const body = first(doc).state.body;
        body.insert(4, "yz");
        doc.forceCommit();
        const pair = doc.createNode(Pair);
        pair.state.a.insert(0, "bcdefg");
        doc.root.append(pair);
        pair.state.a.moveTo(3, 3, body, 6);
        doc.forceCommit();
        doc.undoManager.undo();
        doc.undoManager.redo();
      },
      true,
    );
    expect(texts).toStrictEqual([
      ["bcdeyzefgf", "bcd", ""],
      ["bcdeyzefgf", "bcd", ""],
    ]);
  });

  test("a move back before a letter that another deleted", () => {
    const texts = exchangeRounds(
      (doc) => {
        const body = paragraph(doc, "a").state.body;
        paragraph(doc, "z");
        body.insert(1, "c");
        body.insert(1, "b");
      },
      [
        (a) => {
          const [from, to] = paragraphs(a);
          from!.state.body.moveTo(1, 1, to!.state.body, 1);
        },
        (b) => first(b).state.body.delete(2, 1),
      ],
      [(a) => a.undoManager.undo(), () => undefined],
    );
    expect(texts).toStrictEqual(["ab", "z"]);
  });

  test("letters moved to a node that another deleted, and back", () => {
    const texts = exchangeRounds(
      (doc) => {
        const pair = doc.createNode(Pair);
        pair.state.b.insert(0, "e");
        doc.root.append(pair);
        paragraph(doc, "g");
      },
      [
        (a) => nodeAt(a, 1, Paragraph).delete(),
        (b) => {
          const [from, to] = [nodeAt(b, 0, Pair), nodeAt(b, 1, Paragraph)];
          from.state.b.insert(0, "xyz");
          from.state.b.moveTo(1, 2, to.state.body, 0);
          to.delete();
          b.forceCommit();
          b.undoManager.undo();
        },
      ],
    );
    // B's undo brings back the paragraph that both deleted.
    expect(texts).toStrictEqual(["", "e", "g"]);
  });

  test("with nodes deleted and appended again by two people", () => {
    const { replica, edit } = orderedServer((doc) => {
      const box = doc.createNode(Box);
      box.append(doc.createNode(Pair));
      const other = doc.createNode(Box);
      other.append(doc.createNode(Paragraph));
      doc.root.append(box, doc.createNode(Pair), other);
      paragraph(doc, "cdef");
    }, true);
    const undoManager = { maxUndoSteps: 20, mergeInterval: 0 };
    const [a, b] = [replica({ undoManager }), replica({ undoManager })];
    // A gets B's changes as its own: its undo takes back B's last ones.
    const round = (byA: () => void, byB: () => void) => {
      const [fromA, fromB] = [edit(a, byA), edit(b, byB)];
      exchange([a, fromB], [b, fromA]);
    };
    round(
      () => {
        nodeAt(a, 2, Box).delete();
        const to = nodeAt(a, 1, Pair).state.b;
        nodeAt(a, 2, Paragraph).state.body.moveTo(1, 2, to, 0);
      },
      () => {
        nodeAt(b, 3, Paragraph).state.body.insert(3, "z");
        const added = b.createNode(Paragraph);
        added.state.body.insert(0, "cdefg");
        nodeAt(b, 2, Box).first!.insertAfter(added);
      },
    );
    // A deleted the box with the paragraph that B made in it.
    const [pair, node] = [nodeAt(b, 1, Pair), nodeAt(b, 2, Paragraph)];
    round(
      () => undefined,
      () => {
        node.state.body.insert(2, "xyz");
        b.undoManager.undo();
        node.state.body.delete(1, 1);
        pair.delete();
      },
    );
    round(
      () => a.undoManager.undo(),
      () => {
        b.root.append(pair);
        node.delete();
        b.root.append(node);
      },
    );
    expect(textsOf(a)).toStrictEqual(textsOf(b));
    // The box of A comes back with what B made in it, and "de" to its
    // paragraph, which B deleted and appended again.
    expect(textsOf(a)).toStrictEqual(["", "", "", "cdefg", "", "", "cdez"]);
  });
});
