import { readFileSync } from "node:fs";
import {
  Doc,
  type DocNode,
  type JsonDoc,
  type Operations,
  crdt,
  defineNode,
  string,
} from "@docukit/docnode";
import { describe, expect, test } from "vitest";
import { checkUndoManager, reloaded } from "../utils.js";
import {
  Box,
  Paragraph,
  RootWithText,
  atOnce,
  batchOf,
  byText,
  config,
  exchange,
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
    expect(treeOf(a)).toStrictEqual(["v", "z", ["w", ["y", ["x"]]]]);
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
    // "p" right before "s", and "s" right before "p": a circle.
    const byA = edit(a, (doc) =>
      byText(doc, "p").move(byText(doc, "s"), "before"),
    );
    const byB = edit(b, (doc) =>
      byText(doc, "s").move(byText(doc, "p"), "before"),
    );
    exchange([a, byB], [b, byA]);
    expect(texts(a)).toStrictEqual(["q", "r", "p", "s"]);
    const later = edit(a, (doc) =>
      byText(doc, "p").move(byText(doc, "s"), "after"),
    );
    expect(texts(a)).toStrictEqual(["q", "r", "s", "p"]);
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
      nodeIdGenerator: { generate, validate: () => true },
    });
    paragraph(doc, "ab");
    doc.forceCommit();
    // A generator that takes any id, with a time for the new ones.
    const nodeIdGenerator = {
      generate,
      validate: () => true,
      extractTime: () => 0,
    };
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
  test("of a move of letters puts them back", () => {
    const doc = crdtDoc();
    const [a, b] = [paragraph(doc, "ab"), paragraph(doc, "cd")];
    doc.forceCommit();
    a.state.body.moveTo(0, 1, b.state.body, 1);
    doc.abort();
    expect(texts(doc)).toStrictEqual(["ab", "cd"]);
    expect(texts(reloaded(doc))).toStrictEqual(["ab", "cd"]);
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
    // An inverse that names no id of a session has no head.
    const [inverse] = doc.undoManager.exportHistory().undoStack;
    expect(inverse!.operations[0]).toBe("");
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
