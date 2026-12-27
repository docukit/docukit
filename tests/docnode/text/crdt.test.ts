import {
  Doc,
  type Operations,
  crdt,
  defineNode,
  defineState,
} from "@docukit/docnode";
import { describe, expect, test, vi } from "vitest";
import {
  checkUndoManager,
  column,
  loadAndSave,
  reloaded,
  signedColumn,
} from "../utils.js";
import { seedCount, seedTimeout } from "../../utils/seeds.js";
import {
  abortedAndClean,
  config,
  abortsOf,
  Box,
  byText,
  batchOf,
  concurrent,
  docWithParagraph,
  exchange,
  exchangeRounds,
  errorsOf,
  failingNormalize,
  Pair,
  Paragraph,
  first,
  loadWithNodeLinks,
  loading,
  oneEdits,
  orderedServer,
  paragraph,
  paragraphs,
  RootWithText,
  rootTextDoc,
  texts,
  textDoc,
  undoneAndRedone,
  withSession,
  withFailingRow,
} from "./utils.js";

// In `crdt()`, deleted letters keep their places (as marks), and a deleted
// node keeps the letters that others typed in it (hidden).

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

/**
 * Two people edit at once from what `setup` made. The first one saves and
 * loads the document, and then gets the other's edits, which were made
 * before the save. Returns the texts of both, which must hold the same.
 */
function bothEditAndReload(
  setup: (doc: Doc) => void,
  a: (doc: Doc) => void,
  b: (doc: Doc) => void,
) {
  const { replica, edit } = orderedServer(setup, true);
  const [docA, docB] = [replica(), replica()];
  const [byA, byB] = [edit(docA, a), edit(docB, b)];
  const loaded = reloaded(docA);
  for (const batch of byB) loaded.applyOperations(batch);
  for (const batch of byA) docB.applyOperations(batch);
  loaded.forceCommit();
  docB.forceCommit();
  expect(loaded.toJSON()).toStrictEqual(docB.toJSON());
  return [texts(loaded), texts(docB)];
}

/** A setup of paragraphs with `values`. */
const paragraphsOf =
  (...values: string[]) =>
  (doc: Doc) => {
    for (const value of values) paragraph(doc, value);
  };

/** The texts of the paragraphs of `doc`. */
const bodiesOf = (doc: Doc) => paragraphs(doc).map((node) => node.state.body);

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

// Each letter goes where the newest move of it put it, and the ones that
// another move put after it stay there.
describe("crdt(), letters that a move names after the first one", () => {
  test("stay where the move lost on the ones before them", () => {
    const texts = exchangeRounds(
      paragraphsOf("bcdefg", "g", "fg", ""),
      [
        (a) => {
          const [from, , , to] = bodiesOf(a);
          from!.delete(4, 1);
          from!.moveTo(1, 4, to!, 0);
        },
        (b) => {
          const [from, , to] = bodiesOf(b);
          from!.insert(5, "xyz");
          from!.moveTo(3, 5, to!, 2);
        },
      ],
      // The undo puts back "cde" after "b", and at the same time B moves what
      // it has of them.
      [
        (a) => a.undoManager.undo(),
        (b) => {
          const [, to, , from] = bodiesOf(b);
          // So that its move is the newest one.
          for (const title of "12345678") {
            first(b).state.title.set(title);
            b.forceCommit();
          }
          from!.moveTo(0, from!.length, to!, 1);
        },
      ],
    );
    expect(texts).toStrictEqual(["befxyz", "gcdg", "fg", ""]);
  });

  test("are not where a circle is cut, but the first one", () => {
    const setup = (doc: Doc) => {
      paragraph(doc, "efg");
      const body = paragraph(doc, "g").state.body;
      paragraph(doc);
      doc.forceCommit();
      // "y" hangs before "g".
      body.insert(0, "yz");
    };
    // "ef" after "y", and "yzg" after "f": a circle.
    const texts = exchangeRounds(setup, [
      (a) => {
        const [from, to, end] = bodiesOf(a);
        from!.moveTo(2, 1, end!, 0);
        a.forceCommit();
        from!.moveTo(0, 2, to!, 1);
      },
      (b) => {
        const [to, from] = bodiesOf(b);
        to!.moveTo(0, 1, to!, 1);
        from!.moveTo(0, 3, to!, 1);
      },
    ]);
    expect(texts).toStrictEqual(["", "efyzg", "g"]);
  });

  test("keep the last move that named them when another takes the ones before them", () => {
    const texts = exchangeRounds(paragraphsOf("fg", "fg", "defg"), [
      (a) => {
        const [, to, from] = bodiesOf(a);
        from!.moveTo(2, 1, to!, 2);
      },
      // "fg" of "defg" moves, and then "g" before it: "f" stays where it
      // went, and "g" of "defg" with it, by the first move.
      (b) => {
        const [to, , from] = bodiesOf(b);
        from!.moveTo(2, 2, to!, 2);
        to!.moveTo(1, 1, from!, 1);
      },
    ]);
    expect(texts).toStrictEqual(["ffg", "fg", "dge"]);
  });

  test("stay when another move takes the ones before them", () => {
    // "a" goes where B wants, and "bc" where A does.
    const texts = exchangeRounds(paragraphsOf("abc", "de"), [
      (a) => {
        const [from, to] = bodiesOf(a);
        from!.moveTo(0, 3, to!, 2);
      },
      (b) => {
        const [from, to] = bodiesOf(b);
        from!.moveTo(0, 1, to!, 0);
      },
    ]);
    expect(texts).toStrictEqual(["", "adebc"]);
  });

  test("stay when another move takes the one right before them", () => {
    const texts = exchangeRounds(paragraphsOf("defg", "defg", ""), [
      (a) => {
        const [to, from] = bodiesOf(a);
        from!.moveTo(1, 3, to!, 4);
      },
      (b) => {
        const [, from, to] = bodiesOf(b);
        from!.moveTo(0, 2, to!, 0);
      },
    ]);
    expect(texts).toStrictEqual(["defgfg", "", "de"]);
  });

  test("of two ranges that overlap are all where a move put them", () => {
    const setup = paragraphsOf("abcdefgh", "", "");
    const toFirst = (doc: Doc) => {
      const [from, to] = bodiesOf(doc);
      from!.moveTo(0, 5, to!, 0);
    };
    const toSecond = (doc: Doc) => {
      const [from, , to] = bodiesOf(doc);
      from!.moveTo(3, 5, to!, 0);
    };
    // Whoever wins "de", "fgh" goes where B put it, and "abc" where A did.
    expect(["abc,defgh", "abcde,fgh"]).toContain(
      exchangeRounds(setup, [toFirst, toSecond]).slice(1).join(),
    );
  });

  test("go back in an undo with what another typed between them", () => {
    const { replica, edit } = orderedServer(paragraphsOf("ab", ""), true);
    const undoManager = { maxUndoSteps: 20, mergeInterval: 0 };
    const [a, b] = [replica({ undoManager }), replica()];
    const byA = edit(a, (a) => {
      const [from, to] = bodiesOf(a);
      from!.moveTo(0, 2, to!, 0);
    });
    exchange([b, byA]);
    exchange([a, edit(b, (b) => bodiesOf(b)[1]!.insert(1, "xyz"))]);
    a.undoManager.undo();
    expect(texts(a)).toStrictEqual(["axyzb", ""]);
  });
});

