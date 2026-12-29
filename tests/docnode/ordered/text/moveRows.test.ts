import { type ChangeEvent, Doc, type Operations } from "@docukit/docnode";
import {
  _INTERNAL_decodeOperations as decode,
  _INTERNAL_mergeOperations as mergeOperations,
} from "@docukit/docnode/internal";
import { describe, expect, test } from "vitest";
import {
  Pair,
  backspace,
  batchOf,
  config,
  docWithParagraph,
  enter,
  textDoc,
  texts,
} from "../../text/utils.js";

// The rows of `ordered()` for letters. Those of `crdt()` are in `crdt/batches`
// and `crdt/load`, and what both do in `text`.

/** The operations of a batch, as it is read. */
type DraftRows = ReturnType<typeof decode>[0];

/** The change event of `edit` on `doc`. */
function eventOf(doc: Doc, edit: () => void) {
  doc.forceCommit();
  let event: ChangeEvent | undefined;
  const stop = doc.onChange((e) => (event = e));
  edit();
  doc.forceCommit();
  stop();
  return event!;
}

describe("rows of a move", () => {
  test("Enter: the letters keep their ids, into the empty text of the new node", () => {
    const { doc, node, body } = docWithParagraph();
    body.insert(0, "Hola mundo");
    const { operations, inverseOperations } = eventOf(doc, () =>
      enter(doc, node, 4),
    );
    // The letters are the last ones of their text: `end` is `0`, so the
    // move also takes what others type after them at the same time. It
    // leaves out that text: the one of the paragraph the new one is inserted
    // after, with the key of the text it moves to.
    expect(operations.slice(1)).toStrictEqual([
      [0, "p", 0, -11],
      [6, -6, 0, [1, "body"]],
    ]);
    // All the new node has goes back after "a", then the node, the head, is
    // deleted.
    expect(inverseOperations.slice(1)).toStrictEqual([
      [6, [1, "body"], 0, 0, [-11], -7],
      [1, 1],
    ]);
  });

  test("Backspace at the start moves a whole text, without naming its letters", () => {
    const { doc, node, body } = docWithParagraph();
    body.insert(0, "Hola mundo");
    const next = enter(doc, node, 4);
    const { operations } = eventOf(doc, () => backspace(next));
    expect(operations.slice(1)).toStrictEqual([
      [6, [1, "body"], 0, 0, [-11], -7],
      [1, 1],
    ]);
  });

  test("inside a text, between its neighbours, and one letter", () => {
    const { doc, body } = docWithParagraph();
    body.insert(0, "abcdef");
    const { operations, inverseOperations } = eventOf(doc, () =>
      body.moveTo(1, 2, body, 3),
    );
    // "bc" between "e" and "f"; back between "a" and "d". The head is the
    // paragraph, made right before "a".
    expect(operations.slice(1)).toStrictEqual([
      ...[6, [1, "body"], 3, 4, [1], 6, 7],
    ]);
    expect(inverseOperations.slice(1)).toStrictEqual([
      ...[6, [1, "body"], 3, 4, [1], 2, 5],
    ]);
    // One letter is the first and the last one.
    const one = batchOf(doc, () => body.moveTo(2, 1, body, 1));
    expect(one.slice(1)).toStrictEqual([...[6, [1, "body"], 6, 6, [1], 2, 5]]);
    // The last letter, "f", to the start, before "a".
    const last = batchOf(doc, () => body.moveTo(5, 1, body, 0));
    expect(last.slice(1)).toStrictEqual([...[6, [1, "body"], 7, 0, [1], 0, 2]]);
  });

  test("after an insert, a split leaves out its text if it is the insert's `prev`, with the key it names", () => {
    const doc = textDoc();
    const pair = doc.createNode(Pair);
    doc.root.append(pair);
    pair.state.a.insert(0, "abcd");
    doc.forceCommit();
    const before = structuredClone(doc.toJSON());
    const batch = batchOf(doc, () => {
      const next = doc.createNode(Pair);
      pair.insertAfter(next);
      // "cd" to the text of the same key: left out.
      pair.state.a.moveTo(2, 2, next.state.a, 0);
      // "b" to the text of another key: named.
      pair.state.a.moveTo(1, 1, next.state.b, 0);
    });
    expect(batch.slice(1)).toStrictEqual([
      [0, "pair", 0, -5],
      [6, -2, 0, [1, "a"]],
      [6, [-5], -3, 0, [1, "b"]],
    ]);
    const replica = Doc.fromJSON({ ...config, id: doc.root.id }, before);
    replica.applyOperations(batch);
    replica.forceCommit();
    expect(texts(replica)).toStrictEqual(["a", "", "cd", "b"]);
    expect(replica.toJSON()).toStrictEqual(doc.toJSON());
  });

  test("a move that leaves out its text reads it from the last insert", () => {
    const rows: Operations = [
      "a.0",
      [0, [["b.5", "p"]], 0, "b.1"],
      [6, 0, 0, ["b.5", "body"]],
      [6, 2, 3, [0], "b.7"],
      [6, 4, 0, ["b.5"]],
    ];
    expect(decode(rows)[0]).toStrictEqual([
      [0, [["b.5", "p"]], 0, "b.1", 0],
      [6, ["b.1", "body"], 0, 0, ["b.5", "body"], 0, 0],
      [6, ["b.1", "body"], "a.1", "a.2", [0, "body"], "b.7", 0],
      [6, ["b.1", "body"], "a.3", 0, ["b.5", "body"], 0, 0],
    ]);
  });

  test("a move names its text first, or leaves it out, and its key", () => {
    const rows: Operations = [
      "a.0",
      [6, [0, "body"], 1, 2, [1], "b.2", "b.3"],
      [6, ["b.1", "other"], 1, 0, ["x,y"], 0, "b.3"],
      [6, [1, "body"], 0, 2, [1, "other"]],
      [6, [1, "body"], 0, 0, [0], 3],
    ];
    const ordered: DraftRows = [
      [6, [0, "body"], "a.0", "a.1", ["a.0", "body"], "b.2", "b.3"],
      [6, ["b.1", "other"], "a.0", 0, ["x,y", "other"], 0, "b.3"],
      [6, ["a.0", "body"], 0, "a.1", ["a.0", "other"], 0, 0],
      [6, ["a.0", "body"], 0, 0, [0, "body"], "a.2", 0],
    ];
    expect(decode(rows)[0]).toStrictEqual(ordered);
    // Written again, they are the same operations.
    expect(decode(mergeOperations(rows))[0]).toStrictEqual(ordered);
  });

  test("a batch that only moves letters of the root has no head", () => {
    const rows: Operations = ["", [6, [0, "body"], 0, 0, ["n", "body"]]];
    expect(mergeOperations(rows)).toStrictEqual([
      "",
      ...[6, [0, "body"], 0, 0, ["n"]],
    ]);
  });
});
