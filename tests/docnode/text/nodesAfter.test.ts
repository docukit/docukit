import { Doc, _INTERNAL_decodeOperations as decode } from "@docukit/docnode";
import { describe, expect, test } from "vitest";
import { checkUndoManager } from "../utils.js";
import {
  Box,
  Paragraph,
  batchOf,
  orderedServer,
  paragraph,
  race,
  textDoc,
  texts,
} from "./utils.js";

// `insertNodesAfter`: nodes that follow a letter of a text, as an editor
// inserts the text nodes it splits a text into (Lexical). Here a box holds
// paragraphs side by side, as a Lexical paragraph holds its text nodes.

/** The paragraph at `index` of the first box of `doc`. */
function pieceAt(doc: Doc, index: number) {
  let node = doc.root.first!.first!;
  for (let i = 0; i < index; i++) node = node.next!;
  if (!node.is(Paragraph)) throw new Error(`No paragraph at ${index}`);
  return node;
}

/** A paragraph with `value`, not inserted yet. */
function loose(doc: Doc, value = "") {
  const node = doc.createNode(Paragraph);
  node.state.body.insert(0, value);
  return node;
}

/** A box with a paragraph for each value, appended to the root of `doc`. */
function box(doc: Doc, ...values: string[]) {
  const node = doc.createNode(Box);
  node.append(...values.map((value) => loose(doc, value)));
  doc.root.append(node);
  return node;
}

/** A document with a box of paragraphs of `values`, as `race` sets it up. */
const boxOf =
  (...values: string[]) =>
  (doc: Doc) =>
    void box(doc, ...values);

/**
 * Splits the first paragraph at `at`, as a format does: the letters from
 * `at` go to a new paragraph that follows the letter before them.
 */
const splitAt = (at: number) => (doc: Doc) => {
  const body = pieceAt(doc, 0).state.body;
  const next = loose(doc);
  body.insertNodesAfter(at - 1, next);
  body.moveTo(at, body.length - at, next.state.body, 0);
};

/**
 * `splitAt`, its rest moved as one text (`moveTo`'s `oneText`), as Lexical
 * moves the rest of a text node that a format splits.
 */
const splitRestAt = (at: number) => (doc: Doc) => {
  const body = pieceAt(doc, 0).state.body;
  const next = loose(doc);
  body.insertNodesAfter(at - 1, next);
  body.moveTo(at, body.length - at, next.state.body, 0, { oneText: true });
};

/** Inserts a paragraph "X" after the letter at `index` of the first one. */
const insertAfter = (index: number) => (doc: Doc) =>
  pieceAt(doc, 0).state.body.insertNodesAfter(index, loose(doc, "X"));

/** The insert of nodes after a letter in the batch of `edit` on `doc`. */
function insertOf(doc: Doc, edit: () => void) {
  const insert = decode(batchOf(doc, edit))[0].find((op) => op[0] === 7);
  if (!insert) throw new Error("No insert");
  return insert;
}

/** The server and both replicas end with `result`. */
function expectRace(
  setup: (doc: Doc) => void,
  a: (doc: Doc) => void,
  b: (doc: Doc) => void,
  result: string[],
) {
  expect(race(setup, a, b)).toStrictEqual(Array(3).fill(result));
}