describe("crdt(), saved and loaded", () => {
  /** A row of `width` columns: one number in each. */
  const row = (...numbers: number[]) =>
    numbers.map((number) => signedColumn([number])).join(",");
  // A clock of the first session.
  const own = column([0, 0, 0]);

  test.each([
    // The clocks it has of a session that is not there.
    [[column([9, 0, 0])]],
    // The clocks as they were written before (session, ranges, start, length).
    [[column([1, 1, 0, 0])]],
    // A row of a link: not 11 columns.
    [[own, "-,-"]],
    // A link that goes to another sequence if it is cut, without its name.
    [[own, row(3, 2 + 8, 1, 0, 0, 1, 0, 0, 0, 0, 0)]],
    // The stamp of a value whose key is not there.
    [[own, "", "", row(1, 0, 3, 1, 0), []]],
  ])("node links %j that do not fit throw", (links) => {
    expect(() => loadWithNodeLinks(links)).toThrowError(
      "Invalid stored document: its links are not valid.",
    );
  });

  test("nodes and letters with clocks past 30 bits come back after a reload", () => {
    const doc = textDoc({}, true);
    doc["_crdt"]!.ids.take(2 ** 31);
    paragraph(doc, "ab");
    paragraph(doc, "c");
    doc.forceCommit();
    const [p, q] = paragraphs(doc);
    q!.state.body.moveTo(0, 1, p!.state.body, 1);
    q!.move(p!, "before");
    doc.forceCommit();
    const loaded = reloaded(doc);
    expect(texts(loaded)).toStrictEqual(["", "acb"]);
    expect(loaded.toJSON()).toStrictEqual(doc.toJSON());
  });

  test("letters moved in the text of the root are stored the same after a reload", () => {
    const doc = rootTextDoc(true);
    const root = doc.root;
    if (!root.is(RootWithText)) throw new Error("The root has no text");
    root.state.title.insert(0, "abc");
    doc.forceCommit();
    root.state.title.moveTo(0, 1, root.state.title, 2);
    doc.forceCommit();
    expect(root.state.title.get()).toBe("bca");
    expect(loadAndSave(doc)).toStrictEqual(doc.toJSON());
  });

  test("letters typed and moved at the same time come after a reload", () => {
    const [a, b] = bothEditAndReload(
      (doc) => {
        paragraph(doc, "ab");
        paragraph(doc, "c");
      },
      // Types between "a" and "b", and Backspace at the start of "c".
      (doc) => {
        const [p, q] = paragraphs(doc);
        p!.state.body.insert(1, "x");
        q!.state.body.moveTo(0, 1, p!.state.body, 3);
        q!.delete();
      },
      // Types at the end of "ab" and at the start of "c".
      (doc) => {
        const [p, q] = paragraphs(doc);
        p!.state.body.insert(2, "y");
        q!.state.body.insert(0, "z");
      },
    );
    expect(a).toStrictEqual(b);
    expect(a).toStrictEqual(["axbyzc"]);
  });

  test("a node deleted at the same time hides the letters typed in it after a reload", () => {
    const [a, b] = bothEditAndReload(
      (doc) => paragraph(doc, "ab"),
      (doc) => first(doc).state.body.insert(1, "x"),
      (doc) => first(doc).delete(),
    );
    expect(a).toStrictEqual(b);
    expect(a).toStrictEqual([]);
  });

  test.each<[string, string[], [number, number, number][]]>([
    ["the next one of the same move stays", ["ab", "zc"], [[1, 2, 1]]],
    // Two moves: the second one puts "c" after "b", and it goes with it.
    [
      "one that another move put after it goes with it",
      ["abc", "z"],
      [
        [1, 1, 1],
        [1, 1, 2],
      ],
    ],
  ])(
    "after an undo of a moved letter, %s, also after a reload",
    (_, end, moves) => {
      const { replica, edit } = orderedServer((doc) => {
        const body = paragraph(doc, "a").state.body;
        paragraph(doc, "z");
        // "b" goes before "c".
        body.insert(1, "c");
        body.insert(1, "b");
      }, true);
      const undoManager = { maxUndoSteps: 20, mergeInterval: 0 };
      const [a, b] = [replica({ undoManager }), replica()];
      // The undo puts "b" back before "c", and B moves "c" with "b" or after it.
      const byA = edit(a, (a) => {
        const [from, to] = paragraphs(a);
        from!.state.body.moveTo(1, 1, to!.state.body, 1);
        a.forceCommit();
        a.undoManager.undo();
      });
      const byB = edit(b, (b) => {
        const [from, to] = paragraphs(b);
        for (const [start, length, index] of moves)
          from!.state.body.moveTo(start, length, to!.state.body, index);
      });
      exchange([a, byB], [b, byA]);
      expect(texts(a)).toStrictEqual(end);
      expect(b.toJSON()).toStrictEqual(a.toJSON());
      expect(reloaded(a).toJSON()).toStrictEqual(a.toJSON());
    },
  );

  test("an edit that came early waits in the saved document", () => {
    const { replica, edit } = orderedServer(
      (doc) => paragraph(doc, "ab"),
      true,
    );
    const [author, other] = [replica(), replica()];
    const body = () => first(author).state.body;
    const typed = edit(author, () => body().insert(2, "x"));
    const moved = edit(author, () => body().moveTo(2, 1, body(), 0));
    for (const batch of moved) other.applyOperations(batch);
    other.forceCommit();
    expect(texts(other)).toStrictEqual(["ab"]);
    const loaded = reloaded(other);
    for (const batch of typed) loaded.applyOperations(batch);
    loaded.forceCommit();
    expect(texts(loaded)).toStrictEqual(["xab"]);
    expect(loaded.toJSON()).toStrictEqual(author.toJSON());
  });

  test("a long text with letters typed before others keeps them after a reload", () => {
    const doc = textDoc({}, true);
    const body = paragraph(doc, "a".repeat(80)).state.body;
    doc.forceCommit();
    // Many runs: a letter between each two.
    for (let i = 0; i < 70; i++) {
      body.insert(1 + 2 * i, "b");
      doc.forceCommit();
    }
    // Before the first letter.
    body.insert(0, "c");
    doc.forceCommit();
    const loaded = reloaded(doc);
    expect(loaded.toJSON()).toStrictEqual(doc.toJSON());
    for (const each of [doc, loaded]) {
      first(each).state.body.insert(0, "d");
      each.forceCommit();
    }
    expect(texts(loaded)).toStrictEqual(texts(doc));
  });

  test("a node deleted alone is forgotten with its box, also after a reload", () => {
    const { replica, edit } = orderedServer((doc) => {
      const box = doc.createNode(Box);
      doc.root.append(box);
      box.append(doc.createNode(Paragraph));
    }, true);
    const [a, b] = [replica(), replica()];
    const deletesNode = edit(a, (doc) => doc.root.first!.first!.delete());
    const deletesBox = edit(b, (doc) => doc.root.first!.delete());
    const loaded = reloaded(a);
    for (const batch of deletesBox) loaded.applyOperations(batch);
    for (const batch of deletesNode) b.applyOperations(batch);
    loaded.forceCommit();
    b.forceCommit();
    expect(loaded.toJSON()).toStrictEqual(b.toJSON());
  });
  test("letters that undos put back in two places keep their lives after a reload", () => {
    const { replica, edit } = orderedServer(
      (doc) => paragraph(doc, "abcdefgh"),
      true,
    );
    const undoManager = { maxUndoSteps: 20, mergeInterval: 0 };
    const [a, b] = [replica({ undoManager }), replica()];
    const byA = edit(a, (doc) => {
      first(doc).state.body.delete(1, 1);
      doc.forceCommit();
      first(doc).state.body.delete(4, 1);
      doc.forceCommit();
      doc.undoManager.undo();
      doc.undoManager.undo();
    });
    // B deletes them in the life that A's deletes ended: they stay.
    const byB = edit(b, (doc) => {
      first(doc).state.body.delete(5, 1);
      first(doc).state.body.delete(1, 1);
    });
    const loaded = reloaded(a);
    exchange([loaded, byB], [b, byA]);
    expect(texts(loaded)).toStrictEqual(["abcdefgh"]);
    expect(loaded.toJSON()).toStrictEqual(b.toJSON());
  });
});

