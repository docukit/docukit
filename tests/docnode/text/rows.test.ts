import {
  type Operations,
  mergeOperations,
  _INTERNAL_decodeOperations as decode,
} from "@docukit/docnode";
import { describe, expect, test } from "vitest";
import {
  Paragraph,
  batchOf,
  bodies,
  docWithParagraph,
  first,
  orderedServer,
  paragraph,
  textDoc,
} from "./utils.js";

/** The rows of the batch of `edit`, without the head. */
const rowsOf = (...args: Parameters<typeof batchOf>) =>
  batchOf(...args).slice(1);

describe("letter rows (design table 4.3)", () => {
  test("a key after the letter typed before", () => {
    const { doc, body } = docWithParagraph();
    body.insert(0, "Y");
    body.insert(1, "z".repeat(4019));
    body.insert(0, "P");
    expect(rowsOf(doc, () => body.insert(1, "a"))).toStrictEqual([
      "-1,-4021|a",
    ]);
  });

  test("a key inside a run leaves out next", () => {
    const { doc, body } = docWithParagraph();
    body.insert(0, "x".repeat(1000));
    expect(rowsOf(doc, () => body.insert(189, "a"))).toStrictEqual(["-812|a"]);
  });

  test("a key at the end of the text", () => {
    const { doc, body } = docWithParagraph();
    body.insert(0, "b");
    // `next` left out: the letter made right after "b" is "a" itself.
    expect(rowsOf(doc, () => body.insert(1, "a"))).toStrictEqual(["-1|a"]);
  });

  test("an insert at the start names its text and the letter that was first", () => {
    // It goes before that letter wherever it is now; if another replica
    // deletes it at the same time, at the start of the text, which cannot be
    // deleted.
    const { doc, body } = docWithParagraph();
    body.insert(0, "abcde");
    // "a" is the letter made right after the paragraph: `+`.
    expect(rowsOf(doc, () => body.insert(0, "Z"))).toStrictEqual([
      "+@-6,body|Z",
    ]);
    // "Z" is the head's letter before.
    expect(rowsOf(doc, () => body.insert(0, "Y"))).toStrictEqual([
      "-1@-7,body|Y",
    ]);
  });

  test("a key in an empty text", () => {
    const { doc, body } = docWithParagraph();
    for (let i = 0; i < 8; i++) paragraph(doc);
    expect(rowsOf(doc, () => body.insert(0, "a"))).toStrictEqual([
      "@-9,body|a",
    ]);
  });

  test("deleting a letter, or a range", () => {
    const { doc, body } = docWithParagraph();
    body.insert(0, "abc");
    const one = batchOf(doc, () => body.delete(1, 1));
    // The head's letter alone: the batch is its head.
    expect(one).toStrictEqual([one[0]]);
    body.insert(0, "L");
    body.insert(1, "f".repeat(29));
    body.insert(0, "F");
    const range = batchOf(doc, () => body.delete(0, 2));
    expect(range).toStrictEqual([range[0], 5, 1, -30]);
  });

  test("a new node with text", () => {
    // The node is the head, and its letters the next ids of the count.
    const doc = textDoc();
    expect(rowsOf(doc, () => paragraph(doc, "Hola"))).toStrictEqual([
      [0, "p"],
      "@1,body|Hola",
    ]);
  });
});

