import { readFileSync } from "node:fs";
import {
  Doc,
  type DocConfig,
  type DocNode,
  type JsonDoc,
  type Operations,
  crdt,
  defineNode,
  string,
  text,
} from "@docukit/docnode";
import { describe, expect, test } from "vitest";
import { checkUndoManager, listening, reloaded } from "../utils.js";
import {
  Box,
  Paragraph,
  RootWithText,
  atOnce,
  batchOf,
  byText,
  config,
  exchange,
  first,
  inEveryOrder,
  namesOf,
  normalizing,
  orderedServer,
  paragraph,
  paragraphs,
  rootTextDoc,
  texts,
  textDoc,
  treeOf,
} from "./utils.js";

// Rare cases of `crdt()`: each test is one of them, with undo, redo and
// replicas that get the batches (see `checkUndoManager`).

const undoManager = { maxUndoSteps: 20, mergeInterval: 0 };

/** An empty document of `crdt()` with undo. */
const crdtDoc = () => textDoc({ undoManager }, true);

/** The config of a document with a text in its root, of `doc`'s id. */
const rootConfig = (doc: Doc) => ({
  type: "root",
  extensions: [{ nodes: [RootWithText, Paragraph] }],
  id: doc.root.id,
});

/** `doc` saved and loaded again, with undo. */
const withHistory = (doc: Doc) => {
  const loaded = Doc.fromJSON(
    { ...config, mode: crdt(), id: doc.root.id, undoManager },
    doc.toJSON(),
  );
  loaded.forceCommit();
  return loaded;
};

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

/** A paragraph with the text `text`, not in the document yet. */
const detached = (doc: Doc, text: string) => {
  const node = doc.createNode(Paragraph);
  node.state.body.insert(0, text);
  return node;
};

/** A box with a paragraph of the text `text`, at the end of the root. */
const boxWith = (doc: Doc, text: string) => {
  const box = doc.createNode(Box);
  box.append(detached(doc, text));
  doc.root.append(box);
};

/** Two boxes of one paragraph each, "x" and "y", then a paragraph "z". */
const twoBoxes = (doc: Doc) => {
  boxWith(doc, "x");
  boxWith(doc, "y");
  paragraph(doc, "z");
};

/** The paragraph with the text `text`, wherever it is. */
const paragraphOf = (doc: Doc, text: string) => {
  let found: DocNode | undefined;
  doc.root.descendants().forEach((node) => {
    if (node.is(Paragraph) && node.state.body.get() === text) found = node;
  });
  return found!;
};

/** The box of the paragraph with the text `text`. */
const boxOf = (doc: Doc, text: string) => paragraphOf(doc, text).parent!;