describe("crdt(), an aborted transaction", () => {
  const twoParagraphs = (doc: Doc) => {
    paragraph(doc, "ab");
    paragraph(doc, "c");
  };

  /** Every kind of edit, of nodes, values and letters. */
  const everyEdit = (doc: Doc) => {
    const [p, q] = paragraphs(doc);
    q!.move(doc.root, "prepend");
    p!.state.bold.set(true);
    p!.state.body.insert(1, "x");
    p!.state.body.delete(0, 1);
    p!.state.body.moveTo(0, 1, q!.state.body, 0);
    // Old letters into a new node, which goes away with them in it.
    const made = paragraph(doc, "new");
    q!.state.body.moveTo(1, 1, made.state.body, 0);
    made.delete();
    p!.delete();
  };

  test("leaves the document as it was", () => {
    expect(abortedAndClean(twoParagraphs, everyEdit)).toStrictEqual([
      "same",
      "same",
    ]);
  });

  test("of letters typed before others that it typed, one of them deleted", () => {
    const edit = (doc: Doc) => {
      const { body } = first(doc).state;
      body.insert(0, "abcd");
      body.insert(0, "z");
      body.delete(2, 1);
    };
    expect(abortedAndClean(twoParagraphs, edit)).toStrictEqual([
      "same",
      "same",
    ]);
  });

  test("of a move of letters of a circle, which a cut breaks", () => {
    const { replica, edit } = orderedServer((doc) => {
      paragraph(doc, "abcdef");
      paragraph(doc, "xyz");
    }, true);
    const [doc, other] = [replica(), replica()];
    // "x" goes after "b", and "abc" after "x", at once.
    edit(doc, (doc) => {
      const [p, q] = paragraphs(doc);
      q!.state.body.moveTo(0, 1, p!.state.body, 2);
    });
    const batches = edit(other, (doc) => {
      const [p, q] = paragraphs(doc);
      p!.state.body.moveTo(0, 3, q!.state.body, 1);
    });
    for (const batch of batches) doc.applyOperations(batch);
    doc.forceCommit();
    expect(texts(doc)).toStrictEqual(["def", "abxcyz"]);
    const before = doc.toJSON();
    const [p, q] = paragraphs(doc);
    q!.state.body.moveTo(0, 1, p!.state.body, 0);
    const error = vi.spyOn(console, "error");
    doc.abort();
    expect(error).not.toHaveBeenCalled();
    error.mockRestore();
    expect(doc.toJSON()).toStrictEqual(before);
  });

  test("of a box deleted after a node in it", () => {
    const setup = (doc: Doc) => {
      const box = doc.createNode(Box);
      doc.root.append(box);
      box.append(doc.createNode(Paragraph));
    };
    expect(
      abortedAndClean(setup, (doc) => {
        doc.root.first!.first!.delete();
        doc.root.first!.delete();
      }),
    ).toStrictEqual(["same", "same"]);
  });

  test("does what the others do to the letters as the others do", () => {
    const others = (doc: Doc) => {
      const [p, q] = paragraphs(doc);
      p!.state.body.delete(0, 1);
      p!.state.body.moveTo(0, 1, q!.state.body, 1);
      q!.state.bold.set(true);
    };
    expect(abortedAndClean(twoParagraphs, everyEdit, others)).toStrictEqual([
      "same",
      "same",
    ]);
  });

  // In parts of 500 seeds: a part lets the commits that wait run, and stays
  // short.
  const seeds = seedCount(300);
  const starts = Array.from(
    { length: Math.ceil(seeds / 500) },
    (_, i) => i * 500,
  );
  test.each(starts)(
    "random edits aborted here, or in a batch of others, leave nothing, seeds from %i",
    { timeout: seedTimeout(8000) },
    (from) => {
      const wrong: string[] = [];
      for (let seed = from + 1; seed <= Math.min(from + 500, seeds); seed++)
        for (const what of abortsOf(seed)) wrong.push(`${seed}: ${what}`);
      expect(wrong).toStrictEqual([]);
    },
  );

  test("of a batch of others that waited, and fails when the one it needs comes", () => {
    const { replica, edit } = orderedServer(twoParagraphs, true);
    const [other, doc, clean] = [replica(), replica(), replica()];
    // Values and clocks that it had before.
    for (const batch of edit(other, (doc) => first(doc).state.bold.set(true)))
      for (const each of [doc, clean]) each.applyOperations(batch);
    const [needed] = edit(other, (doc) => {
      first(doc).state.bold.set(false);
      first(doc).state.body.insert(0, "x");
    });
    const [waits] = edit(other, everyEdit);
    const bad = withFailingRow(waits!);
    doc.applyOperations(bad);
    // The one it needs applies, and the one that fails leaves: it does not
    // block the ones after it.
    expect(() => doc.applyOperations(needed!)).toThrow(
      "Attempted to create a node of type 'unregistered'",
    );
    clean.applyOperations(needed!);
    expect(doc.toJSON()).toStrictEqual(clean.toJSON());
    const [after] = edit(other, (doc) => first(doc).state.body.insert(0, "y"));
    for (const each of [doc, clean]) each.applyOperations(after!);
    expect(doc.toJSON()).toStrictEqual(clean.toJSON());
    // It can come again, as it is.
    for (const each of [doc, clean]) each.applyOperations(waits!);
    expect(doc.toJSON()).toStrictEqual(other.toJSON());
  });

  test("of a batch of others that waited, and fails when the first one of another peer comes", () => {
    const { replica, edit } = orderedServer(twoParagraphs, true);
    const [a, b, doc] = [replica(), replica(), replica()];
    // The first value and clock of peer `a` that `doc` gets: they stay.
    const [needed] = edit(a, (doc) => {
      first(doc).state.bold.set(true);
      first(doc).state.body.insert(0, "x");
    });
    b.applyOperations(needed!);
    const [waits] = edit(b, everyEdit);
    doc.applyOperations(withFailingRow(waits!));
    const clean = replica();
    expect(() => doc.applyOperations(needed!)).toThrow(
      "Attempted to create a node of type 'unregistered'",
    );
    clean.applyOperations(needed!);
    expect(doc.toJSON()).toStrictEqual(clean.toJSON());
  });

  test("of a box deleted with a node in it", () => {
    const boxWithParagraph = (doc: Doc) => {
      const box = doc.createNode(Box);
      doc.root.append(box);
      const p = paragraph(doc, "ab");
      p.move(box, "append");
    };
    expect(
      abortedAndClean(boxWithParagraph, (doc) => doc.root.first!.delete()),
    ).toStrictEqual(["same", "same"]);
  });

  test("of a delete and a write in the deleted node", () => {
    const edit = (doc: Doc) => {
      const node = first(doc);
      node.delete();
      node.state.body.insert(0, "w");
    };
    expect(abortedAndClean((doc) => paragraph(doc, "ab"), edit)).toStrictEqual([
      "same",
      "same",
    ]);
  });

  test("of a new node whose text nothing read", () => {
    const edit = (doc: Doc) => doc.root.append(doc.createNode(Paragraph));
    expect(abortedAndClean(twoParagraphs, edit)).toStrictEqual([
      "same",
      "same",
    ]);
  });

  test("of an undo that makes again a node that it deletes", () => {
    const { extension, fail } = failingNormalize();
    const doc = textDoc(
      {
        undoManager: { maxUndoSteps: 1 },
        extensions: [...config.extensions, extension],
      },
      true,
    );
    twoParagraphs(doc);
    doc.forceCommit();
    // Deleted and inserted again somewhere else, in one edit.
    const node = first(doc);
    node.delete();
    doc.root.append(node);
    doc.forceCommit();
    const before = doc.toJSON();
    fail(true);
    expect(() => doc.undoManager.undo()).toThrow("normalize fails");
    expect(doc.toJSON()).toStrictEqual(before);
  });

  test("of a batch of others that deletes a box with a node in it", () => {
    const { replica, edit } = orderedServer((doc) => {
      const box = doc.createNode(Box);
      doc.root.append(box);
      paragraph(doc, "ab").move(box, "append");
    }, true);
    const [other, doc] = [replica(), replica()];
    const before = doc.toJSON();
    const [batch] = edit(other, (doc) => {
      doc.root.first!.delete();
      // Only deletes take no id of their own, and no other row can go with them.
      paragraph(doc, "c");
    });
    expect(() => doc.applyOperations(withFailingRow(batch!))).toThrow(
      "Attempted to create a node of type 'unregistered'",
    );
    expect(doc.toJSON()).toStrictEqual(before);
    doc.applyOperations(batch!);
    expect(doc.toJSON()).toStrictEqual(other.toJSON());
  });

  test("of a normalize listener keeps the batches of others", () => {
    const { replica, edit } = orderedServer((doc) => {
      doc.root.append(doc.createNode(Box));
      paragraph(doc, "a");
    }, true);
    const { extension, fail } = failingNormalize();
    const [mover, deleter, killer, plain] = [1, 2, 3, 4].map(() => replica());
    const doc = replica({
      extensions: [{ nodes: [Paragraph, Box, Pair] }, extension],
    });
    // Its values, and it moves into a box that another deletes: hidden, and
    // then deleted.
    for (const batches of [
      edit(mover!, (doc) => byText(doc, "a").state.bold.set(true)),
      edit(mover!, (doc) => {
        byText(doc, "a").state.bold.set(false);
        byText(doc, "a").state.title.set("t");
      }),
      edit(mover!, (doc) => byText(doc, "a").move(doc.root.first!, "append")),
      edit(deleter!, (doc) => doc.root.first!.delete()),
      edit(killer!, (doc) => byText(doc, "a").delete()),
    ]) {
      fail(true);
      expect(errorsOf(doc, batches)).toStrictEqual(["Error: normalize fails"]);
      fail(false);
      exchange([plain!, batches]);
      expect(doc.toJSON()).toStrictEqual(plain!.toJSON());
    }
    expect(texts(doc)).toStrictEqual([]);
  });

  test("of a batch of others that fails: it can come again", () => {
    const { replica, edit } = orderedServer(twoParagraphs, true);
    const [other, doc] = [replica(), replica()];
    const before = doc.toJSON();
    const [batch] = edit(other, everyEdit);
    expect(() => doc.applyOperations(withFailingRow(batch!))).toThrow(
      "Attempted to create a node of type 'unregistered'",
    );
    expect(doc.toJSON()).toStrictEqual(before);
    doc.applyOperations(batch!);
    expect(doc.toJSON()).toStrictEqual(other.toJSON());
  });
});

