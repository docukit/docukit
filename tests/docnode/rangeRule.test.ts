import { type Doc, type DocNode } from "@docukit/docnode";
import { describe, expect, test } from "vitest";
import { Box, Paragraph, orderedServer } from "./text/utils.js";

// THE RANGE RULE (see `onApplyOperations`): a delete or a move of a range of
// nodes applies to all of it or does nothing. The range exists if its last
// node is the first one, or a later sibling of it. If a test here fails, the
// change is wrong.

/** The node of `doc` at `path` of child indexes from the root. */
function at(doc: Doc, ...path: number[]) {
  let node: DocNode = doc.root;
  for (const index of path) {
    node = node.first!;
    for (let i = 0; i < index; i++) node = node.next!;
  }
  return node;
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
 * applies them all in one transaction.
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
  for (const batch of [...batchesA, ...batchesB])
    together.applyOperations(batch);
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
