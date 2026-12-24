import { Doc, type DocNode, crdt } from "@docukit/docnode";
import { describe, expect, test } from "vitest";
import { checkUndoManager, reloaded } from "../utils.js";
import {
  Box,
  abortedAndClean,
  batchOf,
  byText,
  checkingEvents,
  config,
  enter,
  exchange,
  first,
  inMode,
  inEveryOrder,
  loading,
  modes,
  namesOf,
  orderedServer,
  paragraph,
  paragraphs,
  textDoc,
  texts,
  withFailingRow,
} from "./utils.js";

// A deleted node comes back with its id: with an undo or a redo, or when the
// app inserts it again. In `crdt()`, each time is a new life of the node, and
// the greatest life wins (see `Run` in `modes/crdt/seq.ts`).
//
// Here a document is written as its nodes, by the text that each one had at
// the start: `box(a b=bx) c*` is a box with "a" and "b", whose text is "bx"
// now, and then "c", in bold. A node made later is `new`: a copy of a deleted
// one would be `new` too.

const undoManager = { maxUndoSteps: 20, mergeInterval: 0 };

/** `box(a b) c`. */
const boxAndC = (doc: Doc) => {
  const box = doc.createNode(Box);
  doc.root.append(box);
  for (const text of ["a", "b"]) paragraph(doc, text).move(box, "append");
  paragraph(doc, "c");
};

/** `box(box(a)) c`. */
const boxInBox = (doc: Doc) => {
  const [outer, inner] = [doc.createNode(Box), doc.createNode(Box)];
  doc.root.append(outer);
  outer.append(inner);
  paragraph(doc, "a").move(inner, "append");
  paragraph(doc, "c");
};

const deleteFirst = (doc: Doc) => doc.root.first!.delete();
const undo = (doc: Doc) => doc.undoManager.undo();

/**
 * A deletes the first node of what `setup` made and undoes it, while B makes
 * `edits`. A gets them before the undo, or after it. Returns the document
 * then: all replicas have the same, whatever the order (see `inEveryOrder`).
 */
function undoneWhile(
  setup: (doc: Doc) => void,
  ...edits: ((doc: Doc) => void)[]
) {
  const documents = [true, false].map((isBeforeUndo) => {
    const { server, replica, edit } = orderedServer(setup, true);
    const [a, b] = [replica({ undoManager }), replica({ undoManager })];
    const byB = edits.flatMap((change) => edit(b, change));
    const byA = edit(a, deleteFirst);
    if (isBeforeUndo) exchange([a, byB]);
    byA.push(...edit(a, undo));
    if (!isBeforeUndo) exchange([a, byB]);
    exchange([b, byA]);
    expect(b.toJSON()).toStrictEqual(a.toJSON());
    expect(inEveryOrder(server, [...byA, ...byB])).toStrictEqual([a.toJSON()]);
    return namesOf(a, server);
  });
  expect(documents[0]).toBe(documents[1]);
  return documents[0];
}