describe("crdt(), circles of moves", () => {
  test("two boxes put into each other at once: the newest move is cut", () => {
    const [a, b] = atOnce(
      twoBoxes,
      (doc) => boxOf(doc, "x").move(boxOf(doc, "y"), "append"),
      (doc) => boxOf(doc, "y").move(boxOf(doc, "x"), "append"),
    );
    // "z" hangs right after the box of "x", where B put it.
    expect(treeOf(a)).toStrictEqual([["y", ["x"], "z"]]);
    expect(a.toJSON()).toStrictEqual(b.toJSON());
  });

  test("a circle of three boxes, ended by a move made at the same time", () => {
    const setup = (doc: Doc) => {
      paragraph(doc, "v");
      twoBoxes(doc);
      boxWith(doc, "w");
    };
    const { replica, edit } = orderedServer(setup, true);
    const [a, b, c] = [replica(), replica(), replica()];
    const byA = edit(a, (doc) => {
      boxOf(doc, "x").move(boxOf(doc, "y"), "append");
      boxOf(doc, "y").move(boxOf(doc, "w"), "append");
    });
    const byB = edit(b, (doc) =>
      boxOf(doc, "w").move(boxOf(doc, "x"), "append"),
    );
    const byC = edit(c, (doc) =>
      boxOf(doc, "y").move(paragraphOf(doc, "v"), "after"),
    );
    exchange([a, byB], [b, byA]);
    // The cut goes to the start of the root, as the newest there.
    expect(treeOf(a)).toStrictEqual([["w", ["y", ["x"]]], "v", "z"]);
    expect(a.toJSON()).toStrictEqual(b.toJSON());
    // C's move ends the circle: the box of "w" goes back where B moved it.
    // C put "z" right after the box of "x", and it goes with it.
    exchange([a, byC], [b, byC], [c, [...byA, ...byB]]);
    expect(treeOf(a)).toStrictEqual(["v", ["y", ["x", ["w"]], "z"]]);
    expect(a.toJSON()).toStrictEqual(b.toJSON());
    expect(a.toJSON()).toStrictEqual(c.toJSON());
  });

  test("a move of a node of a circle of boxes keeps the cut where it is", () => {
    const { replica, edit } = orderedServer(twoBoxes, true);
    const [a, b] = [replica(), replica()];
    const byA = edit(a, (doc) =>
      boxOf(doc, "x").move(boxOf(doc, "y"), "append"),
    );
    const byB = edit(b, (doc) =>
      boxOf(doc, "y").move(boxOf(doc, "x"), "append"),
    );
    exchange([a, byB], [b, byA]);
    // The box of "x" moves in the box of "y", which the cut put in the root.
    const later = edit(a, (doc) =>
      boxOf(doc, "x").move(paragraphOf(doc, "y"), "before"),
    );
    expect(treeOf(a)).toStrictEqual([[["x"], "y", "z"]]);
    exchange([b, later]);
    expect(a.toJSON()).toStrictEqual(b.toJSON());
  });

  test("a move of a node of a circle of places keeps the cut where it is", () => {
    const setup = (doc: Doc) => {
      for (const text of ["p", "q", "r", "s"]) paragraph(doc, text);
    };
    const { replica, edit } = orderedServer(setup, true);
    const [a, b] = [replica(), replica()];
    // "p" right after "s", and "s" right after "p": a circle.
    const byA = edit(a, (doc) =>
      byText(doc, "p").move(byText(doc, "s"), "after"),
    );
    const byB = edit(b, (doc) =>
      byText(doc, "s").move(byText(doc, "p"), "after"),
    );
    exchange([a, byB], [b, byA]);
    // The cut "s" goes to the start, as the newest there.
    expect(texts(a)).toStrictEqual(["s", "p", "q", "r"]);
    const later = edit(a, (doc) =>
      byText(doc, "p").move(byText(doc, "r"), "after"),
    );
    expect(texts(a)).toStrictEqual(["s", "q", "r", "p"]);
    exchange([b, later]);
    expect(a.toJSON()).toStrictEqual(b.toJSON());
  });

  test("a move where a circle of places and one of boxes cross keeps both cuts where they are", () => {
    const setup = (doc: Doc) => {
      for (const text of ["p", "q", "r", "s"]) paragraph(doc, text);
    };
    const { server, replica, edit } = orderedServer(setup, true);
    const doc = replica();
    const [p, q, r] = nodesOf(doc).map((node) => node.id);
    // "r" after "p", and "p" after "r" in "q": a circle of places, cut at "p".
    // "q" goes in "p", which is in "q": one of boxes, cut at "q".
    const moves: Operations[] = [
      ["zz.A", 4, r!, 0, p!],
      ["zz.B", 4, p!, q!, r!],
      ["zz.C", 4, q!, p!],
    ];
    exchange([doc, moves]);
    const later = edit(doc, (doc) =>
      byText(doc, "s").move(byText(doc, "p"), "after"),
    );
    expect(inEveryOrder(server, [...moves, ...later])).toStrictEqual([
      doc.toJSON(),
    ]);
  });

  test("a move with two circles of boxes keeps both cuts where they are", () => {
    const setup = (doc: Doc) => {
      for (const text of ["p", "q", "r", "s", "t"]) paragraph(doc, text);
    };
    const { server, replica, edit } = orderedServer(setup, true);
    const [a, b] = [replica(), replica()];
    const into = (text: string, box: string) => (doc: Doc) =>
      byText(doc, text).move(byText(doc, box), "append");
    const byA = [...edit(a, into("p", "q")), ...edit(a, into("r", "s"))];
    const byB = [...edit(b, into("q", "p")), ...edit(b, into("s", "r"))];
    exchange([a, byB]);
    const before = namesOf(a, server);
    const later = edit(a, into("t", "p"));
    // B's move of "s" left "t" after "r".
    expect([before, namesOf(a, server)]).toStrictEqual([
      "s(r t) q(p)",
      "s(r) q(p(t))",
    ]);
    const byBoth = [...byA, ...byB, ...later];
    expect(inEveryOrder(server, byBoth)).toStrictEqual([a.toJSON()]);
  });

  test("a cut with a newer node before it keeps its place when another moves", () => {
    const setup = (doc: Doc) => {
      for (const text of ["p", "q", "r", "s"]) paragraph(doc, text);
    };
    const { replica, edit } = orderedServer(setup, true);
    const [a, b] = [replica(), replica()];
    const byA = edit(a, (doc) =>
      byText(doc, "p").move(byText(doc, "s"), "after"),
    );
    const byB = edit(b, (doc) =>
      byText(doc, "s").move(byText(doc, "p"), "after"),
    );
    exchange([a, byB], [b, byA]);
    // "n" goes to the start, before the cut "s".
    const later = [
      ...edit(a, (doc) => doc.root.prepend(detached(doc, "n"))),
      ...edit(a, (doc) => byText(doc, "q").move(byText(doc, "r"), "after")),
    ];
    expect(texts(a)).toStrictEqual(["n", "s", "p", "r", "q"]);
    exchange([b, later]);
    expect(a.toJSON()).toStrictEqual(b.toJSON());
  });

  test("a box put into a paragraph and deleted, while the paragraph goes into it", () => {
    const [a, b] = atOnce(
      (doc) => {
        boxWith(doc, "x");
        paragraph(doc, "y");
      },
      (doc) => {
        const box = boxOf(doc, "x");
        box.move(byText(doc, "y"), "append");
        box.delete();
      },
      (doc) => byText(doc, "y").move(boxOf(doc, "x"), "append"),
    );
    // The box hangs in "y" and "y" in the box. The circle is cut at "y",
    // which stays in the document: nothing typed is lost.
    expect(treeOf(a)).toStrictEqual(["y"]);
    expect(a.toJSON()).toStrictEqual(b.toJSON());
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
    // Each moves "x" after "l", and then puts a node right after "l": it
    // hangs before "x", which the transaction linked there. A takes an id
    // first, so "n" is newer than the move of "p", made after its own.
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
    expect(texts(b)).toStrictEqual(["l", "n", "q", "p", "x", "j"]);
    expect(a.toJSON()).toStrictEqual(b.toJSON());
  });
});