describe("nodes inserted after a letter", () => {
  test("go right after the text's node, and an undo takes them out", () => {
    const doc = textDoc();
    checkUndoManager(2, doc, () => {
      box(doc, "ab", "cd");
      doc.forceCommit();
      insertAfter(1)(doc);
      expect(texts(doc)).toStrictEqual(["ab", "X", "cd"]);
    });
  });

  test("stay after the letters they followed when another replica splits the text", () => {
    const setup = boxOf("abcde");
    expectRace(setup, splitAt(2), splitAt(3), ["ab", "c", "de"]);
    expectRace(setup, splitAt(3), splitAt(2), ["ab", "cde", ""]);
    expectRace(setup, splitAt(2), insertAfter(3), ["ab", "cde", "X"]);
  });

  test("go after their node if the letter is deleted", () => {
    const deleteLetters = (doc: Doc) => pieceAt(doc, 0).state.body.delete(1, 3);
    const [server, a, b] = race(boxOf("abcd"), deleteLetters, insertAfter(2));
    expect([a, b]).toStrictEqual([server, server]);
    expect(server!.indexOf("X")).toBe(1);
  });

  test("follow the letter to a text under another parent", () => {
    // Enter: the letters after the caret go to a paragraph of another box.
    const enter = (doc: Doc) => {
      const body = pieceAt(doc, 0).state.body;
      const other = box(doc, "").first;
      if (other?.is(Paragraph))
        body.moveTo(1, body.length - 1, other.state.body, 0);
    };
    expectRace(boxOf("abcd"), enter, insertAfter(2), ["a", "bcd", "X"]);
    // Backspace: all the letters go to another box, and their box is gone.
    const backspace = (doc: Doc) => {
      enter(doc);
      pieceAt(doc, 0).state.body.delete(0, 1);
      doc.root.first!.delete();
    };
    expectRace(boxOf("abcd"), backspace, insertAfter(2), ["bcd", "X"]);
  });

  test("go nowhere if their parent is gone", () => {
    const { server, replica, edit, send } = orderedServer(boxOf("ab"));
    const batches = edit(replica(), insertAfter(0));
    server.root.first!.delete();
    server.forceCommit();
    send(batches);
    expect(texts(server)).toStrictEqual([]);
  });

  test("go after their node in a document without texts", () => {
    const doc = new Doc({ type: "root", extensions: [{ nodes: [Box] }] });
    doc.applyOperations(["", [7, [["a.1", "box"]], 0, 0, 0, "b.2"]]);
    doc.forceCommit();
    expect(doc.root.first?.id).toBe("a.1");
  });

  test("throw for an index that is not a letter, or a node not in the document", () => {
    const doc = textDoc();
    const body = paragraph(doc, "ab").state.body;
    doc.forceCommit();
    for (const index of [-1, 2, 0.5])
      expect(() => body.insertNodesAfter(index, loose(doc))).toThrowError(
        `The index ${index} is out of the range of a text of length 2.`,
      );
    const unattached = loose(doc, "ab").state.body;
    expect(() => unattached.insertNodesAfter(0, loose(doc))).toThrowError(
      "Nodes can only follow a letter of a node in the document.",
    );
  });
});

describe("the row of nodes inserted after a letter", () => {
  /** A replica of a box of "ab", whose letters are of another session. */
  const setup = () => orderedServer(boxOf("ab")).replica();

  test("names the letter after `next`, for one node or more", () => {
    const doc = setup();
    const body = pieceAt(doc, 0).state.body;
    const one = insertOf(doc, () => body.insertNodesAfter(1, loose(doc)));
    const two = insertOf(doc, () =>
      body.insertNodesAfter(1, loose(doc), loose(doc)),
    );
    expect([one[1].length, two[1].length]).toStrictEqual([1, 2]);
    for (const op of [one, two]) {
      expect(op[3]).toBe(pieceAt(doc, 0).id);
      expect(op[5]).toMatch(/\./);
    }
  });

  test("names the letter of nodes that do not continue the count", () => {
    const doc = setup();
    const body = pieceAt(doc, 0).state.body;
    // A node put back with its id is written with it (see `isCounted`).
    const old = loose(doc, "old");
    doc.root.first!.append(old);
    doc.forceCommit();
    old.delete();
    doc.forceCommit();
    const alone = insertOf(doc, () => body.insertNodesAfter(1, old));
    old.delete();
    doc.forceCommit();
    const list = insertOf(doc, () => body.insertNodesAfter(1, loose(doc), old));
    expect([alone[1].length, list[1].length]).toStrictEqual([1, 2]);
    for (const op of [alone, list]) expect(op[5]).toMatch(/\./);
  });

  test("leaves out a letter right before the letters that the next move takes", () => {
    const doc = orderedServer(boxOf("abc")).replica();
    const [box, piece] = [doc.root.first!.id, pieceAt(doc, 0).id];
    const split = batchOf(doc, () => splitAt(1)(doc));
    // The letter before "b", where the move starts, is left out.
    expect(split[1]).toStrictEqual([7, "p", box, piece]);
    const a = insertOf(doc, () => insertAfter(0)(doc))[5];
    expect(decode(split)[0][0]).toStrictEqual([
      7,
      [[split[0], "p"]],
      box,
      piece,
      0,
      a,
    ]);
  });

  test("leaves out the letter of nodes that write their ids too", () => {
    const doc = orderedServer(boxOf("abc")).replica();
    const [box, piece] = [doc.root.first!.id, pieceAt(doc, 0).id];
    const body = pieceAt(doc, 0).state.body;
    const old = loose(doc);
    doc.root.append(old);
    doc.forceCommit();
    old.delete();
    const batch = batchOf(doc, () => {
      // It takes its id back, and a new node is the head.
      body.insertNodesAfter(0, loose(doc), old);
      body.moveTo(1, 2, old.state.body, 0);
    });
    expect(batch[1]).toStrictEqual([
      7,
      [
        [1, "p"],
        [-1, "p"],
      ],
      box,
      piece,
    ]);
    const a = insertOf(doc, () => insertAfter(0)(doc))[5];
    expect(decode(batch)[0][0]?.[5]).toBe(a);
  });

  test("leaves out the letter of each insert before the same move", () => {
    const server = orderedServer(boxOf("abc"));
    const doc = server.replica();
    const [box, piece] = [doc.root.first!.id, pieceAt(doc, 0).id];
    const body = pieceAt(doc, 0).state.body;
    const batch = batchOf(doc, () => {
      const [first, second] = [loose(doc), loose(doc)];
      body.insertNodesAfter(0, first);
      body.insertNodesAfter(0, second);
      body.moveTo(1, 2, second.state.body, 0);
    });
    // Neither has its letter, after `next` (the second goes before the first,
    // the head).
    expect(batch.slice(1, 7)).toStrictEqual([
      [7, "p", box, piece],
      ...[7, "p", box, piece, 1],
    ]);
    const other = server.replica();
    const a = insertOf(other, () => insertAfter(0)(other))[5];
    const inserts = decode(batch)[0].filter((op) => op[0] === 7);
    expect(inserts.map((op) => op[5])).toStrictEqual([a, a]);
  });

  test("names a letter that is not right before the letters the move takes", () => {
    const doc = orderedServer(boxOf("abc")).replica();
    const [box, piece] = [doc.root.first!.id, pieceAt(doc, 0).id];
    const body = pieceAt(doc, 0).state.body;
    const batch = batchOf(doc, () => {
      const next = loose(doc);
      body.insertNodesAfter(0, next);
      body.moveTo(2, 1, next.state.body, 0);
    });
    const a = decode(batch)[0][0]![5];
    expect(batch[1]).toStrictEqual([7, "p", box, piece, 0, a]);
  });

  test("of a subtree names the letter in its first row only", () => {
    const doc = setup();
    const parent = doc.createNode(Box);
    parent.append(loose(doc, "x"));
    const [ordered] = decode(
      batchOf(doc, () =>
        pieceAt(doc, 0).state.body.insertNodesAfter(0, parent),
      ),
    );
    // The box, its paragraph and the letter of the paragraph.
    expect(ordered.map(([number]) => number)).toStrictEqual([7, 0, 5]);
  });
});