describe("crdt(), an undo of a delete, while another person", () => {
  test.each<[string, string, ...((doc: Doc) => void)[]]>([
    ["does nothing", "box(a b) c"],
    [
      "types in it",
      "box(a=ax b) c",
      (doc) => byText(doc, "a").state.body.insert(1, "x"),
    ],
    // The value is of the life that the delete ended.
    [
      "sets a value of it",
      "box(a b) c",
      (doc) => byText(doc, "a").state.bold.set(true),
    ],
    [
      "moves it",
      "c box(a b)",
      (doc) => doc.root.first!.move(doc.root, "append"),
    ],
    [
      "moves a node out of it",
      "box(b) c a",
      (doc) => byText(doc, "a").move(doc.root, "append"),
    ],
    [
      "moves a node in it",
      "box(b a) c",
      (doc) => byText(doc, "a").move(byText(doc, "b"), "after"),
    ],
    [
      "moves a node into it",
      "box(a c b)",
      (doc) => byText(doc, "c").move(byText(doc, "a"), "after"),
    ],
    [
      "inserts a node in it",
      "box(a b new=n) c",
      (doc) => paragraph(doc, "n").move(doc.root.first!, "append"),
    ],
    ["deletes it", "box(a b) c", deleteFirst],
    ["deletes a node in it", "box(a b) c", (doc) => byText(doc, "a").delete()],
    [
      "deletes a letter in it",
      "box(a b) c",
      (doc) => byText(doc, "a").state.body.delete(0, 1),
    ],
    [
      "deletes the node after it",
      "box(a b)",
      (doc) => byText(doc, "c").delete(),
    ],
    ["deletes it and undoes it", "box(a b) c", deleteFirst, undo],
    [
      "deletes it, undoes it and types in it",
      "box(a=ax b) c",
      deleteFirst,
      undo,
      (doc) => byText(doc, "a").state.body.insert(1, "x"),
    ],
    [
      "deletes it, undoes it and moves it",
      "c box(a b)",
      deleteFirst,
      undo,
      (doc) => doc.root.first!.move(doc.root, "append"),
    ],
  ])("%s: %s", (_, expected, ...edits) => {
    expect(undoneWhile(boxAndC, ...edits)).toBe(expected);
  });

  test.each<[string, string, ...((doc: Doc) => void)[]]>([
    [
      "types in it",
      "box(box(a=ax)) c",
      (doc) => byText(doc, "a").state.body.insert(1, "x"),
    ],
    [
      "deletes the inner box",
      "box(box(a)) c",
      (doc) => doc.root.first!.first!.delete(),
    ],
    [
      "moves the inner box out",
      "box c box(a)",
      (doc) => doc.root.first!.first!.move(doc.root, "append"),
    ],
    [
      "moves a node into the inner box",
      "box(box(a c))",
      (doc) => byText(doc, "c").move(byText(doc, "a"), "after"),
    ],
  ])("in a box in a box, %s: %s", (_, expected, ...edits) => {
    expect(undoneWhile(boxInBox, ...edits)).toBe(expected);
  });

  // The greatest life wins: B's second delete ends the life that A's undo
  // gives too, unless A had it already, and gives the next one.
  test.each([
    ["before", "box(a b) c"],
    ["after", "c"],
  ])("deletes it again, which A gets %s its undo: %s", (when, expected) => {
    const { server, replica, edit } = orderedServer(boxAndC, true);
    const [a, b] = [replica({ undoManager }), replica({ undoManager })];
    const byB = [deleteFirst, undo, deleteFirst].flatMap((x) => edit(b, x));
    const byA = edit(a, deleteFirst);
    if (when === "before") exchange([a, byB]);
    byA.push(...edit(a, undo));
    if (when === "after") exchange([a, byB]);
    expect(namesOf(a, server)).toBe(expected);
    expect(inEveryOrder(server, [...byA, ...byB])).toStrictEqual([a.toJSON()]);
  });
});

describe("crdt(), the values of a node that two people bring back at once", () => {
  const set = (doc: Doc, title: string) => first(doc).state.title.set(title);

  /** Each person makes their edits at once. Returns the title and the flag. */
  const valuesAfter = (
    byA: ((doc: Doc) => void)[],
    byB: ((doc: Doc) => void)[],
  ) => {
    const { server, replica, edit } = orderedServer(
      (doc) => paragraph(doc, "p"),
      true,
    );
    const [a, b] = [replica({ undoManager }), replica({ undoManager })];
    const fromA = byA.flatMap((change) => edit(a, change));
    const fromB = byB.flatMap((change) => edit(b, change));
    exchange([a, fromB], [b, fromA]);
    expect(b.toJSON()).toStrictEqual(a.toJSON());
    const orders = inEveryOrder(server, [...fromA, ...fromB]);
    expect(orders).toStrictEqual([a.toJSON()]);
    expect(namesOf(a, server)).toMatch(/^p\*?( new=xyz)?$/);
    return [first(a).state.title.get(), first(a).state.bold.get()];
  };
  const setBold = (doc: Doc) => first(doc).state.bold.set(true);

  // Each edit has the next tick, and in the same one, B's is newer.
  test("are the ones of the newest undo", () => {
    const values = valuesAfter(
      [setBold, deleteFirst, undo],
      [deleteFirst, undo],
    );
    expect(values).toStrictEqual(["", true]);
  });

  test("but a value that is newer than that undo stays", () => {
    const values = valuesAfter(
      [setBold, deleteFirst, undo],
      [deleteFirst, undo, (doc) => set(doc, "x")],
    );
    expect(values).toStrictEqual(["x", true]);
  });

  test("and one that is older does not", () => {
    const setBoldAndMore = (doc: Doc) => {
      setBold(doc);
      // Its ids take ticks.
      paragraph(doc, "xyz");
    };
    const values = valuesAfter(
      [setBoldAndMore, deleteFirst, undo],
      [deleteFirst, undo, (doc) => set(doc, "x")],
    );
    expect(values).toStrictEqual(["", true]);
  });
});

