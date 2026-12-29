import {
  crdt,
  defineNode,
  defineState,
  Doc,
  type Operations,
  string,
} from "@docukit/docnode";
import { describe, expect, test } from "vitest";
import {
  bodiesOf,
  crdtDoc,
  paragraphsOf,
  undoManager,
  withHistory,
} from "../utils.js";
import {
  Box,
  config,
  exchange,
  oneEdits,
  orderedServer,
  paragraph,
  Paragraph,
  paragraphs,
  rootTextDoc,
  RootWithText,
  textDoc,
  texts,
} from "../../text/utils.js";
import { checkUndoManager, listening, reloaded } from "../../utils.js";

describe("crdt(), an undo", () => {
  test("of a delete of a node that another joined a paragraph into, and of letters moved out of it", () => {
    const { replica, edit } = orderedServer(paragraphsOf("abcdef", "bcdef"));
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
    const texts = oneEdits(paragraphsOf("ef", "k"), (doc) => {
      const [from, to] = bodiesOf(doc);
      from!.moveTo(0, 2, to!, 1);
      to!.moveTo(1, 1, from!, 0);
      doc.forceCommit();
      paragraphs(doc)[0]!.delete();
      doc.forceCommit();
      doc.undoManager.undo();
      doc.undoManager.undo();
    });
    expect(texts).toStrictEqual([
      ["ef", "k"],
      ["ef", "k"],
    ]);
  });

  test("of the delete of a node inserted again brings back its letters", () => {
    const { replica, edit } = orderedServer((doc) => {
      paragraph(doc, "a");
      paragraph(doc, "b");
    });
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
    });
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

  test("of an insert also deletes the node that is in a box that another deleted", () => {
    const { replica, edit } = orderedServer((doc) => {
      doc.root.append(doc.createNode(Box));
    });
    const undoManager = { maxUndoSteps: 10, mergeInterval: 0 };
    const [a, b] = [replica({ undoManager }), replica()];
    const inserted = edit(a, (doc) => {
      const nodes = ["a", "b"].map((letters) => {
        const node = doc.createNode(Paragraph);
        node.state.body.set(letters);
        return node;
      });
      doc.root.append(...nodes);
    });
    exchange([b, inserted]);
    const byB = [
      ...edit(b, (doc) => {
        const [, second] = paragraphs(doc);
        second!.move(doc.root.first!, "append");
      }),
      ...edit(b, (doc) => doc.root.first!.delete()),
      ...edit(b, (doc) => bodiesOf(doc)[0]!.insert(1, "!")),
    ];
    exchange([a, byB]);
    exchange([b, edit(a, (doc) => doc.undoManager.undo())]);
    expect(texts(a)).toStrictEqual(["!"]);
    // The others get its delete too.
    expect(a.toJSON()).toStrictEqual(b.toJSON());
  });

  test("of a move of a node that another deleted with its box does nothing", () => {
    const { replica, edit } = orderedServer((doc) => {
      const box = doc.createNode(Box);
      doc.root.append(box);
      paragraph(doc, "a").move(box, "append");
      paragraph(doc, "b").move(box, "append");
    });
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
    });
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
    const doc = rootTextDoc();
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

describe("crdt(), undo with a push handler that throws", () => {
  test("has nothing to redo, and no more steps than it can have", () => {
    const doc = textDoc({ undoManager: { maxUndoSteps: 1, mergeInterval: 0 } });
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
    const own = { ...config, id: doc.root.id };
    Doc.fromJSON(
      listening(own, (event) => inverses.push(event.inverseOperations)),
      doc.toJSON(),
    );
    expect(inverses).toStrictEqual([["~"]]);
  });
});