describe("the rest of a split moved as one text", () => {
  test("leaves the letters another replica split off at the same time", () => {
    const setup = boxOf("abcdef");
    // A move of a range takes the letters of the sibling nodes between.
    expectRace(setup, splitAt(4), splitAt(2), ["ab", "cdef", ""]);
    expectRace(setup, splitAt(4), splitRestAt(2), ["ab", "cd", "ef"]);
    expectRace(setup, splitRestAt(2), splitAt(4), ["ab", "cd", "ef"]);
  });

  test("takes the rest of its text where another replica moved it", () => {
    // The other split moves "bcdef" first: the rest "ef" is still one text.
    const setup = boxOf("abcdef");
    expectRace(setup, splitRestAt(1), splitRestAt(4), ["a", "bcd", "ef"]);
    expectRace(setup, splitRestAt(4), splitRestAt(1), ["a", "bcd", "ef"]);
  });

  test("names its first letter only, and an undo moves it back", () => {
    const doc = textDoc();
    checkUndoManager(2, doc, () => {
      box(doc, "abcd");
      doc.forceCommit();
      const { id } = pieceAt(doc, 0);
      const [ordered] = decode(batchOf(doc, () => splitRestAt(2)(doc)));
      const next = pieceAt(doc, 1).id;
      const c: unknown = expect.any(String);
      expect(ordered[1]).toStrictEqual([15, c, next, "body", id, "body"]);
      expect(texts(doc)).toStrictEqual(["ab", "cd"]);
    });
  });

  test("goes next to a letter too, from the middle of a text or all of it", () => {
    const doc = textDoc();
    checkUndoManager(3, doc, () => {
      const from = paragraph(doc, "abcd").state.body;
      const to = paragraph(doc, "xy").state.body;
      doc.forceCommit();
      const letter: unknown = expect.any(String);
      const { id } = doc.root.first!;
      const move = (index: number, targetIndex: number) =>
        decode(
          batchOf(doc, () =>
            from.moveTo(index, 2, to, targetIndex, { oneText: true }),
          ),
        )[0];
      expect(move(2, 1)).toStrictEqual([
        [14, letter, letter, letter, id, "body"],
      ]);
      expect(texts(doc)).toStrictEqual(["ab", "xcdy"]);
      expect(move(0, 4)).toStrictEqual([[14, letter, letter, 0, id, "body"]]);
      expect(texts(doc)).toStrictEqual(["", "xcdyab"]);
    });
  });

  test("throws for letters that are not the last ones of the text", () => {
    const doc = textDoc();
    const [from, to] = [paragraph(doc, "abc"), paragraph(doc)];
    doc.forceCommit();
    expect(() =>
      from.state.body.moveTo(0, 2, to.state.body, 0, { oneText: true }),
    ).toThrowError("A move of one text takes the last letters of the text.");
  });
});
