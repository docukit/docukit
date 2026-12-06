import { type Doc, type DocNode } from "@docukit/docnode";
import { describe, expect, test } from "vitest";
import { checkUndoManager } from "../utils.js";
import {
  Box,
  Paragraph,
  backspace,
  enter,
  orderedServer,
  paragraph,
  race,
  texts,
  textDoc,
} from "./utils.js";

// What a move of letters takes when other replicas edit their text at the
// same time. What breaks its range is in `rangeRule.test.ts`.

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

  test("is dropped if its first letter starts another text now", () => {
    // Both press Enter at the same place: one split, and an empty paragraph.
    expectRace("", setup, enterAt(1, 0), enterAt(1, 0), ["a", "", "bc"]);
  });

  test("applies if its first letter starts its own text now", () => {
    const remove = (doc: Doc) => bodyAt(doc, 0).delete(0, 1);
    expectRace("", setup, remove, enterAt(1, 0), ["", "bc"]);
    const twoTexts = (doc: Doc) => {
      paragraph(doc, "ab");
      paragraph(doc, "XY");
    };
    const removeA = (doc: Doc) => bodyAt(doc, 0).delete(0, 1);
    const moveB = (doc: Doc) => bodyAt(doc, 0).moveTo(1, 1, bodyAt(doc, 1), 2);
    expectRace("", twoTexts, removeA, moveB, ["", "XYb"]);
  });

  test("is dropped if its first letter is in another text now", () => {
    const setup = (doc: Doc) => {
      paragraph(doc, "abc");
      paragraph(doc, "PX");
      paragraph(doc, "Y");
    };
    const a = (doc: Doc) => bodyAt(doc, 0).moveTo(1, 2, bodyAt(doc, 1), 1);
    const b = (doc: Doc) => bodyAt(doc, 0).moveTo(1, 2, bodyAt(doc, 2), 1);
    expectRace("", setup, a, b, ["a", "PbcX", "Y"]);
    expectRace("", setup, b, a, ["a", "PX", "Ybc"]);
  });

  test("is dropped if both its letters left its text and its last is gone", () => {
    const setup = (doc: Doc) => {
      paragraph(doc, "abc");
      paragraph(doc, "XY");
    };
    const a = (doc: Doc) => {
      bodyAt(doc, 0).moveTo(1, 2, bodyAt(doc, 1), 0);
      bodyAt(doc, 1).delete(1, 1);
    };
    const b = (doc: Doc) => bodyAt(doc, 0).moveTo(1, 2, bodyAt(doc, 1), 2);
    expectRace("", setup, a, b, ["a", "bXY"]);
  });
});

describe("a move of a whole text", () => {
  const join = (doc: Doc) => {
    const node = nodeAt(doc, 1);
    if (node.is(Paragraph)) backspace(node);
  };

  test("and one of the first letters, also take what another typed at the start", () => {
    const setup = (doc: Doc) => {
      paragraph(doc, "ab");
      paragraph(doc, "cd");
    };
    const type = (doc: Doc) => bodyAt(doc, 1).insert(0, "X");
    // The other order depends on what an insert at the start of a text
    // names (#172).
    expectRace("", setup, type, join, ["abXcd"]);
    // A format of the first letter: its node goes before the rest.
    const format = (doc: Doc) => {
      const start = loose(doc);
      nodeAt(doc, 1).insertBefore(start);
      bodyAt(doc, 2).moveTo(0, 1, start.state.body, 0);
    };
    expectRace("", setup, type, format, ["ab", "Xc", "d"]);
    expectRace("", setup, format, type, ["ab", "Xc", "d"]);
  });

  test("leaves a letter that another replica moved to another text", () => {
    const setup = (doc: Doc) => {
      paragraph(doc, "X");
      paragraph(doc, "cd");
      paragraph(doc, "Y");
    };
    const a = (doc: Doc) => bodyAt(doc, 1).moveTo(0, 1, bodyAt(doc, 0), 1);
    const b = (doc: Doc) => bodyAt(doc, 1).moveTo(0, 2, bodyAt(doc, 2), 1);
    expectRace("", setup, a, b, ["Xc", "", "Yd"]);
  });

  test("of a whole text starts at its start if its first letter is gone", () => {
    const setup = (doc: Doc) => {
      paragraph(doc, "ab");
      paragraph(doc, "cde");
    };
    const join = (doc: Doc) => {
      const node = nodeAt(doc, 1);
      if (node.is(Paragraph)) backspace(node);
    };
    const remove = (doc: Doc) => bodyAt(doc, 1).delete(0, 1);
    expectRace("", setup, remove, join, ["abde"]);
    // With its last letter gone too, nothing is left to say which text.
    const removeAll = (doc: Doc) => bodyAt(doc, 1).delete(0, 3);
    expectRace("", setup, removeAll, join, ["ab"]);
  });
});

describe("a move to another parent", () => {
  /** A box with a text split in three, as a format does, and another text. */
  const setup = (doc: Doc) => {
    put(doc.root, put(doc.createNode(Box), loose(doc, "abcdef")));
    put(doc.root, put(doc.createNode(Box), loose(doc, "xy")));
  };
  /** "cd" in a node of its own, and "ef" in another one after it. */
  const format = (doc: Doc) => {
    const node = nodeAt(doc, 0, 0);
    const body = bodyAt(doc, 0, 0);
    const [middle, rest] = [loose(doc), loose(doc)];
    node.insertAfter(middle, rest);
    body.moveTo(2, 2, middle.state.body, 0);
    body.moveTo(2, 2, rest.state.body, 0);
  };
  /** "ab" in a node of its own, before the rest. */
  const formatStart = (doc: Doc) => {
    const start = loose(doc);
    nodeAt(doc, 0, 0).insertBefore(start);
    bodyAt(doc, 0, 1).moveTo(0, 2, start.state.body, 0);
  };
  /** Moves the letters from `index` on to the end of the other box. */
  const leave = (index: number) => (doc: Doc) => {
    const body = bodyAt(doc, 0, 0);
    body.moveTo(index, body.length - index, bodyAt(doc, 1, 0), 2);
  };

  test("leaves the pieces that another replica split off", () => {
    expectRace("", setup, format, leave(1), ["a", "cd", "ef", "xyb"]);
    expectRace("", setup, format, leave(0), ["", "cd", "ef", "xyab"]);
    expectRace("", setup, formatStart, leave(0), ["ab", "", "xycdef"]);
  });
});

describe("the undo of a move", () => {
  test("takes back the letters that it moved, not what others typed after them", () => {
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
    expect(texts(docA)).toStrictEqual(["abX", "cd"]);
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