describe("crdt(), a stored document", () => {
  test("of nodes without texts: a replica that loads it makes newer moves", () => {
    const setup = (doc: Doc) => {
      for (let i = 0; i < 4; i++) doc.root.append(doc.createNode(Box));
    };
    const { replica, edit } = orderedServer(setup, true);
    const [a, b] = [replica(), replica()];
    const moved = a.root.last!.id;
    exchange([b, edit(a, (doc) => doc.root.last!.move(doc.root, "prepend"))]);
    expect(a.root.first!.id).toBe(moved);
    expect(b.toJSON()).toStrictEqual(a.toJSON());
  });

  test("of ordered() does not load, if it has nodes or letters", () => {
    const refused =
      "A stored document of ordered() does not load in crdt(): every copy of a document must use the same mode.";
    const doc = textDoc();
    paragraph(doc);
    doc.forceCommit();
    const load = () =>
      Doc.fromJSON({ ...config, mode: crdt(), id: doc.root.id }, doc.toJSON());
    expect(load).toThrowError(refused);
    const titled = rootTextDoc();
    if (titled.root.is(RootWithText)) titled.root.state.title.insert(0, "T");
    titled.forceCommit();
    const withTitle = { ...rootConfig(titled), mode: crdt() };
    expect(() => Doc.fromJSON(withTitle, titled.toJSON())).toThrowError(
      refused,
    );
  });

  test("does not load in ordered(), which would lose its links", () => {
    const doc = textDoc({}, true);
    paragraph(doc, "ab");
    doc.forceCommit();
    expect(() =>
      Doc.fromJSON({ ...config, id: doc.root.id }, doc.toJSON()),
    ).toThrowError(
      "A stored document of crdt() does not load in ordered(): every copy of a document must use the same mode.",
    );
  });

  test("of ordered() without nodes or letters loads", () => {
    const doc = textDoc();
    doc.forceCommit();
    const loaded = Doc.fromJSON(
      { ...config, mode: crdt(), id: doc.root.id },
      doc.toJSON(),
    );
    loaded.forceCommit();
    paragraph(loaded, "ab");
    loaded.forceCommit();
    expect(texts(reloaded(loaded))).toStrictEqual(["ab"]);
  });

  test("keeps the batches that wait, also with nothing else in it", () => {
    const { replica } = orderedServer(() => undefined, true);
    const [author, other] = [replica(), replica()];
    const insert = batchOf(author, () => paragraph(author, "a"));
    const remove = batchOf(author, () => author.root.first!.delete());
    exchange([other, [remove]]);
    const loaded = reloaded(other);
    exchange([loaded, [insert]]);
    expect(texts(loaded)).toStrictEqual([]);
    expect(loaded.toJSON()).toStrictEqual(author.toJSON());
  });

  test("of nodes whose ids are not session.clock does not load", () => {
    let made = 0;
    const generate = () => `user-${made++}`;
    const doc = textDoc({
      nodeIdGenerator: { generate, validate: () => true, allNodes: true },
    });
    paragraph(doc, "ab");
    doc.forceCommit();
    // A generator that takes any id, only for the root.
    const nodeIdGenerator = { generate, validate: () => true };
    const load = () =>
      Doc.fromJSON(
        { ...config, mode: crdt(), id: doc.root.id, nodeIdGenerator },
        doc.toJSON(),
      );
    expect(load).toThrowError(
      "A document of crdt() needs node ids of the form session.clock, not 'user-1'.",
    );
  });
});

