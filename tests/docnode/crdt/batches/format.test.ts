import { describe, expect, test } from "vitest";
import { batch } from "../utils.js";
import {
  batchesOf,
  orderedServer,
  paragraph,
  paragraphs,
  textDoc,
} from "../../text/utils.js";

// The rows of `crdt()` that `ordered()` does not have (see `modes/crdt/wire.ts`).

describe("a crdt() batch that does not follow the format", () => {
  test.each([
    [batch([], "a.1|x"), "they have no head"],
    [batch("s.0", "a.1"), "its row 1 is not an operation"],
    [batch("s.0", [3], [8, 1]), "its row 1 is not an operation"],
    [batch("s.0", "1+x>|a"), "its row 1 is not an operation"],
    [batch("s.0", "1+-1>|a"), "its row 1 is not an operation"],
    [batch("s.0", "a.1|"), "its row 1 is not an operation"],
    [batch("s.0", "a.|x"), "names 'a.', not a session.clock"],
    // Letters past the last clock.
    [batch("s.0", "a.zzzzzzzz>a.1|xy"), "its row 1 is not an operation"],
    // A life that is not a safe integer: it would be another one.
    [batch("s.0", "a.1+9007199254740993>|x"), "its row 1 is not an operation"],
    // The rows of before `crdt()` had numbers of its own: a node in another
    // one, which now would go next to it, a delete, and moves of nodes and of
    // letters.
    [batch("s.0", [0, "p"], [0, "p", 1]), "its row 1 is not an operation"],
    [batch("s.0", 1, 1, 2), "its row 1 is not an operation"],
    [batch("s.0", [2, 1, 0, -2], [8, 1]), "its row 1 is not an operation"],
    [batch("s.0", [4, 1, 0, -2], [8, 1]), "its row 1 is not an operation"],
    [batch("s.0", [5, 1, 0, 1], [8, 1]), "its row 1 is not an operation"],
    [batch("s.0", 6, [1, "body"], 1), "its row 1 is not an operation"],
    // Letters that come back do not say where: it is where their marks are.
    [batch("s.0", "a.1+2>b.3|x"), "its row 1 is not an operation"],
    [batch("s.0", "a.1+2>@b.3,body|x"), "its row 1 is not an operation"],
    [batch("s.0", "@|x"), "its row 1 is not an operation"],
    [batch("s.0", "a.1@a.2,body|x"), "its row 1 is not an operation"],
    [batch("s.0", "a.1+2>b.3^x"), "its row 1 is not an operation"],
    [batch("s.0", "a.1+2>^x"), "its row 1 is not an operation"],
    [batch("s.0", "a.1+2>@|x"), "its row 1 is not an operation"],
    [batch("s.0", "^x"), "its row 1 is not an operation"],
    [batch("s.0", "b.3@|x"), "its row 1 is not an operation"],
    [batch("s.0", [7, []], [8, 1]), "its row 1 is not an operation"],
    [batch("s.0", [8, 1, 0, 0.5], [8, 1]), "its row 1 is not an operation"],
    // A move of nothing, and two with new places that no edit has.
    [batch("s.0", 9), "names '', not a session.clock"],
    [batch("s.0", 9, 1, 2, 0, 0), "names '', not a session.clock"],
    [batch("s.0", 9, 1, 2, 0, "x"), "names 'x', not a session.clock"],
    [batch("s.0", 9, [], 1), "its row 1 is not an operation"],
    [batch("s.0", 9, [2, 0], 1), "its row 1 is not an operation"],
    [batch("s.0", 9, 1, 2, 0, "a.zzzzzzzz"), "its row 1 is not an operation"],
    // Numbers that are not of a move.
    [batch("s.0", -4, 1, 2, 3), "its row 1 is not an operation"],
    [batch("s.0", -0.5, 1, 2), "its row 1 is not an operation"],
    // Nowhere, and before nothing.
    [batch("s.0", 9, 1), "names '', not a session.clock"],
    [batch("s.0", 9, 1, []), "names '', not a session.clock"],
    [batch("s.0", -1, 1), "names '', not a session.clock"],
    [batch("s.0", -3, 1, 2), "names '', not a session.clock"],
    // One with no session before it to take.
    [batch("s.0", 9, ".1", 2), "names '.1', not a session.clock"],
    // A key that is none, one part too many, and the end of a start.
    [batch("s.0", 9, 1, [2, 0.5]), "its row 1 is not an operation"],
    [batch("s.0", 9, 1, [2, "body", 3]), "its row 1 is not an operation"],
    [batch("s.0", -2, 1, [2]), "its row 1 is not an operation"],
    [batch("s.0", 9, 1, 2, 0), "names '', not a session.clock"],
    [batch("s.0", 9, 1, 2, 3, 4, 5), "its row 1 is not an operation"],
    // What stays is no id, or does not say where.
    [batch("s.0", 9, 1, 2, "x"), "names 'x', not a session.clock"],
    [batch("s.0", 9, 1, 2, false), "false is not a node of the head's"],
    [batch("s.0", 9, 1, 2, [3]), "names '', not a session.clock"],
    // What undoes a move, without the places.
    [batch("s.0", 11, 1), "its row 1 is not an operation"],
    [batch("s.0", 11, 1, [2, 3]), "its row 1 is not an operation"],
    [batch("s.0", 11, 1, [2], 3), "its row 1 is not an operation"],
    // It is only for the undo of who made the move.
    [batch("s.0", 11, 1, [2]), "they undo a move"],
    // New nodes before one, with a place too many.
    [batch("s.0", 7, "p", [2, 3, 4]), "its row 1 is not an operation"],
    [batch("s.0", 7, "p", [2], 3), "its row 1 is not an operation"],
    [batch("s.0", [7], [8, 1]), "its row 1 is not an operation"],
    [batch("s.0", [8, 1, 0, 0, 0], [8, 1]), "its row 1 is not an operation"],
    // A delete, and the life of a value, of nothing.
    [batch("s.0", 8, 0, 1), "names '', not a session.clock"],
    [
      batch("s.0", [3, 0, 1], [3, 1, "title", "x"]),
      "names '', not a session.clock",
    ],
    // The life of a node: which one it gets, ends, or was given a value in.
    [batch("s.0", [7, 0, [[1, "p"]]], [8, 1]), "its row 1 is not an operation"],
    [batch("s.0", [7, 1, []], [8, 1]), "its row 1 is not an operation"],
    [batch("s.0", [7, 1, "p"], [8, 1]), "its row 1 is not an operation"],
    [batch("s.0", [7, 0.5, [[1, "p"]]]), "its row 1 is not an operation"],
    [batch("s.0", [7, 1, [[1, "p"]], 0]), "its row 1 is not an operation"],
    [batch("s.0", [8, 1, 0, -1], [8, 1]), "its row 1 is not an operation"],
    [batch("s.0", [3, 1], [3, 1, "title", "x"]), "its row 1 is not an"],
    // The lives of a state patch, without it, also before a delete, and of a
    // node that the patch gives no value.
    [batch("s.0", 3, "a.1", 1), "its row 1 is not an operation"],
    [batch("s.0", [3, "a.1", 1], [8, 1]), "the life of a value"],
    [
      batch("s.0", [3, "a.1", 1], [3, "a.2", "title", "x"]),
      "the life of a value",
    ],
    [
      batch("s.0", [3, "x", 1], [3, 1, "title", "x"]),
      "names 'x', not a session.clock",
    ],
    [batch("s.0", "a.1|x", 5), "its row 2 is not an operation"],
    // Its links name nodes by session and clock (see `modes/crdt/seq.ts`).
    [batch("", [7, [["a,b|c", "p"]]]), "names 'a,b|c', not a session.clock"],
    [batch("s.0", '@"a,b|c",body|x'), "names '\"a', which is not a node"],
  ])("%j throws and changes nothing", (operations, message) => {
    const doc = textDoc({}, true);
    paragraph(doc, "ab");
    doc.forceCommit();
    const before = doc.toJSON();
    expect(() => doc.applyOperations(operations)).toThrowError(message);
    doc.forceCommit();
    expect(doc.toJSON()).toStrictEqual(before);
  });

  test("in its last row does nothing of the ones before it", () => {
    const { replica } = orderedServer((doc) => {
      for (const text of ["a", "b"]) paragraph(doc, text);
    }, true);
    const doc = replica();
    const [a, b] = paragraphs(doc).map(({ id }) => id);
    const before = doc.toJSON();
    const move = [9, b, [0], false];
    const sent = batchesOf(doc, () =>
      expect(() =>
        doc.applyOperations(batch("q.3,", [8, a], move)),
      ).toThrowError("false is not a node"),
    );
    expect(sent).toStrictEqual([]);
    expect(doc.toJSON()).toStrictEqual(before);
  });
});
