import { type Doc, type DocNode } from "@docukit/docnode";
import { _INTERNAL_mergeOperations as mergeOperations } from "@docukit/docnode/internal";
import { describe, expect, test } from "vitest";
import { Box, Pair, Paragraph, orderedServer } from "../text/utils.js";

// THE RANGE RULE (see `onApplyOperations`): an operation with a range, a
// delete or a move of nodes or of letters, applies to all of it or does
// nothing.
//
// - Nodes: the last one is the first one, or a later sibling of it.
// - Letters: the last one is the first one, or after it in the same `text()`.
//   For a move, the text it says they are in.
//
// A range that another replica broke must never be stretched over several
// parents or several texts. If a test here fails, the change is wrong.

/** The node of `doc` at `path` of child indexes from the root. */
function at(doc: Doc, ...path: number[]) {
  let node: DocNode = doc.root;
  for (const index of path) {
    node = node.first!;
    for (let i = 0; i < index; i++) node = node.next!;
  }
  return node;
}

/** The text of the paragraph at `path` (see `at`). */
function body(doc: Doc, ...path: number[]) {
  const node = at(doc, ...path);
  if (!node.is(Paragraph)) throw new Error(`No paragraph at ${path.join()}`);
  return node.state.body;
}

function paragraph(doc: Doc, letters: string) {
  const node = doc.createNode(Paragraph);
  node.state.body.insert(0, letters);
  return node;
}

/** Appends a box to the root, with a paragraph for each of `texts`. */
function addBox(doc: Doc, ...texts: string[]) {
  const box = doc.createNode(Box);
  doc.root.append(box);
  box.append(...texts.map((letters) => paragraph(doc, letters)));
}

/** The texts in each child of the root. */
function shown(doc: Doc) {
  const rows: string[] = [];
  doc.root.children().forEach((child) => {
    const row: string[] = [];
    child.descendants({ includeSelf: true }).forEach((node) => {
      if (node.is(Paragraph)) row.push(node.state.body.get());
      if (node.is(Pair)) row.push(node.state.a.get(), node.state.b.get());
    });
    rows.push(row.join(" "));
  });
  return rows;
}

type Edit = (doc: Doc) => void;

/**
 * The server gets the batches of `first`, then one with three edits: a new
 * box "+", `then`, and a new box "-". Returns what every replica shows, which
 * must be the same: the ones that apply a batch at a time, and one that
 * applies them all as one.
 */
function race(setup: Edit, first: Edit, then: Edit) {
  const { server, replica, edit, send, rebase } = orderedServer(setup);
  const [docA, docB, together] = [replica(), replica(), replica()];
  const batchesA = edit(docA, first);
  const batchesB = edit(docB, (doc) => {
    addBox(doc, "+");
    then(doc);
    addBox(doc, "-");
  });
  send(batchesA);
  send(batchesB);
  for (const batch of batchesB) docA.applyOperations(batch);
  together.applyOperations(mergeOperations(...batchesA, ...batchesB));
  const docs = [docA, rebase(batchesB), together];
  for (const doc of docs) {
    doc.forceCommit();
    expect(doc.toJSON()).toStrictEqual(server.toJSON());
  }
  return shown(server);
}

/** `then` does nothing after `first`, and the rest of its batch applies. */
function expectNoOp(setup: Edit, first: Edit, then: Edit) {
  // It does something when nobody broke its range.
  expect(race(setup, () => undefined, then)).not.toStrictEqual(
    race(
      setup,
      () => undefined,
      () => undefined,
    ),
  );
  expect(race(setup, first, then)).toStrictEqual(
    race(setup, first, () => undefined),
  );
}

describe("a range of nodes", () => {
  const setup = (doc: Doc) => {
    addBox(doc, "a", "b", "c", "d");
    addBox(doc, "x", "y");
  };
  /** The nodes from "a" to "c". */
  const range = (doc: Doc) => at(doc, 0, 0).to(at(doc, 0, 2));
  const remove = (doc: Doc) => range(doc).delete();
  const move = (doc: Doc) => range(doc).move(at(doc, 1), "append");

  test.each<[string, Edit]>([
    [
      "its last node is under another parent",
      (doc) => at(doc, 0, 2).move(at(doc, 1), "append"),
    ],
    [
      "its last node is before the first",
      (doc) => at(doc, 0, 2).move(at(doc, 0), "prepend"),
    ],
    ["its first node is gone", (doc) => at(doc, 0, 0).delete()],
    ["its last node is gone", (doc) => at(doc, 0, 2).delete()],
  ])("does nothing if %s", (_, first) => {
    expectNoOp(setup, first, remove);
    expectNoOp(setup, first, move);
  });

  test("does not move into itself", () => {
    const into = (from: number, to: number) => (doc: Doc) =>
      at(doc, from).move(at(doc, to), "append");
    expectNoOp(setup, into(1, 0), into(0, 1));
    expectNoOp(
      setup,
      (doc) => at(doc, 1, 0).move(at(doc, 0, 1), "after"),
      (doc) => range(doc).move(at(doc, 1, 0), "after"),
    );
  });

  test("takes what is between its ends now, wherever they went together", () => {
    const first = (doc: Doc) => {
      range(doc).move(at(doc, 1), "append");
      at(doc, 1, 3).insertAfter(paragraph(doc, "new"));
    };
    expect(race(setup, first, remove)).toStrictEqual(["d", "x y", "+", "-"]);
  });
});