describe("crdt(), an abort", () => {
  test.each([
    ["ordered", false],
    ["crdt", true],
  ])(
    "in %s, leaves a node that it made with what was typed in it, not what was moved there",
    (_, isCrdt) => {
      const doc = textDoc({}, isCrdt);
      const old = paragraph(doc, "old");
      doc.forceCommit();
      const before = doc.toJSON();
      const [typed, moved] = [paragraph(doc, "abc"), paragraph(doc)];
      typed.state.body.insert(3, "d");
      typed.state.title.set("t");
      old.state.body.moveTo(1, 2, moved.state.body, 0);
      doc.abort();
      expect(doc.toJSON()).toStrictEqual(before);
      // The app inserts them again.
      doc.root.append(typed, moved);
      doc.forceCommit();
      expect(typed.state.title.get()).toBe("t");
      expect(texts(doc)).toStrictEqual(["old", "abcd", ""]);
      expect(texts(reloaded(doc))).toStrictEqual(["old", "abcd", ""]);
    },
  );

  test("of a move of letters puts them back", () => {
    const doc = crdtDoc();
    const [a, b] = [paragraph(doc, "ab"), paragraph(doc, "cd")];
    doc.forceCommit();
    a.state.body.moveTo(0, 1, b.state.body, 1);
    doc.abort();
    expect(texts(doc)).toStrictEqual(["ab", "cd"]);
    expect(texts(reloaded(doc))).toStrictEqual(["ab", "cd"]);
  });

  test("of letters typed backwards at the start of a text drops them all", () => {
    const doc = crdtDoc();
    const body = paragraph(doc).state.body;
    doc.forceCommit();
    // "a", then "b" and "c" right before it: they hang before "a".
    body.insert(0, "a");
    body.insert(0, "b");
    body.insert(0, "c");
    expect(body.get()).toBe("cba");
    doc.abort();
    expect(texts(doc)).toStrictEqual([""]);
    expect(texts(reloaded(doc))).toStrictEqual([""]);
  });
});

describe("crdt(), the history of the undo", () => {
  test("of a value of the root, whose id is not session.clock", () => {
    const Root = defineNode({ type: "root", state: { name: string("") } });
    const own = { type: "root", mode: crdt(), undoManager };
    const doc = new Doc({ ...own, extensions: [{ nodes: [Root] }] });
    doc.forceCommit();
    if (doc.root.is(Root)) doc.root.state.name.set("a");
    doc.forceCommit();
    // An inverse that names no id of a session has no head: only its mark.
    const [inverse] = doc.undoManager.exportHistory().undoStack;
    expect(inverse!.operations[0]).toBe("~");
  });

  test("of a value of the root, saved and loaded again", () => {
    const Root = defineNode({ type: "root", state: { name: string("") } });
    const doc = new Doc({
      type: "root",
      mode: crdt(),
      extensions: [{ nodes: [Root] }],
    });
    doc.forceCommit();
    if (doc.root.is(Root)) doc.root.state.name.set("a");
    doc.forceCommit();
    const loaded = reloaded(doc);
    expect(loaded.toJSON()).toStrictEqual(doc.toJSON());
    expect(loaded.root.is(Root) && loaded.root.state.name.get()).toBe("a");
  });

  test("moved to another document undoes a value set before an undone delete", () => {
    const doc = crdtDoc();
    const node = paragraph(doc, "a");
    doc.forceCommit();
    node.state.title.set("changed");
    doc.forceCommit();
    node.delete();
    doc.forceCommit();
    doc.undoManager.undo();
    doc.forceCommit();
    const history = doc.undoManager.exportHistory();
    const other = withHistory(doc);
    other.undoManager.importHistory(history);
    doc.undoManager.undo();
    other.undoManager.undo();
    doc.forceCommit();
    other.forceCommit();
    const titles = (of: Doc) => paragraphs(of).map((p) => p.state.title.get());
    expect(titles(doc)).toStrictEqual([""]);
    expect(titles(other)).toStrictEqual(titles(doc));
    expect(texts(other)).toStrictEqual(texts(doc));
  });

  test("of the delete of a text with letters that came back", () => {
    const doc = crdtDoc();
    const node = paragraph(doc, "abc");
    doc.forceCommit();
    node.state.body.delete(1, 1);
    doc.forceCommit();
    doc.undoManager.undo();
    node.delete();
    doc.forceCommit();
    const history = doc.undoManager.exportHistory();
    const other = withHistory(doc);
    other.undoManager.importHistory(history);
    other.undoManager.undo();
    expect(texts(other)).toStrictEqual(["abc"]);
  });
});

