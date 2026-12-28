import { crdt, Doc } from "@docukit/docnode";
import { expect, test } from "vitest";
import {
  exchange,
  first,
  orderedServer,
  paragraph,
  paragraphs,
  rootTextDoc,
  RootWithText,
  texts,
} from "../../text/utils.js";
import { readSignedColumn, reloaded } from "../../utils.js";

test("a crdt() document stores no row for letters typed in any order", () => {
  const { replica } = orderedServer((doc) => paragraph(doc, "abcd"));
  const doc = replica();
  // At the end of a word, before it, in it, and at both ends of the text.
  for (const [at, text] of [
    [2, "xz"],
    [2, "y"],
    [4, "w"],
    [0, "v"],
    [0, "u"],
    [10, "."],
  ] as const) {
    first(doc).state.body.insert(at, text);
    doc.forceCommit();
  }
  expect(texts(doc)).toStrictEqual(["uvabyxwzcd."]);
  const [, , , , , , , , , , , , links] = doc.toJSON();
  // Only the last clock of each session.
  expect(links).toHaveLength(1);
});

test("a crdt() document stores no row for a letter typed in a paragraph that Enter cut later", () => {
  /** The rows of "abcdef" cut after "ab", with what `type` typed before. */
  const rowsWith = (expected: string[], type?: (doc: Doc) => void) => {
    const { replica } = orderedServer((doc) => paragraph(doc, "abcdef"));
    const doc = replica();
    type?.(doc);
    doc.forceCommit();
    const { body } = first(doc).state;
    const node = paragraph(doc);
    const at = body.get().indexOf("c");
    body.moveTo(at, body.length - at, node.state.body, 0);
    doc.forceCommit();
    expect(texts(doc)).toStrictEqual(expected);
    expect(reloaded(doc).toJSON()).toStrictEqual(doc.toJSON());
    const [, links] = doc.toJSON()[12]!;
    return readSignedColumn(links!.split(",")[0]!).length;
  };
  const typed = rowsWith(["a1b", "c2d3ef"], (doc) => {
    first(doc).state.body.insert(4, "3");
    first(doc).state.body.insert(3, "2");
    first(doc).state.body.insert(1, "1");
  });
  expect(typed).toBe(rowsWith(["ab", "cdef"]));
});

test("a crdt() document stores the letters of two people that write in turns, each in a paragraph, as two runs", () => {
  const { replica, edit } = orderedServer((doc) => {
    for (const text of ["a", "b"]) paragraph(doc, text);
  });
  const [ana, bob] = [replica(), replica()];
  for (let i = 1; i <= 20; i++) {
    const [byAna, byBob] = [ana, bob].map((doc, at) =>
      edit(doc, () => paragraphs(doc)[at]!.state.body.insert(i, "x")),
    );
    exchange([ana, byBob!], [bob, byAna!]);
  }
  expect(texts(ana)).toStrictEqual([
    `a${"x".repeat(20)}`,
    `b${"x".repeat(20)}`,
  ]);
  // Each one is the letter that was there and the 20 letters after it.
  const lengths = ana.toJSON()[11]!.split(",").map(readSignedColumn)[2];
  expect(lengths).toStrictEqual([1, 0, 1, 0]);
  expect(bob.toJSON()).toStrictEqual(ana.toJSON());
});

test("a crdt() document says that a letter goes with the next one, which moved away and back", () => {
  const { replica, edit } = orderedServer((doc) => {
    for (const text of ["ab", "c"]) paragraph(doc, text);
  });
  const [ana, bob] = [
    replica(),
    replica({ undoManager: { maxUndoSteps: 1, mergeInterval: 0 } }),
  ];
  const typed = edit(ana, (doc) => {
    const [ab, c] = paragraphs(doc);
    ab!.state.body.moveTo(0, 1, c!.state.body, 1);
    ab!.state.body.insert(0, "x");
  });
  const move = (doc: Doc) => {
    const [ab, c] = paragraphs(doc);
    ab!.state.body.moveTo(1, 1, c!.state.body, 1);
  };
  const moved = [
    ...edit(bob, move),
    ...edit(bob, (doc) => doc.undoManager.undo()),
  ];
  exchange([ana, moved]);
  const loaded = reloaded(ana);
  // Bob moves it again, without the "x", which goes with it.
  const again = edit(bob, move);
  for (const doc of [ana, loaded]) {
    exchange([doc, again]);
    expect(texts(doc)).toStrictEqual(["", "cxba"]);
  }
  exchange([bob, typed]);
  expect(loaded.toJSON()).toStrictEqual(ana.toJSON());
  expect(bob.toJSON()).toStrictEqual(ana.toJSON());
});

test("a crdt() document with letters moved in the root saves the same after a load", () => {
  const doc = rootTextDoc();
  if (!doc.root.is(RootWithText)) throw new Error("not the root with a text");
  const { title } = doc.root.state;
  title.insert(0, "abcd");
  doc.forceCommit();
  title.moveTo(0, 1, title, 2);
  doc.forceCommit();
  const json = doc.toJSON();
  const loaded = Doc.fromJSON(
    {
      type: "root",
      mode: crdt(),
      id: doc.root.id,
      extensions: [{ nodes: [RootWithText] }],
    },
    json,
  );
  loaded.forceCommit();
  expect(loaded.toJSON()).toStrictEqual(json);
});