describe("letter rows", () => {
  test("the head is the first new letter", () => {
    const { doc, node, body } = docWithParagraph();
    body.insert(0, "ab");
    const batch = batchOf(doc, () => {
      node.state.bold.set(true);
      body.delete(0, 1);
      body.insert(1, "c");
    });
    const letter = decode(batch)[0][1]!;
    expect(batch[0]).toBe(letter[1]);
    expect(batch.slice(1)).toStrictEqual([
      [5, -2],
      "-1|c",
      ...[3, -3, "bold", 1],
    ]);
  });

  test("a node inserted between letters takes the next id of the count", () => {
    const { doc, body } = docWithParagraph();
    body.insert(0, "abc");
    const rows = rowsOf(doc, () => {
      body.insert(0, "X");
      doc.root.append(doc.createNode(Paragraph));
      body.insert(4, "Y");
    });
    // "X" is the head, the node the clock after it and "Y" the next one: no
    // row writes an id. "X" goes before "a", made right after the paragraph.
    expect(rows).toStrictEqual(["+@-4,body|X", [0, "p", 0, -4], "-1,0|Y"]);
  });

  test("letters of another session are whole ids", () => {
    const { replica, edit } = orderedServer((doc) => paragraph(doc, "ab"));
    const doc = replica();
    const [batch] = edit(doc, () => first(doc).state.body.insert(1, "x"));
    // "a" and "b" were made one after the other: `next` is left out.
    const prev = String(decode(batch!)[0][0]![4]);
    expect(prev).toContain(".");
    expect(batch!.slice(1)).toStrictEqual([`${prev}|x`]);
  });

  test("merged batches keep where each insert's letters start", () => {
    const { doc, body } = docWithParagraph();
    const a = batchOf(doc, () => body.insert(0, "a"));
    batchOf(doc, () => doc.root.append(doc.createNode(Paragraph)));
    const b = batchOf(doc, () => body.insert(1, "b"));
    const merged = mergeOperations(a, b);
    expect(merged.slice(1)).toStrictEqual([":1,3>@-1,body|ab"]);
    expect(decode(merged)[0]).toStrictEqual([...decode(a)[0], ...decode(b)[0]]);
  });

  test.each<[string, Operations]>([
    ["a row without its letters", ["a.0", "-1,0"]],
    ["a row of no letters", ["a.0", "-1,0|"]],
    ["letters without a head", ["", "-1,0|a"]],
    ["letters past the last clock", ["a.zzzzzzzz", "-1,0|ab"]],
    ["a letter that is not a number", ["a.0", "x,0|a"]],
    ["a key that is not named", ["a.0", "@1|a"]],
    ["no letter after prev", ["a.0", "b.!|a"]],
    ["no letter after the last clock", ["a.0", "b.zzzzzzzz|a"]],
    ["a start that is not a letter", ["a.0", "0>-1,0|a"]],
    ["a quoted node that does not close", ["a.0", '@"n,body|a']],
    ["a quoted node that is not JSON", ["a.0", '@"\\x",body|a']],
    ["no letter before, without a text", ["a.0", ",-1|a"]],
    ["a letter after the root", ["a.0", "+@0,body|a"]],
    ["a letter after a custom node", ["a.0", '+@"n",body|a']],
    ["a letter after the last clock", ["a.0", "+@b.zzzzzzzz,body|a"]],
  ])("an invalid batch: %s", (_, batch) => {
    expect(() => decode(batch)).toThrowError("Invalid operations");
  });

  test("the text after the first '|' is read as it is", () => {
    expect(decode(["a.5", "a.1>@0,key|x|,>@"])[0]).toStrictEqual([
      [4, "a.1", "x|,>@", [0, "key"], 0, 0],
    ]);
    expect(
      decode(["a.5", "-1|b", "-2@0,key|c", "+@-2,key|d"])[0],
    ).toStrictEqual([
      [4, "a.5", "b", 0, "a.4", 0],
      [4, "a.6", "c", [0, "key"], 0, "a.3"],
      [4, "a.7", "d", ["a.3", "key"], 0, "a.4"],
    ]);
  });

  test("a letter of the session of the whole letter before is its clock after a dot", () => {
    const { replica, edit } = orderedServer((doc) => paragraph(doc, "abcd"));
    const doc = replica();
    const body = first(doc).state.body;
    const [batch] = edit(doc, () => {
      body.insert(1, "x");
      body.insert(4, "y");
    });
    // Each between two letters made one after the other: `next` left out.
    const [a, c] = decode(batch!)[0].map((op) => String(op[4]));
    expect(batch!.slice(1)).toStrictEqual([
      `${a}|x`,
      `${c!.slice(c!.lastIndexOf("."))}|y`,
    ]);
    const other = replica();
    other.applyOperations(batch!);
    expect(bodies(other)).toStrictEqual(["axbcyd"]);
  });

  test("a clock after a dot needs a whole letter before it", () => {
    expect(() => decode(["b.0", ".1|x"])).toThrowError(
      "its row 1 names '.1' before a session",
    );
    expect(decode(["b.0", "a.1,a.2|x", ".3,.4|y"])[0]).toStrictEqual([
      [4, "b.0", "x", 0, "a.1", "a.2"],
      [4, "b.1", "y", 0, "a.3", "a.4"],
    ]);
  });

  test("a left out next is the letter made right after prev, or the end if that is the row's first", () => {
    expect(decode(["a.5", "-3|b"])[0]).toStrictEqual([
      [4, "a.5", "b", 0, "a.2", "a.3"],
    ]);
    expect(decode(["a.5", "-1|b"])[0]).toStrictEqual([
      [4, "a.5", "b", 0, "a.4", 0],
    ]);
    expect(decode(["a.9", "a.5>a.4|b"])[0]).toStrictEqual([
      [4, "a.5", "b", 0, "a.4", 0],
    ]);
  });
});

