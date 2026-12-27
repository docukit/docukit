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
import { byMode } from "../../utils/mode.js";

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

/** Backspace at the start of the second paragraph. */
const join = (doc: Doc) => {
  const node = nodeAt(doc, 1);
  if (node.is(Paragraph)) backspace(node);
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

  test("is dropped if its first letter is in another text now, but in crdt()", () => {
    // In crdt() the letters go where the newer move says, B's.
    const setup = (doc: Doc) => {
      paragraph(doc, "abc");
      paragraph(doc, "PX");
      paragraph(doc, "Y");
    };
    const a = (doc: Doc) => bodyAt(doc, 0).moveTo(1, 2, bodyAt(doc, 1), 1);
    const b = (doc: Doc) => bodyAt(doc, 0).moveTo(1, 2, bodyAt(doc, 2), 1);
    const [toA, toB] = [
      ["a", "PbcX", "Y"],
      ["a", "PX", "Ybc"],
    ];
    expectRace("", setup, a, b, byMode({ ordered: toA, crdt: toB }));
    expectRace("", setup, b, a, byMode({ ordered: toB, crdt: toA }));
  });

  test("is dropped if both its letters left its text and its last is gone, but in crdt()", () => {
    const setup = (doc: Doc) => {
      paragraph(doc, "abc");
      paragraph(doc, "XY");
    };
    const a = (doc: Doc) => {
      bodyAt(doc, 0).moveTo(1, 2, bodyAt(doc, 1), 0);
      bodyAt(doc, 1).delete(1, 1);
    };
    const b = (doc: Doc) => bodyAt(doc, 0).moveTo(1, 2, bodyAt(doc, 1), 2);
    expectRace(
      "",
      setup,
      a,
      b,
      byMode({ ordered: ["a", "bXY"], crdt: ["a", "XYb"] }),
    );
  });
});

describe("a move of a whole text", () => {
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

  test("leaves a letter that another replica moved to another text, but in crdt()", () => {
    // In crdt() the newer move, B's, takes it.
    const setup = (doc: Doc) => {
      paragraph(doc, "X");
      paragraph(doc, "cd");
      paragraph(doc, "Y");
    };
    const a = (doc: Doc) => bodyAt(doc, 1).moveTo(0, 1, bodyAt(doc, 0), 1);
    const b = (doc: Doc) => bodyAt(doc, 1).moveTo(0, 2, bodyAt(doc, 2), 1);
    expectRace(
      "",
      setup,
      a,
      b,
      byMode({ ordered: ["Xc", "", "Yd"], crdt: ["X", "", "Ycd"] }),
    );
  });

  test("starts at its start if its first letter is gone", () => {
    const setup = (doc: Doc) => {
      paragraph(doc, "ab");
      paragraph(doc, "cde");
    };
    const remove = (doc: Doc) => bodyAt(doc, 1).delete(0, 1);
    expectRace("", setup, remove, join, ["abde"]);
    // With all its letters gone, there is nothing to move.
    const removeAll = (doc: Doc) => bodyAt(doc, 1).delete(0, 3);
    expectRace("", setup, removeAll, join, ["ab"]);
  });
});

describe("a move to another parent", () => {
  /** Two boxes with a text each. */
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

  test("leaves the pieces that another replica split off, but in crdt()", () => {
    // In crdt() the newer move, the one to the other box, takes them.
    const results = byMode({
      ordered: [
        ["a", "cd", "ef", "xyb"],
        ["", "cd", "ef", "xyab"],
        ["ab", "", "xycdef"],
      ],
      crdt: [
        ["a", "", "", "xybcdef"],
        ["", "", "", "xyabcdef"],
        ["", "", "xyabcdef"],
      ],
    });
    expectRace("", setup, format, leave(1), results[0]!);
    expectRace("", setup, format, leave(0), results[1]!);
    expectRace("", setup, formatStart, leave(0), results[2]!);
  });
});

describe("the undo of a move", () => {
  const setup = (doc: Doc) => {
    paragraph(doc, "ab");
    paragraph(doc, "cdef");
  };
  const type = (path: number, index: number) => (doc: Doc) =>
    bodyAt(doc, path).insert(index, "X");
  const remove = (path: number, index: number) => (doc: Doc) =>
    bodyAt(doc, path).delete(index, 1);

  // In crdt() an undo moves back the letters that it moved, and takes out the
  // node that it inserted with what others put in it.
  test.each<[string, (doc: Doc) => void, (doc: Doc) => void, string[]]>([
    [
      "typed after the letters of a join",
      join,
      type(0, 6),
      byMode({ ordered: ["ab", "cdefX"], crdt: ["abX", "cdef"] }),
    ],
    ["deleted the last letter of a join", join, remove(0, 5), ["ab", "cde"]],
    [
      "typed at the start of Enter",
      enterAt(2, 1),
      type(2, 0),
      byMode({ ordered: ["ab", "cdXef"], crdt: ["ab", "cdef"] }),
    ],
    [
      "typed at the end of Enter",
      enterAt(2, 1),
      type(2, 2),
      byMode({ ordered: ["ab", "cdefX"], crdt: ["ab", "cdef"] }),
    ],
    [
      "deleted the first letter of Enter",
      enterAt(2, 1),
      remove(2, 0),
      ["ab", "cdf"],
    ],
    [
      "deleted the last letter of Enter",
      enterAt(2, 1),
      remove(2, 1),
      ["ab", "cde"],
    ],
    [
      "pressed Enter too",
      enterAt(1, 1),
      enterAt(1, 2),
      byMode({ ordered: ["ab", "cd", "ef"], crdt: ["ab", "cdef", ""] }),
    ],
  ])("if another %s", (_, move, then, result) => {
    const { replica, edit, send } = orderedServer(setup);
    const undoManager = { maxUndoSteps: 10, mergeInterval: 0 };
    const [docA, docB] = [replica({ undoManager }), replica()];
    const batchesA = edit(docA, move);
    send(batchesA);
    for (const batch of batchesA) docB.applyOperations(batch);
    docB.forceCommit();
    const batchesB = edit(docB, then);
    send(batchesB);
    for (const batch of batchesB)
      docA.applyOperations(batch, { skipUndo: true });
    docA.forceCommit();
    docA.undoManager.undo();
    expect(texts(docA)).toStrictEqual(result);
  });

  test.each<[string, (doc: Doc) => void]>([
    ["typed after them", (doc) => bodyAt(doc, 2).insert(2, "X")],
    ["deleted some of them", (doc) => bodyAt(doc, 2).delete(0, 1)],
    ["moved some of them to another new node", enterAt(1, 2)],
    [
      "moved new letters next to them",
      (doc) => {
        put(doc.root, loose(doc, "XY"));
        bodyAt(doc, 3).moveTo(0, 1, bodyAt(doc, 2), 2);
      },
    ],
  ])("into a new node, if the same transaction %s", (_, then) => {
    const doc = textDoc();
    checkUndoManager(2, doc, () => {
      setup(doc);
      doc.forceCommit();
      enterAt(2, 1)(doc);
      then(doc);
    });
  });
});
