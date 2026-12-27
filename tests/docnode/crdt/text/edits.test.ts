import { type Doc } from "@docukit/docnode";
import { describe, expect, test } from "vitest";
import { paragraphsOf } from "../utils.js";
import {
  Box,
  exchangeRounds,
  first,
  oneEdits,
  orderedServer,
  Pair,
  paragraph,
  Paragraph,
  paragraphs,
  textDoc,
  texts,
  undoneAndRedone,
} from "../../text/utils.js";
import { checkUndoManager, loadAndSave } from "../../utils.js";

/**
 * Two people edit at once from what `setup` made, and then get each other's
 * changes: returns the texts of both.
 */
function bothEdit(
  setup: (doc: Doc) => void,
  a: (doc: Doc) => void,
  b: (doc: Doc) => void,
) {
  const { replica, edit } = orderedServer(setup, true);
  const [docA, docB] = [replica(), replica()];
  const [byA, byB] = [edit(docA, a), edit(docB, b)];
  for (const batch of byB) docA.applyOperations(batch);
  for (const batch of byA) docB.applyOperations(batch);
  docA.forceCommit();
  docB.forceCommit();
  return [texts(docA), texts(docB)];
}

describe("crdt()", () => {
  test("Backspace after typing", () => {
    const doc = textDoc({ undoManager: { maxUndoSteps: 100 } }, true);
    checkUndoManager(4, doc, () => {
      const body = paragraph(doc, "abc").state.body;
      doc.forceCommit();
      body.delete(2, 1);
      doc.forceCommit();
      body.delete(1, 1);
      doc.forceCommit();
      body.delete(0, 1);
      doc.forceCommit();
      expect(body.get()).toBe("");
    });
  });

  test("undo and redo of every kind of edit", () => {
    const doc = textDoc(
      { undoManager: { maxUndoSteps: 100, mergeInterval: 0 } },
      true,
    );
    const commit = (edit: () => void) => {
      edit();
      doc.forceCommit();
    };
    const p = paragraph(doc, "abc");
    const q = paragraph(doc, "de");
    doc.forceCommit();
    checkUndoManager(9, doc, () => {
      commit(() => p.state.bold.set(true));
      commit(() => p.state.title.set("t"));
      commit(() => q.state.body.insert(1, "zz"));
      commit(() => p.state.body.moveTo(0, 2, q.state.body, 1));
      commit(() => q.move(doc.root, "prepend"));
      commit(() => {
        const box = doc.createNode(Box);
        doc.root.append(box);
        p.move(box, "append");
      });
      commit(() => doc.root.last!.delete());
      commit(() => q.state.body.delete(0, 2));
      commit(() => {
        const made = paragraph(doc, "new");
        q.state.body.moveTo(0, 1, made.state.body, 0);
      });
      expect(texts(doc)).toStrictEqual(["zze", "bnew"]);
    });
  });

  test("letters typed in a new text and moved to its start, in one edit", () => {
    const [a, b] = oneEdits(
      (doc) => paragraph(doc, "be"),
      (doc) => {
        const made = paragraph(doc, "new");
        first(doc).state.body.moveTo(0, 1, made.state.body, 0);
      },
      true,
    );
    // The move comes after the letters, so it goes before them.
    expect(a).toStrictEqual(["e", "bnew"]);
    expect(b).toStrictEqual(a);
  });

  // An undo of a delete puts back the nodes where they were; later undos and
  // redos move them, and what hangs from them.
  test.each<[string, ((doc: Doc) => void)[]]>([
    [
      "a range deleted, then a node moved",
      [
        (doc) => {
          const [, b, c] = paragraphs(doc);
          b!.to(c!).delete();
        },
        (doc) => {
          const [a, d] = paragraphs(doc);
          a!.move(d!, "after");
        },
      ],
    ],
    [
      "a node moved, then a range with it deleted",
      [
        (doc) => {
          const [a, , , d] = paragraphs(doc);
          d!.move(a!, "after");
        },
        (doc) => {
          const [, d, , c] = paragraphs(doc);
          d!.to(c!).delete();
        },
      ],
    ],
    [
      "a node inserted, then a range before it deleted",
      [
        (doc) => paragraph(doc, "e").move(paragraphs(doc)[2]!, "after"),
        (doc) => {
          const [, b, c] = paragraphs(doc);
          b!.to(c!).delete();
        },
      ],
    ],
    [
      "a node moved, then the one that was after it deleted",
      [
        (doc) => {
          const [a, , c] = paragraphs(doc);
          a!.move(c!, "after");
        },
        (doc) => paragraphs(doc)[0]!.delete(),
      ],
    ],
    [
      "two nodes moved around a third, then the two after it deleted",
      [
        (doc) => {
          const [a, , c] = paragraphs(doc);
          a!.move(c!, "after");
        },
        (doc) => {
          const [, c, , d] = paragraphs(doc);
          d!.move(c!, "before");
        },
        (doc) => {
          const [, , c, a] = paragraphs(doc);
          c!.to(a!).delete();
        },
      ],
    ],
    [
      "a node inserted, then the one before it moved",
      [
        (doc) => paragraph(doc, "e"),
        (doc) => {
          const [, , c, d] = paragraphs(doc);
          d!.move(c!, "before");
        },
      ],
    ],
    [
      "nodes moved, then deleted one by one",
      [
        (doc) => {
          const [a, , c] = paragraphs(doc);
          c!.move(a!, "after");
        },
        (doc) => {
          const [a, , b] = paragraphs(doc);
          a!.move(b!, "after");
        },
        (doc) => paragraphs(doc)[1]!.delete(),
        (doc) => {
          const [c, , d] = paragraphs(doc);
          c!.to(d!).delete();
        },
      ],
    ],
    [
      "nodes inserted after a deleted one, then the last with the next deleted",
      [
        (doc) => paragraphs(doc)[2]!.delete(),
        (doc) => paragraph(doc, "e").move(paragraphs(doc)[1]!, "after"),
        (doc) => paragraph(doc, "f").move(paragraphs(doc)[2]!, "after"),
        (doc) => {
          const [, , , f, d] = paragraphs(doc);
          f!.to(d!).delete();
        },
      ],
    ],
    [
      "a node moved and deleted, then another moved after the last",
      [
        (doc) => paragraph(doc, "e").move(paragraphs(doc)[3]!, "before"),
        (doc) => {
          const [a, , , e] = paragraphs(doc);
          a!.move(e!, "after");
        },
        (doc) => paragraphs(doc)[3]!.delete(),
        (doc) => {
          const [, c, , d] = paragraphs(doc);
          c!.move(d!, "after");
        },
      ],
    ],
    [
      "a node inserted in another, which it replaces then",
      [
        (doc) => {
          const [a, b] = paragraphs(doc);
          const made = doc.createNode(Paragraph);
          made.state.body.insert(0, "e");
          b!.move(a!, "append");
          b!.insertBefore(made);
          a!.replace(made);
        },
      ],
    ],
  ])("undo and redo of nodes that come back: %s", (_, edits) => {
    const { seen, expected } = undoneAndRedone(edits);
    expect(seen).toStrictEqual(expected);
  });

  test("nodes inserted and moved before another", () => {
    const { replica, edit } = orderedServer((doc) => {
      paragraph(doc, "a");
      paragraph(doc, "b");
    }, true);
    const [author, other] = [replica(), replica()];
    const batches = edit(author, (doc) => {
      const [a, b] = paragraphs(doc);
      const made = doc.createNode(Paragraph);
      made.state.body.insert(0, "c");
      b!.insertBefore(made);
      b!.move(a!, "before");
    });
    for (const batch of batches) other.applyOperations(batch);
    expect(texts(author)).toStrictEqual(["b", "a", "c"]);
    expect(other.toJSON()).toStrictEqual(author.toJSON());
  });

  test("letters typed in a node that another deletes stay hidden in it", () => {
    const { replica, edit } = orderedServer((doc) => paragraph(doc), true);
    const [a, b] = [replica(), replica()];
    const deletes = edit(a, (doc) => first(doc).delete());
    const types = edit(b, (doc) => {
      const body = first(doc).state.body;
      body.insert(0, "x");
      doc.forceCommit();
      body.delete(0, 1);
      doc.forceCommit();
      body.insert(0, "y");
    });
    for (const batch of types) a.applyOperations(batch);
    a.forceCommit();
    expect(texts(a)).toStrictEqual([]);
    expect(a.getLetterById(first(b).state.body.idAt(0))).toBeUndefined();
    // Saved with the document.
    expect(loadAndSave(a)).toStrictEqual(a.toJSON());
    for (const batch of deletes) b.applyOperations(batch);
    b.forceCommit();
    expect(b.toJSON()).toStrictEqual(a.toJSON());
  });

  test("letters moved out of a hidden text leave nothing hidden", () => {
    const { replica, edit } = orderedServer((doc) => {
      paragraph(doc);
      paragraph(doc);
    }, true);
    const [a, b] = [replica(), replica()];
    edit(a, (doc) => first(doc).delete());
    const batches = edit(b, (doc) => {
      const body = first(doc).state.body;
      body.insert(0, "x");
      doc.forceCommit();
      body.moveTo(0, 1, paragraphs(doc)[1]!.state.body, 0);
    });
    for (const batch of batches) a.applyOperations(batch);
    a.forceCommit();
    expect(texts(a)).toStrictEqual(["x"]);
    expect(loadAndSave(a)).toStrictEqual(a.toJSON());
  });

  test("a node made and deleted in one edit leaves nothing", () => {
    const { replica, edit } = orderedServer(
      (doc) => paragraph(doc, "ab"),
      true,
    );
    const [a, b] = [replica({ undoManager: { maxUndoSteps: 10 } }), replica()];
    const send = (batches: ReturnType<typeof edit>) => {
      for (const batch of batches) b.applyOperations(batch);
      b.forceCommit();
      expect(b.toJSON()).toStrictEqual(a.toJSON());
    };
    send(
      edit(a, (doc) => {
        const node = paragraph(doc, "xy");
        first(doc).state.body.moveTo(1, 1, node.state.body, 0);
        node.delete();
      }),
    );
    expect(texts(a)).toStrictEqual(["a"]);
    send(edit(a, () => a.undoManager.undo()));
    expect(texts(a)).toStrictEqual(["ab"]);
  });

  test("a deleted node appended again comes back with its text", () => {
    const back = (isCommitted: boolean) =>
      oneEdits(
        (doc) => paragraph(doc, "ab"),
        (doc) => {
          const node = first(doc);
          node.delete();
          if (isCommitted) doc.forceCommit();
          doc.root.append(node);
        },
        true,
      );
    expect(back(false)).toStrictEqual([["ab"], ["ab"]]);
    expect(back(true)).toStrictEqual([["ab"], ["ab"]]);
  });

  test("a deleted node appended again keeps what the app wrote in it while it was out", () => {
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

  test("letters typed in a new node, some deleted, move out of it", () => {
    const texts = oneEdits(
      (doc) => paragraph(doc),
      (doc) => {
        const body = paragraph(doc, "abc").state.body;
        body.delete(1, 1);
        body.moveTo(0, 2, first(doc).state.body, 0);
      },
      true,
    );
    expect(texts).toStrictEqual([
      ["ac", ""],
      ["ac", ""],
    ]);
  });

  test("a node made and deleted inside a new node leaves nothing", () => {
    const texts = oneEdits(
      (doc) => paragraph(doc, "ab"),
      (doc) => {
        const box = doc.createNode(Box);
        doc.root.append(box);
        const node = doc.createNode(Paragraph);
        box.append(node);
        node.state.body.insert(0, "xy");
        node.delete();
      },
      true,
    );
    expect(texts).toStrictEqual([["ab"], ["ab"]]);
  });

  test("a box made and deleted inside a new node, with a node in it, leaves nothing", () => {
    const texts = oneEdits(
      (doc) => paragraph(doc, "ab"),
      (doc) => {
        const box = doc.createNode(Box);
        doc.root.append(box);
        const inner = doc.createNode(Box);
        box.append(inner);
        const node = doc.createNode(Paragraph);
        inner.append(node);
        node.state.body.insert(0, "xy");
        inner.delete();
      },
      true,
    );
    expect(texts).toStrictEqual([["ab"], ["ab"]]);
  });

  // Seeds 2690, 6332, 15120 and 17132 of the concurrent edits.
  test("a node made and deleted in one edit, in a box that another deletes, leaves nothing", () => {
    // Where the box is deleted first, the node waits out of the tree with
    // the letters typed in it: they go with it, as where it is in the tree.
    const box = (doc: Doc) => doc.root.last!;
    const texts = exchangeRounds(
      (doc) => {
        paragraph(doc, "ab");
        doc.root.append(doc.createNode(Box));
        box(doc).append(doc.createNode(Paragraph));
      },
      [
        (doc) => {
          const node = doc.createNode(Paragraph);
          box(doc).append(node);
          node.state.body.insert(0, "xy");
          box(doc).delete();
        },
        (doc) => box(doc).delete(),
      ],
    );
    expect(texts).toStrictEqual(["ab"]);
  });

  test("letters of others moved into a node made and deleted in one edit stay hidden, also where its box is deleted first", () => {
    const box = (doc: Doc) => doc.root.last!;
    const texts = exchangeRounds(
      (doc) => {
        paragraph(doc, "ab");
        doc.root.append(doc.createNode(Box));
        box(doc).append(doc.createNode(Paragraph));
      },
      [
        (doc) => {
          const node = doc.createNode(Paragraph);
          box(doc).append(node);
          node.state.body.insert(0, "xy");
          first(doc).state.body.moveTo(1, 1, node.state.body, 1);
          box(doc).delete();
        },
        (doc) => box(doc).delete(),
      ],
    );
    expect(texts).toStrictEqual(["a"]);
  });

  test("a node made and deleted in one edit, with an old node moved into it, leaves nothing", () => {
    const { replica, edit } = orderedServer(paragraphsOf("ab", "c"), true);
    const [author, other] = [replica(), replica()];
    const batches = edit(author, (doc) => {
      const node = paragraph(doc, "xy");
      paragraphs(doc)[1]!.move(node, "append");
      node.delete();
    });
    for (const batch of batches) other.applyOperations(batch);
    other.forceCommit();
    expect(texts(other)).toStrictEqual(["ab"]);
    expect(other.toJSON()).toStrictEqual(author.toJSON());
  });

  test("a move counts its letters: the next ones can move at the same time", () => {
    // "c" and "d" have clocks one after the other, in two texts.
    const setup = (doc: Doc) => {
      const pair = doc.createNode(Pair);
      pair.state.a.insert(0, "abc");
      pair.state.b.insert(0, "de");
      doc.root.append(pair);
      paragraph(doc);
    };
    const [a, b] = bothEdit(
      setup,
      (doc) => {
        const [pair, to] = [doc.root.first!, paragraphs(doc)[0]!];
        if (pair.is(Pair)) pair.state.b.moveTo(0, 1, to.state.body, 0);
      },
      // It does not move "d".
      (doc) => {
        const [pair, to] = [doc.root.first!, paragraphs(doc)[0]!];
        if (pair.is(Pair)) pair.state.a.moveTo(1, 2, to.state.body, 0);
      },
    );
    expect(a).toStrictEqual(b);
    expect(a).toStrictEqual(["a", "e", "bcd"]);
  });

  test("a move of a letter beats an older one of the letters before it", () => {
    const setup = (doc: Doc) => {
      const body = paragraph(doc, "g").state.body;
      doc.forceCommit();
      // "y" hangs from "g", and "z" goes on after "y".
      body.insert(1, "yz");
      paragraph(doc);
    };
    const [a, b] = bothEdit(
      setup,
      (doc) => {
        const [from, to] = paragraphs(doc);
        from!.state.body.moveTo(2, 1, to!.state.body, 0);
      },
      (doc) => {
        const [from, to] = paragraphs(doc);
        from!.state.body.moveTo(0, 1, to!.state.body, 0);
      },
    );
    expect(a).toStrictEqual(b);
    expect(a).toStrictEqual(["y", "gz"]);
  });
});