describe("crdt(), a node made and deleted in an edit", () => {
  test("keeps its link when the node it hangs from moves in the same edit", () => {
    const { replica, edit } = orderedServer((doc) => {
      paragraph(doc, "a");
      paragraph(doc, "b");
    }, true);
    const [author, other] = [replica(), replica()];
    const batches = edit(author, (doc) => {
      paragraph(doc, "new").delete();
      paragraphs(doc)[1]!.move(doc.root, "prepend");
    });
    for (const batch of batches) other.applyOperations(batch);
    expect(texts(other)).toStrictEqual(["b", "a"]);
    expect(other.toJSON()).toStrictEqual(author.toJSON());
  });
});

describe("crdt(), a value set back in an edit", () => {
  test("is not sent, and an older value of another replica wins on all", () => {
    const { replica, edit } = orderedServer((doc) => {
      paragraph(doc, "a");
      paragraph(doc, "b");
    }, true);
    const [older, author] = [replica(), replica()];
    const fromOlder = edit(older, (doc) => first(doc).state.bold.set(true));
    const fromAuthor = edit(author, (doc) => {
      first(doc).state.bold.set(true);
      first(doc).state.bold.set(false);
      paragraphs(doc)[1]!.move(doc.root, "prepend");
    });
    for (const batch of fromOlder) author.applyOperations(batch);
    for (const batch of fromAuthor) older.applyOperations(batch);
    expect(author.toJSON()).toStrictEqual(older.toJSON());
    expect(paragraphs(author).map((p) => p.state.bold.get())).toStrictEqual([
      false,
      true,
    ]);
  });

  test("is not sent, and the other ones are", () => {
    const { replica, edit } = orderedServer(paragraph, true);
    const batches = edit(replica(), (doc) => {
      first(doc).state.bold.set(true);
      first(doc).state.title.set("new");
      first(doc).state.bold.set(false);
    });
    expect(JSON.stringify(batches)).not.toContain("bold");
    expect(JSON.stringify(batches)).toContain("new");
  });

  describe("of a node that is inserted again", () => {
    /** A deleted paragraph with the title "one", and what `edit` sends. */
    const again = (
      edit: (doc: Doc, node: ReturnType<typeof first>) => void,
    ) => {
      const base = orderedServer((doc) => {
        paragraph(doc).state.title.set("one");
      }, true);
      const doc = base.replica();
      const node = first(doc);
      const peer = base.replica();
      exchange([peer, base.edit(doc, () => node.delete())]);
      const inverses: Operations[] = [];
      doc.onChange((event) => inverses.push(event.inverseOperations));
      exchange([peer, base.edit(doc, () => edit(doc, node))]);
      return { doc, peer, inverses };
    };

    test("is sent: the other replicas have it deleted", () => {
      const { doc, peer } = again((doc, node) => {
        doc.root.append(node);
        node.state.title.set("two");
        node.state.title.set("one");
      });
      expect(first(peer).state.title.get()).toBe("one");
      expect(peer.toJSON()).toStrictEqual(doc.toJSON());
    });

    test("has the same inverse as one that is set before it: a delete", () => {
      const after = again((doc, node) => {
        doc.root.append(node);
        node.state.title.set("two");
      });
      const before = again((doc, node) => {
        node.state.title.set("two");
        doc.root.append(node);
      });
      for (const { doc, inverses } of [after, before])
        expect(inverses).toStrictEqual([[`~${first(doc).id}`]]);
    });
  });
});

