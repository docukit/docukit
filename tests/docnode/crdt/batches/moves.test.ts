import { type Doc, type DocNode } from "@docukit/docnode";
import { describe, expect, test } from "vitest";
import {
  batchesOf,
  byText,
  exchange,
  normalizing,
  orderedServer,
  paragraph,
  Paragraph,
  paragraphs,
  texts,
} from "../../text/utils.js";
import { reloaded } from "../../utils.js";

describe("a crdt() move", () => {
  type Nodes = DocNode<typeof Paragraph>[];
  const setup = (doc: Doc) => {
    for (const text of ["ab", "cd", "ef"]) paragraph(doc, text);
  };

  const withX = ({ doc }: DocNode) => {
    const node = doc.createNode(Paragraph);
    node.state.body.insert(0, "x");
    return node;
  };

  // Each paragraph goes after the one before, and each letter too. The setup
  // made "s.-" (the first paragraph), "s.0" ("a"), "s.1" ("b"), "s.2" (the
  // second paragraph), and so on up to "s.7" ("f"). An undo puts it next to the
  // place that it left, and a redo next to the one that the undo made it leave.
  test.each<
    [string, (nodes: Nodes) => void, move: string, undo: string, redo: string]
  >([
    [
      "of a node after the next one, which stays",
      ([a, b]) => a!.move(b!, "after"),
      '-1,"s.-",".5",".2"',
      '-1,"s.-",".2"',
      '9,"s.-",-2',
    ],
    [
      "of a node to the end",
      ([a, , c]) => a!.move(c!, "after"),
      '9,"s.-",".5",".2"',
      '-1,"s.-",".2"',
      '9,"s.-",-2',
    ],
    [
      "of a node to the start",
      ([, , c]) => c!.move(c!.doc.root, "prepend"),
      '-1,"s.5",".-"',
      '9,"s.5",".5"',
      '9,"s.5",-7',
    ],
    [
      "of a node into another one",
      ([, b, c]) => b!.move(c!, "append"),
      '9,"s.2",[".5"],".5"',
      '-1,"s.2",".5"',
      '9,"s.2",-7',
    ],
    [
      "of a letter to another text",
      ([a, b]) => a!.state.body.moveTo(0, 1, b!.state.body, 1),
      '9,"s.0",".3",".1"',
      '9,"s.0",".0"',
      '9,"s.0",-2',
    ],
    [
      "of a whole text to the end of another one",
      ([a, b]) => b!.state.body.moveTo(0, 2, a!.state.body, 2),
      '-2,["s.3",2],".1"',
      '9,["s.3",2],".4"',
      '9,["s.3",2],-4',
    ],
  ])(
    "%s names what moves, where it goes and what stays",
    (_, move, ...expected) => {
      const { server, replica, edit } = orderedServer(setup, true);
      const doc = replica({
        undoManager: { maxUndoSteps: 1, mergeInterval: 0 },
      });
      const batches = [
        ...edit(doc, (doc) => move(paragraphs(doc))),
        ...edit(doc, (doc) => doc.undoManager.undo()),
        ...edit(doc, (doc) => doc.undoManager.redo()),
      ];
      const session = `"${server.root.first!.id.split(".")[0]}.`;
      const rows = batches.map(([, ...row]) =>
        JSON.stringify(row).slice(1, -1).replaceAll(session, '"s.'),
      );
      expect(rows).toStrictEqual(expected);
      const other = replica();
      exchange([other, batches]);
      expect(other.toJSON()).toStrictEqual(doc.toJSON());
    },
  );

  test("of two nodes in a row says how many", () => {
    const { replica, edit } = orderedServer(() => undefined, true);
    const doc = replica();
    const nodes = [0, 1, 2].map(() => doc.createNode(Paragraph));
    edit(doc, () => doc.root.append(...nodes));
    const batches = edit(doc, () =>
      nodes[1]!.to(nodes[2]!).move(doc.root, "prepend"),
    );
    expect(batches[0]!.slice(1)).toStrictEqual([-1, [-2, 2], -3]);
  });

  test("of a node leaves the one that was put after it", () => {
    const { replica, edit } = orderedServer(setup, true);
    const doc = replica();
    // "older" and "newer" were put after "ab", and "next" after "older".
    const [a] = paragraphs(doc);
    const [older, newer, next] = [withX(a!), withX(a!), withX(a!)];
    const batches = [
      ...edit(doc, () => {
        a!.insertAfter(older);
        a!.insertAfter(newer);
        older.insertAfter(next);
      }),
      ...edit(doc, () => older.move(doc.root, "prepend")),
    ];
    expect(batches.at(-1)!.slice(1)).toStrictEqual([-1, -6, a!.id, -2]);
    expect(texts(doc)).toStrictEqual(["x", "ab", "x", "x", "cd", "ef"]);
    const other = replica();
    exchange([other, batches]);
    expect(other.toJSON()).toStrictEqual(doc.toJSON());
  });

  test("of a node to the end names what stays, also what others made", () => {
    const { replica, edit } = orderedServer((doc) => {
      paragraph(doc, "a");
      paragraph(doc, "c");
    }, true);
    const [doc, other] = [replica(), replica()];
    const [a, c] = paragraphs(doc).map(({ id }) => id);
    exchange([
      doc,
      edit(other, (doc) =>
        byText(doc, "a").insertAfter(withX(byText(doc, "a"))),
      ),
    ]);
    const x = byText(doc, "x").id;
    const batches = edit(doc, (doc) =>
      byText(doc, "a").move(byText(doc, "c"), "after"),
    );
    // "x" and "c" were put after "a", and stay: "a" goes after "c".
    const [session, clock] = c!.split(".");
    expect(a!.split(".")[0]).toBe(session);
    const near = `.${clock}`;
    expect(batches[0]!.slice(1)).toStrictEqual([9, a, near, [near, 0, x, 0]]);
    exchange([other, batches]);
    expect(other.toJSON()).toStrictEqual(doc.toJSON());
    expect(texts(doc)).toStrictEqual(["x", "c", "a"]);
  });

  test("that is undone right after its node was made", () => {
    const { replica, edit } = orderedServer(setup, true);
    const doc = replica({ undoManager: { maxUndoSteps: 1, mergeInterval: 0 } });
    const node = doc.createNode(Paragraph);
    const batches = [
      ...edit(doc, () => doc.root.append(node)),
      ...edit(doc, () => node.move(doc.root, "prepend")),
      ...edit(doc, () => doc.undoManager.undo()),
    ];
    // It goes next to the place that it left.
    expect(batches.at(-1)!.slice(1)).toStrictEqual([9, -2, -2]);
    const other = replica();
    exchange([other, batches]);
    expect(other.toJSON()).toStrictEqual(doc.toJSON());
  });

  test.each<[string, (nodes: Nodes) => void, (nodes: Nodes) => void, string]>([
    [
      "of a node to the end takes nothing put after it",
      ([a, , c]) => a!.move(c!, "after"),
      ([a]) => a!.insertAfter(withX(a!)),
      "cd ef ab x",
    ],
    [
      "of a node to the end leaves what is put before the next one",
      ([a, , c]) => a!.move(c!, "after"),
      ([, b]) => b!.insertBefore(withX(b!)),
      "cd ef ab x",
    ],
    [
      "of a range takes what is put in it",
      ([a, b, c]) => a!.to(b!).move(c!, "after"),
      ([a]) => a!.insertAfter(withX(a!)),
      "ef ab x cd",
    ],
    [
      "of a node to the start takes what is put after it",
      ([a, b]) => b!.move(a!, "before"),
      ([, b]) => b!.insertAfter(withX(b!)),
      "cd x ab ef",
    ],
    [
      "that crosses another one ends in one order",
      ([a, , c]) => a!.move(c!, "after"),
      ([a, , c]) => c!.move(a!, "before"),
      "ef ab cd",
    ],
  ])("%s", (_, move, meanwhile, expected) => {
    const { replica, edit } = orderedServer(setup, true);
    const [a, b] = [replica(), replica()];
    const byA = edit(a, (doc) => move(paragraphs(doc)));
    const byB = edit(b, (doc) => meanwhile(paragraphs(doc)));
    exchange([a, byB], [b, byA]);
    expect(texts(a).join(" ")).toBe(expected);
    expect(b.toJSON()).toStrictEqual(a.toJSON());
  });
});

