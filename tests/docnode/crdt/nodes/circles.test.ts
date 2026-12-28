import {
  operationsSince,
  versionOf,
  type Doc,
  type Operations,
} from "@docukit/docnode";
import { describe, expect, test } from "vitest";
import { boxOf, boxWith, detached, paragraphOf } from "./utils.js";
import { nodesOf } from "../utils.js";
import {
  atOnce,
  Box,
  byText,
  exchange,
  inEveryOrder,
  namesOf,
  orderedServer,
  paragraph,
  Paragraph,
  texts,
  treeOf,
} from "../../text/utils.js";
import { reloaded } from "../../utils.js";

/** Two boxes of one paragraph each, "x" and "y", then a paragraph "z". */
const twoBoxes = (doc: Doc) => {
  boxWith(doc, "x");
  boxWith(doc, "y");
  paragraph(doc, "z");
};

describe("crdt(), two nodes that move after each other at once", () => {
  test("end one after the other, and stay there when the others move", () => {
    const { replica, edit } = orderedServer((doc) => {
      for (const text of ["p", "r", "q", "x", "s", "u", "t"])
        paragraph(doc, text);
    });
    const [a, b] = [replica(), replica()];
    // "p" after "q" and "q" after "p", and so "s" and "t".
    const byA = edit(a, (doc) => {
      byText(doc, "p").move(byText(doc, "q"), "after");
      byText(doc, "s").move(byText(doc, "t"), "after");
    });
    const byB = edit(b, (doc) => {
      byText(doc, "q").move(byText(doc, "p"), "after");
      byText(doc, "t").move(byText(doc, "s"), "after");
    });
    for (const batch of byB) a.applyOperations(batch);
    for (const batch of byA) b.applyOperations(batch);
    // The older move of each two goes with the other one.
    expect(texts(a)).toStrictEqual(["q", "p", "r", "x", "t", "s", "u"]);
    const moves = edit(a, (doc) => {
      byText(doc, "q").move(doc.root, "append");
      byText(doc, "p").move(doc.root, "append");
    });
    for (const batch of moves) b.applyOperations(batch);
    expect(texts(a)).toStrictEqual(["r", "x", "t", "s", "u", "q", "p"]);
    expect(b.toJSON()).toStrictEqual(a.toJSON());
  });
});

