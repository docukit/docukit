import {
  type ChangeEvent,
  Doc,
  type DocConfig,
  type DocNode,
  type Json,
  type JsonDoc,
  type Operations,
  crdt,
  defineNode,
  defineState,
  number,
  ordered,
  string,
  text,
} from "@docukit/docnode";
import { describe, expect, test, vi } from "vitest";
import { checkUndoManager, listening, reloaded } from "../utils.js";
import {
  Box,
  Paragraph,
  RootWithText,
  atOnce,
  batchOf,
  batchesOf,
  byText,
  config,
  exchange,
  errorsOf,
  failingNormalize,
  first,
  inEveryOrder,
  loading,
  namesOf,
  normalizing,
  orderedServer,
  paragraph,
  paragraphs,
  rootTextDoc,
  texts,
  textDoc,
  thrownBy,
  treeOf,
} from "../text/utils.js";
import { checkLinks } from "./fuzz/trees/utils.js";

// Rare cases of `crdt()`: each test is one of them, with undo, redo and
// replicas that get the batches (see `checkUndoManager`).

const undoManager = { maxUndoSteps: 20, mergeInterval: 0 };

const NamedRoot = defineNode({ type: "root", state: { name: string("") } });

/** An empty document of `crdt()` with undo. */
const crdtDoc = () => textDoc({ undoManager }, true);

/** The config of a document with a text in its root, of `doc`'s id. */
const rootConfig = (doc: Doc) => ({
  type: "root",
  extensions: [{ nodes: [RootWithText, Paragraph] }],
  id: doc.root.id,
});