describe("crdt(), a node in a box that others deleted", () => {
  test("undone and redone, every replica saves the same", () => {
    const { replica, edit } = orderedServer((doc) => boxWith(doc, "x"), true);
    const [a, b] = [replica({ undoManager }), replica({ undoManager })];
    const deleted = edit(a, (doc) => boxOf(doc, "x").delete());
    // At the same time, B puts a new paragraph "y" into the box.
    const put = edit(b, (doc) =>
      paragraph(doc, "y").move(boxOf(doc, "x"), "append"),
    );
    exchange([a, put], [b, deleted]);
    // The undo takes "y" out of the deleted box and deletes it: the others
    // keep its text, and so does B. The redo puts it back in the deleted box,
    // where it is not seen.
    const undone = edit(b, (doc) => doc.undoManager.undo());
    const redone = edit(b, (doc) => doc.undoManager.redo());
    exchange([a, [...undone, ...redone]]);
    expect(texts(b)).toStrictEqual([]);
    expect(a.toJSON()).toStrictEqual(b.toJSON());
  });
});

/** The children of `doc`'s root. */
const nodesOf = (doc: Doc) => {
  const nodes: DocNode[] = [];
  doc.root.children().forEach((node) => nodes.push(node));
  return nodes;
};

/** The texts of the paragraphs of `doc`'s root. */
const bodiesOf = (doc: Doc) =>
  nodesOf(doc).map((node) => (node as DocNode<typeof Paragraph>).state.body);

/** Three empty paragraphs. */
const threeParagraphs = (doc: Doc) => {
  for (let i = 0; i < 3; i++) paragraph(doc);
};

describe("crdt(), batches out of order", () => {
  test("a delete of a range waits for every node in it", () => {
    const { replica } = orderedServer(threeParagraphs, true);
    const [author, other] = [replica(), replica()];
    const [a, b, c] = nodesOf(author).map((node) =>
      batchOf(author, () => node.insertBefore(author.createNode(Paragraph))),
    );
    const d = batchOf(author, () =>
      author.root.first!.to(author.root.last!).delete(),
    );
    exchange([other, [a!, c!, d, b!]]);
    expect(texts(author)).toStrictEqual([]);
    expect(other.toJSON()).toStrictEqual(author.toJSON());
  });

  test("a delete of letters waits for every letter in it", () => {
    const { replica } = orderedServer(threeParagraphs, true);
    const [author, other] = [replica(), replica()];
    const [one, two] = bodiesOf(author);
    // "a", "b" and "c" have clocks one after the other. "b" is typed in
    // another text and moved between the others: the insert of "c" does not
    // name it.
    const [a, b, c, move] = [
      batchOf(author, () => one!.insert(0, "a")),
      batchOf(author, () => two!.insert(0, "b")),
      batchOf(author, () => one!.insert(1, "c")),
      batchOf(author, () => two!.moveTo(0, 1, one!, 1)),
    ];
    const d = batchOf(author, () => one!.delete(0, 3));
    exchange([other, [a, c, d, b, move]]);
    expect(texts(author)).toStrictEqual(["", "", ""]);
    expect(other.toJSON()).toStrictEqual(author.toJSON());
  });

  test("a move of letters waits for every letter in it", () => {
    const { server, replica } = orderedServer(threeParagraphs, true);
    const [author, older, newer] = [replica(), replica(), replica()];
    const [one, two] = bodiesOf(author);
    const typed = ["a", "bc"].map((letters) =>
      batchOf(author, () => one!.insert(one!.length, letters)),
    );
    exchange([older, typed], [newer, [typed[0]!]]);
    // Others move "bc", before the author moves all three, and "a", after.
    const [from, , to] = bodiesOf(older);
    const moveBc = batchOf(older, () => from!.moveTo(1, 2, to!, 0));
    const more = batchOf(author, () => two!.insert(0, "123456789"));
    const moveAll = batchOf(author, () => one!.moveTo(0, 3, two!, 9));
    const late = bodiesOf(newer);
    const longer = batchOf(newer, () => late[2]!.insert(0, "x".repeat(30)));
    const moveA = batchOf(newer, () => late[0]!.moveTo(0, 1, late[2]!, 0));
    const batches = [typed[1]!, moveBc, moveAll, moveA];
    for (const batch of [typed[0]!, more, longer])
      server.applyOperations(batch);
    expect(inEveryOrder(server, batches)).toHaveLength(1);
  });

  test("two moves that put letters after what was typed before them", () => {
    const { server, replica } = orderedServer((doc) => {
      for (const letters of ["ab", "cde", ""]) paragraph(doc, letters);
    }, true);
    const [one, other] = [replica(), replica()];
    const [ab, cde, empty] = bodiesOf(one);
    const mine = [
      batchOf(one, () => cde!.moveTo(1, 2, empty!, 0)),
      batchOf(one, () => empty!.insert(0, "xy")),
      batchOf(one, () => ab!.moveTo(1, 1, empty!, 2)),
    ];
    expect(texts(one)).toStrictEqual(["a", "c", "xybde"]);
    // At the same time: "cde" goes after "b", and so after itself.
    const [first, second] = bodiesOf(other);
    const theirs = [
      batchOf(other, () => first!.insert(2, "z")),
      batchOf(other, () => second!.moveTo(0, 3, first!, 3)),
    ];
    expect(texts(other)).toStrictEqual(["abzcde", "", ""]);
    expect(inEveryOrder(server, [...mine, ...theirs])).toHaveLength(1);
  });

  test("a move of letters that comes before one of them", () => {
    const { replica } = orderedServer(threeParagraphs, true);
    const [author, mover, other] = [replica(), replica(), replica()];
    const [one, , three] = bodiesOf(author);
    const typed = ["a", "b", "c"].map((letter, i) =>
      batchOf(author, () => one!.insert(i, letter)),
    );
    exchange([mover, typed]);
    // "b" goes elsewhere, at the same time as the move of all three.
    const [, two] = bodiesOf(mover);
    const moveB = batchOf(mover, () =>
      bodiesOf(mover)[0]!.moveTo(1, 1, two!, 0),
    );
    // Letters that make the clock of the author newer.
    const later = batchOf(author, () => three!.insert(0, "xxxxxxxx"));
    const moveAll = batchOf(author, () => one!.moveTo(0, 3, three!, 0));
    exchange([author, [moveB]], [mover, [later, moveAll]]);
    const [a, b, c] = typed;
    exchange([other, [a!, later, moveAll, moveB, b!, c!]]);
    expect(texts(other)).toStrictEqual(["", "", "abcxxxxxxxx"]);
    expect(mover.toJSON()).toStrictEqual(author.toJSON());
    expect(other.toJSON()).toStrictEqual(author.toJSON());
  });
});