describe("crdt(), a batch that comes early", () => {
  test("an undo of a delete waits for the letters it puts back", () => {
    const { replica, edit } = orderedServer((doc) => paragraph(doc, "a"), true);
    const author = replica({
      undoManager: { maxUndoSteps: 10, mergeInterval: 0 },
    });
    const other = replica();
    const typed = edit(author, (doc) => first(doc).state.body.insert(1, "xy"));
    const deleted = edit(author, (doc) => first(doc).state.body.delete(1, 2));
    const undone = edit(author, (doc) => doc.undoManager.undo());
    for (const batch of [...undone, ...deleted, ...typed])
      other.applyOperations(batch);
    expect(texts(other)).toStrictEqual(["axy"]);
    expect(other.toJSON()).toStrictEqual(author.toJSON());
  });
});

describe("crdt(), a batch that comes twice before the one it needs", () => {
  test("waits once", () => {
    const { replica, edit } = orderedServer((doc) => paragraph(doc, "a"), true);
    const [author, other] = [replica(), replica()];
    const typed = edit(author, (doc) => first(doc).state.body.insert(1, "b"));
    const moved = edit(author, (doc) =>
      first(doc).state.body.moveTo(1, 1, first(doc).state.body, 0),
    );
    for (const batch of [...moved, ...moved, ...typed])
      other.applyOperations(batch);
    expect(texts(other)).toStrictEqual(["ba"]);
    expect(other.toJSON()).toStrictEqual(author.toJSON());
  });
});

describe("crdt(), values that others set", () => {
  test("keep their stamps after a reload: an older one loses", () => {
    const { replica, edit } = orderedServer((doc) => paragraph(doc, "a"), true);
    const [older, newer, doc] = [replica(), replica(), replica()];
    const fromOlder = edit(older, (doc) => first(doc).state.title.set("old"));
    const fromNewer = edit(newer, (doc) => {
      first(doc).state.bold.set(true);
      first(doc).state.title.set("new");
    });
    for (const batch of fromNewer) doc.applyOperations(batch);
    const loaded = reloaded(doc);
    for (const batch of fromOlder) loaded.applyOperations(batch);
    expect(first(loaded).state.title.get()).toBe("new");
    for (const batch of [...fromNewer, ...fromOlder])
      older.applyOperations(batch);
    expect(older.toJSON()).toStrictEqual(loaded.toJSON());
  });
});

describe("crdt(), a normalize listener", () => {
  const titled = {
    register: (doc: Doc) =>
      doc.onNormalize(() => {
        for (const node of paragraphs(doc))
          if (node.state.bold.get() && node.state.title.get() === "")
            node.state.title.set("bold");
      }),
  };

  test("can set values when a batch of others comes", () => {
    const { replica, edit } = orderedServer((doc) => paragraph(doc, "a"), true);
    const other = replica();
    const doc = replica({
      extensions: [{ nodes: [Paragraph, Box, Pair] }, titled],
    });
    for (const batch of edit(other, (doc) => first(doc).state.bold.set(true)))
      doc.applyOperations(batch);
    expect(first(doc).state.title.get()).toBe("bold");
    // Also on a node that the batch makes.
    const made = edit(other, (doc) => paragraph(doc, "b").state.bold.set(true));
    for (const batch of made) doc.applyOperations(batch);
    expect(paragraphs(doc).map((node) => node.state.title.get())).toStrictEqual(
      ["bold", "bold"],
    );
  });

  test("sends what it sets in a batch of its own, which others can apply", () => {
    const { replica, edit } = orderedServer((doc) => paragraph(doc, "a"), true);
    const other = replica();
    const doc = replica({
      extensions: [{ nodes: [Paragraph, Box, Pair] }, titled],
    });
    const third = replica();
    const sent: Operations[] = [];
    doc.onChange(({ operations }) => sent.push(operations));
    const byOther = edit(other, (doc) => first(doc).state.bold.set(true));
    for (const batch of byOther) doc.applyOperations(batch);
    doc.forceCommit();
    // It comes before the batch it follows.
    for (const batch of [...sent, ...byOther]) third.applyOperations(batch);
    third.forceCommit();
    expect(third.toJSON()).toStrictEqual(doc.toJSON());
  });

  test("can make nodes when a batch of others comes", () => {
    const { replica, edit } = orderedServer((doc) => paragraph(doc, "a"), true);
    const other = replica();
    const doc = replica({
      extensions: [
        { nodes: [Paragraph, Box, Pair] },
        {
          register: (doc: Doc) =>
            doc.onNormalize(() => {
              const [node, next] = paragraphs(doc);
              if (!node?.state.bold.get() || next) return;
              paragraph(doc, "note").state.title.set("made");
            }),
        },
      ],
    });
    const third = replica();
    const sent: Operations[] = [];
    doc.onChange(({ operations }) => sent.push(operations));
    const byOther = edit(other, (doc) => first(doc).state.bold.set(true));
    for (const batch of byOther) doc.applyOperations(batch);
    doc.forceCommit();
    expect(texts(doc)).toStrictEqual(["a", "note"]);
    for (const batch of [...byOther, ...sent]) third.applyOperations(batch);
    third.forceCommit();
    expect(third.toJSON()).toStrictEqual(doc.toJSON());
  });

  test("does not make a load an edit", () => {
    const { replica } = orderedServer(
      (doc) => paragraph(doc, "a").state.title.set("x"),
      true,
    );
    const plain = replica();
    const listened = replica({
      extensions: [
        { nodes: [Paragraph, Box, Pair] },
        { register: (doc: Doc) => doc.onNormalize(() => undefined) },
      ],
    });
    expect(listened.toJSON()).toStrictEqual(plain.toJSON());
  });
});

