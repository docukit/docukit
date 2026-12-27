import { type Doc, type DocNode } from "@docukit/docnode";
import { describe, expect, test, vi } from "vitest";
import { checkLinks } from "../fuzz/trees/utils.js";
import { boxWith } from "./utils.js";
import { undoManager, withHistory } from "../utils.js";
import {
  abortedAndClean,
  batchOf,
  Box,
  byText,
  first,
  normalizing,
  orderedServer,
  paragraph,
  Paragraph,
  paragraphs,
  texts,
  treeOf,
} from "../../text/utils.js";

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