/**
 * A random session of replicas, as `fixtures/crdtFuzz27871.json` keeps
 * it: the start, every batch, and for each replica the batches it got (its
 * own too) in the order it got them, `-1` where it was saved and loaded.
 */
/** `doc` saved and loaded again, with `options`. */
const reloadedWith = (doc: Doc, options: Partial<DocConfig>) =>
  Doc.fromJSON(
    { ...config, mode: crdt(), id: doc.root.id, ...options },
    doc.toJSON(),
  );

/** One paragraph, then its title: a value newer than its insert. */
const titled = (doc: Doc) => {
  paragraph(doc);
  doc.forceCommit();
  first(doc).state.title.set("orig");
};

describe("crdt(), a load", () => {
  test("an edit right after it is newer than what it loaded", () => {
    const { replica, edit } = orderedServer(titled, true);
    const a = replica();
    const sent: Operations[] = [];
    const listen = listening({ ...config, mode: crdt() }, ({ operations }) =>
      sent.push(operations),
    );
    const b = Doc.fromJSON({ ...listen, id: a.root.id }, a.toJSON());
    first(b).state.bold.set(true);
    b.forceCommit();
    exchange(
      [a, sent],
      [b, edit(a, (doc) => first(doc).state.title.set("new"))],
    );
    expect(first(b).state.title.get()).toBe("new");
    expect(b.toJSON()).toStrictEqual(a.toJSON());
  });

  test("what normalize changes in it is newer than what it loaded", () => {
    const { replica } = orderedServer(titled, true);
    const a = replica();
    const sent: Operations[] = [];
    const fixed = normalizing((doc) => {
      const node = doc.root.first;
      if (node?.is(Paragraph) && node.state.title.get() === "orig")
        node.state.title.set("fixed");
    });
    const listen = listening({ ...config, mode: crdt(), ...fixed }, (event) =>
      sent.push(event.operations),
    );
    const b = Doc.fromJSON({ ...listen, id: a.root.id }, a.toJSON());
    exchange([a, sent]);
    expect(first(a).state.title.get()).toBe("fixed");
    expect(b.toJSON()).toStrictEqual(a.toJSON());
  });

  test("what normalize changes in it is newer than the stamps of its links", () => {
    const a = textDoc({}, true);
    const node = paragraph(a);
    a.forceCommit();
    for (const title of ["one", "two", "three", "four"]) {
      node.state.title.set(title);
      a.forceCommit();
    }
    const sent: Operations[] = [];
    const fixed = normalizing((doc) => {
      const node = doc.root.first;
      if (node?.is(Paragraph) && node.state.title.get() === "four")
        node.state.title.set("fixed");
    });
    const listen = listening({ ...config, mode: crdt(), ...fixed }, (event) =>
      sent.push(event.operations),
    );
    const b = Doc.fromJSON({ ...listen, id: a.root.id }, a.toJSON());
    exchange([a, sent]);
    expect(first(a).state.title.get()).toBe("fixed");
    expect(JSON.stringify(a.toJSON())).toBe(JSON.stringify(b.toJSON()));
  });

  test("with an edit of normalize does not set again what it loaded", () => {
    const { replica, edit } = orderedServer(titled, true);
    const a = replica();
    const stale = a.toJSON();
    const renamed = edit(a, (doc) => first(doc).state.title.set("new"));
    // B loads the document as it was before, and normalize makes it bold.
    const bold = normalizing((doc) => {
      const node = doc.root.first;
      if (node?.is(Paragraph) && !node.state.bold.get())
        node.state.bold.set(true);
    });
    const sent: Operations[] = [];
    const listen = listening({ ...config, mode: crdt(), ...bold }, (event) =>
      sent.push(event.operations),
    );
    const b = Doc.fromJSON({ ...listen, id: a.root.id }, stale);
    exchange([a, sent], [b, renamed]);
    expect(first(a).state.title.get()).toBe("new");
    expect(b.toJSON()).toStrictEqual(a.toJSON());
  });

  test("with a delete of normalize sends only the delete", () => {
    const { replica, edit } = orderedServer((doc) => {
      paragraph(doc, "keep").state.title.set("keep");
      paragraph(doc, "drop").state.title.set("drop");
    }, true);
    const a = replica();
    const stale = a.toJSON();
    const renamed = edit(a, (doc) => first(doc).state.title.set("new"));
    const dropped = normalizing((doc) => {
      const node = doc.root.last;
      if (node?.is(Paragraph) && node.state.title.get() === "drop")
        node.delete();
    });
    const sent: Operations[] = [];
    const listen = listening({ ...config, mode: crdt(), ...dropped }, (event) =>
      sent.push(event.operations),
    );
    const b = Doc.fromJSON({ ...listen, id: a.root.id }, stale);
    exchange([a, sent], [b, renamed]);
    expect(texts(a)).toStrictEqual(["keep"]);
    expect(first(a).state.title.get()).toBe("new");
    expect(b.toJSON()).toStrictEqual(a.toJSON());
  });

  test("drops the links of what normalize made before it", () => {
    // Before the load, normalize puts a paragraph in the empty document.
    const options = normalizing((doc) => {
      if (!doc.root.first) paragraph(doc, "new");
    });
    const { replica, edit } = orderedServer((doc) => {
      paragraph(doc, "a");
      paragraph(doc, "b");
    }, true);
    const a = replica(options);
    let b = replica(options);
    for (let i = 0; i < 3; i++) b = reloadedWith(b, options);
    exchange([b, edit(a, (doc) => doc.root.last!.move(doc.root, "prepend"))]);
    expect(texts(b)).toStrictEqual(["b", "a"]);
    expect(b.toJSON()).toStrictEqual(a.toJSON());
  });
});