describe("crdt(), two nodes that move after each other at once", () => {
  test("end one after the other, and stay there when the others move", () => {
    const { replica, edit } = orderedServer((doc) => {
      for (const text of ["p", "r", "q", "x", "s", "u", "t"])
        paragraph(doc, text);
    }, true);
    const [a, b] = [replica(), replica()];
    // "p" after "q" and "q" after "p", and so "s" and "t".
    const byA = edit(a, (doc) => {
      byText(doc, "p").move(byText(doc, "q"), "after");
      byText(doc, "s").move(byText(doc, "t"), "after");
    });
    const byB = edit(b, (doc) => {
      byText(doc, "q").move(byText(doc, "p"), "after");
      byText(doc, "t").move(byText(doc, "s"), "after");
    });
    for (const batch of byB) a.applyOperations(batch);
    for (const batch of byA) b.applyOperations(batch);
    // The older move of each two goes with the other one.
    expect(texts(a)).toStrictEqual(["q", "p", "r", "x", "t", "s", "u"]);
    const moves = edit(a, (doc) => {
      byText(doc, "q").move(doc.root, "append");
      byText(doc, "p").move(doc.root, "append");
    });
    for (const batch of moves) b.applyOperations(batch);
    expect(texts(a)).toStrictEqual(["r", "x", "t", "s", "u", "q", "p"]);
    expect(b.toJSON()).toStrictEqual(a.toJSON());
  });
});

describe("crdt(), a state patch", () => {
  test("does not set a text", () => {
    const { replica, edit } = orderedServer(
      (doc) => paragraph(doc, "ab"),
      true,
    );
    const [author, doc] = [replica(), replica()];
    const [batch] = edit(author, (doc) => first(doc).state.title.set("t"));
    const node = first(doc).id;
    doc.applyOperations([
      batch![0],
      [3, node, "body", "x", node, "title", "t"],
    ]);
    expect(texts(doc)).toStrictEqual(["ab"]);
    expect(first(doc).state.title.get()).toBe("t");
  });
});

describe("crdt(), an undo", () => {
  test("of a delete of a node that another joined a paragraph into, and of letters moved out of it", () => {
    const { replica, edit } = orderedServer(
      paragraphsOf("abcdef", "bcdef"),
      true,
    );
    const undoManager = { maxUndoSteps: 20, mergeInterval: 0 };
    const [a, b] = [replica(), replica({ undoManager })];
    const byA = edit(a, (doc) => {
      const [into, from] = bodiesOf(doc);
      into!.moveTo(0, into!.length, from!, from!.length);
    });
    const byB = edit(b, (doc) => {
      const [to, from] = bodiesOf(doc);
      from!.moveTo(1, 2, to!, to!.length);
      paragraphs(doc)[1]!.delete();
    });
    exchange([a, byB], [b, byA]);
    exchange([a, edit(b, (doc) => doc.undoManager.undo())]);
    // The letters that A joined are in the node that B brought back.
    expect(texts(a)).toStrictEqual(["", "bcdefabcdef"]);
    expect(a.toJSON()).toStrictEqual(b.toJSON());
  });

  test("of a join and a move back of a letter, after the node it went back to is deleted", () => {
    const texts = oneEdits(
      paragraphsOf("ef", "k"),
      (doc) => {
        const [from, to] = bodiesOf(doc);
        from!.moveTo(0, 2, to!, 1);
        to!.moveTo(1, 1, from!, 0);
        doc.forceCommit();
        paragraphs(doc)[0]!.delete();
        doc.forceCommit();
        doc.undoManager.undo();
        doc.undoManager.undo();
      },
      true,
    );
    expect(texts).toStrictEqual([
      ["ef", "k"],
      ["ef", "k"],
    ]);
  });

  test("of the delete of a node inserted again brings back its letters", () => {
    const { replica, edit } = orderedServer((doc) => {
      paragraph(doc, "a");
      paragraph(doc, "b");
    }, true);
    const author = replica({
      undoManager: { maxUndoSteps: 10, mergeInterval: 0 },
    });
    const other = replica();
    const [node] = paragraphs(author);
    const batches = [
      ...edit(author, () => node!.delete()),
      // A new node, with new letters: the deleted one keeps its own.
      ...edit(author, (doc) => doc.root.append(node!)),
      ...edit(author, (doc) => doc.undoManager.undo()),
      ...edit(author, (doc) => doc.undoManager.undo()),
    ];
    for (const batch of batches) other.applyOperations(batch);
    expect(texts(author)).toStrictEqual(["a", "b"]);
    expect(other.toJSON()).toStrictEqual(author.toJSON());
  });

  test("of the delete of a box inserted again, with an empty node in it", () => {
    const { replica, edit } = orderedServer((doc) => {
      const box = doc.createNode(Box);
      doc.root.append(box);
      box.append(doc.createNode(Paragraph));
    }, true);
    const author = replica({
      undoManager: { maxUndoSteps: 10, mergeInterval: 0 },
    });
    const other = replica();
    const box = author.root.first!;
    const batches = [
      ...edit(author, () => box.delete()),
      ...edit(author, (doc) => doc.root.append(box)),
      ...edit(author, (doc) => doc.undoManager.undo()),
      ...edit(author, (doc) => doc.undoManager.undo()),
    ];
    for (const batch of batches) other.applyOperations(batch);
    expect(author.root.first!.first!.is(Paragraph)).toBe(true);
    expect(other.toJSON()).toStrictEqual(author.toJSON());
  });

  test("of a move of a node that another deleted with its box does nothing", () => {
    const { replica, edit } = orderedServer((doc) => {
      const box = doc.createNode(Box);
      doc.root.append(box);
      paragraph(doc, "a").move(box, "append");
      paragraph(doc, "b").move(box, "append");
    }, true);
    const author = replica({
      undoManager: { maxUndoSteps: 10, mergeInterval: 0 },
    });
    const other = replica();
    const moved = edit(author, (doc) =>
      doc.root.first!.last!.move(doc.root.first!, "prepend"),
    );
    const deleted = edit(other, (doc) => {
      doc.root.first!.last!.delete();
      doc.root.first!.delete();
    });
    for (const batch of deleted) author.applyOperations(batch);
    for (const batch of moved) other.applyOperations(batch);
    const undone = edit(author, (doc) => doc.undoManager.undo());
    for (const batch of undone) other.applyOperations(batch);
    expect(texts(author)).toStrictEqual([]);
    expect(author.toJSON()).toStrictEqual(other.toJSON());
  });

  test("of a delete of a node, into its box that came back, after one that another deleted", () => {
    const { replica, edit } = orderedServer((doc) => {
      const box = doc.createNode(Box);
      doc.root.append(box);
      paragraph(doc, "p").move(box, "append");
      paragraph(doc, "q").move(box, "append");
    }, true);
    const author = replica({
      undoManager: { maxUndoSteps: 10, mergeInterval: 0 },
    });
    const other = replica();
    const box = author.root.first!;
    const batches = [
      ...edit(author, () => box.last!.delete()),
      ...edit(author, () => box.delete()),
      ...edit(author, (doc) => doc.undoManager.undo()),
    ];
    for (const batch of batches) other.applyOperations(batch);
    const deleted = edit(other, (doc) => doc.root.first!.first!.delete());
    for (const batch of deleted) author.applyOperations(batch);
    const undone = edit(author, (doc) => doc.undoManager.undo());
    for (const batch of undone) other.applyOperations(batch);
    expect(texts(author)).toStrictEqual(["q"]);
    expect(other.toJSON()).toStrictEqual(author.toJSON());
  });

  test("and a redo of letters moved out of the text of the root", () => {
    const doc = rootTextDoc(true);
    const root = doc.root;
    if (!root.is(RootWithText)) throw new Error("The root has no text");
    root.state.title.insert(0, "abc");
    const p = paragraph(doc, "p");
    doc.forceCommit();
    checkUndoManager(1, doc, () => {
      root.state.title.moveTo(0, 1, p.state.body, 1);
      doc.forceCommit();
      expect([root.state.title.get(), p.state.body.get()]).toStrictEqual([
        "bc",
        "pa",
      ]);
    });
  });
});

