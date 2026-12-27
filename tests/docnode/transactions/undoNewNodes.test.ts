import {
  Doc,
  defineNode,
  string,
  text,
  type DocNode,
  ordered,
} from "@docukit/docnode";
import { describe, expect, test } from "vitest";
import {
  checkUndoManager,
  humanReadableOperations,
  updateAndListen,
} from "../utils.js";

// The undo of a transaction deletes the nodes it inserted, so what changes in
// them needs no inverse of its own. Not if something that was in the document
// moves into them.

const Item = defineNode({
  type: "item",
  state: { value: string(""), body: text() },
});

/** A new node, not in the document yet. */
function item(doc: Doc, value: string, letters = "") {
  const node = doc.createNode(Item);
  node.state.value.set(value);
  node.state.body.insert(0, letters);
  return node;
}

type Nodes = Record<"a" | "b" | "box" | "inner", DocNode<typeof Item>>;

/**
 * Runs `change` in a document that has `a` and `b`, with `box` and `inner`
 * still out of it, and checks its event, undo and redo.
 */
function check(
  change: (nodes: Nodes, doc: Doc) => void,
  expected: ReturnType<typeof humanReadableOperations>,
  letters = "",
) {
  const doc = new Doc({
    type: "root",
    mode: ordered(),
    extensions: [{ nodes: [Item] }],
  });
  checkUndoManager(2, doc, () => {
    const [a, b] = [item(doc, "a", letters), item(doc, "b", letters)];
    doc.root.append(a, b);
    doc.forceCommit();
    const [box, inner] = [item(doc, "box"), item(doc, "inner")];
    updateAndListen(
      doc,
      () => change({ a, b, box, inner }, doc),
      (event) =>
        expect(humanReadableOperations(doc, event, [box, inner])).toStrictEqual(
          expected,
        ),
    );
  });
}

