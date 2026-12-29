import { type Doc } from "@docukit/docnode";
import { describe, expect, test } from "vitest";
import {
  concurrent,
  docWithParagraph,
  type first,
  paragraph,
  paragraphs,
  textDoc,
  texts,
} from "../../text/utils.js";

type Body = ReturnType<typeof first>["state"]["body"];

// In `crdt()`, deleted letters keep their places (as marks), and a deleted
// node keeps the letters that others typed in it (hidden).

describe("crdt(), deleted letters", () => {
  /** "ab" and "cd" in two paragraphs. */
  const ab_cd = (doc: Doc) => {
    paragraph(doc, "ab");
    paragraph(doc, "cd");
  };

  test("an insert between letters deleted at once goes where they were", () => {
    expect(
      concurrent(
        (doc) => paragraph(doc, "abc"),
        (body) => body.delete(1, 2),
        (body) => body.insert(2, "X"),
      ),
    ).toStrictEqual([["aX"], ["aX"], ["aX"]]);
    // At the end of the text.
    expect(
      concurrent(
        (doc) => paragraph(doc, "abc"),
        (body) => body.delete(2, 1),
        (body) => body.insert(3, "X"),
      ),
    ).toStrictEqual([["abX"], ["abX"], ["abX"]]);
  });

  test("an insert at the start of a text joined to the one above, whose first letter is deleted, goes where that letter was", () => {
    const joinAndDelete = (_: unknown, doc: Doc) => {
      const [above, below] = paragraphs(doc);
      below!.state.body.moveTo(0, 2, above!.state.body, 2);
      below!.delete();
      paragraphs(doc)[0]!.state.body.delete(2, 1);
    };
    const typeX = (_: unknown, doc: Doc) =>
      paragraphs(doc)[1]!.state.body.insert(0, "X");
    expect(concurrent(ab_cd, joinAndDelete, typeX)).toStrictEqual([
      ["abXd"],
      ["abXd"],
      ["abXd"],
    ]);
  });

  test("an insert at the start of a text goes with its first letters, also after a delete there", () => {
    const setup = (doc: Doc) => {
      const { body } = paragraph(doc, "XHello world").state;
      doc.forceCommit();
      body.delete(0, 1);
    };
    const typeSay = (body: Body) => body.insert(0, "Say ");
    const splitHello = (body: Body, doc: Doc) =>
      body.moveTo(0, 5, paragraph(doc, "").state.body, 0);
    const split = [[" world", "Say Hello"]];
    expect(concurrent(setup, typeSay, splitHello)).toStrictEqual([
      ...split,
      ...split,
      ...split,
    ]);
  });

  // The order of the two sessions does not matter.
  test.each(["first", "second"])(
    "what replaces the first word stays before what others type after it: the %s one replaces it",
    (who) => {
      const replaceHello = (body: Body) => {
        body.delete(0, 5);
        body.insert(0, "goodbye");
      };
      const typeComma = (body: Body) => body.insert(5, ",");
      const edits = [replaceHello, typeComma] as const;
      const [a, b] = who === "first" ? edits : [edits[1], edits[0]];
      const setup = (doc: Doc) => paragraph(doc, "hello world");
      expect(concurrent(setup, a, b)).toStrictEqual([
        ["goodbye, world"],
        ["goodbye, world"],
        ["goodbye, world"],
      ]);
    },
  );

  test("a letter deleted and typed again where it was is no change", () => {
    const doc = textDoc();
    const { body } = paragraph(doc, "abcd").state;
    doc.forceCommit();
    body.delete(1, 1);
    body.insert(1, "b");
    expect(body.changes()).toStrictEqual([]);
  });

  test("a delete over letters deleted before in the transaction is one change", () => {
    const { doc, body } = docWithParagraph(0);
    body.insert(0, "abcd");
    doc.forceCommit();
    body.delete(1, 1);
    body.delete(0, 2);
    expect(body.changes()).toStrictEqual([{ delete: 3 }]);
  });

  test("letters right after a delete that empties leaves move", () => {
    const doc = textDoc();
    const [body, other] = [
      paragraph(doc).state.body,
      paragraph(doc).state.body,
    ];
    // Typed backwards: each letter is a run of its own.
    for (let i = 0; i < 2000; i++) body.insert(0, "abcdefghij".charAt(i % 10));
    const text = body.get();
    doc.forceCommit();
    body.delete(100, 1500);
    body.moveTo(100, 1, other, 0);
    expect(texts(doc)).toStrictEqual([
      text.slice(0, 100) + text.slice(1601),
      text.charAt(1600),
    ]);
  });
});