describe("crdt(), values of others", () => {
  test("set and set back by normalize, in any order", () => {
    // A bold paragraph whose text is "one" gets its title set and set back,
    // and is not bold.
    const options = normalizing((doc) => {
      const node = doc.root.first;
      if (!node?.is(Paragraph)) return;
      const { body, bold, title } = node.state;
      if (!bold.get() || body.get() !== "one") return;
      const old = title.get();
      title.set("tmp");
      title.set(old);
      bold.set(false);
    });
    const { replica, edit } = orderedServer((doc) => paragraph(doc), true);
    const [a, b] = [replica(options), replica(options)];
    const [title, bold] = edit(a, (doc) => {
      first(doc).state.title.set("X");
      doc.forceCommit();
      first(doc).state.bold.set(true);
    });
    const typed = edit(b, (doc) => first(doc).state.body.insert(0, "one"));
    const normalized = edit(b, (doc) => doc.applyOperations(bold!));
    exchange([a, [...normalized, ...typed]], [b, [title!]]);
    expect(first(b).state.title.get()).toBe("X");
    expect(b.toJSON()).toStrictEqual(a.toJSON());
  });

  test("go back if normalize throws after them, with its own", () => {
    const options = normalizing((doc) => {
      const [node, last] = [doc.root.first, doc.root.last];
      if (!node?.is(Paragraph) || node.state.title.get() !== "bad") return;
      node.state.title.set("fixed");
      node.state.bold.set(true);
      if (last?.is(Paragraph)) last.state.bold.set(true);
      throw new Error("normalize fails");
    });
    const { replica, edit } = orderedServer((doc) => {
      paragraph(doc);
      paragraph(doc);
    }, true);
    const [a, b] = [replica(), replica(options)];
    const saved = b.toJSON();
    const [bad] = edit(a, (doc) => first(doc).state.title.set("bad"));
    expect(() => b.applyOperations(bad!)).toThrowError("normalize fails");
    expect(b.toJSON()).toStrictEqual(saved);
  });

  test("have their previous value in getPrev", () => {
    const { replica, edit } = orderedServer((doc) => paragraph(doc), true);
    const [a, b] = [replica(), replica()];
    const prevs: unknown[] = [];
    b.onChange(() => prevs.push(first(b).state.title.getPrev()));
    exchange([b, edit(a, (doc) => first(doc).state.title.set("new"))]);
    expect(prevs).toStrictEqual([[true, ""]]);
  });

  test("of a ghost are stored in the order of their keys", () => {
    const { replica, edit } = orderedServer((doc) => {
      const [full, empty] = [doc.createNode(Box), doc.createNode(Box)];
      full.append(doc.createNode(Paragraph));
      doc.root.append(full, empty);
    }, true);
    const [a, b, c] = [replica(), replica(), replica()];
    const inBox = (doc: Doc) => doc.root.first!.first!;
    const set = (key: "title" | "bold") => (doc: Doc) => {
      const node = inBox(doc);
      if (!node.is(Paragraph)) return;
      if (key === "title") node.state.title.set("t");
      else node.state.bold.set(true);
    };
    const [title, bold] = [edit(a, set("title")), edit(a, set("bold"))];
    // The paragraph goes into the empty box, which is deleted at the same time.
    const moved = edit(b, (doc) => inBox(doc).move(doc.root.last!, "append"));
    const deleted = edit(c, (doc) => doc.root.last!.delete());
    // Each one gets the values in another order, then the move and the delete.
    const [one, two] = [replica(), replica()];
    exchange([one, [...title, ...bold, ...moved, ...deleted]]);
    exchange([two, [...bold, ...title, ...moved, ...deleted]]);
    // The same text: an equal object with its keys in another order is not.
    expect(JSON.stringify(two.toJSON())).toBe(JSON.stringify(one.toJSON()));
  });
});

