import { type Doc, type DocNode } from "@docukit/docnode";
import { describe, expect, test } from "vitest";
import { checkUndoManager } from "../utils.js";
import {
  Box,
  Pair,
  Paragraph,
  backspace,
  enter,
  orderedServer,
  paragraph,
  race,
  texts,
  textDoc,
} from "./utils.js";

// A delete or a move names letters of one text, from `first` to `last`, but
// another replica may move some of them to other texts at the same time:
// Enter, or a format that splits a Lexical text node. See `partsOf`.

/** The node at `path` of child indexes from the root. */
function nodeAt(doc: Doc, ...path: number[]) {
  let node: DocNode = doc.root;
  for (const index of path) {
    node = node.first!;
    for (let i = 0; i < index; i++) node = node.next!;
  }
  return node;
}

/** The text of the paragraph at `path` (see `nodeAt`). */
function bodyAt(doc: Doc, ...path: number[]) {
  const node = nodeAt(doc, ...path);
  if (!node.is(Paragraph)) throw new Error(`No paragraph at ${path.join(",")}`);
  return node.state.body;
}

/** The pair at `path` (see `nodeAt`). */
function pairAt(doc: Doc, ...path: number[]) {
  const node = nodeAt(doc, ...path);
  if (!node.is(Pair)) throw new Error(`No pair at ${path.join(",")}`);
  return node.state;
}

/** Appends `nodes` to `parent`. */
function put(parent: DocNode, ...nodes: DocNode[]) {
  parent.append(...nodes);
  return parent;
}

/** A paragraph with `value`, not inserted yet. */
function loose(doc: Doc, value = "") {
  const node = doc.createNode(Paragraph);
  node.state.body.insert(0, value);
  return node;
}

/** Enter at `caret` of the paragraph at `path`. */
const enterAt =
  (caret: number, ...path: number[]) =>
  (doc: Doc) => {
    const node = nodeAt(doc, ...path);
    if (node.is(Paragraph)) enter(doc, node, caret);
  };

type Race = [
  name: string,
  setup: (doc: Doc) => void,
  a: (doc: Doc) => void,
  b: (doc: Doc) => void,
  result: string[],
];

/** Every replica ends with `result`. */
function expectRace(...[, setup, a, b, result]: Race) {
  expect(race(setup, a, b)).toStrictEqual(Array(3).fill(result));
}

describe("a delete of letters that another replica split", () => {
  test.each<Race>([
    [
      "deletes each part, across Enter",
      (doc) => paragraph(doc, "abcdef"),
      enterAt(3, 0),
      (doc) => bodyAt(doc, 0).delete(2, 2),
      ["ab", "ef"],
    ],
    [
      "deletes the whole texts between",
      (doc) => paragraph(doc, "abcdefgh"),
      (doc) => {
        enterAt(5, 0)(doc);
        enterAt(2, 0)(doc);
      },
      (doc) => bodyAt(doc, 0).delete(1, 6),
      ["a", "", "h"],
    ],
    [
      "and skips the empty texts between",
      (doc) => {
        paragraph(doc, "abcdef");
        paragraph(doc, "x");
        paragraph(doc);
        paragraph(doc);
      },
      (doc) => {
        bodyAt(doc, 1).delete(0, 1);
        bodyAt(doc, 0).moveTo(3, 3, bodyAt(doc, 3), 0);
      },
      (doc) => bodyAt(doc, 0).delete(2, 2),
      ["ab", "", "", "ef"],
    ],
    [
      "in document order, in nodes nested elsewhere",
      (doc) => {
        put(doc.root, put(doc.createNode(Box), loose(doc, "abc")));
        const inner = put(doc.createNode(Box), loose(doc));
        put(doc.root, put(doc.createNode(Box), inner));
      },
      (doc) => bodyAt(doc, 0, 0).moveTo(1, 2, bodyAt(doc, 1, 0, 0), 0),
      (doc) => bodyAt(doc, 0, 0).delete(0, 2),
      ["", "c"],
    ],
    [
      "from a node to its child",
      (doc) => put(paragraph(doc, "abc"), loose(doc)),
      (doc) => bodyAt(doc, 0).moveTo(1, 2, bodyAt(doc, 0, 0), 0),
      (doc) => bodyAt(doc, 0).delete(0, 2),
      ["", "c"],
    ],
    [
      "between two texts of one node",
      (doc) => {
        const pair = doc.createNode(Pair);
        doc.root.append(pair);
        pair.state.a.insert(0, "hello");
        pair.state.b.insert(0, "world");
      },
      (doc) => pairAt(doc, 0).a.moveTo(3, 2, pairAt(doc, 0).b, 0),
      (doc) => pairAt(doc, 0).a.delete(2, 3),
      ["he", "world"],
    ],
  ])("%s", (...race) => expectRace(...race));

  test.each<Race>([
    [
      "in a text before",
      (doc) => {
        paragraph(doc);
        paragraph(doc, "abc");
      },
      (doc) => bodyAt(doc, 1).moveTo(1, 2, bodyAt(doc, 0), 0),
      (doc) => bodyAt(doc, 1).delete(0, 2),
      ["bc", "a"],
    ],
    [
      "in the parent",
      (doc) => put(paragraph(doc), loose(doc, "abc")),
      (doc) => bodyAt(doc, 0, 0).moveTo(1, 2, bodyAt(doc, 0), 0),
      (doc) => bodyAt(doc, 0, 0).delete(0, 2),
      ["bc", "a"],
    ],
    [
      "in a text before of the same node",
      (doc) => {
        const pair = doc.createNode(Pair);
        doc.root.append(pair);
        pair.state.b.insert(0, "hello");
      },
      (doc) => pairAt(doc, 0).b.moveTo(3, 2, pairAt(doc, 0).a, 0),
      (doc) => pairAt(doc, 0).b.delete(2, 3),
      ["lo", "hel"],
    ],
  ])("is dropped if its last letter is now %s", (...race) =>
    expectRace(...race),
  );
});