describe("crdt(), a node that others deleted, inserted again", () => {
  /**
   * `author` moves a paragraph into a box that `other` deletes at the same
   * time: the paragraph is hidden. Then `author` appends it again.
   */
  const hiddenAndBack = () => {
    const { replica, edit } = orderedServer((doc) => {
      doc.root.append(doc.createNode(Box));
      paragraph(doc, "a");
    }, true);
    const [author, other, third] = [replica(), replica(), replica()];
    const node = byText(author, "a");
    const moved = edit(author, (doc) => node.move(doc.root.first!, "append"));
    const deleted = edit(other, (doc) => doc.root.first!.delete());
    for (const batch of deleted) author.applyOperations(batch);
    return { edit, author, other, third, node, moved, deleted };
  };

  test("has the values that the app has: what others set before is dropped", () => {
    const { edit, author, other, third, node, moved, deleted } =
      hiddenAndBack();
    const bold = edit(third, (doc) => byText(doc, "a").state.bold.set(true));
    const back = edit(author, (doc) => doc.root.append(node));
    for (const batch of bold) author.applyOperations(batch);
    for (const batch of [...moved, ...back, ...bold])
      other.applyOperations(batch);
    for (const batch of [...deleted, ...moved, ...back])
      third.applyOperations(batch);
    expect(texts(author)).toStrictEqual(["a"]);
    expect(first(author).state.bold.get()).toBe(false);
    expect(other.toJSON()).toStrictEqual(author.toJSON());
    expect(third.toJSON()).toStrictEqual(author.toJSON());
  });

  test("and aborted, leaves it hidden", () => {
    const { author, node } = hiddenAndBack();
    const before = author.toJSON();
    author.root.append(node);
    author.abort();
    author.forceCommit();
    expect(author.toJSON()).toStrictEqual(before);
  });

  test("by the one that deleted it, and aborted, leaves it deleted", () => {
    const edit = (doc: Doc) => {
      const node = first(doc);
      node.delete();
      doc.root.append(node);
    };
    expect(abortedAndClean((doc) => paragraph(doc, "ab"), edit)).toStrictEqual([
      "same",
      "same",
    ]);
  });
});

describe("crdt(), deleted letters", () => {
  /** "ab" and "cd" in two paragraphs. */
  const ab_cd = (doc: Doc) => {
    paragraph(doc, "ab");
    paragraph(doc, "cd");
  };

  test("an insert between letters deleted at once goes where they were", () => {
    expect(
      concurrent(
        (doc) => paragraph(doc, "abc"),
        (body) => body.delete(1, 2),
        (body) => body.insert(2, "X"),
        true,
      ),
    ).toStrictEqual([["aX"], ["aX"], ["aX"]]);
    // At the end of the text.
    expect(
      concurrent(
        (doc) => paragraph(doc, "abc"),
        (body) => body.delete(2, 1),
        (body) => body.insert(3, "X"),
        true,
      ),
    ).toStrictEqual([["abX"], ["abX"], ["abX"]]);
  });

  test("an insert at the start of a text joined to the one above, whose first letter is deleted, goes where that letter was", () => {
    const joinAndDelete = (_: unknown, doc: Doc) => {
      const [above, below] = paragraphs(doc);
      below!.state.body.moveTo(0, 2, above!.state.body, 2);
      below!.delete();
      paragraphs(doc)[0]!.state.body.delete(2, 1);
    };
    const typeX = (_: unknown, doc: Doc) =>
      paragraphs(doc)[1]!.state.body.insert(0, "X");
    expect(concurrent(ab_cd, joinAndDelete, typeX, true)).toStrictEqual([
      ["abXd"],
      ["abXd"],
      ["abXd"],
    ]);
  });

  test("a letter deleted and typed again where it was is no change", () => {
    const doc = textDoc({}, true);
    const { body } = paragraph(doc, "abcd").state;
    doc.forceCommit();
    body.delete(1, 1);
    body.insert(1, "b");
    expect(body.changes()).toStrictEqual([]);
  });

  test("a delete over letters deleted before in the transaction is one change", () => {
    const { doc, body } = docWithParagraph(0, true);
    body.insert(0, "abcd");
    doc.forceCommit();
    body.delete(1, 1);
    body.delete(0, 2);
    expect(body.changes()).toStrictEqual([{ delete: 3 }]);
  });

  test("letters right after a delete that empties leaves move", () => {
    const doc = textDoc({}, true);
    const [body, other] = [
      paragraph(doc).state.body,
      paragraph(doc).state.body,
    ];
    // Typed backwards: each letter is a run of its own.
    for (let i = 0; i < 2000; i++) body.insert(0, "abcdefghij".charAt(i % 10));
    const text = body.get();
    doc.forceCommit();
    body.delete(100, 1500);
    body.moveTo(100, 1, other, 0);
    expect(texts(doc)).toStrictEqual([
      text.slice(0, 100) + text.slice(1601),
      text.charAt(1600),
    ]);
  });
});