test("crdt(), the undo of a value that someone else set back sends nothing", () => {
  const { replica, edit } = orderedServer((doc) => paragraph(doc, "a"), true);
  const [a, b] = [replica({ undoManager }), replica()];
  const setBold = (value: boolean) => (doc: Doc) =>
    first(doc).state.bold.set(value);
  exchange([b, edit(a, setBold(true))]);
  exchange([a, edit(b, setBold(false))]);
  expect(edit(a, undo)).toStrictEqual([]);
});

describe("crdt(), the undo of a move", () => {
  test("puts the first node at the start again, with its other half", () => {
    const { replica, edit } = orderedServer((doc) => {
      for (const text of ["ab", "c"]) paragraph(doc, text);
    }, true);
    const [a, b] = [replica({ undoManager }), replica()];
    const moved = edit(a, () => first(a).move(a.root, "append"));
    const split = edit(b, () => enter(b, first(b), 1));
    exchange([a, split], [b, moved]);
    // The other half hangs right after the first one: it goes with it.
    expect(texts(a)).toStrictEqual(["c", "a", "b"]);
    exchange([b, edit(a, () => undo(a))]);
    // The undo is a move back: it goes with it too, as letters do.
    expect(texts(a)).toStrictEqual(["a", "b", "c"]);
    expect(texts(b)).toStrictEqual(["a", "b", "c"]);
  });
});

