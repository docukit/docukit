import { type Doc, type DocNode } from "@docukit/docnode";
import { describe, expect, test } from "vitest";
import { nodesOf } from "../utils.js";
import {
  batchOf,
  exchange,
  first,
  inEveryOrder,
  orderedServer,
  paragraph,
  Paragraph,
  texts,
} from "../../text/utils.js";

/** The texts of the paragraphs of `doc`'s root. */
const bodiesOf = (doc: Doc) =>
  nodesOf(doc).map((node) => (node as DocNode<typeof Paragraph>).state.body);

/** Three empty paragraphs. */
const threeParagraphs = (doc: Doc) => {
  for (let i = 0; i < 3; i++) paragraph(doc);
};

describe("crdt(), a batch that comes early", () => {
  test("an undo of a delete waits for the letters it puts back", () => {
    const { replica, edit } = orderedServer((doc) => paragraph(doc, "a"), true);
    const author = replica({
      undoManager: { maxUndoSteps: 10, mergeInterval: 0 },
    });
    const other = replica();
    const typed = edit(author, (doc) => first(doc).state.body.insert(1, "xy"));
    const deleted = edit(author, (doc) => first(doc).state.body.delete(1, 2));
    const undone = edit(author, (doc) => doc.undoManager.undo());
    for (const batch of [...undone, ...deleted, ...typed])
      other.applyOperations(batch);
    expect(texts(other)).toStrictEqual(["axy"]);
    expect(other.toJSON()).toStrictEqual(author.toJSON());
  });
});

describe("crdt(), a batch that comes twice before the one it needs", () => {
  test("waits once", () => {
    const { replica, edit } = orderedServer((doc) => paragraph(doc, "a"), true);
    const [author, other] = [replica(), replica()];
    const typed = edit(author, (doc) => first(doc).state.body.insert(1, "b"));
    const moved = edit(author, (doc) =>
      first(doc).state.body.moveTo(1, 1, first(doc).state.body, 0),
    );
    for (const batch of [...moved, ...moved, ...typed])
      other.applyOperations(batch);
    expect(texts(other)).toStrictEqual(["ba"]);
    expect(other.toJSON()).toStrictEqual(author.toJSON());
  });
});

describe("crdt(), batches out of order", () => {
  test("a delete of a range waits for every node in it", () => {
    const { replica } = orderedServer(threeParagraphs, true);
    const [author, other] = [replica(), replica()];
    const [a, b, c] = nodesOf(author).map((node) =>
      batchOf(author, () => node.insertBefore(author.createNode(Paragraph))),
    );
    const d = batchOf(author, () =>
      author.root.first!.to(author.root.last!).delete(),
    );
    exchange([other, [a!, c!, d, b!]]);
    expect(texts(author)).toStrictEqual([]);
    expect(other.toJSON()).toStrictEqual(author.toJSON());
  });

  test("a delete of letters waits for every letter in it", () => {
    const { replica } = orderedServer(threeParagraphs, true);
    const [author, other] = [replica(), replica()];
    const [one, two] = bodiesOf(author);
    // "a", "b" and "c" have clocks one after the other. "b" is typed in
    // another text and moved between the others: the insert of "c" does not
    // name it.
    const [a, b, c, move] = [
      batchOf(author, () => one!.insert(0, "a")),
      batchOf(author, () => two!.insert(0, "b")),
      batchOf(author, () => one!.insert(1, "c")),
      batchOf(author, () => two!.moveTo(0, 1, one!, 1)),
    ];
    const d = batchOf(author, () => one!.delete(0, 3));
    exchange([other, [a, c, d, b, move]]);
    expect(texts(author)).toStrictEqual(["", "", ""]);
    expect(other.toJSON()).toStrictEqual(author.toJSON());
  });

  test("a move of letters waits for every letter in it", () => {
    const { server, replica } = orderedServer(threeParagraphs, true);
    const [author, older, newer] = [replica(), replica(), replica()];
    const [one, two] = bodiesOf(author);
    const typed = ["a", "bc"].map((letters) =>
      batchOf(author, () => one!.insert(one!.length, letters)),
    );
    exchange([older, typed], [newer, [typed[0]!]]);
    // Others move "bc", before the author moves all three, and "a", after.
    const [from, , to] = bodiesOf(older);
    const moveBc = batchOf(older, () => from!.moveTo(1, 2, to!, 0));
    const more = batchOf(author, () => two!.insert(0, "123456789"));
    const moveAll = batchOf(author, () => one!.moveTo(0, 3, two!, 9));
    const late = bodiesOf(newer);
    const longer = batchOf(newer, () => late[2]!.insert(0, "x".repeat(30)));
    const moveA = batchOf(newer, () => late[0]!.moveTo(0, 1, late[2]!, 0));
    const batches = [typed[1]!, moveBc, moveAll, moveA];
    for (const batch of [typed[0]!, more, longer])
      server.applyOperations(batch);
    expect(inEveryOrder(server, batches)).toHaveLength(1);
  });

  test("two moves that put letters after what was typed before them", () => {
    const { server, replica } = orderedServer((doc) => {
      for (const letters of ["ab", "cde", ""]) paragraph(doc, letters);
    }, true);
    const [one, other] = [replica(), replica()];
    const [ab, cde, empty] = bodiesOf(one);
    const mine = [
      batchOf(one, () => cde!.moveTo(1, 2, empty!, 0)),
      batchOf(one, () => empty!.insert(0, "xy")),
      batchOf(one, () => ab!.moveTo(1, 1, empty!, 2)),
    ];
    expect(texts(one)).toStrictEqual(["a", "c", "xybde"]);
    // At the same time: "cde" goes after "b", and so after itself.
    const [first, second] = bodiesOf(other);
    const theirs = [
      batchOf(other, () => first!.insert(2, "z")),
      batchOf(other, () => second!.moveTo(0, 3, first!, 3)),
    ];
    expect(texts(other)).toStrictEqual(["abzcde", "", ""]);
    expect(inEveryOrder(server, [...mine, ...theirs])).toHaveLength(1);
  });

  test("a move of letters that comes before one of them", () => {
    const { replica } = orderedServer(threeParagraphs, true);
    const [author, mover, other] = [replica(), replica(), replica()];
    const [one, , three] = bodiesOf(author);
    const typed = ["a", "b", "c"].map((letter, i) =>
      batchOf(author, () => one!.insert(i, letter)),
    );
    exchange([mover, typed]);
    // "b" goes elsewhere, at the same time as the move of all three.
    const [, two] = bodiesOf(mover);
    const moveB = batchOf(mover, () =>
      bodiesOf(mover)[0]!.moveTo(1, 1, two!, 0),
    );
    // Letters that make the clock of the author newer.
    const later = batchOf(author, () => three!.insert(0, "xxxxxxxx"));
    const moveAll = batchOf(author, () => one!.moveTo(0, 3, three!, 0));
    exchange([author, [moveB]], [mover, [later, moveAll]]);
    const [a, b, c] = typed;
    exchange([other, [a!, later, moveAll, moveB, b!, c!]]);
    expect(texts(other)).toStrictEqual(["", "", "abcxxxxxxxx"]);
    expect(mover.toJSON()).toStrictEqual(author.toJSON());
    expect(other.toJSON()).toStrictEqual(author.toJSON());
  });
});