describe("a transaction that moves", () => {
  test("a node into a new one, and deletes it", () => {
    check(
      ({ a, box }, doc) => {
        doc.root.append(box);
        a.move(box, "append");
        a.delete();
      },
      {
        operations: [
          "INSERT: b --> box <-- undefined | PARENT: ROOT",
          "MOVE: a - a | Parent: box | Prev: undefined | Next: undefined",
          "DELETE: from a to a",
          'UPDATE: {"box":{"value":"box"}}',
        ],
        inverseOperations: [
          "INSERT: undefined --> a <-- undefined | PARENT: box",
          "MOVE: a - a | Parent: ROOT | Prev: undefined | Next: b",
          "DELETE: from box to box",
          'UPDATE: {"a":{"value":"a"}}',
        ],
        diff: {
          inserted: new Set(["box"]),
          deleted: { a: ["item", { value: "a" }] },
          moved: new Set(),
          updated: new Set(),
        },
      },
    );
  });

  test("a node into a new one, and deletes the new one", () => {
    check(
      ({ a, box }, doc) => {
        doc.root.append(box);
        a.move(box, "append");
        box.delete();
      },
      {
        operations: [
          "INSERT: b --> box <-- undefined | PARENT: ROOT",
          "MOVE: a - a | Parent: box | Prev: undefined | Next: undefined",
          "DELETE: from box to box",
        ],
        inverseOperations: [
          "INSERT: b --> box <-- undefined | PARENT: ROOT",
          "INSERT: undefined --> a <-- undefined | PARENT: box",
          "MOVE: a - a | Parent: ROOT | Prev: undefined | Next: b",
          "DELETE: from box to box",
          'UPDATE: {"a":{"value":"a"}}',
        ],
        diff: {
          inserted: new Set(),
          deleted: { a: ["item", { value: "a" }] },
          moved: new Set(),
          updated: new Set(),
        },
      },
    );
  });

  test("a node into a new one of a new one, and deletes the inner one", () => {
    check(
      ({ a, box, inner }, doc) => {
        doc.root.append(box);
        box.append(inner);
        a.move(inner, "append");
        inner.delete();
      },
      {
        operations: [
          "INSERT: b --> box <-- undefined | PARENT: ROOT",
          "INSERT: undefined --> inner <-- undefined | PARENT: box",
          "MOVE: a - a | Parent: inner | Prev: undefined | Next: undefined",
          "DELETE: from inner to inner",
          'UPDATE: {"box":{"value":"box"}}',
        ],
        inverseOperations: [
          "INSERT: undefined --> inner <-- undefined | PARENT: box",
          "INSERT: undefined --> a <-- undefined | PARENT: inner",
          "MOVE: a - a | Parent: ROOT | Prev: undefined | Next: b",
          "DELETE: from box to box",
          'UPDATE: {"a":{"value":"a"}}',
        ],
        diff: {
          inserted: new Set(["box"]),
          deleted: { a: ["item", { value: "a" }] },
          moved: new Set(),
          updated: new Set(),
        },
      },
    );
  });

  test("nodes into a new one, and inserts another between them", () => {
    check(
      ({ a, b, box, inner }, doc) => {
        doc.root.append(box);
        a.to(b).move(box, "append");
        a.insertAfter(inner);
      },
      {
        operations: [
          "INSERT: b --> box <-- undefined | PARENT: ROOT",
          "MOVE: a - b | Parent: box | Prev: undefined | Next: undefined",
          "INSERT: a --> inner <-- b | PARENT: box",
          'UPDATE: {"box":{"value":"box"},"inner":{"value":"inner"}}',
        ],
        inverseOperations: [
          "DELETE: from inner to inner",
          "MOVE: a - b | Parent: ROOT | Prev: undefined | Next: box",
          "DELETE: from box to box",
        ],
        diff: {
          inserted: new Set(["box", "inner"]),
          deleted: {},
          moved: new Set(["a", "b"]),
          updated: new Set(),
        },
      },
    );
  });

  test("letters into a new node of a new one, and deletes the inner one", () => {
    check(
      ({ a, box, inner }, doc) => {
        doc.root.append(box);
        box.append(inner);
        a.state.body.moveTo(0, 2, inner.state.body, 0);
        inner.delete();
      },
      {
        operations: [
          "INSERT: b --> box <-- undefined | PARENT: ROOT",
          "INSERT: undefined --> inner <-- undefined | PARENT: box",
          "MOVE LETTERS",
          "DELETE: from inner to inner",
          'UPDATE: {"box":{"value":"box"}}',
        ],
        inverseOperations: [
          "INSERT: undefined --> inner <-- undefined | PARENT: box",
          "INSERT LETTERS: ab",
          "MOVE LETTERS",
          "DELETE: from box to box",
        ],
        diff: {
          inserted: new Set(["box"]),
          deleted: {},
          moved: new Set(),
          updated: new Set(["a"]),
        },
      },
      "abc",
    );
  });

  test("letters out of a new node of a new one, and deletes the inner one", () => {
    check(
      ({ a, box, inner }, doc) => {
        inner.state.body.insert(0, "new");
        doc.root.append(box);
        box.append(inner);
        inner.state.body.moveTo(0, 3, a.state.body, 1);
        inner.delete();
      },
      {
        operations: [
          "INSERT: b --> box <-- undefined | PARENT: ROOT",
          "INSERT: undefined --> inner <-- undefined | PARENT: box",
          "INSERT LETTERS: new",
          "MOVE LETTERS",
          "DELETE: from inner to inner",
          'UPDATE: {"box":{"value":"box"}}',
        ],
        inverseOperations: ["DELETE LETTERS", "DELETE: from box to box"],
        diff: {
          inserted: new Set(["box"]),
          deleted: {},
          moved: new Set(),
          updated: new Set(["a"]),
        },
      },
      "abc",
    );
  });

  test("a node to another place, and deletes it", () => {
    check(
      ({ a, b }) => {
        a.move(b, "append");
        a.delete();
      },
      {
        operations: [
          "MOVE: a - a | Parent: b | Prev: undefined | Next: undefined",
          "DELETE: from a to a",
        ],
        inverseOperations: [
          "INSERT: undefined --> a <-- undefined | PARENT: b",
          "MOVE: a - a | Parent: ROOT | Prev: undefined | Next: b",
          'UPDATE: {"a":{"value":"a"}}',
        ],
        diff: {
          inserted: new Set(),
          deleted: { a: ["item", { value: "a" }] },
          moved: new Set(),
          updated: new Set(),
        },
      },
    );
  });

  test("a node into a new one, by deleting it and inserting it again", () => {
    check(
      ({ a, box }, doc) => {
        doc.root.append(box);
        a.delete();
        box.append(a);
      },
      {
        operations: [
          "INSERT: b --> box <-- undefined | PARENT: ROOT",
          "DELETE: from a to a",
          "INSERT: undefined --> a <-- undefined | PARENT: box",
          'UPDATE: {"box":{"value":"box"},"a":{"value":"a"}}',
        ],
        inverseOperations: [
          "DELETE: from a to a",
          "INSERT: undefined --> a <-- b | PARENT: ROOT",
          "DELETE: from box to box",
          'UPDATE: {"a":{"value":"a"}}',
        ],
        diff: {
          inserted: new Set(["box"]),
          deleted: {},
          moved: new Set(["a"]),
          updated: new Set(["a"]),
        },
      },
    );
  });
});
