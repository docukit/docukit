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

describe("a delete of letters that another replica moved to other texts", () => {
  // It deletes each part, as a move moves them (see `rangeOf`).
  test.each<Race>([
    [
      "across Enter",
      (doc) => paragraph(doc, "abcdef"),
      enterAt(3, 0),
      (doc) => bodyAt(doc, 0).delete(2, 2),
      ["ab", "ef"],
    ],
    [
      "with the whole texts between",
      (doc) => paragraph(doc, "abcdefgh"),
      (doc) => {
        enterAt(5, 0)(doc);
        enterAt(2, 0)(doc);
      },
      (doc) => bodyAt(doc, 0).delete(1, 6),
      ["a", "", "h"],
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
      "in a node of another parent",
      (doc) => put(paragraph(doc, "abc"), loose(doc)),
      (doc) => bodyAt(doc, 0).moveTo(1, 2, bodyAt(doc, 0, 0), 0),
      (doc) => bodyAt(doc, 0).delete(0, 2),
      ["a", "bc"],
    ],
  ])("is dropped if its last letter is now %s", (...race) =>
    expectRace(...race),
  );

  test("takes the texts of the siblings between, as a move does", () => {
    const setup = (doc: Doc) => {
      paragraph(doc, "abcdef");
      paragraph(doc, "between");
      paragraph(doc, "xyz");
    };
    const move = (doc: Doc) => bodyAt(doc, 0).moveTo(3, 3, bodyAt(doc, 2), 3);
    const remove = (doc: Doc) => bodyAt(doc, 0).delete(2, 2);
    expectRace("", setup, move, remove, ["ab", "", "ef"]);
    // The move of letters that are gone is dropped.
    expectRace("", setup, remove, move, ["abef", "between", "xyz"]);
  });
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
      // The last part is "xd", and "c" would go between "x" and "d".
      "dropped, strictly into its own parts",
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

  test("leaves a part in place if the part before ends right there", () => {
    const setup = (doc: Doc) => {
      paragraph(doc, "abcd");
      paragraph(doc, "XY");
    };
    const a = (doc: Doc) => {
      bodyAt(doc, 0).moveTo(2, 2, bodyAt(doc, 1), 0);
      bodyAt(doc, 1).delete(2, 1);
    };
    const b = (doc: Doc) => bodyAt(doc, 0).moveTo(1, 2, bodyAt(doc, 1), 0);
    // "X" is gone: to the start of the text, where "c" is already.
    expectRace("", setup, a, b, ["a", "bcdY"]);
  });
});

describe("a move of letters split into sibling texts", () => {
  test("never takes the texts of their children", () => {
    const setup = (doc: Doc) => {
      put(paragraph(doc, "abc"), loose(doc, "KEEP"));
      paragraph(doc);
      paragraph(doc, "xyz");
    };
    const a = (doc: Doc) => bodyAt(doc, 0).moveTo(2, 1, bodyAt(doc, 1), 0);
    const b = (doc: Doc) => bodyAt(doc, 0).moveTo(1, 2, bodyAt(doc, 2), 0);
    // A move of the last letters goes to the end of the text of its first.
    expectRace("", setup, a, b, ["a", "KEEP", "c", "bxyz"]);
    expectRace("", setup, b, a, ["a", "KEEP", "cxyz", "b"]);
    // A range goes over the siblings between, but not over their children.
    const range = (doc: Doc) => bodyAt(doc, 0).moveTo(0, 2, bodyAt(doc, 2), 0);
    const move = (doc: Doc) => bodyAt(doc, 0).moveTo(1, 1, bodyAt(doc, 1), 0);
    expectRace("", setup, move, range, ["", "KEEP", "", "acbxyz"]);
  });

  test.each<Race>([
    [
      "takes the whole texts between",
      (doc) => {
        paragraph(doc, "abcdefgh");
        paragraph(doc, "xyz");
      },
      (doc) => {
        enterAt(5, 0)(doc);
        enterAt(2, 0)(doc);
      },
      (doc) => bodyAt(doc, 0).moveTo(1, 6, bodyAt(doc, 1), 0),
      ["a", "", "h", "bcdefgxyz"],
    ],
    [
      "skips siblings without letters",
      (doc) => {
        paragraph(doc, "abcdef");
        doc.root.append(doc.createNode(Box));
        paragraph(doc, "x");
        paragraph(doc);
        paragraph(doc);
        paragraph(doc, "xyz");
      },
      (doc) => {
        bodyAt(doc, 2).delete(0, 1);
        bodyAt(doc, 0).moveTo(3, 3, bodyAt(doc, 4), 0);
      },
      (doc) => bodyAt(doc, 0).moveTo(2, 2, bodyAt(doc, 5), 0),
      ["ab", "", "", "ef", "cdxyz"],
    ],
    [
      "takes the next texts of the same node",
      (doc) => {
        const pair = doc.createNode(Pair);
        doc.root.append(pair);
        pair.state.a.insert(0, "hello");
        pair.state.b.insert(0, "world");
        paragraph(doc, "xyz");
      },
      (doc) => pairAt(doc, 0).a.moveTo(3, 2, pairAt(doc, 0).b, 0),
      (doc) => pairAt(doc, 0).a.moveTo(2, 2, bodyAt(doc, 1), 0),
      ["he", "oworld", "llxyz"],
    ],
    [
      "is dropped if its last letter is now in a text before",
      (doc) => {
        const pair = doc.createNode(Pair);
        doc.root.append(pair);
        pair.state.b.insert(0, "hello");
        paragraph(doc, "xyz");
      },
      (doc) => pairAt(doc, 0).b.moveTo(3, 2, pairAt(doc, 0).a, 0),
      (doc) => pairAt(doc, 0).b.moveTo(2, 2, bodyAt(doc, 1), 0),
      ["lo", "hel", "xyz"],
    ],
    [
      "is dropped if its last letter is now in a sibling before",
      (doc) => {
        paragraph(doc);
        paragraph(doc, "abc");
        paragraph(doc, "xyz");
      },
      (doc) => bodyAt(doc, 1).moveTo(1, 2, bodyAt(doc, 0), 0),
      (doc) => bodyAt(doc, 1).moveTo(0, 2, bodyAt(doc, 2), 0),
      ["bc", "a", "xyz"],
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

  test("goes to the end of the text that has its first letter now", () => {
    const setup = (doc: Doc) => {
      paragraph(doc, "abc");
      paragraph(doc, "PX");
      paragraph(doc, "Y");
    };
    const a = (doc: Doc) => bodyAt(doc, 0).moveTo(1, 2, bodyAt(doc, 1), 1);
    const b = (doc: Doc) => bodyAt(doc, 0).moveTo(1, 2, bodyAt(doc, 2), 1);
    expectRace("", setup, a, b, ["a", "P", "YbcX"]);
    expectRace("", setup, b, a, ["a", "PbcX", "Y"]);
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

  test("of the last letters takes the pieces that another replica split off after them", () => {
    expectRace("", setup, format, leave(1), ["a", "", "", "xybcdef"]);
  });

  test("of a whole text also takes the ones before it", () => {
    expectRace("", setup, format, leave(0), ["", "", "", "xyabcdef"]);
    expectRace("", setup, formatStart, leave(0), ["", "", "xyabcdef"]);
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