describe("letter rows of an undo", () => {
  /** A text "abcd" whose letters are four runs, deleted. */
  function deletedRuns() {
    const { doc, body } = docWithParagraph(0);
    body.insert(0, "ac");
    doc.forceCommit();
    body.insert(1, "b");
    doc.forceCommit();
    body.insert(3, "d");
    doc.forceCommit();
    body.delete(0, 4);
    doc.forceCommit();
    return { doc, body };
  }

  test("letters of many runs come back in one row", () => {
    const { doc, body } = deletedRuns();
    expect(rowsOf(doc, () => doc.undoManager.undo())).toStrictEqual([
      ":1,3:1,2:1,4>@-1,body|abcd",
    ]);
    expect(body.get()).toBe("abcd");
  });

  test("their redo is one delete", () => {
    const { doc, body } = deletedRuns();
    doc.undoManager.undo();
    expect(batchOf(doc, () => doc.undoManager.redo()).slice(1)).toStrictEqual([
      5, 1, 4,
    ]);
    expect(body.get()).toBe("");
  });

  test("letters of many runs come back between their neighbours", () => {
    const { doc, body } = docWithParagraph(0);
    body.insert(0, "acZ");
    doc.forceCommit();
    body.insert(1, "b");
    doc.forceCommit();
    body.delete(0, 3);
    doc.forceCommit();
    // The first run goes back at the start, which names the text, and all
    // go before "Z".
    expect(rowsOf(doc, () => doc.undoManager.undo())).toStrictEqual([
      ":1,4:1,2>3@-1,body|abc",
    ]);
    expect(body.get()).toBe("abcZ");
  });

  test("a run of another session starts at its whole id", () => {
    const doc = textDoc({
      undoManager: { maxUndoSteps: 10, mergeInterval: 0 },
    });
    const other = textDoc();
    other.applyOperations(batchOf(doc, () => paragraph(doc, "hi")));
    other.forceCommit();
    const typed = batchOf(other, () => first(other).state.body.insert(1, "XY"));
    doc.applyOperations(typed);
    doc.forceCommit();
    first(doc).state.body.delete(0, 4);
    doc.forceCommit();
    const batch = batchOf(doc, () => doc.undoManager.undo());
    // "h" and "i" are of the session of `doc`, the head's; "XY" are not.
    const xy = String(decode(batch)[0][1]![1]);
    expect(xy).toContain(".");
    expect(batch.slice(1)).toStrictEqual([`:1,${xy}:2,2>@-1,body|hXYi`]);
    expect(bodies(doc)).toStrictEqual(["hXYi"]);
  });

  test.each<[string, Operations]>([
    ["a run without its length", ["a.0", "1,3>-1,0|ab"]],
    ["a length that is not a number", ["a.0", ":x,3>-1,0|ab"]],
    ["a run of no letters", ["a.0", ":0,3>-1,0|ab"]],
    ["a last run of no letters", ["a.0", ":2,3>-1,0|ab"]],
  ])("an invalid batch: %s", (_, batch) => {
    expect(() => decode(batch)).toThrowError("Invalid operations");
  });

  test("the later runs of a row go after the run before", () => {
    expect(decode(["a.5", ":1,b.2:2,>a.1|xyzw"])[0]).toStrictEqual([
      [4, "a.5", "x", 0, "a.1", "a.2"],
      [4, "b.2", "yz", 0, "a.5", "a.2"],
      [4, "b.4", "w", 0, "b.3", "a.2"],
    ]);
  });
});