describe("a move of letters that another replica split", () => {
  test.each<Race>([
    [
      "moves each part, in order, from texts of one parent",
      (doc) => {
        paragraph(doc, "abcdef");
        paragraph(doc, "xyz");
      },
      enterAt(3, 0),
      (doc) => bodyAt(doc, 0).moveTo(2, 2, bodyAt(doc, 1), 0),
      ["ab", "ef", "cdxyz"],
    ],
    [
      // The letters after the first part are where the other replica put
      // them: two Enters in one paragraph keep both.
      "moves only the first part if the rest is in a node of another parent",
      (doc) => {
        put(doc.root, put(doc.createNode(Box), loose(doc, "abcdef")));
        put(doc.root, put(doc.createNode(Box), loose(doc)));
        paragraph(doc, "xyz");
      },
      (doc) => bodyAt(doc, 0, 0).moveTo(3, 3, bodyAt(doc, 1, 0), 0),
      (doc) => bodyAt(doc, 0, 0).moveTo(2, 2, bodyAt(doc, 2), 0),
      ["ab", "def", "cxyz"],
    ],
    [
      "to after its last part, in the same text",
      (doc) => paragraph(doc, "abcdef"),
      enterAt(3, 0),
      (doc) => bodyAt(doc, 0).moveTo(1, 4, bodyAt(doc, 0), 2),
      ["a", "fbcde"],
    ],
    [
      "to between the letters of its last part",
      (doc) => paragraph(doc, "abcdef"),
      enterAt(3, 0),
      (doc) => bodyAt(doc, 0).moveTo(2, 2, bodyAt(doc, 0), 3),
      ["ab", "ecdf"],
    ],
    [
      // "x" goes right before "d": the target is the start of a part.
      "dropped, into its own parts",
      (doc) => {
        paragraph(doc, "abcdef");
        paragraph(doc, "xyz");
      },
      (doc) => {
        enterAt(3, 0)(doc);
        bodyAt(doc, 2).moveTo(0, 1, bodyAt(doc, 1), 0);
      },
      (doc) => bodyAt(doc, 0).moveTo(2, 2, bodyAt(doc, 1), 1),
      ["abc", "xdef", "yz"],
    ],
  ])("%s", (...race) => expectRace(...race));
});

describe("a move of the last letters of a text", () => {
  const setup = (doc: Doc) => paragraph(doc, "abc");

  test("takes what another replica typed after them, in either order", () => {
    const type = (doc: Doc) => bodyAt(doc, 0).insert(3, "X");
    expectRace("", setup, type, enterAt(1, 0), ["a", "bcX"]);
    expectRace("", setup, enterAt(1, 0), type, ["a", "bcX"]);
  });

  test("moves from its first letter to the end if its last one is gone", () => {
    const remove = (doc: Doc) => bodyAt(doc, 0).delete(2, 1);
    expectRace("", setup, remove, enterAt(1, 0), ["a", "b"]);
  });

  test("is dropped if its first letter starts a text now", () => {
    // Both press Enter at the same place: one split, and an empty paragraph.
    expectRace("", setup, enterAt(1, 0), enterAt(1, 0), ["a", "", "bc"]);
  });

  test("of a whole text also takes what another typed at its start", () => {
    const setup = (doc: Doc) => {
      paragraph(doc, "ab");
      paragraph(doc, "cd");
    };
    expectRace(
      "",
      setup,
      (doc) => bodyAt(doc, 1).insert(0, "X"),
      (doc) => {
        const node = nodeAt(doc, 1);
        if (node.is(Paragraph)) backspace(node);
      },
      ["abXcd"],
    );
  });
});

describe("the undo of a move", () => {
  test("of the last letters of a text takes back what others typed after them", () => {
    const { replica, edit, send } = orderedServer((doc) => {
      paragraph(doc, "ab");
      paragraph(doc, "cd");
    });
    const undoManager = { maxUndoSteps: 10, mergeInterval: 0 };
    const [docA, docB] = [replica({ undoManager }), replica()];
    const join = edit(docA, () => {
      const node = nodeAt(docA, 1);
      if (node.is(Paragraph)) backspace(node);
    });
    send(join);
    for (const batch of join) docB.applyOperations(batch);
    docB.forceCommit();
    const typed = edit(docB, () => bodyAt(docB, 0).insert(4, "X"));
    send(typed);
    for (const batch of typed) docA.applyOperations(batch, { skipUndo: true });
    docA.forceCommit();
    expect(texts(docA)).toStrictEqual(["abcdX"]);
    docA.undoManager.undo();
    expect(texts(docA)).toStrictEqual(["ab", "cdX"]);
  });

  test("into a new node leaves what the same transaction typed there", () => {
    const doc = textDoc();
    checkUndoManager(2, doc, () => {
      const node = paragraph(doc, "Hola mundo");
      doc.forceCommit();
      enter(doc, node, 4).state.body.insert(6, "!");
    });
  });
});