describe("a crdt() move of what others moved", () => {
  /** Of two bold paragraphs one after the other, only the first one stays so. */
  const noTwoBold = normalizing((doc) => {
    for (const { prev, state } of paragraphs(doc))
      if (prev?.is(Paragraph) && prev.state.bold.get() && state.bold.get())
        state.bold.set(false);
  });
  const shown = (doc: Doc) =>
    paragraphs(doc)
      .map(({ state }) => state.body.get() + (state.bold.get() ? "*" : ""))
      .join(" ");

  /** "a b* c d*", where Ana moved "a" after "c", and Bob has seen it. */
  const setup = () => {
    const { replica, edit } = orderedServer((doc) => {
      for (const text of ["a", "b", "c", "d"]) paragraph(doc, text);
      for (const text of ["b", "d"]) byText(doc, text).state.bold.set(true);
    }, true);
    const open = () =>
      replica({ ...noTwoBold, undoManager: { maxUndoSteps: 5 } });
    const [ana, bob, cleo] = [open(), open(), open()];
    const move =
      (name: string, target: string, place: "before" | "after" = "after") =>
      (doc: Doc) =>
        byText(doc, name).move(byText(doc, target), place);
    const byAna = edit(ana, move("a", "c"));
    exchange([bob, byAna]);
    expect(shown(bob)).toBe("b* c a d*");
    return { ana, bob, cleo, byAna, edit, move };
  };

  test.each([false, true])(
    "waits for that move, so nobody normalizes a tree that nobody had (saved: %s)",
    (isSaved) => {
      const { ana, bob, cleo, byAna, edit, move } = setup();
      // "a", which went after "c", stays.
      const byBob = edit(bob, move("c", "b", "before"));
      expect(batchesOf(cleo, () => exchange([cleo, byBob]))).toStrictEqual([]);
      expect(shown(cleo)).toBe("a b* c d*");
      const last = isSaved ? reloaded(cleo) : cleo;
      exchange([last, byAna], [ana, byBob]);
      for (const doc of [ana, bob, last]) expect(shown(doc)).toBe("c b* a d*");
      expect(last.toJSON()).toStrictEqual(bob.toJSON());
      expect(ana.toJSON()).toStrictEqual(bob.toJSON());
    },
  );

  // Bob's move puts "a" before the place that Ana's gave to "b", so it waits
  // for hers. Cleo's waits for none: where it comes before one of them, "d*" is
  // next to "a*", which no author had, and that takes a mark off.
  test.each<[order: number[], shown: string[]]>([
    [
      [0, 1, 2],
      ["a* c b d*", "c a* b d*", "d* c a* b"],
    ],
    [
      [0, 2, 1],
      ["a* c b d*", "d* a c b", "d* c a b"],
    ],
    [
      [1, 0, 2],
      ["a* b c d*", "c a* b d*", "d* c a* b"],
    ],
    [
      [1, 2, 0],
      ["a* b c d*", "d* a b c", "d* c a b"],
    ],
    [
      [2, 0, 1],
      ["d* a b c", "d* a c b", "d* c a b"],
    ],
    [
      [2, 1, 0],
      ["d* a b c", "d* a b c", "d* c a b"],
    ],
  ])(
    "waits for the one that put them there, in the order %j",
    (order, trees) => {
      const { replica, edit } = orderedServer((doc) => {
        for (const text of ["a", "b", "c", "d"]) paragraph(doc, text);
        for (const text of ["a", "d"]) byText(doc, text).state.bold.set(true);
      }, true);
      const [ana, bob, cleo, last] = [0, 1, 2, 3].map(() => replica(noTwoBold));
      const byAna = edit(ana!, (doc) =>
        byText(doc, "b").move(byText(doc, "c"), "after"),
      );
      exchange([bob!, byAna], [cleo!, byAna]);
      const byBob = edit(bob!, (doc) =>
        byText(doc, "a").move(byText(doc, "b"), "before"),
      );
      exchange([cleo!, byBob]);
      const byCleo = edit(cleo!, (doc) =>
        byText(doc, "d").move(doc.root, "prepend"),
      );
      const batches = [byAna, byBob, byCleo];
      const seen = order.map((at) => {
        exchange([last!, batches[at]!]);
        return shown(last!);
      });
      expect(seen).toStrictEqual(trees);
    },
  );
});

describe("a crdt() move of letters from a replica that no one knows", () => {
  // The ones that are not valid are in `batches/wrongItems.test.ts`.
  test("to the start of a text does it", () => {
    const { replica } = orderedServer((doc) => {
      paragraph(doc, "abc");
      paragraph(doc, "xy");
    }, true);
    const doc = replica();
    const [from, to] = paragraphs(doc);
    const letter = from!.state.body.idAt(0);
    doc.applyOperations(["zz.9,", 9, letter, [to!.id, "body"]]);
    // "b" and "c" go after "a": without saying that they stay, they go too.
    expect(texts(doc)).toStrictEqual(["", "abcxy"]);
  });
});