/** `doc` saved and loaded again, with undo. */
const withHistory = (doc: Doc, mergeInterval = 0) => {
  const undo = { ...undoManager, mergeInterval };
  const loaded = Doc.fromJSON(
    { ...config, mode: crdt(), id: doc.root.id, undoManager: undo },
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

describe("crdt(), a long row of nodes, each one after the one before", () => {
  const at = (doc: Doc, index: number) => paragraphs(doc)[index]!;
  const last = (doc: Doc) => doc.root.last!;
  type Move = (doc: Doc) => void;
  test.each<[string, string, ...Move[]]>([
    [
      "two people move the same node to its end",
      "0 2-39 1",
      (doc) => at(doc, 1).move(last(doc), "after"),
      (doc) => at(doc, 1).move(last(doc), "after"),
    ],
    [
      "one moves a node away, and another puts one before it",
      "0 x 2-39 1",
      (doc) => at(doc, 1).move(last(doc), "after"),
      (doc) => {
        const node = doc.createNode(Paragraph);
        node.state.body.set("x");
        at(doc, 0).insertAfter(node);
      },
    ],
    [
      "one moves its second half to its start",
      "0 20-39 1-19",
      (doc) => at(doc, 20).to(last(doc)).move(at(doc, 0), "after"),
    ],
    [
      "one moves its first half towards its end",
      "20-25 0-19 26-39",
      (doc) => at(doc, 0).to(at(doc, 19)).move(at(doc, 25), "after"),
    ],
  ])("%s", (_, expected, ...edits) => {
    const { server, replica, edit } = orderedServer((doc) => {
      for (let i = 0; i < 40; i++) paragraph(doc, String(i));
    }, true);
    const batches = edits.flatMap((move) => edit(replica(), move));
    expect(inEveryOrder(server, batches)).toHaveLength(1);
    for (const batch of batches) server.applyOperations(batch);
    // "2-39" is each number from 2 to 39.
    const all = expected.split(" ").flatMap((part) => {
      const [from, to] = part.split("-").map(Number);
      return to === undefined
        ? [part]
        : Array.from({ length: to - from! + 1 }, (_, i) => String(from! + i));
    });
    expect(texts(server)).toStrictEqual(all);
  });

  test("put before another node, goes after it", () => {
    const row = Array.from({ length: 20 }, (_, i) => String(i));
    const { server, replica, edit } = orderedServer((doc) => {
      const end = paragraph(doc, "end");
      for (const value of row) paragraph(doc, value).move(end, "before");
    }, true);
    const batches = edit(replica(), (doc) =>
      at(doc, 0).to(at(doc, 19)).move(last(doc), "after"),
    );
    for (const batch of batches) server.applyOperations(batch);
    expect(texts(server)).toStrictEqual(["end", ...row]);
  });
});

describe("crdt(), circles of moves", () => {
  test("two boxes put into each other at once: the newest move does not count", () => {
    const [a, b] = atOnce(
      twoBoxes,
      (doc) => boxOf(doc, "x").move(boxOf(doc, "y"), "append"),
      (doc) => boxOf(doc, "y").move(boxOf(doc, "x"), "append"),
    );
    expect(treeOf(a)).toStrictEqual([["y", ["x"]], "z"]);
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
    // The newest move does not count: "w" stays.
    expect(treeOf(a)).toStrictEqual(["v", "z", ["w", ["y", ["x"]]]]);
    expect(a.toJSON()).toStrictEqual(b.toJSON());
    // C's move ends the circle: the box of "w" goes where B moved it.
    exchange([a, byC], [b, byC], [c, [...byA, ...byB]]);
    expect(treeOf(a)).toStrictEqual(["v", ["y", ["x", ["w"]]], "z"]);
    expect(a.toJSON()).toStrictEqual(b.toJSON());
    expect(a.toJSON()).toStrictEqual(c.toJSON());
  });

  test("a move of a node of a circle of boxes keeps the others where they are", () => {
    const { replica, edit } = orderedServer(twoBoxes, true);
    const [a, b] = [replica(), replica()];
    const byA = edit(a, (doc) =>
      boxOf(doc, "x").move(boxOf(doc, "y"), "append"),
    );
    const byB = edit(b, (doc) =>
      boxOf(doc, "y").move(boxOf(doc, "x"), "append"),
    );
    exchange([a, byB], [b, byA]);
    // The box of "x" moves in the box of "y", which stayed in the root.
    const later = edit(a, (doc) =>
      boxOf(doc, "x").move(paragraphOf(doc, "y"), "before"),
    );
    expect(treeOf(a)).toStrictEqual([[["x"], "y"], "z"]);
    exchange([b, later]);
    expect(a.toJSON()).toStrictEqual(b.toJSON());
  });

  test("a move of one of two nodes put after each other keeps the other where it is", () => {
    const setup = (doc: Doc) => {
      for (const text of ["p", "q", "r", "s"]) paragraph(doc, text);
    };
    const { replica, edit } = orderedServer(setup, true);
    const [a, b] = [replica(), replica()];
    // "p" right after "s", and "s" right after "p".
    const byA = edit(a, (doc) =>
      byText(doc, "p").move(byText(doc, "s"), "after"),
    );
    const byB = edit(b, (doc) =>
      byText(doc, "s").move(byText(doc, "p"), "after"),
    );
    exchange([a, byB], [b, byA]);
    expect(texts(a)).toStrictEqual(["s", "p", "q", "r"]);
    const later = edit(a, (doc) =>
      byText(doc, "p").move(byText(doc, "r"), "after"),
    );
    expect(texts(a)).toStrictEqual(["s", "q", "r", "p"]);
    exchange([b, later]);
    expect(a.toJSON()).toStrictEqual(b.toJSON());
  });

  test("a move with a node that goes with one of a circle of boxes keeps them where they are", () => {
    const setup = (doc: Doc) => {
      for (const text of ["p", "q", "r", "s"]) paragraph(doc, text);
    };
    const { server, replica, edit } = orderedServer(setup, true);
    const doc = replica();
    const [p, q, r] = nodesOf(doc).map((node) => node.id);
    // "r" after "p", "p" in "q" and "q" in "p".
    const moves: Operations[] = [
      ["zz.A,", 9, r!, p!],
      ["zz.B", 9, p!, [q!]],
      ["zz.C", 9, q!, [p!]],
    ];
    exchange([doc, moves]);
    const later = edit(doc, (doc) =>
      byText(doc, "s").move(byText(doc, "p"), "after"),
    );
    expect(inEveryOrder(server, [...moves, ...later])).toStrictEqual([
      doc.toJSON(),
    ]);
  });

  test("what goes before a node of a circle goes with the same one as it, before and after the next move", () => {
    const { server, replica, edit } = orderedServer((doc) => {
      paragraph(doc, "b");
      paragraph(doc, "g");
    }, true);
    const [p, q, r] = [replica(), replica(), replica()];
    const addAfterG = (value: string) => (doc: Doc) => {
      const node = doc.createNode(Paragraph);
      node.state.body.insert(0, value);
      byText(doc, "g").insertAfter(node);
    };
    const move =
      (value: string, target: string, position: "append" | "after") =>
      (doc: Doc) =>
        byText(doc, value).move(byText(doc, target), position);
    const inserts = edit(p, (doc) => {
      addAfterG("c")(doc);
      addAfterG("e")(doc);
    });
    const into = edit(r, move("g", "b", "append"));
    exchange([p, into]);
    const back = edit(p, move("g", "c", "after"));
    const circle = edit(q, move("b", "g", "append"));
    exchange([q, [...into, ...inserts, ...back]]);
    const last = edit(q, move("g", "c", "append"));
    const ends = inEveryOrder(server, [
      ...into,
      ...inserts,
      ...back,
      ...circle,
      ...last,
    ]);
    expect(ends).toStrictEqual([q.toJSON()]);
    expect(reloaded(q).toJSON()).toStrictEqual(q.toJSON());
  });

  test("a move with two circles of boxes keeps the others where they are", () => {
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
    expect([before, namesOf(a, server)]).toStrictEqual([
      "q(p) s(r) t",
      "q(p(t)) s(r)",
    ]);
    const byBoth = [...byA, ...byB, ...later];
    expect(inEveryOrder(server, byBoth)).toStrictEqual([a.toJSON()]);
  });

  test("a node put before two that moved after each other keeps its place when another moves", () => {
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
    const later = [
      ...edit(a, (doc) => doc.root.prepend(detached(doc, "n"))),
      ...edit(a, (doc) => byText(doc, "q").move(byText(doc, "r"), "after")),
    ];
    expect(texts(a)).toStrictEqual(["n", "s", "p", "r", "q"]);
    exchange([b, later]);
    expect(a.toJSON()).toStrictEqual(b.toJSON());
  });

  test("a node put in one that goes with it keeps its place when letters move", () => {
    const setup = (doc: Doc) => {
      for (const text of ["p", "q", "r"]) paragraph(doc, text);
      byText(doc, "r").append(detached(doc, "xyz"));
    };
    const { replica, edit } = orderedServer(setup, true);
    const [a, b] = [replica(), replica()];
    // "q" goes in "r", which was put after it.
    const moves: Operations[] = [
      ["zz.A,", 9, byText(a, "q").id, byText(a, "xyz").id],
    ];
    exchange([a, moves], [b, moves]);
    const later = edit(a, (doc) => {
      const { body } = byText(doc, "xyz").state;
      body.moveTo(0, 1, body, 2);
    });
    expect(texts(a)).toStrictEqual(["p", "r", "yzx", "q"]);
    exchange([b, later]);
    expect(texts(b)).toStrictEqual(texts(a));
    expect(texts(reloaded(a))).toStrictEqual(texts(a));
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
    // The box goes in "y" and "y" in the box: the move of "y" does not count,
    // and it stays in the document. Nothing typed is lost.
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

describe("crdt(), values with the same keys in another order", () => {
  const Sized = defineNode({
    type: "sized",
    state: {
      size: defineState({
        fromJSON: (json) =>
          Object.fromEntries(
            Object.entries(json ?? {}).filter(
              (entry): entry is [string, number] =>
                typeof entry[1] === "number",
            ),
          ),
      }),
    },
  });
  const saved = (doc: Doc) => JSON.stringify(doc.toJSON());

  /** Two replicas with a node, and what sets its values in one edit. */
  const twoSized = () => {
    const extensions = [{ nodes: [Sized] }];
    const a = textDoc({ extensions }, true);
    a.root.append(a.createNode(Sized));
    a.forceCommit();
    const set = (doc: Doc, ...sizes: Record<string, number>[]) =>
      batchesOf(doc, () => {
        const node = doc.root.first!;
        if (!node.is(Sized)) throw new Error("not that node");
        for (const size of sizes) node.state.size.set(size);
      });
    return { a, b: reloaded(a), set, extensions };
  };

  test.each(["edits", "states"])(
    "set at once, end as the newest one on both, by their %s",
    (by) => {
      const { a, b, set, extensions } = twoSized();
      const byA = set(a, { w: 1, h: 2 });
      const byB = set(b, { h: 2, w: 1 });
      const [stateA, stateB] = [a, b].map(
        (doc) => loading(doc, { extensions }).sent,
      );
      if (by === "edits") exchange([a, byB], [b, byA]);
      else exchange([a, stateB!], [b, stateA!]);
      expect(saved(a)).toBe(saved(b));
    },
  );

  test("set back in an edit, are sent", () => {
    const { a, b, set } = twoSized();
    exchange([b, set(a, { w: 1, h: 2 })]);
    exchange([b, set(a, { w: 5 }, { h: 2, w: 1 })]);
    expect(saved(a)).toBe(saved(b));
    expect(saved(b)).toContain('{"h":2,"w":1}');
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

  test("of ordered() does not load, unless it is empty", () => {
    const refused = "A stored document of ordered() does not load in crdt().";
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
    // Only a value of the root.
    const own = { type: "root", extensions: [{ nodes: [NamedRoot] }] };
    const named = new Doc({ ...own, mode: ordered() });
    named.forceCommit();
    const withName = { ...own, mode: crdt(), id: named.root.id };
    const empty = Doc.fromJSON(withName, named.toJSON());
    expect(empty.toJSON()).toStrictEqual(named.toJSON());
    if (named.root.is(NamedRoot)) named.root.state.name.set("N");
    named.forceCommit();
    expect(() => Doc.fromJSON(withName, named.toJSON())).toThrowError(refused);
  });

  test("with only a value of the root loads, also before an edit", () => {
    const setName = (doc: Doc) =>
      void (doc.root.is(NamedRoot) && doc.root.state.name.set("N"));
    const own = { type: "root", mode: crdt() };
    const nodes = [NamedRoot];
    const doc = new Doc({ ...own, extensions: [{ nodes, register: setName }] });
    doc.forceCommit();
    const json = doc.toJSON();
    const plain = { ...own, id: doc.root.id, extensions: [{ nodes }] };
    expect(Doc.fromJSON(plain, json).toJSON()).toStrictEqual(json);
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

  test("whose root type is not registered throws that first in ordered()", () => {
    const doc = textDoc({ type: "other" }, true);
    paragraph(doc, "ab");
    doc.forceCommit();
    expect(() =>
      Doc.fromJSON({ ...config, id: doc.root.id }, doc.toJSON()),
    ).toThrowError("'other' that was not registered");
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

  test("with 257 runs: the last one, alone in a part of the index, goes and comes back", () => {
    const doc = crdtDoc();
    for (let i = 0; i < 127; i++) paragraph(doc, "x");
    paragraph(doc, "ab").state.body.delete(0, 1);
    doc.forceCommit();
    const loaded = withHistory(doc);
    // The index is made for the first insert of a node.
    paragraph(loaded, "end");
    loaded.forceCommit();
    paragraphs(loaded).at(-2)!.state.body.delete(0, 1);
    loaded.forceCommit();
    expect(texts(loaded).slice(-2)).toStrictEqual(["", "end"]);
    loaded.undoManager.undo();
    expect(texts(loaded).slice(-2)).toStrictEqual(["b", "end"]);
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
      "In crdt(), node ids must be of the form session.clock.",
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

  test("of an object with its keys in another order puts them back", () => {
    const Sized = defineNode({
      type: "sized",
      state: {
        size: defineState({
          fromJSON: (json) => (typeof json === "object" && json ? json : {}),
        }),
      },
    });
    const extensions = [{ nodes: [Sized] }];
    const doc = new Doc({ ...config, extensions, mode: crdt(), undoManager });
    const node = doc.createNode(Sized);
    const { size } = node.state;
    size.set({ a: 1, b: 2 });
    doc.root.append(node);
    doc.forceCommit();
    const read = () => JSON.stringify(size.get());
    size.set({ b: 2, a: 1 });
    doc.undoManager.undo();
    expect(read()).toBe('{"a":1,"b":2}');
    doc.undoManager.redo();
    expect(read()).toBe('{"b":2,"a":1}');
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

describe("crdt(), a node object that is not in the document", () => {
  /**
   * A box that A deleted, and what is in it. With `isBack`, an undo put it
   * back: the document has new objects of them.
   */
  const makeStale = (isBack = false) => {
    const { replica, edit } = orderedServer((doc) => {
      boxWith(doc, "x");
      paragraph(doc, "y");
    }, true);
    const [a, b] = [replica({ undoManager }), replica()];
    const box = boxOf(a, "x");
    const x = byText(a, "x");
    const deleted = edit(a, () => box.delete());
    const undone = isBack ? edit(a, () => a.undoManager.undo()) : [];
    exchange([b, [...deleted, ...undone]]);
    const sent: Operations[] = [];
    a.onChange(({ operations }) => sent.push(operations));
    return { a, b, box, x, sent };
  };
  type Stale = ReturnType<typeof makeStale>;

  test.each<[string, (stale: Stale) => void]>([
    ["a value", ({ x }) => x.state.title.set("stale")],
    ["a text", ({ x }) => x.state.body.insert(0, "stale")],
    ["children", ({ a, box }) => box.append(a.createNode(Paragraph))],
    ["a copy of a node", ({ a, box }) => byText(a, "y").copy(box, "append")],
  ])("changes alone: %s", (_, change) => {
    const stale = makeStale();
    change(stale);
    stale.a.forceCommit();
    expect(stale.sent).toStrictEqual([]);
    expect(stale.a.toJSON()).toStrictEqual(stale.b.toJSON());
  });

  test.each<[string, (stale: Stale) => void]>([
    ["deleted", ({ box }) => box.delete()],
    ["emptied", ({ box }) => box.deleteChildren()],
    ["moved", ({ a, box }) => box.move(a.root, "append")],
    ["a box to move to", ({ a, box }) => byText(a, "y").move(box, "append")],
    ["replaced, when new", ({ a }) => a.createNode(Box).replace()],
    ["a place to move to", ({ a, box }) => byText(a, "y").move(box, "after")],
    ["a place", ({ a, box }) => box.insertAfter(a.createNode(Paragraph))],
    ["a place in its box", ({ a, x }) => x.insertAfter(a.createNode(Box))],
    [
      "a place in its box, for a new one in it",
      ({ a, box }) => {
        const added = a.createNode(Box);
        box.append(added);
        added.insertAfter(a.createNode(Box));
      },
    ],
    [
      "a place, after an abort of its insert",
      ({ a }) => {
        const [added, box] = [a.createNode(Box), a.createNode(Box)];
        a.root.append(added);
        a.abort();
        box.append(added);
        added.insertAfter(a.createNode(Box));
      },
    ],
  ])("cannot be %s", (_, change) => {
    const stale = makeStale();
    expect(() => change(stale)).toThrow("not in the document");
    expect(stale.a.toJSON()).toStrictEqual(stale.b.toJSON());
  });

  test.each<[string, (stale: Stale) => void, string[]]>([
    ["a value", ({ x }) => x.state.title.set("T"), ["Tx", "y"]],
    ["a text", ({ x }) => x.state.body.insert(1, "!"), ["x!", "y"]],
    [
      "children",
      ({ a, box }) => box.append(a.createNode(Paragraph)),
      ["x", "", "y"],
    ],
    [
      "a copy of a node",
      ({ a, box }) => byText(a, "y").copy(box, "append"),
      ["x", "y", "y"],
    ],
    ["its delete", ({ box }) => box.delete(), ["y"]],
    ["a delete in it", ({ box }) => box.deleteChildren(), ["y"]],
    ["its move", ({ a, box }) => box.move(a.root, "append"), ["y", "x"]],
    [
      "a move to it",
      ({ a, box }) => byText(a, "y").move(box, "append"),
      ["x", "y"],
    ],
    [
      "a move next to what is in it",
      ({ a, x }) => byText(a, "y").move(x, "before"),
      ["y", "x"],
    ],
    [
      "a place in it",
      ({ a, x }) => x.insertBefore(a.createNode(Paragraph)),
      ["", "x", "y"],
    ],
    [
      "its replace",
      ({ a, box }) => box.replace(a.createNode(Paragraph)),
      ["", "y"],
    ],
  ])("is the one that an undo put back there: %s", (_, change, expected) => {
    const { a, b, sent, ...stale } = makeStale(true);
    expect(a.getNodeById(stale.box.id)).not.toBe(stale.box);
    change({ a, b, sent, ...stale });
    a.forceCommit();
    exchange([b, sent]);
    const shown: string[] = [];
    a.root.descendants().forEach((node) => {
      if (node.is(Paragraph))
        shown.push(node.state.title.get() + node.state.body.get());
    });
    expect(shown).toStrictEqual(expected);
    expect(a.toJSON()).toStrictEqual(b.toJSON());
  });

  test("is no place in a deleted box that it was not in any more", () => {
    const { a, b } = makeStale(true);
    const box = boxOf(a, "x");
    const [x, z] = [byText(a, "x"), paragraph(a, "z")];
    z.move(box, "append");
    z.delete();
    x.move(a.root, "append");
    box.delete();
    const add = () => z.insertBefore(a.createNode(Paragraph));
    expect(add).toThrow("not in the document");
    expect(a.toJSON()).toStrictEqual(b.toJSON());
  });

  test("cannot end a range that moves, also to where it is", () => {
    const { a, b } = makeStale(true);
    const [box, y] = [a.root.first!, a.root.last!];
    const range = box.to(y);
    y.delete();
    const move = () => range.move(a.root, "prepend");
    expect(move).toThrow("not a later sibling");
    expect(a.toJSON()).toStrictEqual(b.toJSON());
  });

  test("gives no value of before for the one that is there now", () => {
    const { a, x } = makeStale(true);
    const thrown: string[] = [];
    a.onChange(() => thrown.push(...thrownBy(() => x.state.title.getPrev())));
    byText(a, "x").state.title.set("live");
    a.forceCommit();
    expect(thrown).toStrictEqual([
      expect.stringContaining("not attached") as unknown,
    ]);
  });

  test("is the one that a normalize listener refused", () => {
    const refused: DocNode<typeof Paragraph>[] = [];
    const { replica, edit } = orderedServer(() => undefined, true);
    const once = normalizing((doc) => {
      if (!doc.root.first || refused.length > 0) return;
      refused.push(first(doc));
      doc.abort();
    });
    const [a, b] = [replica(once), replica()];
    exchange([a, edit(b, (doc) => paragraph(doc, "x"))]);
    exchange([b, edit(a, () => refused[0]!.state.title.set("T"))]);
    expect(first(a).state.title.get()).toBe("T");
    expect(a.toJSON()).toStrictEqual(b.toJSON());
  });

  test("is the one of an undo that a normalize listener refused", () => {
    const refused: DocNode<typeof Paragraph>[] = [];
    let refuses = false;
    const { replica, edit } = orderedServer((doc) => paragraph(doc, "x"), true);
    const once = normalizing((doc) => {
      if (!refuses) return;
      refused.push(first(doc));
      doc.abort();
    });
    const [a, b] = [replica({ undoManager, ...once }), replica()];
    exchange([b, edit(a, (doc) => first(doc).delete())]);
    refuses = true;
    a.undoManager.undo();
    refuses = false;
    exchange([b, edit(a, (doc) => doc.undoManager.undo())]);
    expect(first(a)).not.toBe(refused[0]);
    exchange([b, edit(a, () => refused[0]!.state.title.set("T"))]);
    expect(first(a).state.title.get()).toBe("T");
    expect(a.toJSON()).toStrictEqual(b.toJSON());
  });
});

describe("crdt(), a node of others deleted, inserted again and deleted", () => {
  const { replica, edit } = orderedServer((doc) => {
    paragraph(doc, "abc").state.title.set("title");
    paragraph(doc, "def");
  }, true);
  const again = edit(replica(), (doc) => {
    const [abc, def] = [byText(doc, "abc"), byText(doc, "def")];
    abc.delete();
    def.append(abc);
    def.delete();
  });

  test("has the values that it had, in `diff.deleted`", () => {
    const doc = replica();
    const { id } = byText(doc, "abc");
    const deleted: unknown[] = [];
    doc.onChange(({ diff }) => deleted.push(diff.deleted.get(id)?.toJSON()[2]));
    exchange([doc, again]);
    expect(deleted).toStrictEqual([{ body: "abc", title: "title" }]);
  });

  test("does not change what an abort puts back", () => {
    let isRefused = false;
    const doc = replica(
      normalizing((doc) => {
        if (isRefused || doc.root.first) return;
        isRefused = true;
        doc.abort();
      }),
    );
    const other = replica();
    exchange([doc, again], [other, again]);
    expect(isRefused).toBe(true);
    expect(doc.toJSON()).toStrictEqual(other.toJSON());
  });
});

describe("crdt(), nodes deleted and inserted again", () => {
  /**
   * A document with a box of "x", "y" and "z", titled "A", and an empty
   * paragraph after it, and a replica that gets each change of it.
   */
  const makeDocs = () => {
    const { replica } = orderedServer((doc) => {
      boxWith(doc, "x");
      for (const text of ["y", "z"])
        paragraph(doc, text).move(doc.root.first!, "append");
      for (const text of ["x", "y", "z"])
        byText(doc, text).state.title.set("A");
      paragraph(doc, "");
    }, true);
    const [a, b] = [replica({ undoManager }), replica()];
    a.onChange(({ operations }) => b.applyOperations(operations));
    const [x, y, z] = [byText(a, "x"), byText(a, "y"), byText(a, "z")];
    return { a, b, box: a.root.first!, x, y, z, empty: byText(a, "") };
  };
  type Docs = ReturnType<typeof makeDocs>;

  test.each<[string, (docs: Docs) => void]>([
    [
      "a value set before its delete and after it",
      ({ x }) => {
        x.state.title.set("B");
        x.delete();
        x.state.title.set("C");
      },
    ],
    [
      "a value set first after its delete",
      ({ empty }) => {
        empty.delete();
        empty.state.title.set("C");
      },
    ],
    [
      "a value set before it is inserted again and after it",
      ({ a, empty }) => {
        empty.delete();
        empty.state.title.set("C");
        a.root.append(empty);
        empty.state.title.set("D");
      },
    ],
    [
      "a text that was always empty",
      ({ empty }) => {
        empty.delete();
        empty.state.body.insert(0, "typed");
      },
    ],
    [
      "a text that was always empty, set",
      ({ empty }) => {
        empty.delete();
        empty.state.body.set("typed");
      },
    ],
  ])("an abort undoes %s", (_, change) => {
    const docs = makeDocs();
    const { a, b, empty } = docs;
    change(docs);
    a.abort();
    expect(a.toJSON()).toStrictEqual(b.toJSON());
    empty.state.body.insert(0, "mine");
    a.forceCommit();
    expect(a.toJSON()).toStrictEqual(b.toJSON());
  });

  test.each([
    ["in the document", false],
    ["deleted, as it is inserted again", true],
  ])(
    "an abort undoes the changes of an object, with another %s",
    (_, isBack) => {
      const { a, b, empty } = makeDocs();
      empty.delete();
      a.forceCommit();
      a.undoManager.undo();
      const now = a.root.last!;
      if (!now.is(Paragraph)) throw new Error("no paragraph");
      now.state.title.set("B");
      now.delete();
      empty.state.title.set("C");
      a.root.append(empty);
      // Also a text that it never had.
      now.state.body.set("C");
      if (isBack) {
        empty.delete();
        a.root.append(now);
        now.state.bold.set(true);
      }
      a.abort();
      expect(a.root.last).toBe(now);
      expect(a.toJSON()).toStrictEqual(b.toJSON());
    },
  );

  test("an abort takes them out of a node that is not in the document", () => {
    const { a, b, empty } = makeDocs();
    const other = a.createNode(Box);
    empty.delete();
    other.append(empty);
    a.abort();
    other.append(a.createNode(Paragraph));
    a.forceCommit();
    expect(empty.next).toBeUndefined();
    expect(a.toJSON()).toStrictEqual(b.toJSON());
  });

  test("leave the object of their box that an undo replaced", () => {
    const { a, b, box } = makeDocs();
    const outer = a.createNode(Box);
    a.root.append(outer);
    box.move(outer, "append");
    a.forceCommit();
    outer.replace(box);
    a.forceCommit();
    a.undoManager.undo();
    expect(byText(a, "z").parent).not.toBe(box);
    const added = a.createNode(Paragraph);
    box.append(added);
    a.forceCommit();
    expect(byText(a, "z").next).toBe(added);
    expect(a.toJSON()).toStrictEqual(b.toJSON());
  });

  test("are not taken out of a box that they were not in any more", () => {
    const { a, b, box, x, y, z } = makeDocs();
    x.to(y).delete();
    z.move(a.root, "append");
    box.delete();
    a.root.prepend(y);
    z.insertBefore(a.createNode(Paragraph));
    a.forceCommit();
    expect(texts(a)).toStrictEqual(["y", "", "", "z"]);
    expect(a.toJSON()).toStrictEqual(b.toJSON());
  });

  test("do not change the ids of the new ones after them in a batch", () => {
    const { replica } = orderedServer((doc) => paragraph(doc, "x"), true);
    const [a, b] = [replica(), replica()];
    const node = paragraphs(a)[0]!;
    const batch = batchOf(a, () => {
      a.root.append(a.createNode(Box));
      node.replace(node);
      node.state.body.insert(0, "y");
      a.root.append(a.createNode(Box));
    });
    b.applyOperations(batch);
    expect(b.toJSON()).toStrictEqual(a.toJSON());
  });

  test("are there once, if others moved one into another of them meanwhile", () => {
    const { replica } = orderedServer((doc) => boxWith(doc, "x"), true);
    const [a, b, c] = [replica(), replica(), replica()];
    const box = a.root.first!;
    a.applyOperations(
      batchOf(c, () => paragraph(c, "y").move(c.root.first!, "append")),
    );
    const deleted = batchOf(b, () => b.root.first!.delete());
    const moved = batchOf(c, () =>
      byText(c, "y").move(byText(c, "x"), "append"),
    );
    a.applyOperations(deleted);
    a.applyOperations(moved);
    const again = batchOf(a, () => a.root.append(box));
    for (const batch of [deleted, again]) c.applyOperations(batch);
    expect(texts(a)).toStrictEqual(["x", "y"]);
    expect(a.toJSON()).toStrictEqual(c.toJSON());
    checkLinks(a.root);
  });

  test("a new one is no place in a box that an abort put back without it", () => {
    const { a, b, box } = makeDocs();
    const [one, two] = [a.createNode(Paragraph), a.createNode(Paragraph)];
    box.delete();
    box.append(one, two);
    a.abort();
    box.delete();
    const add = () => two.insertAfter(a.createNode(Paragraph));
    expect(add).toThrow("not in the document");
    expect(a.toJSON()).toStrictEqual(b.toJSON());
  });

  test.each<[string, (doc: Doc, one: DocNode, two: DocNode) => void]>([
    ["the same one", (doc, one) => doc.root.append(one, one)],
    ["two of one id", (doc, one, two) => doc.root.append(one, two)],
    [
      "two of one id, one of them in a box",
      (doc, one, two) => {
        const box = doc.createNode(Box);
        box.append(two);
        doc.root.append(one, box);
      },
    ],
    [
      "one and the box that it is in",
      (doc) => {
        const [box, child] = [doc.createNode(Box), doc.createNode(Box)];
        box.append(child);
        doc.root.append(box, child);
      },
    ],
  ])("cannot be inserted twice at once: %s", (_, insert) => {
    const { a, b, empty } = makeDocs();
    empty.delete();
    a.forceCommit();
    a.undoManager.undo();
    const now = a.root.last!;
    now.delete();
    a.forceCommit();
    expect(() => insert(a, empty, now)).toThrow("inserted twice");
    expect(a.toJSON()).toStrictEqual(b.toJSON());
  });

  test.each<[string, string, (node: DocNode, x: DocNode) => void]>([
    ["one of another document", "different doc", (node, x) => x.replace(node)],
    [
      "one twice",
      "twice",
      (_, x) => {
        const node = x.doc.createNode(Box);
        x.replace(node, node);
      },
    ],
  ])("cannot be replaced with %s, and stays there", (_, error, replace) => {
    const [{ a, b, x }, other] = [makeDocs(), makeDocs().a];
    const remove = vi.spyOn(a["_mode"], "delete");
    expect(() => replace(other.createNode(Box), x)).toThrow(error);
    expect(remove).not.toHaveBeenCalled();
    remove.mockRestore();
    expect(a.toJSON()).toStrictEqual(b.toJSON());
  });

  test.each<[string, (from: DocNode, to: DocNode) => void]>([
    ["moved", (from, to) => from.move(to, "append")],
    ["moved after one", (from, to) => from.move(to.first!, "after")],
    ["copied", (from, to) => from.copy(to, "append")],
    ["copied before one", (from, to) => from.copy(to.first!, "before")],
    ["appended", (from, to) => to.append(from.doc.createNode(Box))],
    ["inserted", (from, to) => to.first!.insertAfter(from.doc.createNode(Box))],
  ])("cannot be %s in another document", (_, change) => {
    const [{ a, x }, other] = [makeDocs(), makeDocs().a];
    const saved = () => [a, other].map((doc) => doc.toJSON());
    const before = saved();
    expect(() => change(x, other.root)).toThrow("different doc");
    expect(saved()).toStrictEqual(before);
    checkLinks(a.root);
    checkLinks(other.root);
  });

  test.each([
    ["cleared before", true],
    ["not cleared before", false],
  ])("the event has what was typed in between: %s", (_, isCleared) => {
    const { a, y } = makeDocs();
    const { body, title } = y.state;
    const events: unknown[] = [];
    a.onChange(() =>
      events.push(body.changes(), body.getPrev(), title.getPrev()),
    );
    if (isCleared) body.set("");
    y.delete();
    body.set("B");
    a.root.append(y);
    body.insert(1, "!");
    a.forceCommit();
    expect(events).toStrictEqual([
      [{ insert: "B!" }, { delete: 1 }],
      [true, "y"],
      [false, "A"],
    ]);
  });

  test("the event has the default that a value set in between had", () => {
    const { a, empty } = makeDocs();
    const events: unknown[] = [];
    const { bold, title } = empty.state;
    a.onChange(({ diff }) =>
      events.push(diff.updated.has(empty.id), title.getPrev(), bold.getPrev()),
    );
    empty.delete();
    title.set("B");
    a.root.append(empty);
    a.forceCommit();
    expect(events).toStrictEqual([true, [true, ""], [false, false]]);
  });

  test("the event has a default set before the delete", () => {
    const { a, y } = makeDocs();
    const events: unknown[] = [];
    const { title } = y.state;
    a.onChange(({ diff }) =>
      events.push(diff.updated.has(y.id), title.getPrev()),
    );
    title.set("");
    y.delete();
    a.root.append(y);
    a.forceCommit();
    expect(events).toStrictEqual([true, [true, "A"]]);
  });

  test("the event has what others changed in one that normalize inserts again", () => {
    const { replica } = orderedServer((doc) => {
      paragraph(doc, "x");
    }, true);
    const seen: boolean[] = [];
    const events: unknown[] = [];
    const again = normalizing((doc) => {
      const node = byText(doc, "x");
      if (node?.state.title.get() !== "B") return;
      node.delete();
      node.state.body.set("y");
      doc.root.append(node);
    });
    const a = replica({ strictMode: false, ...again });
    const b = replica();
    a.onChange(({ diff }) => {
      const node = byText(a, "y");
      seen.push(diff.updated.has(node.id));
      events.push(node.state.title.getPrev(), node.state.body.changes());
    });
    b.onChange(({ operations }) => a.applyOperations(operations));
    byText(b, "x").state.title.set("B");
    b.forceCommit();
    expect(seen).toStrictEqual([true]);
    expect(events).toStrictEqual([
      [true, ""],
      [{ insert: "y" }, { delete: 1 }],
    ]);
  });

  test("normalize sees as updated one with a new text", () => {
    const seen: boolean[] = [];
    let id = "";
    const { replica } = orderedServer((doc) => {
      paragraph(doc, "x");
    }, true);
    const a = replica({
      strictMode: false,
      extensions: [
        { nodes: [Paragraph] },
        {
          register: (doc: Doc) =>
            doc.onNormalize(({ diff }) => seen.push(diff.updated.has(id))),
        },
      ],
    });
    const x = byText(a, "x");
    id = x.id;
    seen.length = 0;
    x.delete();
    x.state.body.set("y");
    a.root.append(x);
    a.forceCommit();
    expect(seen).toStrictEqual([true]);
  });

  test("the event has as updated one whose text normalize changed", () => {
    const { replica } = orderedServer((doc) => {
      paragraph(doc, "x");
    }, true);
    const events: unknown[] = [];
    const again = normalizing((doc) => {
      const x = byText(doc, "x");
      if (!x || doc.root.first === doc.root.last) return;
      x.delete();
      x.state.body.set("y");
      doc.root.append(x);
    });
    const a = replica({ strictMode: false, ...again });
    const { id } = byText(a, "x");
    a.onChange(({ diff }) => events.push(diff.updated.has(id)));
    paragraph(a, "z");
    a.forceCommit();
    expect(events).toStrictEqual([true]);
  });

  test("the event has as updated one where normalize changed another value and set it back", () => {
    const { replica } = orderedServer((doc) => {
      paragraph(doc, "x");
    }, true);
    const events: unknown[] = [];
    const flicker = normalizing((doc) => {
      const { bold, title } = byText(doc, "x").state;
      if (title.get() === "") return;
      bold.set(true);
      bold.set(false);
    });
    const a = replica({ strictMode: false, ...flicker });
    const b = replica();
    const { id, state } = byText(a, "x");
    a.onChange(({ diff }) =>
      events.push(diff.updated.has(id), state.title.getPrev()),
    );
    b.onChange(({ operations }) => a.applyOperations(operations));
    byText(b, "x").state.title.set("B");
    b.forceCommit();
    expect(events).toStrictEqual([true, [true, ""]]);
  });

  test("an undo of two deletes gives the values of before the first", () => {
    const { a, b, empty } = makeDocs();
    empty.delete();
    empty.state.title.set("B");
    a.root.append(empty);
    empty.delete();
    a.forceCommit();
    a.undoManager.undo();
    expect(byText(a, "").state.title.get()).toBe("");
    expect(a.toJSON()).toStrictEqual(b.toJSON());
  });

  test("an undo of several edits gives the default of before the first", () => {
    const merging = withHistory(makeDocs().a, Infinity);
    const node = byText(merging, "");
    node.delete();
    node.state.title.set("one");
    merging.root.append(node);
    merging.forceCommit();
    node.state.title.set("two");
    merging.forceCommit();
    merging.undoManager.undo();
    expect(merging.undoManager.canUndo()).toBe(false);
    expect(byText(merging, "").state.title.get()).toBe("");
  });

  test("an undo of what normalize sets while an undo moves them gives it back", () => {
    let isOn = false;
    const { replica } = orderedServer((doc) => {
      boxWith(doc, "x");
      const outer = doc.createNode(Box);
      doc.root.append(outer);
      doc.root.first!.move(outer, "append");
      byText(doc, "x").state.title.set("A");
    }, true);
    const titled = normalizing((doc) => {
      if (isOn) byText(doc, "x").state.title.set("B");
    });
    const a = replica({ undoManager, strictMode: false, ...titled });
    const outer = a.root.first!;
    outer.replace(outer.first!);
    a.forceCommit();
    isOn = true;
    a.undoManager.undo();
    isOn = false;
    expect(byText(a, "x").state.title.get()).toBe("B");
    a.undoManager.redo();
    expect(byText(a, "x").state.title.get()).toBe("A");
  });

  test("a value set back to what it was before is sent, and an undo has it", () => {
    const { a, b, x } = makeDocs();
    x.delete();
    a.root.append(x);
    x.state.title.set("B");
    x.state.title.set("A");
    a.forceCommit();
    expect(a.toJSON()).toStrictEqual(b.toJSON());
    a.undoManager.undo();
    expect(byText(a, "x").state.title.get()).toBe("A");
    expect(a.toJSON()).toStrictEqual(b.toJSON());
  });

  test.each([
    ["", ""],
    ["y", "A"],
  ])("an undo gives the value of before the delete: '%s'", (text, title) => {
    const { a, b } = makeDocs();
    const node = byText(a, text);
    node.delete();
    node.state.title.set("B");
    a.root.append(node);
    node.state.title.set("C");
    a.forceCommit();
    a.undoManager.undo();
    expect(byText(a, text).state.title.get()).toBe(title);
    expect(a.toJSON()).toStrictEqual(b.toJSON());
  });

  test("a redo puts a node back before one that was inserted with a move", () => {
    const { a, b, box } = makeDocs();
    const titled = (title: string) => {
      const node = a.createNode(Paragraph);
      node.state.title.set(title);
      return node;
    };
    const [first, last, inserted] = ["1", "4", "3"].map(titled);
    a.root.prepend(first!, last!);
    a.forceCommit();
    first!.to(last!).move(box, "append");
    last!.insertBefore(inserted!);
    a.forceCommit();
    inserted!.insertBefore(titled("2"));
    a.forceCommit();
    a.undoManager.undo();
    a.undoManager.undo();
    a.undoManager.redo();
    a.undoManager.redo();
    const titles: string[] = [];
    box.children().forEach((node) => {
      if (node.is(Paragraph)) titles.push(node.state.title.get());
    });
    expect(titles.slice(-4)).toStrictEqual(["1", "2", "3", "4"]);
    expect(a.toJSON()).toStrictEqual(b.toJSON());
  });

  test("a redo that takes a box out of a deleted one keeps what is in it", () => {
    const { a, b, box } = makeDocs();
    const outer = a.createNode(Box);
    a.root.append(outer);
    box.move(outer, "append");
    a.forceCommit();
    outer.replace(box);
    a.forceCommit();
    const tree = treeOf(a);
    a.undoManager.undo();
    a.undoManager.redo();
    expect(treeOf(a)).toStrictEqual(tree);
    expect(a.toJSON()).toStrictEqual(b.toJSON());
  });
});

describe("crdt(), undo with a push handler that throws", () => {
  test("has nothing to redo, and no more steps than it can have", () => {
    const doc = textDoc(
      { undoManager: { maxUndoSteps: 1, mergeInterval: 0 } },
      true,
    );
    const { body } = paragraph(doc).state;
    doc.forceCommit();
    body.set("A");
    doc.forceCommit();
    doc.undoManager.undo();
    const stop = doc.undoManager.onPush(() => {
      throw new Error("push");
    });
    body.set("B");
    expect(() => doc.forceCommit()).toThrow("push");
    stop();
    doc.undoManager.redo();
    expect(body.get()).toBe("B");
    expect(doc.undoManager.exportHistory()).toMatchObject({
      undoStack: [{}],
      redoStack: [],
    });
  });
});

describe("crdt(), a node in a box that others deleted", () => {
  const refused: DocNode<typeof Paragraph>[] = [];
  const noTitles = normalizing((doc) => {
    if (!doc.root.first?.is(Paragraph)) return;
    refused.push(first(doc));
    first(doc).state.title.set("no");
    throw new Error("refused");
  });
  test.each<[string, (doc: Doc, node: DocNode<typeof Paragraph>) => void]>([
    [
      "changed where the app still has it",
      (doc, node) => {
        node.state.title.set("mine");
        doc.forceCommit();
      },
    ],
    [
      "inserted again and changed, in an edit that aborts",
      (doc, node) => {
        doc.root.append(node);
        node.state.title.set("mine");
        doc.abort();
      },
    ],
    [
      "brought back by an undo, which normalize changes and refuses",
      (doc) => expect(() => doc.undoManager.undo()).toThrow("refused"),
    ],
    [
      "brought back by an undo that normalize refuses, and changed after it",
      (doc) => {
        expect(() => doc.undoManager.undo()).toThrow("refused");
        refused.at(-1)!.state.title.set("mine");
        doc.forceCommit();
      },
    ],
  ])("%s, is saved as before", (_, change) => {
    const { replica, edit } = orderedServer((doc) => {
      boxWith(doc, "x");
      paragraph(doc, "y");
    }, true);
    const [a, b] = [replica({ undoManager, ...noTitles }), replica()];
    const node = byText(a, "y");
    const byA = edit(a, () => node.move(boxOf(a, "x"), "append"));
    const byB = edit(b, (doc) => boxOf(doc, "x").delete());
    exchange([a, byB], [b, byA]);
    change(a, node);
    expect(a.toJSON()).toStrictEqual(b.toJSON());
  });

  test.each([
    ["changed where normalize still has it", false],
    ["changed by a normalize that then refuses it", true],
  ])("%s, comes back as it was in every replica", (_, refuses) => {
    const { replica, edit } = orderedServer(
      (doc) => doc.root.append(doc.createNode(Box)),
      true,
    );
    const seen: string[] = [];
    const clear = {
      nodes: [Paragraph, Box],
      register: (doc: Doc) =>
        doc.onNormalize(({ diff }) => {
          for (const node of diff.deleted.values()) {
            if (!node.is(Paragraph) || node.state.title.get() === "") continue;
            seen.push(node.state.title.get());
            node.state.title.set("");
            if (refuses) throw new Error("refused");
          }
        }),
    };
    const options = { undoManager, extensions: [clear] };
    const [a, b] = [replica(options), replica(options)];
    const deleted = edit(a, (doc) => doc.root.first!.delete());
    // At the same time, B puts a paragraph in the box.
    const put = edit(b, (doc) => {
      const node = doc.createNode(Paragraph);
      node.state.title.set("title");
      doc.root.first!.append(node);
    });
    exchange([a, put]);
    if (refuses) expect(() => exchange([b, deleted])).toThrowError("refused");
    else exchange([b, deleted]);
    expect(seen).toStrictEqual(["title"]);
    expect(a.toJSON()).toStrictEqual(b.toJSON());
    exchange([b, edit(a, (doc) => doc.undoManager.undo())]);
    const titles = [a, b].map((doc) => {
      const node = doc.root.first!.first!;
      return node.is(Paragraph) && node.state.title.get();
    });
    expect(titles).toStrictEqual(["title", "title"]);
  });

  test("is sent when an undo brings it back, and a redo deletes it again", () => {
    const { replica, edit } = orderedServer((doc) => {
      const box = doc.createNode(Box);
      box.append(doc.createNode(Box));
      doc.root.append(box);
    }, true);
    const [a, b] = [replica({ undoManager }), replica()];
    edit(a, (doc) => doc.root.first!.first!.delete());
    exchange([a, edit(b, (doc) => doc.root.first!.delete())]);
    expect(edit(a, (doc) => doc.undoManager.undo())).toHaveLength(1);
    expect(edit(a, (doc) => doc.undoManager.redo())).toHaveLength(1);
  });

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
    { ...config, ...options, mode: crdt(), id: doc.root.id },
    doc.toJSON(),
  );

/** One paragraph, then its title: a value newer than its insert. */
const titled = (doc: Doc) => {
  paragraph(doc);
  doc.forceCommit();
  first(doc).state.title.set("orig");
};

describe("crdt(), a batch that waits and is ready", () => {
  /** "B", and then what each edit of it sends. */
  const makeAnd = (...edits: ((node: DocNode<typeof Paragraph>) => void)[]) => {
    const doc = crdtDoc();
    // The clocks after it are 63 and 64, whose text sorts the other way.
    const [made] = batchesOf(doc, () => paragraph(doc, "B".repeat(62)));
    const batches = edits.flatMap((edit) =>
      batchesOf(doc, () => edit(first(doc))),
    );
    const own = { ...config, mode: crdt(), id: doc.root.id };
    return { doc, own, made: made!, batches };
  };
  const setBold = ({ state }: DocNode<typeof Paragraph>) =>
    state.bold.set(true);
  const setTitle = ({ state }: DocNode<typeof Paragraph>) =>
    state.title.set("T");
  const saved = (doc: Doc) => JSON.stringify(doc.toJSON());

  test("is stored in the order that it was made in", () => {
    const { own, batches } = makeAnd(setBold, setTitle);
    const doc = new Doc(own);
    exchange([doc, batches.toReversed()]);
    expect(doc.toJSON()[12]?.[9]).toStrictEqual(batches);
  });

  test("waits for the ones before it of its session, also saved", () => {
    const { doc, own, made, batches } = makeAnd(
      setBold,
      (node) => node.insertAfter(node.doc.createNode(Box)),
      setTitle,
    );
    const other = new Doc(own);
    exchange([other, [made, batches[2]!, batches[1]!]]);
    // Nothing that they name is missing, but one of them.
    expect(other.root.first!.next).toBeUndefined();
    const opened = Doc.fromJSON(own, other.toJSON());
    for (const each of [other, opened]) {
      exchange([each, [batches[0]!, ...batches, made]]);
      expect(saved(each)).toBe(saved(doc));
    }
  });

  test("waits for the ones before it, also across what its session got meanwhile", () => {
    const { server, replica, edit } = orderedServer(
      (doc) => paragraph(doc, "a"),
      true,
    );
    const [a, b] = [replica(), replica()];
    const one = edit(a, (doc) => first(doc).state.body.insert(1, "bcd"));
    exchange([b, one]);
    const other = edit(b, (doc) => first(doc).state.body.insert(4, "efg"));
    // The clock of the next letter is past the ones of "efg", next to it.
    exchange([a, other]);
    const two = edit(a, (doc) => {
      first(doc).state.body.insert(7, "h");
      first(doc).state.bold.set(true);
    });
    const three = edit(a, (doc) => first(doc).state.title.set("T"));
    const batches = [...one, ...other, ...two, ...three];
    expect(batches.map(([head]) => head.split(",")[1])).toStrictEqual([
      ...["", "", "2:4", undefined],
    ]);
    const late = replica();
    exchange([late, [...three, ...two, ...other]]);
    expect(first(late).state.bold.get()).toBe(false);
    expect(first(late).state.title.get()).toBe("");
    expect(inEveryOrder(server, batches)).toStrictEqual([a.toJSON()]);
  });

  // Each letter is put before the last one: the first one needs all the others.
  test("is of a long text that two people wrote in turns at its start, in a state for another one", () => {
    const { replica, edit } = orderedServer((doc) => paragraph(doc, "a"), true);
    const [ana, bob, late] = [replica(), replica(), replica()];
    const type = (doc: Doc, other: Doc, text: string) =>
      exchange([other, edit(doc, () => first(doc).state.body.insert(0, text))]);
    for (let i = 0; i < 4_000; i++) {
      type(ana, bob, "b");
      type(bob, ana, "c");
    }
    exchange([late, loading(ana).sent]);
    expect(texts(late)).toStrictEqual(texts(bob));
    expect(saved(late)).toBe(saved(ana));
  });

  test("does not wait for the ones that a load had", () => {
    const { doc, own, made, batches } = makeAnd(setBold, setTitle);
    const { sent } = loading(reloadedWith(doc, {}));
    const last = batchesOf(doc, () => paragraph(doc, "last"));
    const other = new Doc(own);
    exchange([other, [...last, batches[1]!, ...sent]]);
    expect(saved(other)).toBe(saved(doc));
    exchange([other, [made, ...batches, ...last]]);
    expect(saved(other)).toBe(saved(doc));
  });

  test.each(["zz.1,!", "zz.1,9", "zz.1,,"])(
    "whose head '%s' says an earlier one that cannot be throws",
    (head) => {
      const doc = crdtDoc();
      expect(() => doc.applyOperations([head, 7, "p"])).toThrow(
        `'${head}' is not the id of an edit`,
      );
    },
  );

  test("and a change listener that throws, do not stop the next ones", () => {
    const { doc, own, made, batches } = makeAnd(setBold, setTitle);
    const other = new Doc(own);
    exchange([other, batches]);
    const stop = other.onChange(() => {
      throw new Error("not saved");
    });
    const thrown = ["Error: not saved", "Error: not saved", "Error: not saved"];
    expect(errorsOf(other, [made])).toStrictEqual(thrown);
    stop();
    expect(saved(other)).toBe(saved(doc));
    paragraph(other, "it can still change");
    other.forceCommit();
    expect(texts(other)).toHaveLength(2);
  });

  test("is in the load, which is one change, also if a change listener throws", () => {
    const { doc, own, made, batches } = makeAnd(setBold, setTitle);
    const other = new Doc(own);
    exchange([other, batches]);
    const jsons: JsonDoc[] = [];
    other.onChange(() => jsons.push(other.toJSON()));
    exchange([other, [made]]);
    let count = 0;
    const load = (listener: () => void) =>
      Doc.fromJSON(listening(own, listener), jsons[0]!);
    expect(saved(load(() => count++))).toBe(saved(doc));
    const fails = () => {
      count++;
      throw new Error("not saved");
    };
    expect(() => load(fails)).toThrow("not saved");
    expect(count).toBe(2);
  });
});

describe("crdt(), a normalize listener that throws or aborts", () => {
  /** A title without bold is not valid, nor a title or a text alone. */
  const check = (doc: Doc) =>
    paragraphs(doc).forEach(({ state }) => {
      if (state.bold.get() || !state.title.get() === !state.body.get()) return;
      state.body.insert(0, "of normalize ");
      throw new Error("not valid");
    });
  const abort = (doc: Doc) => {
    try {
      check(doc);
    } catch {
      doc.abort();
    }
  };
  /** An edit after the other of a paragraph, valid only at the end. */
  const makeSteps = () => {
    const doc = crdtDoc();
    const made = batchOf(doc, () => paragraph(doc));
    const { bold, title, body } = first(doc).state;
    const steps = [
      () => bold.set(true),
      () => title.set("Book"),
      () => bold.set(false),
      () => body.insert(0, "Text"),
    ].map((step) => batchOf(doc, step));
    const own = { ...config, mode: crdt(), id: doc.root.id };
    return { doc, own, steps: [made, ...steps] };
  };

  test.each([
    ["throws", check, ["Error: not valid"]],
    ["aborts", abort, []],
  ])("%s, keeps the batches of others, without its own", (_, on, errors) => {
    const { doc, own, steps } = makeSteps();
    const options = { ...own, ...normalizing(on) };
    const [live, late, plain] = [
      new Doc(options),
      new Doc(options),
      new Doc(own),
    ];
    const events: Operations[] = [];
    live.onChange(({ operations }) => events.push(operations));
    // Once: the ones that change nothing are not normalized.
    const unfinished = steps.slice(0, 4);
    expect(errorsOf(live, [...unfinished, ...unfinished])).toStrictEqual(
      errors,
    );
    exchange([plain, unfinished]);
    expect(live.toJSON()).toStrictEqual(plain.toJSON());
    // It is normalized once more: a replica saves each one, and sends none.
    expect(events.map((batch) => batch.slice(1))).toStrictEqual([
      ...[[], [], [], []],
    ]);
    errorsOf(late, [...steps, ...steps].reverse());
    exchange([live, steps]);
    for (const each of [live, late])
      expect(each.toJSON()).toStrictEqual(doc.toJSON());
    paragraph(live, "it can still change").state.title.set("T");
    live.forceCommit();
    expect(live.root.last).not.toBe(live.root.first);
  });

  test("opens a load, which a change listener gets, and refuses the edits that do not fix it", () => {
    const { own, steps } = makeSteps();
    const doc = new Doc(own);
    exchange([doc, steps.slice(0, 4)]);
    const sent: Operations[] = [];
    const strict = listening({ ...own, ...normalizing(check) }, (event) =>
      sent.push(event.operations),
    );
    const opened = Doc.fromJSON(strict, doc.toJSON());
    expect(opened.toJSON()).toStrictEqual(doc.toJSON());
    const other = new Doc({ ...own, ...normalizing(check) });
    expect(errorsOf(other, sent)).toStrictEqual(["Error: not valid"]);
    expect(other.toJSON()).toStrictEqual(doc.toJSON());
    const { title, body } = first(opened).state;
    expect(() => {
      title.set("Other");
      opened.forceCommit();
    }).toThrow("not valid");
    expect(title.get()).toBe("Book");
    body.insert(0, "Text");
    opened.forceCommit();
    expect(body.get()).toBe("Text");
  });

  test("and a change listener that throws: both are thrown, and nothing is lost", () => {
    const { doc, own, steps } = makeSteps();
    const [made, bold, title, off, text] = steps;
    const other = new Doc({ ...own, ...normalizing(check) });
    exchange([other, [text!, off!, title!, bold!]]);
    const stop = other.onChange(() => {
      throw new Error("not saved");
    });
    const thrown = ["Error: not valid", ...steps.map(() => "Error: not saved")];
    expect(errorsOf(other, [made!]).sort()).toStrictEqual(thrown.sort());
    stop();
    expect(other.toJSON()).toStrictEqual(doc.toJSON());
  });

  test("stops an edit of this replica that is not made yet, but not the batch after it", () => {
    const { own, steps } = makeSteps();
    const doc = new Doc({ ...own, ...normalizing(check) });
    exchange([doc, steps.slice(0, 1)]);
    first(doc).state.title.set("mine");
    expect(errorsOf(doc, [steps[1]!])).toStrictEqual(["Error: not valid"]);
    expect(first(doc).state.title.get()).toBe("");
    expect(first(doc).state.bold.get()).toBe(true);
  });

  test("that changes the document and aborts, does it once per edit", () => {
    const { doc, own, steps } = makeSteps();
    let count = 0;
    const aborting = normalizing((doc) => {
      if (!doc.root.first) return;
      count++;
      first(doc).state.title.set("");
      doc.abort();
    });
    const other = new Doc({ ...own, ...aborting });
    exchange([other, steps]);
    expect(other.toJSON()).toStrictEqual(doc.toJSON());
    expect(count).toBe(steps.length);
    first(other).state.body.insert(0, "mine");
    other.forceCommit();
    expect(other.toJSON()).toStrictEqual(doc.toJSON());
    const loaded = Doc.fromJSON({ ...own, ...aborting }, doc.toJSON());
    expect(loaded.toJSON()).toStrictEqual(doc.toJSON());
  });

  const isBold = (doc: Doc) => doc.root.first && first(doc).state.bold.get();
  const refuse = (doc: Doc) => isBold(doc) && doc.abort();
  const write = (doc: Doc) => isBold(doc) && paragraph(doc, "of normalize");
  /** Refuses the document, and then `act` still changes it. */
  const refuseAnd = (act: (doc: Doc) => void) => (doc: Doc) => {
    if (!isBold(doc)) return;
    doc.abort();
    act(doc);
  };
  test.each<[string, ((doc: Doc) => void)[]]>([
    ["the next one writes", [refuse, write]],
    [
      "the next one would throw",
      [
        refuse,
        (doc) => {
          if (isBold(doc)) throw new Error("not called");
        },
      ],
    ],
    ["the one before it wrote", [write, refuse]],
    ["it writes", [refuseAnd((doc) => paragraph(doc, "of normalize"))]],
  ])("that aborts, and %s, keeps the batches of others", (_, listeners) => {
    const { doc, own, steps } = makeSteps();
    const options = { ...own, ...normalizing(...listeners) };
    const [plain, live, merged] = [
      new Doc(own),
      new Doc(options),
      new Doc(options),
    ];
    exchange([plain, steps.slice(0, 3)]);
    const bold = plain.toJSON();
    const byLoad: Operations[] = [];
    const saving = listening(options, (event) => byLoad.push(event.operations));
    const loaded = Doc.fromJSON(saving, bold);
    exchange([live, steps.slice(0, 3)]);
    exchange([merged, [steps[0]!, byLoad[0]!]]);
    for (const each of [live, merged, loaded]) {
      expect(each.toJSON()).toStrictEqual(bold);
      exchange([each, steps.slice(3)]);
      expect(each.toJSON()).toStrictEqual(doc.toJSON());
    }
  });

  // It would be sent, and the listener can refuse it still.
  test.each<[string, (doc: Doc) => void]>([
    ["forceCommit", (doc) => doc.forceCommit()],
    ["exportHistory", (doc) => doc.undoManager.exportHistory()],
    ["undo", (doc) => doc.undoManager.undo()],
  ])("cannot commit what it changes, with %s", (_, commit) => {
    const { doc, own, steps } = makeSteps();
    const bold = steps.slice(0, 2);
    const loaded = new Doc(own);
    exchange([loaded, bold]);
    const sent: Operations[] = [];
    const options = listening(
      {
        ...own,
        ...normalizing((doc) => {
          if (!isBold(doc)) return;
          first(doc).state.title.set("of normalize");
          commit(doc);
        }),
      },
      (event) => sent.push(event.operations),
    );
    const live = new Doc(options);
    const byLoad = { ...options, id: doc.root.id };
    const error = /a normalize listener cannot commit/;
    expect(errorsOf(live, bold)).toStrictEqual([expect.stringMatching(error)]);
    expect(sent).toStrictEqual([[""], [""]]);
    expect(live.toJSON()).toStrictEqual(loaded.toJSON());
    expect(Doc.fromJSON(byLoad, loaded.toJSON()).toJSON()).toStrictEqual(
      loaded.toJSON(),
    );
    const merged = new Doc(own);
    exchange([merged, sent.slice(2)]);
    expect(merged.toJSON()).toStrictEqual(loaded.toJSON());
    errorsOf(live, steps);
    expect(live.toJSON()).toStrictEqual(doc.toJSON());
  });

  test.each(["undo", "redo"] as const)(
    "puts back an %s that it refuses",
    (type) => {
      const { own, steps } = makeSteps();
      const doc = new Doc({ ...own, undoManager, ...normalizing(refuse) });
      exchange([doc, steps.slice(0, 1)]);
      const { body } = first(doc).state;
      body.insert(0, "mine");
      doc.forceCommit();
      if (type === "redo") doc.undoManager.undo();
      const before = body.get();
      exchange([doc, steps.slice(1, 3)]);
      const popped = vi.fn();
      doc.undoManager.onPop(popped);
      doc.undoManager[type]();
      expect(body.get()).toBe(before);
      expect(popped).not.toHaveBeenCalled();
      exchange([doc, steps.slice(3, 4)]);
      doc.undoManager[type]();
      expect(body.get()).toBe(type === "redo" ? "mine" : "");
      expect(popped).toHaveBeenCalledOnce();
    },
  );

  test("can refuse an undo, and then fix the document: that is an edit", () => {
    const { own, steps } = makeSteps();
    const doc = new Doc({ ...own, undoManager, ...normalizing(refuse, write) });
    exchange([doc, steps.slice(0, 1)]);
    paragraph(doc, "mine");
    doc.forceCommit();
    exchange([doc, steps.slice(1, 2)]);
    const texts = () => paragraphs(doc).map(({ state }) => state.body.get());
    const popped = vi.fn();
    doc.undoManager.onPop(popped);
    doc.undoManager.undo();
    expect(popped).not.toHaveBeenCalled();
    expect(texts()).toStrictEqual(["", "mine", "of normalize"]);
    expect(doc.undoManager.canRedo()).toBe(false);
  });

  test("can refuse an edit of a document that it refused, and then fix it", () => {
    const { own, steps } = makeSteps();
    const doc = new Doc({ ...own, ...normalizing(refuse, write) });
    exchange([doc, steps.slice(0, 2)]);
    first(doc).state.title.set("refused");
    doc.forceCommit();
    expect(first(doc).state.title.get()).toBe("");
    expect(paragraphs(doc)[1]!.state.body.get()).toBe("of normalize");
  });

  test("cannot apply batches: its own edits would not be sent", () => {
    const { own, steps } = makeSteps();
    const apply = (doc: Doc) => doc.applyOperations(steps[0]!);
    const error = "a normalize listener cannot commit";
    expect(() => new Doc({ ...own, ...normalizing(apply) })).toThrow(error);
    const doc = new Doc({ ...own, ...normalizing(refuseAnd(apply)) });
    const [thrown] = errorsOf(doc, steps.slice(0, 2));
    expect(thrown).toContain(error);
    expect(first(doc).state.bold.get()).toBe(true);
  });
});

describe("crdt(), a change listener that throws", () => {
  const fails = (error: unknown) => () => {
    throw error;
  };

  test("does not stop the next one, which sends what normalize changes", () => {
    const [a, b] = [crdtDoc(), crdtDoc()];
    const made = batchOf(a, () => paragraph(a, "a"));
    const titled = new Doc({
      ...config,
      mode: crdt(),
      id: a.root.id,
      ...normalizing((doc) => {
        const title = doc.root.first && first(doc).state.title;
        if (title?.get() === "") title.set("of normalize");
      }),
    });
    const sent: Operations[] = [];
    const [one, two] = [new Error("one"), new Error("two")];
    titled.onChange(fails(one));
    titled.onChange(({ operations }) => sent.push(operations));
    expect(() => titled.applyOperations(made)).toThrow(one);
    expect(sent).toHaveLength(1);
    titled.onChange(fails(two));
    first(titled).state.body.insert(0, "b");
    expect(thrownBy(() => titled.forceCommit())).toStrictEqual([
      "Error: one",
      "Error: two",
    ]);
    exchange([a, sent], [b, [made, ...sent]]);
    expect(a.toJSON()).toStrictEqual(titled.toJSON());
    expect(b.toJSON()).toStrictEqual(titled.toJSON());
  });

  test("and a normalize listener that throws a symbol, give both", () => {
    const a = crdtDoc();
    const made = batchOf(a, () => paragraph(a, "a"));
    const refuse = fails(Symbol("refused"));
    const doc = new Doc({
      ...config,
      mode: crdt(),
      id: a.root.id,
      ...normalizing((doc) => doc.root.first && refuse()),
    });
    doc.onChange(fails(new Error("change")));
    expect(errorsOf(doc, [made])).toStrictEqual([
      "Symbol(refused)",
      "Error: change",
    ]);
    expect(doc.toJSON()).toStrictEqual(a.toJSON());
  });
});

describe("crdt(), applyOperations while the document cannot change", () => {
  test.each<[string, (doc: Doc, again: () => void) => void, string]>([
    [
      "in a change listener",
      (doc, again) => {
        doc.onChange(again);
        paragraph(doc, "a");
        doc.forceCommit();
      },
      "You can't trigger an update inside a change stage",
    ],
    [
      "in a forceCommit callback",
      (doc, again) => doc.forceCommit(again, {}),
      "You can't call forceCommit inside a forceCommit callback",
    ],
  ])("%s, throws, also with a batch that is ready", (_, run, error) => {
    const author = crdtDoc();
    const made = batchOf(author, () => paragraph(author, "B"));
    const titled = batchOf(author, () => first(author).state.title.set("T"));
    const doc = textDoc({ id: author.root.id }, true);
    exchange([doc, [titled]]);
    // It gets ready while the listeners of the one before it run.
    const errors: string[] = [];
    const stop = doc.onChange(() => errors.push(...errorsOf(doc, [[""]])));
    exchange([doc, [made]]);
    stop();
    run(doc, () => errors.push(...errorsOf(doc, [[""], made])));
    expect(errors).toStrictEqual([
      ...Array<string>(2).fill(
        "Error: You can't trigger an update inside a change stage",
      ),
      ...Array<string>(2).fill(`Error: ${error}`),
    ]);
    expect(byText(doc, "B").state.title.get()).toBe("T");
  });
});

describe("crdt(), what a change listener saves", () => {
  /** What is saved after `batches`, opened: it goes on like the document. */
  const expectSaved = (start: Doc, batches: Operations[], next: Operations) => {
    const { own, loaded } = loading(start);
    let json = loaded.toJSON();
    loaded.onChange(() => (json = loaded.toJSON()));
    exchange([loaded, batches]);
    const opened = Doc.fromJSON(own, json);
    exchange([loaded, [next]], [opened, [next]]);
    expect(JSON.stringify(opened.toJSON())).toBe(
      JSON.stringify(loaded.toJSON()),
    );
    return loaded;
  };

  test.each<[string, (doc: Doc) => void]>([
    ["node", (doc) => doc.root.first!.delete()],
    ["letter", (doc) => first(doc).state.body.delete(0, 1)],
  ])(
    "has the second delete of a %s, before the undo of the first",
    (_, del) => {
      const doc = crdtDoc();
      paragraph(doc, "X");
      doc.forceCommit();
      const start = reloaded(doc);
      const edits = [
        () => del(doc),
        () => doc.undoManager.undo(),
        () => del(doc),
      ];
      const [one, undo, two] = edits.flatMap((edit) => batchesOf(doc, edit));
      const end = expectSaved(start, [one!, two!], undo!);
      expect(end.toJSON()).toStrictEqual(doc.toJSON());
    },
  );

  test("has the delete of a node in a deleted box", () => {
    const { server, replica, edit } = orderedServer(
      (doc) => doc.root.append(doc.createNode(Box)),
      true,
    );
    const [a, b] = [replica(), replica({ undoManager })];
    const [added] = edit(a, (doc) =>
      doc.root.first!.append(doc.createNode(Box)),
    );
    const [inside] = edit(a, (doc) => doc.root.first!.first!.delete());
    const [box] = edit(b, (doc) => doc.root.first!.delete());
    const [undo] = edit(b, (doc) => doc.undoManager.undo());
    const end = expectSaved(server, [box!, added!, inside!], undo!);
    expect(end.root.first!.first).toBeUndefined();
  });

  test("has that an older value came, whose id a later delete goes over", () => {
    const { server, replica, edit } = orderedServer(
      (doc) => paragraph(doc),
      true,
    );
    const [a, b] = [replica(), replica()];
    const type = (at: number) =>
      edit(a, (doc) => first(doc).state.body.insert(at, "x"));
    const titled = (doc: Doc, title: string) =>
      edit(doc, (doc) => first(doc).state.title.set(title));
    const before = type(0);
    const older = titled(a, "older");
    const after = type(1);
    const deleted = edit(a, (doc) => first(doc).state.body.delete(0, 2));
    exchange([b, [...before, ...after]]);
    const newer = titled(b, "newer");
    const { own, loaded } = loading(server);
    let json = loaded.toJSON();
    loaded.onChange(() => (json = loaded.toJSON()));
    exchange([loaded, [...before, ...newer, ...older]]);
    const opened = Doc.fromJSON(own, json);
    exchange([opened, [...after, ...deleted]]);
    expect(texts(opened)).toStrictEqual([""]);
    expect(first(opened).state.title.get()).toBe("newer");
  });
});

describe("crdt(), a load", () => {
  test("of a node in one that was put after it", () => {
    const { replica } = orderedServer((doc) => {
      for (let i = 0; i < 4; i++) doc.root.append(doc.createNode(Box));
    }, true);
    const doc = replica();
    const [box, p, , r] = nodesOf(doc).map((node) => node.id);
    // The three after the first one go in it, and then "p", with the one after
    // it, in "r".
    exchange([
      doc,
      [
        ["zz.A,", 9, [p!, 3], [box!]],
        ["yy.B,", 9, [p!, 2], [r!]],
      ],
    ]);
    expect(treeOf(doc)).toStrictEqual([[[[], []]]]);
    const empty = textDoc({ id: doc.root.id }, true);
    exchange([empty, loading(doc).sent]);
    expect(empty.toJSON()).toStrictEqual(doc.toJSON());
  });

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

  test("of an empty document is normalized, and the others get what it adds", () => {
    const doc = crdtDoc();
    const fixed = normalizing((doc) => {
      if (!doc.root.first) paragraph(doc, "default");
    });
    const { sent, loaded } = loading(doc, fixed);
    expect(texts(loaded)).toStrictEqual(["default"]);
    exchange([doc, sent]);
    expect(doc.toJSON()).toStrictEqual(loaded.toJSON());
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

  test("with a delete of normalize undoes nothing newer", () => {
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

  describe("sent to another replica", () => {
    /**
     * A document of two sessions with a deleted letter, one that came back, a
     * moved one and a deleted node, all that it sent, and what its load sends.
     */
    const loadOf = () => {
      const sent: Operations[] = [];
      const send = ({ operations }: ChangeEvent) => sent.push(operations);
      const doc = new Doc({ ...config, mode: crdt(), undoManager });
      doc.onChange(send);
      const { body, title } = paragraph(doc, "abcd").state;
      const steps = [
        () => paragraph(doc, "gone"),
        () => body.delete(3, 1),
        () => body.delete(1, 1),
        () => doc.undoManager.undo(),
        () => body.moveTo(0, 1, body, 2),
        () => title.set("T"),
        () => doc.root.last!.delete(),
      ];
      for (const step of [() => undefined, ...steps]) {
        step();
        doc.forceCommit();
      }
      const own = { ...config, mode: crdt(), id: doc.root.id };
      const second = reloaded(doc);
      sent.push(...batchesOf(second, () => typeAtEnd(second, "x")));
      const byLoad: Operations[] = [];
      const loaded = Doc.fromJSON(
        listening(own, ({ operations }) => byLoad.push(operations)),
        second.toJSON(),
      );
      return { own, sent, byLoad, loaded };
    };
    const typeAtEnd = (doc: Doc, text: string) => {
      const { body } = first(doc).state;
      body.insert(body.length, text);
    };

    test("without edits, makes it the same document, which can go on", () => {
      const { own, sent, byLoad, loaded } = loadOf();
      typeAtEnd(loaded, "!");
      paragraph(loaded, "after the deleted one");
      loaded.forceCommit();
      const [load, edit] = byLoad;
      const orders = [
        [load!, edit!],
        // What came before it waits for it.
        [edit!, load!],
        [load!, edit!, ...sent],
        [...sent, load!, edit!],
        [sent[0]!, load!, edit!, ...sent],
      ];
      for (const order of orders) {
        const doc = new Doc(own);
        const { root } = doc;
        exchange([doc, order]);
        expect(texts(doc)).toStrictEqual(["bcax!", "after the deleted one"]);
        expect(doc.toJSON()).toStrictEqual(loaded.toJSON());
        // The app has the root.
        expect(doc.root).toBe(root);
        expect(root.last!.parent).toBe(root);
      }
    });

    test("whose normalize throws, is kept, without what it changed", () => {
      const { own, sent, byLoad, loaded } = loadOf();
      const { extension, fail } = failingNormalize();
      const doc = new Doc({
        ...own,
        extensions: [...own.extensions, extension],
      });
      fail(true);
      expect(() => doc.applyOperations(byLoad[0]!)).toThrow("normalize fails");
      fail(false);
      expect(doc.toJSON()).toStrictEqual(loaded.toJSON());
      exchange([doc, sent]);
      expect(doc.toJSON()).toStrictEqual(loaded.toJSON());
    });

    const saved = (doc: Doc) => JSON.stringify(doc.toJSON());
    const withRootText = { extensions: [{ nodes: [RootWithText, Paragraph] }] };

    test.each<[string, (doc: Doc) => void, Partial<DocConfig>?]>([
      ["nothing", () => undefined],
      ["a paragraph of its own", (doc) => paragraph(doc, "B")],
      [
        "one of its own that it deleted",
        (doc) => {
          const node = paragraph(doc, "B");
          doc.forceCommit();
          node.delete();
        },
      ],
      [
        "one of its own that it undid",
        (doc) => {
          paragraph(doc, "B");
          doc.forceCommit();
          doc.undoManager.undo();
        },
      ],
      [
        "one that normalize makes",
        () => undefined,
        normalizing((doc) => {
          if (!doc.root.first) paragraph(doc, "B");
        }),
      ],
    ])("with %s, ends the same in any order", (_, edit, options) => {
      const doc = crdtDoc();
      paragraph(doc, "a");
      doc.forceCommit();
      for (const order of [
        [0, 1],
        [1, 0],
        [1, 0, 0, 1],
        [0, 1, 0],
      ]) {
        const { own, sent, loaded } = loading(doc, {}, (doc) => {
          typeAtEnd(doc, "!");
          doc.root.prepend(doc.createNode(Box));
        });
        const theirs: Operations[] = [];
        const listen = ({ operations }: ChangeEvent) => theirs.push(operations);
        const other = new Doc(
          listening({ ...own, ...options, undoManager }, listen),
        );
        edit(other);
        exchange([other, order.map((at) => sent[at]!)], [loaded, theirs]);
        expect(texts(other)).toContain("a!");
        expect(saved(other)).toBe(saved(loaded));
      }
    });

    test("and one of a later state, end the same in any order", () => {
      const doc = crdtDoc();
      paragraph(doc, "a");
      doc.forceCommit();
      const [before] = loading(doc).sent;
      typeAtEnd(doc, "!");
      doc.forceCommit();
      const { own, sent } = loading(doc);
      for (const order of [
        [before!, ...sent],
        [...sent, before!],
      ]) {
        const other = new Doc(own);
        exchange([other, order]);
        expect(saved(other)).toBe(saved(doc));
      }
    });

    test.each<[string, (doc: Doc) => void, Partial<DocConfig>?]>([
      [
        "what normalize changes in it",
        () => undefined,
        normalizing((doc) => {
          const node = doc.root.first;
          if (node?.is(Paragraph) && node.state.body.length === 1)
            node.state.body.insert(1, "n");
        }),
      ],
      [
        "what normalize sets as it was",
        () => undefined,
        {
          strictMode: false,
          ...normalizing((doc) => {
            const node = doc.root.first;
            if (node?.is(Paragraph)) node.state.title.set("");
          }),
        },
      ],
      ["only deleted nodes", (doc) => doc.root.first!.delete()],
      [
        "only a text in the root",
        (doc) => {
          doc.root.first!.delete();
          if (doc.root.is(RootWithText)) doc.root.state.title.insert(0, "T");
        },
        withRootText,
      ],
    ])("has all of it, with %s", (_, edit, options) => {
      const doc = textDoc(withRootText, true);
      const made = batchesOf(doc, () => paragraph(doc, "a"));
      edit(doc);
      doc.forceCommit();
      const { own, sent, loaded } = loading(doc, options);
      expect(sent).toHaveLength(1);
      const other = new Doc({ ...config, ...own });
      // What came before it brings nothing back.
      exchange([other, [...sent, ...made]]);
      expect(saved(other)).toBe(saved(loaded));
    });

    test("sends only what is in it, not what normalize made before", () => {
      const doc = crdtDoc();
      paragraph(doc, "a");
      doc.forceCommit();
      const calls: (string | undefined)[] = [];
      const { own, sent, loaded } = loading(
        doc,
        normalizing((doc) => {
          calls.push(doc.root.first?.id);
          if (!doc.root.first) paragraph(doc, "default");
        }),
      );
      const other = new Doc({ ...own, extensions: config.extensions });
      exchange([other, sent]);
      expect(texts(other)).toStrictEqual(["a"]);
      expect(saved(other)).toBe(saved(loaded));
      // Once, and once more in strict mode.
      expect(calls).toStrictEqual([doc.root.first!.id, doc.root.first!.id]);
    });

    /** A state with an edit that waits for `made`, which has "B". */
    const waiting = () => {
      const doc = crdtDoc();
      const [made] = batchesOf(doc, () => paragraph(doc, "B"));
      const typed = batchesOf(doc, () => typeAtEnd(doc, "!"));
      const other = textDoc({ id: doc.root.id }, true);
      paragraph(other, "A");
      exchange([other, typed]);
      return { made: made!, ...loading(other) };
    };

    test("keeps the edits that wait in it, in what a change listener saves", () => {
      const { made, own, sent } = waiting();
      const jsons: JsonDoc[] = [];
      const doc = new Doc(own);
      doc.onChange(() => jsons.push(doc.toJSON()));
      exchange([doc, sent]);
      const opened = Doc.fromJSON(own, jsons.at(-1)!);
      exchange([doc, [made]], [opened, [made]]);
      expect(texts(doc).sort()).toStrictEqual(["A", "B!"]);
      expect(saved(opened)).toBe(saved(doc));
    });

    test.each(["a load", "a batch"])(
      "after %s, what a change listener saves has the edits that were ready",
      (by) => {
        const doc = crdtDoc();
        const [made] = batchesOf(doc, () => paragraph(doc, "B"));
        const titled = (doc: Doc, title: string) =>
          batchesOf(doc, () => byText(doc, "B").state.title.set(title));
        // A clock that is newer than the next one of who gets only the first.
        const [old] = ["1", "2", "3"].flatMap((title) => titled(doc, title));
        const [last] = titled(reloaded(doc), "4");
        const other = textDoc({ id: doc.root.id }, true);
        const sender = textDoc({ id: doc.root.id }, true);
        exchange([sender, [made!]]);
        exchange([other, [last!]]);
        const jsons: JsonDoc[] = [];
        other.onChange(() => jsons.push(other.toJSON()));
        const { own, sent } = loading(sender);
        exchange([other, by === "a load" ? sent : [made!]]);
        // Before "4" is applied: the edit after it has to be newer.
        const opened = Doc.fromJSON(own, jsons[0]!);
        expect(byText(opened, "B").state.title.get()).toBe("4");
        titled(opened, "mine");
        exchange([opened, [old!]]);
        expect(byText(opened, "B").state.title.get()).toBe("mine");
      },
    );

    test("with a waiting edit that fails, has all but that one", () => {
      const doc = crdtDoc();
      const made = batchesOf(doc, () => paragraph(doc, "B"));
      const other = textDoc({ id: doc.root.id }, true);
      paragraph(other, "A");
      const node = doc.root.first!.id;
      exchange([other, [["zz.9,", `${node}|x`]]]);
      const { own, sent } = loading(other);
      const third = new Doc(own);
      exchange([third, made]);
      expect(() => third.applyOperations(sent[0]!)).toThrow("is not a letter");
      expect(texts(third).sort()).toStrictEqual(["A", "B"]);
    });

    test("whose normalize throws, is kept with the edits that wait in it", () => {
      const { made, own, sent } = waiting();
      const { extension, fail } = failingNormalize();
      const extensions = [...own.extensions, extension];
      const doc = new Doc({ ...own, extensions });
      fail(true);
      expect(() => doc.applyOperations(sent[0]!)).toThrow("normalize fails");
      fail(false);
      expect(texts(doc)).toStrictEqual(["A"]);
      exchange([doc, [made]]);
      expect(texts(doc).sort()).toStrictEqual(["A", "B!"]);
    });

    test("has the text and the values of the root", () => {
      const Root = defineNode({
        type: "root",
        state: { title: text(), name: string("") },
      });
      const base = {
        type: "root",
        mode: crdt(),
        extensions: [{ nodes: [Root, Paragraph] }],
      };
      const rootOf = ({ root }: Doc) => {
        if (!root.is(Root)) throw new Error("not that root");
        return root.state;
      };
      const doc = new Doc(base);
      rootOf(doc).title.insert(0, "ab");
      rootOf(doc).name.set("N");
      paragraph(doc, "c");
      doc.forceCommit();
      const own = { ...base, id: doc.root.id };
      const byLoad: Operations[] = [];
      const loaded = Doc.fromJSON(
        listening(own, ({ operations }) => byLoad.push(operations)),
        doc.toJSON(),
      );
      const other = new Doc(own);
      const { title, name } = rootOf(other);
      exchange([other, byLoad]);
      title.insert(2, "!");
      other.forceCommit();
      expect([title.get(), name.get()]).toStrictEqual(["ab!", "N"]);
      expect(rootOf(reloaded(other)).title.get()).toBe("ab!");
      expect(texts(loaded)).toStrictEqual(texts(other));
    });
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
    const [c, d] = [replica(), replica()];
    const [title] = edit(c, (doc) => first(doc).state.title.set("X"));
    const [bold] = edit(a, (doc) => {
      doc.applyOperations(title!);
      first(doc).state.bold.set(true);
    }).slice(-1);
    // Of another one: what normalize sends would wait for it.
    const typed = edit(d, (doc) => first(doc).state.body.insert(0, "one"));
    exchange([b, typed]);
    const normalized = edit(b, (doc) => doc.applyOperations(bold!));
    exchange([a, [...normalized, ...typed]], [b, [title!]]);
    expect(first(b).state.title.get()).toBe("X");
    expect(b.toJSON()).toStrictEqual(a.toJSON());
  });

  test("stay if normalize throws after them, without its own", () => {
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
    const [bad] = edit(a, (doc) => first(doc).state.title.set("bad"));
    expect(() => b.applyOperations(bad!)).toThrowError("normalize fails");
    expect(b.toJSON()).toStrictEqual(a.toJSON());
  });

  test("have their previous value in getPrev", () => {
    const { replica, edit } = orderedServer((doc) => paragraph(doc), true);
    const [a, b] = [replica(), replica()];
    const prevs: unknown[] = [];
    b.onChange(() => prevs.push(first(b).state.title.getPrev()));
    exchange([b, edit(a, (doc) => first(doc).state.title.set("new"))]);
    expect(prevs).toStrictEqual([[true, ""]]);
  });

  test("that change nothing seen are in what a change listener saves", () => {
    const { replica, edit } = orderedServer((doc) => paragraph(doc), true);
    const [a, b, c] = [replica(), replica(), replica()];
    const jsons: JsonDoc[] = [];
    b.onChange(() => jsons.push(b.toJSON()));
    const [older] = edit(a, (doc) => first(doc).state.title.set("older"));
    exchange([c, [older!]]);
    const [latest] = edit(c, (doc) => first(doc).state.title.set(""));
    exchange([b, [latest!]]);
    const { own } = loading(b);
    const opened = Doc.fromJSON(own, jsons.at(-1)!);
    exchange([opened, [older!]], [b, [older!]]);
    expect(first(opened).state.title.get()).toBe("");
    // Only the first time: then there is nothing to save.
    const saves = jsons.length;
    exchange([b, [older!, latest!, ...loading(b).sent]]);
    expect(jsons).toHaveLength(saves);
  });

  test("that are null go back to the default", () => {
    const Task = defineNode({
      type: "task",
      state: {
        due: defineState({
          fromJSON: (json) =>
            typeof json === "string" || json === null ? json : "unset",
        }),
      },
    });
    const own = { ...config, extensions: [{ nodes: [Task] }], mode: crdt() };
    const doc = new Doc(own);
    const { due } = doc.createNode(Task).state;
    due.set(null);
    due.set("unset");
    expect(due.get()).toBe("unset");
    const task = doc.createNode(Task);
    doc.root.append(task);
    doc.forceCommit();
    const set = (value: string | null) =>
      batchesOf(doc, () => task.state.due.set(value));
    const other = new Doc({ ...own, id: doc.root.id });
    const [null1, unset] = [set(null), set("unset")];
    exchange([other, [...loading(doc, own).sent, ...null1, ...unset]]);
    expect(unset).toHaveLength(1);
    expect(set("unset")).toHaveLength(0);
    expect(other.toJSON()).toStrictEqual(doc.toJSON());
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

type Point = { x: number; y: number };

const isPoint = (json: unknown): json is Point =>
  typeof json === "object" && json !== null && "x" in json && "y" in json;

describe("crdt(), a value whose keys are not in the order of its type", () => {
  /** Written as what it says, not by its key. */
  class Money {
    constructor(readonly x: number) {}
    toJSON() {
      return { amount: this.x };
    }
  }
  class Total extends Array<number> {
    toJSON() {
      return ["total"];
    }
  }
  /** Written by the key that it is in. */
  class Amount {
    toJSON(key: string) {
      return key === "amount" ? 7 : {};
    }
  }
  class Amounts extends Array<number> {
    toJSON(key: string) {
      return key === "0" ? [7] : [];
    }
  }
  class Turned {
    x = 0;
    y = 0;
    toJSON(key: string) {
      return key ? { y: 0, x: 0 } : { x: 0, y: 0 };
    }
  }
  /** It has a `toJSON` only when it is read. */
  const proxyOf = (target: object) =>
    new Proxy(target, {
      get: (target, key): unknown =>
        key === "toJSON" ? () => 7 : Reflect.get(target, key),
    });
  const boxed = Object.defineProperty(new Number(7), "constructor", {
    value: Object,
  });
  /** `value` with a hidden `toJSON` that writes `json`. */
  const writtenAs = (value: object, json: unknown) =>
    Object.defineProperty(value, "toJSON", { value: () => json });
  const cycle: { next?: unknown } = {};
  cycle.next = [cycle, new Date(0)];
  class Link {
    constructor(readonly next: unknown) {}
  }
  /** Its key is not its own, so it is not written. */
  class Origin {}
  Object.assign(Origin.prototype, { x: 0, constructor: Object });

  const Pin = defineNode({
    type: "pin",
    state: {
      at: defineState({
        fromJSON: (json) => (isPoint(json) ? json : { x: 0, y: 0 }),
      }),
    },
    additionalState: defineState({
      fromJSON: (json) => (isPoint(json) ? json : { x: 0, y: 0 }),
    }),
  });
  const extensions = [{ nodes: [Pin] }];

  /** A document with a pin, committed, and a replica that gets its edits. */
  const pinned = () => {
    const doc = new Doc({ ...config, extensions, mode: crdt() });
    const pin = doc.createNode(Pin);
    doc.root.append(pin);
    doc.forceCommit();
    const { own, loaded } = loading(doc, { extensions });
    doc.onChange(({ operations }) => loaded.applyOperations(operations));
    return { doc, pin, own, other: loaded };
  };
  const pinOf = (doc: Doc) => JSON.stringify(doc.root.first!.toJSON()[2]);

  test("the default otherwise, is the same in a load", () => {
    const { doc, pin, own, other } = pinned();
    pin.state.at.set({ y: 0, x: 0 });
    pin.additionalState.set("to", { y: 0, x: 0 });
    doc.forceCommit();
    expect(pinOf(doc)).toBe('{"at":{"y":0,"x":0},"to":{"y":0,"x":0}}');
    for (const saved of [doc, other])
      expect(pinOf(Doc.fromJSON(own, saved.toJSON()))).toBe(pinOf(doc));
  });

  test("the default, set again, is not saved", () => {
    const { doc, pin } = pinned();
    const before = doc.toJSON();
    pin.state.at.set({ y: 1, x: 1 });
    doc.forceCommit();
    pin.state.at.set({ x: 0, y: 0 });
    doc.forceCommit();
    const [, root, types] = doc.toJSON();
    expect([root, types]).toStrictEqual([before[1], before[2]]);
    expect(JSON.stringify(doc.toJSON())).not.toContain('"x"');
  });

  test.each([
    ["the same", { a: [{ x: 0, y: 0 }], b: null }, false],
    ["with a key less", { a: [{ x: 0, y: 0 }] }, true],
    ["with a key more", { a: [{ x: 0, y: 0 }], b: null, c: 0 }, true],
    [
      "with a key more, undefined",
      { a: [{ x: 0, y: 0 }], b: null, c: undefined },
      false,
    ],
    ["in another order", { b: null, a: [{ x: 0, y: 0 }] }, true],
    ["in another order inside", { a: [{ y: 0, x: 0 }], b: null }, true],
    ["with a longer list", { a: [{ x: 0, y: 0 }, 1], b: null }, true],
    ["with an object, not a list", { a: { 0: 1 }, b: null }, true],
    ["with a list, not null", { a: [{ x: 0, y: 0 }], b: [] }, true],
    ["a list, not an object", [], true],
  ])("a value %s is saved only if it is not the default", (_, value, saved) => {
    const Page = defineNode({
      type: "page",
      state: {
        at: defineState({
          fromJSON: (json) => json ?? { a: [{ x: 0, y: 0 }], b: null },
        }),
      },
    });
    const doc = new Doc({
      ...config,
      extensions: [{ nodes: [Page] }],
      mode: crdt(),
    });
    const page = doc.createNode(Page);
    page.state.at.set(value);
    doc.root.append(page);
    doc.forceCommit();
    expect(JSON.stringify(doc.toJSON()).includes(JSON.stringify(value))).toBe(
      saved,
    );
  });

  test.each([
    ["a Date in an object", { when: {} }, { when: new Date(0) }],
    ["a Date in a list", [{}], [new Date(0)]],
    ["a Date", {}, new Date(0)],
    ["an object with toJSON", { x: 0 }, new Money(0)],
    ["a list with toJSON", { all: [] }, { all: new Total() }],
    ["what inherits its keys", { at: { x: 0 } }, { at: new Origin() }],
    ["a toJSON by its key", { amount: {} }, { amount: new Amount() }],
    ["a toJSON by its place", { all: [[]] }, { all: [new Amounts()] }],
    ["a toJSON in order", { at: { x: 0, y: 0 } }, { at: new Turned() }],
    ["a toJSON of a proxy", { amount: {} }, { amount: proxyOf({}) }],
    ["a toJSON of a proxy of a list", { all: [] }, { all: proxyOf([]) }],
    ["a toJSON of a proxy, as a whole", {}, proxyOf({})],
    ["a boxed number", { amount: {} }, { amount: boxed }],
  ])("%s, with the keys of the default, is saved and sent", (_, no, value) => {
    const Page = defineNode({
      type: "page",
      state: { at: defineState({ fromJSON: (json): unknown => json ?? no }) },
    });
    const extensions = [{ nodes: [Page] }];
    const doc = new Doc({ ...config, extensions, mode: crdt() });
    const { own, loaded } = loading(doc, { extensions });
    doc.onChange(({ operations }) => loaded.applyOperations(operations));
    const page = doc.createNode(Page);
    page.state.at.set(value);
    doc.root.append(page);
    doc.forceCommit();
    const reloaded = Doc.fromJSON(own, doc.toJSON());
    for (const each of [doc, loaded, reloaded])
      expect(pinOf(each)).toBe(JSON.stringify({ at: value }));
  });

  test.each([
    ["a list with its own toJSON", [0], () => writtenAs([0], [0])],
    ["an object with its own toJSON", { x: 0 }, () => writtenAs({}, { x: 0 })],
    [
      "a value with a toJSON inside",
      { a: [] },
      () => ({ a: writtenAs([], []) }),
    ],
    ["a number with a toJSON", 7, () => writtenAs({}, 7)],
    ["a key that is undefined", {}, () => ({ x: undefined })],
    ["a list with undefined", [null], () => [undefined]],
    ["a list with NaN", [null], () => [NaN]],
  ])(
    "%s, written as the default, is the default for each replica",
    (_, no, write) => {
      const extra = defineState({
        fromJSON: (json): unknown => json ?? no,
        toJSON: write,
      });
      const Page = defineNode({ type: "page", additionalState: extra });
      const extensions = [{ nodes: [Page] }];
      const doc = new Doc({ ...config, extensions, mode: crdt() });
      const { own, loaded } = loading(doc, { extensions });
      doc.onChange(({ operations }) => loaded.applyOperations(operations));
      const page = doc.createNode(Page);
      page.additionalState.set("k", "any");
      doc.root.append(page);
      doc.forceCommit();
      for (const each of [doc, loaded, Doc.fromJSON(own, doc.toJSON())]) {
        const page = each.root.first!;
        expect(page.is(Page) && page.additionalState.keys()).toStrictEqual([]);
        expect(JSON.stringify(each.toJSON())).not.toContain('"k"');
      }
    },
  );

  test("a toJSON that saves another document does not change what it is compared with", () => {
    /** A page whose key "k" has `no` by default, and is written by `write`. */
    const pageWith = (no: Json, write: (value: unknown) => object) => {
      const extra = defineState({
        fromJSON: (json): unknown => json ?? no,
        toJSON: write,
      });
      const Page = defineNode({ type: "page", additionalState: extra });
      const extensions = [{ nodes: [Page] }];
      const doc = new Doc({ ...config, extensions, mode: crdt() });
      const page = doc.createNode(Page);
      return { doc, page, extensions };
    };
    const inner = pageWith([1], (value) => writtenAs([], value));
    inner.page.additionalState.set("k", [2]);
    const saving = (value: unknown) =>
      Object.defineProperty([value].flat(), "toJSON", {
        value: () => {
          expect(inner.page.additionalState.keys()).toStrictEqual(["k"]);
          return value;
        },
      });
    const { doc, page, extensions } = pageWith([0], saving);
    const { own, loaded } = loading(doc, { extensions });
    doc.onChange(({ operations }) => loaded.applyOperations(operations));
    page.additionalState.set("same", [0]);
    page.additionalState.set("other", [1]);
    doc.root.append(page);
    doc.forceCommit();
    for (const each of [doc, loaded, Doc.fromJSON(own, doc.toJSON())])
      expect(pinOf(each)).toBe('{"other":[1]}');
  });

  test("each default is written as text once, whatever the order of the nodes", () => {
    const pageOf = (type: string) => {
      const no = { when: {}, type };
      const at = defineState({ fromJSON: (json): unknown => json ?? no });
      return defineNode({ type, state: { at } });
    };
    const types = [pageOf("one"), pageOf("two")];
    const extensions = [{ nodes: types }];
    const doc = new Doc({ ...config, extensions, mode: crdt() });
    for (let i = 0; i < 20; i++) {
      const page = doc.createNode(types[i % 2]!);
      page.state.at.set({ when: new Date(i) });
      doc.root.append(page);
    }
    doc.forceCommit();
    const stringify = vi.spyOn(JSON, "stringify");
    doc.toJSON();
    const { length } = stringify.mock.calls;
    stringify.mockRestore();
    // 20 values and 2 defaults.
    expect(length).toBeLessThanOrEqual(22);
  });

  test("a getter that is not written does not run", () => {
    const meta = Object.defineProperties(
      {},
      Object.fromEntries(
        ["valueOf", "constructor", "x"].map((key) => [
          key,
          {
            get: () => {
              throw new Error(`${key} was read`);
            },
          },
        ]),
      ),
    );
    const Page = defineNode({
      type: "page",
      state: {
        at: defineState({
          fromJSON: (json) => ({ meta, n: isPoint(json) ? json.x : 0 }),
        }),
      },
    });
    const extensions = [{ nodes: [Page] }];
    const doc = new Doc({ ...config, extensions, mode: crdt() });
    const page = doc.createNode(Page);
    page.state.at.set({ meta, n: 1 });
    doc.root.append(page);
    doc.forceCommit();
    page.state.at.set({ meta, n: 2 });
    doc.forceCommit();
    expect(JSON.stringify(doc.toJSON())).toContain('{"meta":{},"n":2}');
  });

  test("a value that is not JSON throws where it is written, not before", () => {
    const Page = defineNode({
      type: "page",
      state: {
        at: defineState({ fromJSON: (json): unknown => json ?? { next: [] } }),
      },
    });
    const extensions = [{ nodes: [Page] }];
    const doc = new Doc({ ...config, extensions, mode: crdt() });
    const page = doc.createNode(Page);
    page.state.at.set({ next: new Set([1]), cycle });
    doc.root.append(page);
    doc.forceCommit();
    const saved = doc.toJSON();
    expect(() => JSON.stringify(saved)).toThrowError("circular");
  });

  test.each([
    ["toJSON", (next: unknown) => ({ toJSON: 0, next })],
    ["constructor", (next: unknown) => ({ constructor: next })],
    ["valueOf", (next: unknown) => ({ valueOf: next })],
    ["a class", (next: unknown) => new Link(next)],
  ])(
    "a deep value with %s is written as text once, or not at all",
    (_, link) => {
      const deep = () => {
        let value: unknown = null;
        for (let i = 0; i < 1_000; i++) value = link(value);
        return { value };
      };
      const no = deep();
      const Page = defineNode({
        type: "page",
        state: { at: defineState({ fromJSON: (json): unknown => json ?? no }) },
      });
      const extensions = [{ nodes: [Page] }];
      const doc = new Doc({ ...config, extensions, mode: crdt() });
      const page = doc.createNode(Page);
      page.state.at.set(deep());
      doc.root.append(page);
      doc.forceCommit();
      const stringify = vi.spyOn(JSON, "stringify");
      const saved = doc.toJSON();
      const { length } = stringify.mock.calls;
      stringify.mockRestore();
      expect(length).toBeLessThanOrEqual(2);
      expect(JSON.stringify(saved)).not.toContain('"value"');
    },
  );

  test("a save does not walk a default with many keys for each value", () => {
    const count = 8_000;
    const wide = Object.fromEntries(
      Array.from({ length: count }, (__, i) => [`key${i}`, i]),
    );
    const Page = defineNode({
      type: "page",
      state: { at: defineState({ fromJSON: (json) => json ?? wide }) },
    });
    const extensions = [{ nodes: [Page] }];
    const doc = new Doc({ ...config, extensions, mode: crdt() });
    const pages = Array.from({ length: count }, () => doc.createNode(Page));
    for (const page of pages) page.state.at.set({ x: 1 });
    doc.root.append(...pages);
    doc.forceCommit();
    const start = performance.now();
    doc.toJSON();
    // About 2 ms, and 800 ms when it read the keys of the default for each.
    expect(performance.now() - start).toBeLessThan(300);
  });

  test("a long default that no node changed takes no time in a save", () => {
    const words = Array.from({ length: 20_000 }, (_, i) => `word${i}`);
    const Page = defineNode({
      type: "page",
      state: { words: defineState({ fromJSON: () => words }) },
    });
    const doc = new Doc({
      ...config,
      extensions: [{ nodes: [Page] }],
      mode: crdt(),
    });
    doc.root.append(doc.createNode(Page));
    doc.forceCommit();
    const start = performance.now();
    doc.toJSON();
    // Less than 1 ms, and 1,800 ms when it was read once for each word.
    expect(performance.now() - start).toBeLessThan(500);
  });

  test("the default otherwise, set while its node is out, is updated in the event, and the others get it", () => {
    const { doc, pin, other } = pinned();
    const updated: boolean[] = [];
    doc.onChange(({ diff }) => updated.push(diff.updated.has(pin.id)));
    pin.delete();
    pin.state.at.set({ y: 0, x: 0 });
    doc.root.append(pin);
    doc.forceCommit();
    expect(updated).toStrictEqual([true]);
    expect(pinOf(other)).toBe('{"at":{"y":0,"x":0}}');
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
      "only doc.undoManager applies an inverse",
    );
    doc.undoManager.undo();
    expect(texts(doc)).toStrictEqual(["ab"]);
  });

  test("of a load are empty: nothing undoes it", () => {
    const doc = crdtDoc();
    paragraph(doc, "ab");
    doc.forceCommit();
    const inverses: Operations[] = [];
    const own = { ...config, mode: crdt(), id: doc.root.id };
    Doc.fromJSON(
      listening(own, (event) => inverses.push(event.inverseOperations)),
      doc.toJSON(),
    );
    expect(inverses).toStrictEqual([["~"]]);
  });
});

describe("crdt(), a text with the key ''", () => {
  test("of a deleted node is stored apart from its children, in any order", () => {
    const Bare = defineNode({ type: "bare", state: { "": text() } });
    const extensions = [{ nodes: [Bare] }];
    const doc = new Doc({ ...config, extensions, mode: crdt() });
    doc.root.append(doc.createNode(Bare));
    doc.forceCommit();
    const edits: ((node: DocNode) => void)[] = [
      (node) => node.delete(),
      (node) => node.append(node.doc.createNode(Bare)),
      (node) => node.is(Bare) && node.state[""].insert(0, "x"),
    ];
    const batches = edits.flatMap((edit) => {
      const { loaded } = loading(doc, { extensions });
      return batchesOf(loaded, () => edit(loaded.root.first!));
    });
    expect(inEveryOrder(doc, batches, undefined, extensions)).toHaveLength(1);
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

describe("crdt(), an operation that names an item as what it is not", () => {
  // Written by hand: the API never makes one. "a" is deleted and comes back
  // meanwhile, and "e" is empty, and the id after its own is of an edit.
  type Ids = { a: string; b: string; e: string; inA: string; inB: string };
  const setup = () => {
    const base = orderedServer((doc) => {
      for (const text of ["a", "b", ""]) paragraph(doc, text);
    }, true);
    const [a, b, e] = paragraphs(base.server);
    e!.state.bold.set(true);
    base.server.forceCommit();
    const doc = base.replica({ undoManager });
    const meanwhile = [
      ...base.edit(doc, (doc) => first(doc).delete()),
      ...base.edit(doc, (doc) => doc.undoManager.undo()),
    ];
    const ids: Ids = {
      ...{ a: a!.id, b: b!.id, e: e!.id },
      ...{ inA: a!.state.body.idAt(0), inB: b!.state.body.idAt(0) },
    };
    return { ...base, doc, meanwhile, ids };
  };

  test.each<[string, (ids: Ids) => [error: string, ...row: Json[]]]>([
    [
      "a letter as the box of a node that moves",
      ({ b, inA }) => [`'${inA}' is not a node`, 9, b, [inA]],
    ],
    [
      "a letter as the box of a new node",
      ({ inA }) => [`'${inA}' is not a node`, 7, "p", 0, inA],
    ],
    [
      "a letter as the node of a text",
      ({ inA, inB }) => [`'${inA}' is not a node`, 9, inB, [inA, "body"]],
    ],
    [
      "a letter as the one before a node that moves",
      ({ b, inA }) => [`'${inA}' is not a node`, 9, b, inA],
    ],
    [
      "a letter as the one before a new node",
      ({ inA }) => [`'${inA}' is not a node`, 7, "p", inA],
    ],
    [
      "an id of another batch as a new node",
      ({ inA }) => [`'${inA}' is not an id of its batch`, 7, [[inA, "p"]]],
    ],
    [
      "an id of another batch as a new letter",
      ({ b }) => ["'s.9' is not an id of its batch", `s.9>@${b},body|x`],
    ],
    [
      "an id of another batch as a new place",
      ({ b, inA }) => [`'${inA}' is not an id of its batch`, 9, b, [0], 0, inA],
    ],
    [
      "a letter as the node of a value",
      ({ inA }) => [
        `'${inA}' is not a node`,
        [3, inA, 1],
        [3, inA, "title", "x"],
      ],
    ],
    [
      "a node as a letter that comes back",
      ({ a }) => [`'${a}' is not a letter`, `${a}+2>|x`],
    ],
    [
      "a node as the one before a new letter",
      ({ a }) => [`'${a}' is not a letter`, `${a}|x`],
    ],
    [
      "a node as the one before a letter that moves",
      ({ a, inB }) => [`'${a}' is not a letter`, 9, inB, a],
    ],
    [
      "a letter that moves next to nodes",
      ({ a, inB }) => [`'${inB}' is not a node`, 9, inB, [a]],
    ],
    [
      "a node that moves into a text",
      ({ a, b }) => [`'${b}' is not a letter`, 9, b, [a, "body"]],
    ],
    [
      "a value as a text",
      ({ a, inB }) => ["'title' is not a text", 9, inB, [a, "title"]],
    ],
    [
      "a text that the root does not have",
      ({ inB }) => ["'body' is not a text", 9, inB, [0, "body"]],
    ],
    [
      "an edit as a node, after one in a range",
      ({ e }) => [`'${e}' is not a node`, 9, [e, 2], [0]],
    ],
  ])("%s, throws and changes nothing in any order", (_, of) => {
    const { server, doc, meanwhile, ids } = setup();
    const [error, ...row] = of(ids);
    const bad: Operations = ["zz.9,"];
    row.forEach((part, at) => Reflect.set(bad, at + 1, part));
    expect(
      inEveryOrder(
        server,
        [...meanwhile, bad],
        `Invalid operations: ${error}.`,
      ),
    ).toStrictEqual([doc.toJSON()]);
  });

  test.each<[string, (ids: Ids) => Json[]]>([
    ["a node as another type", ({ a }) => [7, 1, [[a, "box"]]]],
    ["a node as another type later", ({ a }) => [7, 2, [[a, "box"]]]],
    ["a letter as a greater one", ({ inA }) => [`${inA}+1>|x`]],
    ["a letter as a smaller one", ({ inA }) => [`${inA}+1>|A`]],
    ["a letter as another one later", ({ inA }) => [`${inA}+2>|A`]],
  ])("%s ends the same in any order", (_, of) => {
    const { server, meanwhile, ids } = setup();
    const bad: Operations = ["zz.9,"];
    of(ids).forEach((part, at) => Reflect.set(bad, at + 1, part));
    expect(inEveryOrder(server, [...meanwhile, bad])).toHaveLength(1);
  });

  test.each(["-----.0,", "-----.zz,", "zz.0,", "zz.zz,"])(
    "a node as another type while others set its values ends the same in any order, from %s",
    (head) => {
      // The type and the values of the newest one win, and a value set after
      // them comes back if its type does, also after a load.
      const { server, edit, doc, meanwhile, ids } = setup();
      const title = edit(doc, (doc) => first(doc).state.title.set("T"));
      const bad: Operations = [head, 7, 1, [[ids.a, "box"]]];
      expect(inEveryOrder(server, [...meanwhile, ...title, bad])).toHaveLength(
        1,
      );
    },
  );

  test("a node as another type is not what an undo here has values for", () => {
    const { doc, ids } = setup();
    first(doc).state.title.set("t");
    doc.forceCommit();
    doc.applyOperations(["zz.9,", 7, 2, [[ids.a, "box"]]]);
    const before = doc.toJSON();
    doc.undoManager.undo();
    expect(doc.root.first!.type).toBe("box");
    expect(doc.toJSON()).toStrictEqual(before);
  });

  // "a" is in its second life, as a type of its own.
  const Count = defineNode({ type: "count", state: { title: number(0) } });
  const Strict = defineNode({
    type: "strict",
    state: {
      title: defineState({
        fromJSON: (json) => {
          if (json === "bad") throw new Error("a title cannot be bad");
          return typeof json === "string" ? json : "";
        },
      }),
    },
  });
  const extensions = [...config.extensions, { nodes: [Count, Strict] }];
  const titledAs = (
    head: string,
    a: string,
    title: Json,
    ...rows: [7, string][]
  ) => {
    const batch: Operations = [
      head,
      ...rows,
      [3, a, 2],
      [3, a, "title", title],
    ];
    return batch;
  };

  test.each<[string, string, string, Json]>([
    ["reads it as another one", "count", "p", "hi"],
    ["does not have it", "p", "box", 7],
    ["cannot read it", "strict", "p", "bad"],
  ])(
    "a value for a type of the same life that %s is the one that came, in any order",
    (_, before, after, title) => {
      const { server, meanwhile, ids } = setup();
      const batches: Operations[] = [
        ...meanwhile,
        ["zz.9,", 7, 2, [[ids.a, before]]],
        ["zz.A", 7, 2, [[ids.a, after]]],
        titledAs("yy.B,", ids.a, title),
      ];
      const ends = inEveryOrder(server, batches, undefined, extensions);
      expect(ends).toHaveLength(1);
      expect(JSON.stringify(ends)).toContain(JSON.stringify(title));
    },
  );

  test("a node in a deleted one, letters typed in another, and a value that its type does not have are each read as what they are", () => {
    const { replica, edit, meanwhile, ids } = setup();
    const [ana, bob, end] = [replica(), replica(), replica()];
    const byAna = edit(ana, (doc) => {
      const [, b, empty] = paragraphs(doc);
      b!.state.body.insert(1, "typed");
      const node = doc.createNode(Paragraph);
      node.state.title.set("in it");
      empty!.append(node);
    });
    const byBob = edit(bob, (doc) => {
      for (const node of paragraphs(doc).slice(1)) node.delete();
    });
    const asBox: Operations = ["zz.9,", 7, 2, [[ids.a, "box"]]];
    const titled = titledAs("yy.B,", ids.a, 7);
    exchange([end, [...meanwhile, ...byAna, ...byBob, asBox, titled]]);
    const json = end.toJSON();
    expect(json[12]?.[7]).toStrictEqual([
      ["p", { title: "in it" }],
      // The letters of the paragraph that is a box now.
      "a",
      "typed",
      7,
    ]);
    const loaded = reloaded(end);
    expect(loaded.toJSON()).toStrictEqual(json);
    // As a paragraph again, with its letters.
    const back: Operations[] = [["zz.C,", 7, 3, [[ids.a, "p"]]]];
    exchange([end, back], [loaded, back]);
    expect(texts(loaded)).toStrictEqual(["a"]);
    expect(loaded.toJSON()).toStrictEqual(end.toJSON());
  });

  test("a value that its type cannot read stops nothing else, deleted meanwhile or not", () => {
    const { server, meanwhile, ids } = setup();
    const batches: Operations[] = [
      ...meanwhile,
      ["zz.9,", 7, 2, [[ids.a, "strict"]]],
      titledAs("zz.A", ids.a, "bad", [7, "box"]),
      [ids.a, 8, ids.a, 0, 2],
    ];
    const ends = inEveryOrder(server, batches, undefined, extensions);
    expect(ends).toHaveLength(1);
    expect(JSON.stringify(ends)).toContain("box");
  });

  const bad: [3, string, string, Json] = [3, "zz.9", "title", "bad"];
  test.each<[string, Operations[]]>([
    ["with its insert", [["zz.9,", [7, ["strict"]], bad]]],
    [
      "after its insert",
      [
        ["zz.9,", 7, ["strict"]],
        ["zz.A", bad],
      ],
    ],
    [
      "as it comes back",
      [
        ["zz.9,", 7, ["strict"]],
        ["zz.9"],
        ["zz.A", [7, 1, [["zz.9", "strict"]]], bad],
      ],
    ],
  ])("a value that its type cannot read, %s, is kept", (_, batches) => {
    const { server } = setup();
    const ends = inEveryOrder(server, batches, undefined, extensions);
    expect(ends).toHaveLength(1);
    expect(JSON.stringify(ends)).toContain('"bad"');
    const { own, sent } = loading(
      Doc.fromJSON(
        { ...config, extensions, mode: crdt(), id: server.root.id },
        ends[0]!,
      ),
      { extensions },
    );
    const other = new Doc(own);
    exchange([other, sent]);
    expect(JSON.stringify(other.toJSON())).toBe(JSON.stringify(ends[0]));
  });

  test("a value that its type does not have is left out", () => {
    // It does not throw: where the node is deleted, nobody knows its type.
    const { replica, ids } = setup();
    const doc = replica();
    doc.applyOperations(["zz.9,", [3, ids.a, "b", "x"]]);
    expect(() => {
      first(doc).delete();
      doc.forceCommit();
    }).not.toThrow();
    expect(texts(doc)).toStrictEqual(["b", ""]);
  });

  test("a node that comes back as a type that no one registered throws in any order", () => {
    const { server, doc, meanwhile, ids } = setup();
    expect(
      inEveryOrder(
        server,
        [...meanwhile, ["zz.9,", 7, 1, [[ids.a, "unknown"]]]],
        "Attempted to create a node of type 'unknown' that was not registered.",
      ),
    ).toStrictEqual([doc.toJSON()]);
  });

  test("a text of another type hides its letters, as in a deleted node, until they move", () => {
    const { server, replica, meanwhile, ids } = setup();
    // "a" is a `p`, and only a `pair` has a text `b`.
    const bad: Operations = ["zz.9,", 9, ids.inB, [ids.a, "b"]];
    expect(inEveryOrder(server, [...meanwhile, bad])).toHaveLength(1);
    const doc = replica();
    exchange([doc, [bad]]);
    expect(texts(reloaded(doc))).toStrictEqual(["a", "", ""]);
    exchange([doc, [["zz.A", 9, ids.inB, [ids.b, "body"]]]]);
    expect(texts(doc)).toStrictEqual(["a", "b", ""]);
  });
});