describe("crdt(), a long text", () => {
  test("whose letters are deleted one by one, then all, comes back", () => {
    const text = "ab".repeat(600);
    const { seen, expected } = undoneAndRedone([
      (doc) => paragraph(doc, text),
      (doc) => {
        const { body } = byText(doc, text).state;
        for (let i = 0; i < 600; i++) body.delete(i, 1);
      },
      (doc) => byText(doc, "b".repeat(600)).state.body.delete(0, 600),
    ]);
    expect(seen).toStrictEqual(expected);
  });

  /** A text of 3000 letters, with a run each, and another text. */
  const longText = () => {
    const doc = textDoc({}, true);
    const [from, to] = [paragraph(doc).state.body, paragraph(doc).state.body];
    // Typed backwards: each letter is a run of its own.
    for (let i = 0; i < 3000; i++) from.insert(0, "abcdefghij".charAt(i % 10));
    doc.forceCommit();
    return { doc, from, to, text: from.get() };
  };

  test("a letter typed at its start, after its first letters moved away", () => {
    const { doc, from, to, text } = longText();
    from.moveTo(0, 1000, to, 0);
    doc.forceCommit();
    from.insert(0, "z");
    expect(texts(doc)).toStrictEqual([
      "z" + text.slice(1000),
      text.slice(0, 1000),
    ]);
  });

  test("a letter typed where letters in its middle moved away", () => {
    const { doc, from, to, text } = longText();
    from.moveTo(1000, 1000, to, 0);
    doc.forceCommit();
    from.insert(1000, "z");
    expect(texts(doc)).toStrictEqual([
      text.slice(0, 1000) + "z" + text.slice(2000),
      text.slice(1000, 2000),
    ]);
  });
});

describe("crdt(), two people who take turns very many times", () => {
  // Quadratic, it would take more than that.
  test(
    "have each edit, and a state of all of them, at once",
    { timeout: 6000 },
    () => {
      const { replica } = orderedServer((doc) => paragraph(doc), true);
      const docs = [replica(), replica()];
      // Each edit takes a clock between two of the other one.
      for (let i = 0; i < 40000; i++) {
        const batch = batchOf(docs[i % 2]!, () =>
          first(docs[i % 2]!).state.bold.set(i % 2 === 0),
        );
        docs[1 - (i % 2)]!.applyOperations(batch);
      }
      const { own, sent, loaded } = loading(docs[0]!);
      const other = new Doc(own);
      exchange([other, sent]);
      expect(JSON.stringify(other.toJSON())).toBe(
        JSON.stringify(loaded.toJSON()),
      );
    },
  );
});

describe("crdt(), a new document", () => {
  test("whose edits someone listens to does not write what they leave alone", () => {
    const toJSON = vi.fn((value: string) => value);
    const Photo = defineNode({
      type: "photo",
      state: { image: defineState({ fromJSON: String, toJSON }) },
    });
    const doc = new Doc({
      ...config,
      mode: crdt(),
      extensions: [{ nodes: [Photo, Paragraph] }],
    });
    doc.onChange(() => undefined);
    const photo = doc.createNode(Photo);
    photo.state.image.set("a photo");
    doc.root.append(photo);
    doc.forceCommit();
    toJSON.mockClear();
    paragraph(doc, "text");
    doc.forceCommit();
    expect(toJSON).not.toHaveBeenCalled();
  });

  test("does not take a node id generator with allNodes", () => {
    expect(
      () =>
        new Doc({
          type: "root",
          mode: crdt(),
          extensions: [{ nodes: [Paragraph] }],
          nodeIdGenerator: {
            generate: () => "ok-456",
            validate: () => true,
            allNodes: true,
          },
        }),
    ).toThrowError("In crdt(), node ids must be of the form session.clock.");
  });
});

describe("crdt(), ids of the session of the replica, which it did not make", () => {
  const sessionOf = (doc: Doc) => paragraph(doc).id.split(".")[0];

  /**
   * Two replicas of a paragraph that got the same session (see `NodeIds`):
   * the second applies what the first sends, and takes a new session.
   */
  function twins(edit: (doc: Doc) => void) {
    const { server, edit: editOf } = orderedServer(
      (doc) => paragraph(doc, "abc"),
      true,
    );
    const now = vi.spyOn(Date, "now").mockReturnValue(Date.now());
    // Not the session of `server`, which is of zeros: a load avoids that one.
    const random = vi
      .spyOn(crypto, "getRandomValues")
      .mockImplementation((array) => {
        if (array instanceof Uint32Array) array.fill(1);
        return array;
      });
    const replica = () => {
      const doc = Doc.fromJSON(
        { ...config, mode: crdt(), id: server.root.id },
        server.toJSON(),
      );
      doc.forceCommit();
      return doc;
    };
    const [docA, docB] = [replica(), replica()];
    now.mockRestore();
    random.mockRestore();
    for (const batch of editOf(docA, edit)) docB.applyOperations(batch);
    docB.forceCommit();
    expect(texts(docB)).toStrictEqual(texts(docA));
    expect(sessionOf(docB)).not.toBe(sessionOf(docA));
  }

  test("in letters typed", () => {
    twins((doc) => first(doc).state.body.insert(0, "xy"));
  });

  test("in a move of letters", () => {
    twins((doc) => {
      const { body } = first(doc).state;
      body.moveTo(2, 1, body, 0);
    });
  });

  test.each([
    ["in what another one loads, takes a new one", 1, false],
    ["that it made, in what another one loads, keeps it", 2, true],
  ])("%s", (_, session, isKept) => {
    const a = withSession(1, () => textDoc({}, true));
    const b = withSession(session, () => textDoc({ id: a.root.id }, true));
    const own = sessionOf(a);
    a.forceCommit();
    if (isKept) exchange([b, loading(a).sent]);
    for (let i = 0; i < 3; i++) paragraph(b);
    b.forceCommit();
    exchange([a, loading(b).sent]);
    expect(sessionOf(a) === own).toBe(isKept);
  });
});