describe("a range of letters", () => {
  const setup = (doc: Doc) => {
    addBox(doc, "abcdef", "");
    addBox(doc, "xy");
  };
  /** The letters "cd". */
  const remove = (doc: Doc) => body(doc, 0, 0).delete(2, 2);
  const move = (doc: Doc) => body(doc, 0, 0).moveTo(2, 2, body(doc, 1, 0), 1);
  /** The letters "cdef", to the end of their text. */
  const moveEnd = (doc: Doc) =>
    body(doc, 0, 0).moveTo(2, 4, body(doc, 1, 0), 1);

  test.each<[string, Edit]>([
    [
      "its last letter is in the text of the next node",
      (doc) => body(doc, 0, 0).moveTo(3, 3, body(doc, 0, 1), 0),
    ],
    [
      "its last letter is in a text under another parent",
      (doc) => body(doc, 0, 0).moveTo(3, 3, body(doc, 1, 0), 0),
    ],
    [
      "its first letter is in another text",
      (doc) => body(doc, 0, 0).moveTo(0, 3, body(doc, 0, 1), 0),
    ],
    [
      "its last letter is before the first",
      (doc) => body(doc, 0, 0).moveTo(3, 1, body(doc, 0, 0), 0),
    ],
    ["its first letter is gone", (doc) => body(doc, 0, 0).delete(2, 1)],
    ["its last letter is gone", (doc) => body(doc, 0, 0).delete(3, 1)],
    ["its text is gone", (doc) => at(doc, 0, 0).delete()],
  ])("does nothing if %s", (_, first) => {
    expectNoOp(setup, first, remove);
    expectNoOp(setup, first, move);
  });

  test("is in one of the texts of a node", () => {
    const pair = (doc: Doc) => {
      const node = doc.createNode(Pair);
      doc.root.append(node);
      node.state.a.insert(0, "abcd");
      addBox(doc, "xy");
    };
    const texts = (doc: Doc) => {
      const node = at(doc, 0);
      if (!node.is(Pair)) throw new Error("No pair");
      return node.state;
    };
    const split = (doc: Doc) => texts(doc).a.moveTo(2, 2, texts(doc).b, 0);
    expectNoOp(pair, split, (doc) => texts(doc).a.delete(1, 2));
    expectNoOp(pair, split, (doc) =>
      texts(doc).a.moveTo(1, 2, body(doc, 1, 0), 0),
    );
  });

  test("to the end of its text does nothing if it starts in another text", () => {
    const split = (index: number) => (doc: Doc) =>
      body(doc, 0, 0).moveTo(index, 6 - index, body(doc, 0, 1), 0);
    expectNoOp(setup, split(1), moveEnd);
    expectNoOp(setup, split(2), moveEnd);
    // Its end is the one of the text, wherever that is now.
    expect(race(setup, split(4), moveEnd)).toStrictEqual([
      "ab ef",
      "xcdy",
      "+",
      "-",
    ]);
  });

  test("does not move into itself", () => {
    const inside = (doc: Doc) =>
      body(doc, 1, 0).moveTo(0, 1, body(doc, 0, 0), 3);
    expectNoOp(setup, inside, (doc) =>
      body(doc, 0, 0).moveTo(2, 2, body(doc, 1, 0), 1),
    );
  });

  test("that went together to another text is deleted, but not moved", () => {
    const together = (doc: Doc) =>
      body(doc, 0, 0).moveTo(1, 4, body(doc, 0, 1), 0);
    expect(race(setup, together, remove)).toStrictEqual([
      "af be",
      "xy",
      "+",
      "-",
    ]);
    // A move says which text its letters are in.
    expectNoOp(setup, together, move);
  });

  test("takes what is between its ends now", () => {
    const type = (doc: Doc) => body(doc, 0, 0).insert(3, "new");
    expect(race(setup, type, remove)).toStrictEqual(["abef ", "xy", "+", "-"]);
    expect(race(setup, type, move)).toStrictEqual([
      "abef ",
      "xcnewdy",
      "+",
      "-",
    ]);
  });
});
