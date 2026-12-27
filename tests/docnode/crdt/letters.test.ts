import type { Doc, DocNode } from "@docukit/docnode";
import { describe, expect, test } from "vitest";
import {
  Box,
  Pair,
  Paragraph,
  first,
  exchange,
  exchangeRounds,
  orderedServer,
  oneEdits,
  paragraph,
  paragraphs,
  texts as textsOf,
} from "../text/utils.js";

// What `crdt()` does to letters that come back: in a node appended again, with
// an undo, and where a transaction throws. Both replicas end with the same.

/** The node at `index` of the root of `doc`, of the type of `definition`. */
function nodeAt<T extends typeof Paragraph | typeof Pair | typeof Box>(
  doc: Doc,
  index: number,
  definition: T,
) {
  let found: DocNode<T> | undefined;
  let at = 0;
  doc.root.children().forEach((node) => {
    if (at++ === index && node.is(definition)) found = node;
  });
  if (!found) throw new Error(`no ${definition.type} at ${index}`);
  return found;
}

describe("crdt(), a deleted node appended again", () => {
  test("comes back with its letters where they were", () => {
    const texts = oneEdits(
      (doc) => paragraph(doc, "bcdef"),
      (doc) => {
        const node = first(doc);
        // "z" and "f" hang from "e": "z" goes first.
        node.state.body.insert(4, "z");
        doc.forceCommit();
        node.delete();
        doc.root.append(node);
      },
      true,
    );
    expect(texts).toStrictEqual([["bcdezf"], ["bcdezf"]]);
  });

  test("comes back as it was with very many runs", () => {
    const many = "xzy".repeat(70);
    const texts = oneEdits(
      (doc) => paragraph(doc),
      (doc) => {
        const node = first(doc);
        // Each "z" goes between letters typed together: "y" hangs from "x".
        for (let i = 0; i < 70; i++) {
          node.state.body.insert(3 * i, "xy");
          node.state.body.insert(3 * i + 1, "z");
        }
        doc.forceCommit();
        node.delete();
        doc.root.append(node);
      },
      true,
    );
    expect(texts).toStrictEqual([[many], [many]]);
  });

  test("comes back with what the app wrote in it while it was out", () => {
    const texts = oneEdits(
      (doc) => paragraph(doc, "ab"),
      (doc) => {
        const node = first(doc);
        node.delete();
        node.state.body.insert(0, "w");
        doc.root.append(node);
      },
      true,
    );
    expect(texts).toStrictEqual([["wab"], ["wab"]]);
  });

  test("puts letters that an undo put back where others do", () => {
    const texts = oneEdits(
      (doc) => {
        paragraph(doc, "bcdef");
        paragraph(doc, "xy");
      },
      (doc) => {
        const [node, other] = paragraphs(doc);
        node!.state.body.delete(1, 1);
        doc.forceCommit();
        doc.undoManager.undo();
        node!.delete();
        doc.root.append(node!);
        doc.forceCommit();
        node!.state.body.moveTo(0, 5, other!.state.body, 1);
      },
      true,
    );
    expect(texts).toStrictEqual([
      ["xbcdefy", ""],
      ["xbcdefy", ""],
    ]);
  });

  // A appends the node it deleted with the letters it had. "a" stays where B
  // took it: no letter is twice.
  test("has its letters again, but the ones that others took", () => {
    let deleted: DocNode | undefined;
    const texts = exchangeRounds(
      (doc) => {
        paragraph(doc, "abc");
        paragraph(doc);
      },
      [
        (a) => {
          deleted = first(a);
          deleted.delete();
        },
        // B takes "a" to its paragraph, which it deletes and appends again.
        (b) => {
          const [from, to] = paragraphs(b);
          from!.state.body.moveTo(0, 1, to!.state.body, 0);
          to!.delete();
          b.root.append(to!);
        },
      ],
      [(a) => a.root.append(deleted!), () => undefined],
    );
    expect(texts).toStrictEqual(["a", "bc"]);
  });
});

describe("crdt(), a move into a node deleted at the same time", () => {
  test("takes the letters with it, also after something typed between their parts", () => {
    const texts = exchangeRounds(
      (doc) => {
        paragraph(doc, "abcdefg");
        paragraph(doc, "abcdefg");
        const pair = doc.createNode(Pair);
        pair.state.a.insert(0, "ef");
        doc.root.append(pair);
      },
      [
        (a) => nodeAt(a, 2, Pair).delete(),
        (b) => {
          const [from, other] = paragraphs(b);
          const to = nodeAt(b, 2, Pair).state.a;
          from!.state.body.moveTo(5, 2, to, 2);
          other!.state.body.insert(7, "z");
          // After "g", which is in the deleted node now.
          from!.state.body.moveTo(1, 4, to, 4);
        },
      ],
    );
    expect(texts).toStrictEqual(["a", "abcdefgz"]);
  });
});

describe("crdt(), a transaction that throws", () => {
  test("is undone: a delete after it is as one without it", () => {
    const texts = oneEdits(
      (doc) => paragraph(doc, "f"),
      (doc) => {
        const body = first(doc).state.body;
        expect(() =>
          doc.forceCommit(() => {
            body.delete(0, 1);
            throw new Error("rolled back");
          }, {}),
        ).toThrow("rolled back");
        body.delete(0, 1);
      },
      true,
    );
    expect(texts).toStrictEqual([[""], [""]]);
  });
});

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
