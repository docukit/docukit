import type { DocNode, Operations } from "@docukit/docnode";
import { describe, expect, test } from "vitest";
import { boxOf, boxWith } from "./utils.js";
import { undoManager } from "../utils.js";
import {
  Box,
  byText,
  exchange,
  first,
  normalizing,
  orderedServer,
  paragraph,
  Paragraph,
  thrownBy,
} from "../../text/utils.js";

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
