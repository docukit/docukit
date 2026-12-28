import { type Doc } from "@docukit/docnode";
import { describe, expect, test } from "vitest";
import { bodiesOf, paragraphsOf } from "../utils.js";
import {
  exchange,
  exchangeRounds,
  first,
  orderedServer,
  paragraph,
  texts,
} from "../../text/utils.js";

// Each letter goes where the newest move of it put it, and the ones that
// another move put after it stay there.
describe("crdt(), letters that a move names after the first one", () => {
  test("stay where the move lost on the ones before them", () => {
    const texts = exchangeRounds(
      paragraphsOf("bcdefg", "g", "fg", ""),
      [
        (a) => {
          const [from, , , to] = bodiesOf(a);
          from!.delete(4, 1);
          from!.moveTo(1, 4, to!, 0);
        },
        (b) => {
          const [from, , to] = bodiesOf(b);
          from!.insert(5, "xyz");
          from!.moveTo(3, 5, to!, 2);
        },
      ],
      // The undo puts back "cde" after "b", and at the same time B moves what
      // it has of them.
      [
        (a) => a.undoManager.undo(),
        (b) => {
          const [, to, , from] = bodiesOf(b);
          // So that its move is the newest one.
          for (const title of "12345678") {
            first(b).state.title.set(title);
            b.forceCommit();
          }
          from!.moveTo(0, from!.length, to!, 1);
        },
      ],
    );
    expect(texts).toStrictEqual(["befxyz", "gcdg", "fg", ""]);
  });

  test("are not where a circle is cut, but the first one", () => {
    const setup = (doc: Doc) => {
      paragraph(doc, "efg");
      const body = paragraph(doc, "g").state.body;
      paragraph(doc);
      doc.forceCommit();
      // "y" hangs before "g".
      body.insert(0, "yz");
    };
    // "ef" after "y", and "yzg" after "f": a circle.
    const texts = exchangeRounds(setup, [
      (a) => {
        const [from, to, end] = bodiesOf(a);
        from!.moveTo(2, 1, end!, 0);
        a.forceCommit();
        from!.moveTo(0, 2, to!, 1);
      },
      (b) => {
        const [to, from] = bodiesOf(b);
        to!.moveTo(0, 1, to!, 1);
        from!.moveTo(0, 3, to!, 1);
      },
    ]);
    expect(texts).toStrictEqual(["", "efyzg", "g"]);
  });

  test("keep the last move that named them when another takes the ones before them", () => {
    const texts = exchangeRounds(paragraphsOf("fg", "fg", "defg"), [
      (a) => {
        const [, to, from] = bodiesOf(a);
        from!.moveTo(2, 1, to!, 2);
      },
      // "fg" of "defg" moves, and then "g" before it: "f" stays where it
      // went, and "g" of "defg" with it, by the first move.
      (b) => {
        const [to, , from] = bodiesOf(b);
        from!.moveTo(2, 2, to!, 2);
        to!.moveTo(1, 1, from!, 1);
      },
    ]);
    expect(texts).toStrictEqual(["ffg", "fg", "dge"]);
  });

  test("stay when another move takes the ones before them", () => {
    // "a" goes where B wants, and "bc" where A does.
    const texts = exchangeRounds(paragraphsOf("abc", "de"), [
      (a) => {
        const [from, to] = bodiesOf(a);
        from!.moveTo(0, 3, to!, 2);
      },
      (b) => {
        const [from, to] = bodiesOf(b);
        from!.moveTo(0, 1, to!, 0);
      },
    ]);
    expect(texts).toStrictEqual(["", "adebc"]);
  });

  test("stay when another move takes the one right before them", () => {
    const texts = exchangeRounds(paragraphsOf("defg", "defg", ""), [
      (a) => {
        const [to, from] = bodiesOf(a);
        from!.moveTo(1, 3, to!, 4);
      },
      (b) => {
        const [, from, to] = bodiesOf(b);
        from!.moveTo(0, 2, to!, 0);
      },
    ]);
    expect(texts).toStrictEqual(["defgfg", "", "de"]);
  });

  test("of two ranges that overlap are all where a move put them", () => {
    const setup = paragraphsOf("abcdefgh", "", "");
    const toFirst = (doc: Doc) => {
      const [from, to] = bodiesOf(doc);
      from!.moveTo(0, 5, to!, 0);
    };
    const toSecond = (doc: Doc) => {
      const [from, , to] = bodiesOf(doc);
      from!.moveTo(3, 5, to!, 0);
    };
    // Whoever wins "de", "fgh" goes where B put it, and "abc" where A did.
    expect(["abc,defgh", "abcde,fgh"]).toContain(
      exchangeRounds(setup, [toFirst, toSecond]).slice(1).join(),
    );
  });

  test("go back in an undo with what another typed between them", () => {
    const { replica, edit } = orderedServer(paragraphsOf("ab", ""), true);
    const undoManager = { maxUndoSteps: 20, mergeInterval: 0 };
    const [a, b] = [replica({ undoManager }), replica()];
    const byA = edit(a, (a) => {
      const [from, to] = bodiesOf(a);
      from!.moveTo(0, 2, to!, 0);
    });
    exchange([b, byA]);
    exchange([a, edit(b, (b) => bodiesOf(b)[1]!.insert(1, "xyz"))]);
    a.undoManager.undo();
    expect(texts(a)).toStrictEqual(["axyzb", ""]);
  });
});