describe("crdt(), inverse operations", () => {
  test("do not apply: the undo manager undoes", () => {
    const doc = crdtDoc();
    paragraph(doc, "ab");
    doc.forceCommit();
    const inverses: Operations[] = [];
    doc.onChange(({ inverseOperations }) => inverses.push(inverseOperations));
    doc.root.first!.delete();
    doc.forceCommit();
    expect(() => doc.applyOperations(inverses[0]!)).toThrowError(
      "In crdt(), inverseOperations cannot be applied: undo with doc.undoManager.",
    );
    doc.undoManager.undo();
    expect(texts(doc)).toStrictEqual(["ab"]);
  });
});

describe("crdt(), a text key with a ^", () => {
  test("reaches the others", () => {
    const Hat = defineNode({ type: "hat", state: { "a^b": text() } });
    const hats = { type: "root", mode: crdt(), extensions: [{ nodes: [Hat] }] };
    const a = new Doc(hats);
    const hat = a.createNode(Hat);
    a.root.append(hat);
    a.forceCommit();
    const b = Doc.fromJSON({ ...hats, id: a.root.id }, a.toJSON());
    exchange([b, [batchOf(a, () => hat.state["a^b"].insert(0, "x"))]]);
    expect(b.toJSON()).toStrictEqual(a.toJSON());
  });
});

type Session = {
  rootId: string;
  start: JsonDoc;
  batches: Operations[];
  orders: number[][];
};

describe("crdt(), a random session of replicas", () => {
  // A repair in a move names a letter that is gone on some replicas: the
  // move goes on without it.
  test("ends the same in the order each replica got the batches", () => {
    const file = new URL("fixtures/crdtFuzz27871.json", import.meta.url);
    const session = JSON.parse(readFileSync(file, "utf8")) as Session;
    const load = (json: JsonDoc) => {
      const doc = Doc.fromJSON(
        { ...config, mode: crdt(), id: session.rootId },
        json,
      );
      doc.forceCommit();
      return doc;
    };
    const ends = session.orders.map((order) => {
      let doc = load(session.start);
      for (const at of order)
        if (at < 0) doc = load(doc.toJSON());
        else {
          doc.applyOperations(session.batches[at]!);
          doc.forceCommit();
        }
      return doc.toJSON();
    });
    for (const end of ends) expect(end).toStrictEqual(ends[0]);
  });
});
