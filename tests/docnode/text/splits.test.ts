import { type Doc } from "@docukit/docnode";
import { describe, expect, test } from "vitest";
import { checkUndoManager } from "../utils.js";
import {
  Box,
  Paragraph,
  orderedServer,
  race,
  textDoc,
  texts,
} from "./utils.js";
import { byMode } from "../../utils/mode.js";

// A split of a text: its last letters go to a new node right after it, as a
// format splits a text node of Lexical. Here a box holds paragraphs side by
// side, as a Lexical paragraph holds its text nodes.

/** Appends a box with a paragraph of `value` to the root of `doc`. */
function box(doc: Doc, value: string) {
  const node = doc.createNode(Box);
  const piece = doc.createNode(Paragraph);
  piece.state.body.insert(0, value);
  node.append(piece);
  doc.root.append(node);
}

const setup = (doc: Doc) => box(doc, "abcdef");

/** Splits the first paragraph of the box at `at`. */
const splitAt = (at: number) => (doc: Doc) => {
  const piece = doc.root.first?.first;
  if (!piece?.is(Paragraph)) throw new Error("No paragraph");
  const next = doc.createNode(Paragraph);
  piece.insertAfter(next);
  const { body } = piece.state;
  body.moveTo(at, body.length - at, next.state.body, 0);
};

/** The server and both replicas end with `result`. */
const expectRace = (
  a: (doc: Doc) => void,
  b: (doc: Doc) => void,
  result: string[],
) => expect(race(setup, a, b)).toStrictEqual(Array(3).fill(result));

describe("the rest of a split", () => {
  test("leaves the letters another replica split off at the same time, but in crdt()", () => {
    // It goes to a node of the same parent: the edge is the one of its text.
    // In crdt() the newer split takes them.
    const results = byMode({
      ordered: [
        ["ab", "cd", "ef"],
        ["a", "bcd", "ef"],
      ],
      crdt: [
        ["ab", "", "cdef"],
        ["a", "", "bcdef"],
      ],
    });
    expectRace(splitAt(4), splitAt(2), results[0]!);
    expectRace(splitAt(4), splitAt(1), results[1]!);
  });

  test("does nothing if another replica split the text before it, but in crdt()", () => {
    // THE RANGE RULE of ordered(): its letters are in another text now.
    const result = byMode({
      ordered: ["ab", "", "cdef"],
      crdt: ["ab", "cd", "ef"],
    });
    expectRace(splitAt(2), splitAt(4), result);
  });

  test("goes nowhere if its parent is gone", () => {
    const { server, replica, edit, send } = orderedServer(setup);
    const batches = edit(replica(), splitAt(2));
    server.root.first!.delete();
    server.forceCommit();
    send(batches);
    expect(texts(server)).toStrictEqual([]);
  });

  test("goes back with an undo", () => {
    const doc = textDoc();
    checkUndoManager(2, doc, () => {
      box(doc, "abcd");
      doc.forceCommit();
      splitAt(2)(doc);
      expect(texts(doc)).toStrictEqual(["ab", "cd"]);
    });
  });
});