describe.each(modes)("a node that comes back, in %s", (_, isCrdt) => {
  const newDoc = () => inMode(isCrdt).textDoc({ undoManager });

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

describe("crdt(), a node that comes back many times", () => {
  test("takes no more room in the stored document", () => {
    const doc = textDoc({ undoManager }, true);
    boxAndC(doc);
    doc.forceCommit();
    const sizeAfter = (times: number) => {
      for (let i = 0; i < times; i++) {
        doc.root.first!.delete();
        doc.forceCommit();
        undo(doc);
      }
      return JSON.stringify(doc.toJSON()).length;
    };
    const once = sizeAfter(1);
    // Only its numbers have more digits.
    expect(sizeAfter(9) - once).toBeLessThan(12);
    expect(sizeAfter(90) - once).toBeLessThan(24);
  });

  test("goes on after a load in the middle, with its history", () => {
    const { server, replica, edit } = orderedServer(boxAndC, true);
    const start = replica({ undoManager });
    const batches = edit(start, deleteFirst);
    batches.push(...edit(start, undo));
    batches.push(...edit(start, (doc) => doc.undoManager.redo()));
    const loaded = Doc.fromJSON(
      { ...config, mode: crdt(), id: start.root.id, undoManager },
      structuredClone(start.toJSON()),
    );
    loaded.forceCommit();
    loaded.undoManager.importHistory(
      structuredClone(start.undoManager.exportHistory()),
    );
    batches.push(...edit(loaded, undo));
    batches.push(
      ...edit(loaded, (doc) => byText(doc, "a").state.bold.set(true)),
    );
    expect(namesOf(loaded, server)).toBe("box(a* b) c");
    expect(inEveryOrder(server, batches)).toStrictEqual([loaded.toJSON()]);
  });
});

describe("crdt(), a node that the app inserts again", () => {
  test("after others moved a node into it, has it", () => {
    const { server, replica, edit } = orderedServer(boxAndC, true);
    const [a, b] = [replica({ undoManager }), replica()];
    const box = a.root.first!;
    const batches = edit(a, () => box.delete());
    const byB = edit(b, (doc) =>
      byText(doc, "c").move(byText(doc, "a"), "before"),
    );
    exchange([a, byB]);
    expect(namesOf(a, server)).toBe("");
    batches.push(...byB, ...edit(a, (doc) => doc.root.append(box)));
    expect(namesOf(a, server)).toBe("box(c a b)");
    expect(inEveryOrder(server, batches)).toStrictEqual([a.toJSON()]);
    // The undo of an insert deletes all that is in the box, as in any box.
    batches.push(...edit(a, undo));
    expect(namesOf(a, server)).toBe("");
    batches.push(...edit(a, undo));
    expect(namesOf(a, server)).toBe("box(a b)");
  });

  test.each(["edit", "state"])(
    "after others deleted it, by their %s, has its text",
    (by) => {
      const { replica, edit } = orderedServer(
        (doc) => paragraph(doc, "Book"),
        true,
      );
      const [a, b] = [replica(), checkingEvents(replica())];
      const node = first(b);
      const deleted: DocNode[] = [];
      b.onChange(({ diff }) => deleted.push(...diff.deleted.values()));
      const byA = edit(a, (doc) => first(doc).delete());
      exchange([b, by === "edit" ? byA : loading(a).sent]);
      expect(deleted).toStrictEqual([node]);
      expect(node.state.body.get()).toBe("Book");
      exchange([a, edit(b, (doc) => doc.root.append(node))]);
      expect(texts(a)).toStrictEqual(["Book"]);
      expect(a.toJSON()).toStrictEqual(b.toJSON());
    },
  );

  test("is new if the edit that made it aborted", () => {
    const doc = textDoc({}, true);
    const node = paragraph(doc, "a");
    doc.abort();
    doc.root.append(node);
    doc.forceCommit();
    expect(texts(doc)).toStrictEqual(["a"]);
    expect(texts(reloaded(doc))).toStrictEqual(["a"]);
  });

  test("and aborts, stays deleted, and can come back later", () => {
    const { server, replica } = orderedServer(boxAndC, true);
    const doc = replica();
    const box = doc.root.first!;
    box.delete();
    doc.forceCommit();
    const deleted = doc.toJSON();
    doc.root.append(box);
    doc.abort();
    expect(doc.toJSON()).toStrictEqual(deleted);
    doc.root.append(box);
    doc.forceCommit();
    expect(namesOf(doc, server)).toBe("c box(a b)");
  });
});

describe("crdt(), an edit that aborts leaves nothing", () => {
  test("an undo that deletes a node in a deleted box", () => {
    const { replica, edit } = orderedServer(boxAndC, true);
    let isValid = true;
    const register = (doc: Doc) =>
      doc.onNormalize(() => {
        if (!isValid) throw new Error("not valid");
      });
    const extensions = [...config.extensions, { register }];
    const [a, b] = [replica({ undoManager, extensions }), replica()];
    edit(a, (doc) => paragraph(doc, "new").move(doc.root.first!, "append"));
    for (const batch of edit(b, (doc) => doc.root.first!.delete()))
      a.applyOperations(batch);
    const before = a.toJSON();
    isValid = false;
    expect(() => undo(a)).toThrowError("not valid");
    expect(a.toJSON()).toStrictEqual(before);
  });

  /** Types "xy" in the first paragraph, and moves the "y" to a new one. */
  const moveNewLetter = (doc: Doc) => {
    const { body } = first(doc).state;
    const added = paragraph(doc);
    body.insert(body.length, "xy");
    body.moveTo(body.length - 1, 1, added.state.body, 0);
    return added;
  };

  const edits: Record<string, (doc: Doc) => void> = {
    "deletes a node with a new letter": (doc) => {
      moveNewLetter(doc).delete();
    },
    "deletes it and inserts it again": (doc) => {
      const added = moveNewLetter(doc);
      added.delete();
      doc.root.append(added);
    },
    "takes an old letter to a node, deletes it and inserts it again": (doc) => {
      const added = paragraph(doc);
      const { body } = first(doc).state;
      body.moveTo(0, 1, added.state.body, 0);
      added.delete();
      doc.root.append(added);
    },
    "deletes a node twice": (doc) => {
      const node = first(doc);
      node.delete();
      doc.root.append(node);
      node.state.body.insert(0, "x");
      node.delete();
    },
  };
  test.for(Object.entries(edits))("%s", ([, edit]) => {
    const setup = (doc: Doc) => {
      paragraph(doc, "ab");
      paragraph(doc, "c");
    };
    const others = (doc: Doc) => first(doc).state.body.insert(1, "z");
    expect(abortedAndClean(setup, edit, others)).toStrictEqual([
      "same",
      "same",
    ]);
    // A batch of someone else that has an error, too.
    const { replica, edit: editOf } = orderedServer(setup, true);
    const doc = replica();
    const before = doc.toJSON();
    const [batch] = editOf(replica(), edit);
    expect(() => doc.applyOperations(withFailingRow(batch!))).toThrow();
    expect(doc.toJSON()).toStrictEqual(before);
  });
});

describe("crdt(), the batches of a node that comes back", () => {
  test("name its life, only if it is not the first one", () => {
    const doc = textDoc({ undoManager }, true);
    paragraph(doc, "f");
    doc.forceCommit();
    const bold = (value: boolean) => () => first(doc).state.bold.set(value);
    const remove = () => first(doc).delete();
    const rowsOf = (edit: () => void) => batchOf(doc, edit).slice(1);
    // A negative number is an id: how many before the one of the batch.
    expect(rowsOf(bold(true))).toStrictEqual([[3, -2, "bold", 1]]);
    // The node and its letter follow each other: one delete.
    expect(rowsOf(remove)).toStrictEqual([8, 1, 2]);
    // It gives life 1 to the node, with its value, and to its letter.
    expect(rowsOf(() => undo(doc))).toStrictEqual([
      [7, 1, [[-3, "p"]]],
      "-2+1>|f",
      [3, -3, "bold", 1],
    ]);
    expect(rowsOf(bold(false))).toStrictEqual([
      [3, -4, 1],
      [3, -4, "bold", 0],
    ]);
    expect(rowsOf(remove)).toStrictEqual([8, 1, 2, 1]);
  });

  test("do not wait once it is deleted again, in any order", () => {
    const { server, replica, edit } = orderedServer(
      (doc) => paragraph(doc),
      true,
    );
    const a = replica({ undoManager });
    const remove = (doc: Doc) => first(doc).delete();
    const batches = [
      ...edit(a, remove),
      ...edit(a, (doc) => doc.undoManager.undo()),
      // Its title waits for the undo, and the new paragraph with it.
      ...edit(a, (doc) => {
        first(doc).state.title.set("X");
        paragraph(doc, "survives");
      }),
      ...edit(a, remove),
    ];
    expect(texts(a)).toStrictEqual(["survives"]);
    expect(inEveryOrder(server, batches)).toStrictEqual([a.toJSON()]);
  });

  test("of an id that is not of a node throw and change nothing", () => {
    const doc = textDoc({}, true);
    paragraph(doc, "a");
    doc.forceCommit();
    const letter = first(doc).state.body.idAt(0);
    const before = doc.toJSON();
    for (const id of [letter, doc.root.id])
      expect(() => doc.applyOperations(["zz.9,", 7, 1, [[id, "p"]]])).toThrow(
        `'${id}' is not a node`,
      );
    expect(doc.toJSON()).toStrictEqual(before);
  });
});

describe("crdt(), a move of a node next to a letter, which no one writes", () => {
  // A node and a letter are never in the same sequence.
  test.each([
    ["after", 0],
    ["before", 1],
  ])("%s it throws, and the node can still move", (_, isBefore) => {
    const { server, replica } = orderedServer(boxAndC, true);
    const [a, b] = [replica(), replica()];
    const box = a.root.first!.id;
    const letter = byText(a, "c").state.body.idAt(0);
    for (const doc of [a, b])
      expect(() =>
        doc.applyOperations(["z.z0,", 9, box, letter, [0, 0, 0, isBefore]]),
      ).toThrow(`'${letter}' is not a node`);
    expect(namesOf(a, server)).toBe("box(a b) c");
    const loaded = reloaded(a);
    for (const doc of [a, b, loaded]) {
      doc.applyOperations(["z.z1,", 9, box]);
      expect(namesOf(doc, server)).toBe("box(a b) c");
      expect(doc.toJSON()).toStrictEqual(a.toJSON());
    }
  });

  test("leaves a node cut from a circle of boxes", () => {
    const { server, replica } = orderedServer(boxAndC, true);
    const doc = replica();
    const [box, c] = [doc.root.first!.id, byText(doc, "c").id];
    const letter = byText(doc, "a").state.body.idAt(0);
    // "c" and the box go in each other: the cut, at "c", puts it in the root.
    doc.applyOperations(["z.z0,", 9, box, 0, [c]]);
    doc.applyOperations(["z.z1", 9, c, 0, [box]]);
    expect(namesOf(doc, server)).toBe("c(box(a b))");
    expect(() => doc.applyOperations(["z.z2", 9, c, letter])).toThrow(
      `'${letter}' is not a node`,
    );
    expect(namesOf(doc, server)).toBe("c(box(a b))");
    doc.applyOperations(["z.z3,0", 9, c]);
    expect(namesOf(doc, server)).toBe("c(box(a b))");
  });
});