describe("crdt(), circles of moves", () => {
  test("two boxes put into each other at once: the newest move does not count", () => {
    const [a, b] = atOnce(
      twoBoxes,
      (doc) => boxOf(doc, "x").move(boxOf(doc, "y"), "append"),
      (doc) => boxOf(doc, "y").move(boxOf(doc, "x"), "append"),
    );
    expect(treeOf(a)).toStrictEqual([["y", ["x"]], "z"]);
    expect(a.toJSON()).toStrictEqual(b.toJSON());
  });

  test("a circle through a new box ends the same, sent as edits or as what is missing", () => {
    const { replica, edit } = orderedServer(twoBoxes);
    const [a, b, asEdits] = [replica(), replica(), replica()];
    const steps: ((doc: Doc) => void)[] = [
      (doc) => boxOf(doc, "x").append(doc.createNode(Box)),
      (doc) => boxOf(doc, "x").last!.append(detached(doc, "new")),
      (doc) => boxOf(doc, "y").move(boxOf(doc, "new"), "append"),
      (doc) => boxOf(doc, "y").insertAfter(detached(doc, "after")),
    ];
    const byA = steps.flatMap((step) => edit(a, step));
    const byB = edit(b, (doc) =>
      boxOf(doc, "x").move(boxOf(doc, "y"), "append"),
    );
    exchange([asEdits, [...byB, ...byA]]);
    exchange([a, [operationsSince(b, versionOf(a))]]);
    // B gets the new box together with what A has of the circle.
    exchange([b, [operationsSince(a, versionOf(b))]]);
    expect(b.toJSON()).toStrictEqual(a.toJSON());
    expect(asEdits.toJSON()).toStrictEqual(a.toJSON());
  });

  test("a circle of three boxes, ended by a move made at the same time", () => {
    const setup = (doc: Doc) => {
      paragraph(doc, "v");
      twoBoxes(doc);
      boxWith(doc, "w");
    };
    const { replica, edit } = orderedServer(setup);
    const [a, b, c] = [replica(), replica(), replica()];
    const byA = edit(a, (doc) => {
      boxOf(doc, "x").move(boxOf(doc, "y"), "append");
      boxOf(doc, "y").move(boxOf(doc, "w"), "append");
    });
    const byB = edit(b, (doc) =>
      boxOf(doc, "w").move(boxOf(doc, "x"), "append"),
    );
    const byC = edit(c, (doc) =>
      boxOf(doc, "y").move(paragraphOf(doc, "v"), "after"),
    );
    exchange([a, byB], [b, byA]);
    // The newest move does not count: "w" stays.
    expect(treeOf(a)).toStrictEqual(["v", "z", ["w", ["y", ["x"]]]]);
    expect(a.toJSON()).toStrictEqual(b.toJSON());
    // C's move ends the circle: the box of "w" goes where B moved it.
    exchange([a, byC], [b, byC], [c, [...byA, ...byB]]);
    expect(treeOf(a)).toStrictEqual(["v", ["y", ["x", ["w"]]], "z"]);
    expect(a.toJSON()).toStrictEqual(b.toJSON());
    expect(a.toJSON()).toStrictEqual(c.toJSON());
  });

  test("a move of a node of a circle of boxes keeps the others where they are", () => {
    const { replica, edit } = orderedServer(twoBoxes);
    const [a, b] = [replica(), replica()];
    const byA = edit(a, (doc) =>
      boxOf(doc, "x").move(boxOf(doc, "y"), "append"),
    );
    const byB = edit(b, (doc) =>
      boxOf(doc, "y").move(boxOf(doc, "x"), "append"),
    );
    exchange([a, byB], [b, byA]);
    // The box of "x" moves in the box of "y", which stayed in the root.
    const later = edit(a, (doc) =>
      boxOf(doc, "x").move(paragraphOf(doc, "y"), "before"),
    );
    expect(treeOf(a)).toStrictEqual([[["x"], "y"], "z"]);
    exchange([b, later]);
    expect(a.toJSON()).toStrictEqual(b.toJSON());
  });

  test("a move of one of two nodes put after each other keeps the other where it is", () => {
    const setup = (doc: Doc) => {
      for (const text of ["p", "q", "r", "s"]) paragraph(doc, text);
    };
    const { replica, edit } = orderedServer(setup);
    const [a, b] = [replica(), replica()];
    // "p" right after "s", and "s" right after "p".
    const byA = edit(a, (doc) =>
      byText(doc, "p").move(byText(doc, "s"), "after"),
    );
    const byB = edit(b, (doc) =>
      byText(doc, "s").move(byText(doc, "p"), "after"),
    );
    exchange([a, byB], [b, byA]);
    expect(texts(a)).toStrictEqual(["s", "p", "q", "r"]);
    const later = edit(a, (doc) =>
      byText(doc, "p").move(byText(doc, "r"), "after"),
    );
    expect(texts(a)).toStrictEqual(["s", "q", "r", "p"]);
    exchange([b, later]);
    expect(a.toJSON()).toStrictEqual(b.toJSON());
  });

  test("a move with a node that goes with one of a circle of boxes keeps them where they are", () => {
    const setup = (doc: Doc) => {
      for (const text of ["p", "q", "r", "s"]) paragraph(doc, text);
    };
    const { server, replica, edit } = orderedServer(setup);
    const doc = replica();
    const [p, q, r] = nodesOf(doc).map((node) => node.id);
    // "r" after "p", "p" in "q" and "q" in "p".
    const moves: Operations[] = [
      ["zz.A,", 9, r!, p!],
      ["zz.B", 9, p!, [q!]],
      ["zz.C", 9, q!, [p!]],
    ];
    exchange([doc, moves]);
    const later = edit(doc, (doc) =>
      byText(doc, "s").move(byText(doc, "p"), "after"),
    );
    expect(inEveryOrder(server, [...moves, ...later])).toStrictEqual([
      doc.toJSON(),
    ]);
  });

  test("what goes before a node of a circle goes with the same one as it, before and after the next move", () => {
    const { server, replica, edit } = orderedServer((doc) => {
      paragraph(doc, "b");
      paragraph(doc, "g");
    });
    const [p, q, r] = [replica(), replica(), replica()];
    const addAfterG = (value: string) => (doc: Doc) => {
      const node = doc.createNode(Paragraph);
      node.state.body.insert(0, value);
      byText(doc, "g").insertAfter(node);
    };
    const move =
      (value: string, target: string, position: "append" | "after") =>
      (doc: Doc) =>
        byText(doc, value).move(byText(doc, target), position);
    const inserts = edit(p, (doc) => {
      addAfterG("c")(doc);
      addAfterG("e")(doc);
    });
    const into = edit(r, move("g", "b", "append"));
    exchange([p, into]);
    const back = edit(p, move("g", "c", "after"));
    const circle = edit(q, move("b", "g", "append"));
    exchange([q, [...into, ...inserts, ...back]]);
    const last = edit(q, move("g", "c", "append"));
    const ends = inEveryOrder(server, [
      ...into,
      ...inserts,
      ...back,
      ...circle,
      ...last,
    ]);
    expect(ends).toStrictEqual([q.toJSON()]);
    expect(reloaded(q).toJSON()).toStrictEqual(q.toJSON());
  });

  test("a move with two circles of boxes keeps the others where they are", () => {
    const setup = (doc: Doc) => {
      for (const text of ["p", "q", "r", "s", "t"]) paragraph(doc, text);
    };
    const { server, replica, edit } = orderedServer(setup);
    const [a, b] = [replica(), replica()];
    const into = (text: string, box: string) => (doc: Doc) =>
      byText(doc, text).move(byText(doc, box), "append");
    const byA = [...edit(a, into("p", "q")), ...edit(a, into("r", "s"))];
    const byB = [...edit(b, into("q", "p")), ...edit(b, into("s", "r"))];
    exchange([a, byB]);
    const before = namesOf(a, server);
    const later = edit(a, into("t", "p"));
    expect([before, namesOf(a, server)]).toStrictEqual([
      "q(p) s(r) t",
      "q(p(t)) s(r)",
    ]);
    const byBoth = [...byA, ...byB, ...later];
    expect(inEveryOrder(server, byBoth)).toStrictEqual([a.toJSON()]);
  });

  test("a node put before two that moved after each other keeps its place when another moves", () => {
    const setup = (doc: Doc) => {
      for (const text of ["p", "q", "r", "s"]) paragraph(doc, text);
    };
    const { replica, edit } = orderedServer(setup);
    const [a, b] = [replica(), replica()];
    const byA = edit(a, (doc) =>
      byText(doc, "p").move(byText(doc, "s"), "after"),
    );
    const byB = edit(b, (doc) =>
      byText(doc, "s").move(byText(doc, "p"), "after"),
    );
    exchange([a, byB], [b, byA]);
    const later = [
      ...edit(a, (doc) => doc.root.prepend(detached(doc, "n"))),
      ...edit(a, (doc) => byText(doc, "q").move(byText(doc, "r"), "after")),
    ];
    expect(texts(a)).toStrictEqual(["n", "s", "p", "r", "q"]);
    exchange([b, later]);
    expect(a.toJSON()).toStrictEqual(b.toJSON());
  });

  test("a node put in one that goes with it keeps its place when letters move", () => {
    const setup = (doc: Doc) => {
      for (const text of ["p", "q", "r"]) paragraph(doc, text);
      byText(doc, "r").append(detached(doc, "xyz"));
    };
    const { replica, edit } = orderedServer(setup);
    const [a, b] = [replica(), replica()];
    // "q" goes in "r", which was put after it.
    const moves: Operations[] = [
      ["zz.A,", 9, byText(a, "q").id, byText(a, "xyz").id],
    ];
    exchange([a, moves], [b, moves]);
    const later = edit(a, (doc) => {
      const { body } = byText(doc, "xyz").state;
      body.moveTo(0, 1, body, 2);
    });
    expect(texts(a)).toStrictEqual(["p", "r", "yzx", "q"]);
    exchange([b, later]);
    expect(texts(b)).toStrictEqual(texts(a));
    expect(texts(reloaded(a))).toStrictEqual(texts(a));
    expect(a.toJSON()).toStrictEqual(b.toJSON());
  });

  test("a box put into a paragraph and deleted, while the paragraph goes into it", () => {
    const [a, b] = atOnce(
      (doc) => {
        boxWith(doc, "x");
        paragraph(doc, "y");
      },
      (doc) => {
        const box = boxOf(doc, "x");
        box.move(byText(doc, "y"), "append");
        box.delete();
      },
      (doc) => byText(doc, "y").move(boxOf(doc, "x"), "append"),
    );
    // The box goes in "y" and "y" in the box: the move of "y" does not count,
    // and it stays in the document. Nothing typed is lost.
    expect(treeOf(a)).toStrictEqual(["y"]);
    expect(a.toJSON()).toStrictEqual(b.toJSON());
  });
});
