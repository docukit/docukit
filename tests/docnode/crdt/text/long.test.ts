import { Doc } from "@docukit/docnode";
import { describe, expect, test } from "vitest";
import {
  batchOf,
  byText,
  exchange,
  first,
  loading,
  orderedServer,
  paragraph,
  textDoc,
  texts,
  undoneAndRedone,
} from "../../text/utils.js";

describe("crdt(), a long text", () => {
  test("whose letters are deleted one by one, then all, comes back", () => {
    const text = "ab".repeat(600);
    const { seen, expected } = undoneAndRedone([
      (doc) => paragraph(doc, text),
      (doc) => {
        const { body } = byText(doc, text).state;
        for (let i = 0; i < 600; i++) body.delete(i, 1);
      },
      (doc) => byText(doc, "b".repeat(600)).state.body.delete(0, 600),
    ]);
    expect(seen).toStrictEqual(expected);
  });

  /** A text of 3000 letters, with a run each, and another text. */
  const longText = () => {
    const doc = textDoc({}, true);
    const [from, to] = [paragraph(doc).state.body, paragraph(doc).state.body];
    // Typed backwards: each letter is a run of its own.
    for (let i = 0; i < 3000; i++) from.insert(0, "abcdefghij".charAt(i % 10));
    doc.forceCommit();
    return { doc, from, to, text: from.get() };
  };

  test("a letter typed at its start, after its first letters moved away", () => {
    const { doc, from, to, text } = longText();
    from.moveTo(0, 1000, to, 0);
    doc.forceCommit();
    from.insert(0, "z");
    expect(texts(doc)).toStrictEqual([
      "z" + text.slice(1000),
      text.slice(0, 1000),
    ]);
  });

  test("a letter typed where letters in its middle moved away", () => {
    const { doc, from, to, text } = longText();
    from.moveTo(1000, 1000, to, 0);
    doc.forceCommit();
    from.insert(1000, "z");
    expect(texts(doc)).toStrictEqual([
      text.slice(0, 1000) + "z" + text.slice(2000),
      text.slice(1000, 2000),
    ]);
  });
});

describe("crdt(), two people who take turns very many times", () => {
  // Quadratic, it would take more than that.
  test(
    "have each edit, and a state of all of them, at once",
    { timeout: 6000 },
    () => {
      const { replica } = orderedServer((doc) => paragraph(doc), true);
      const docs = [replica(), replica()];
      // Each edit takes a clock between two of the other one.
      for (let i = 0; i < 40000; i++) {
        const batch = batchOf(docs[i % 2]!, () =>
          first(docs[i % 2]!).state.bold.set(i % 2 === 0),
        );
        docs[1 - (i % 2)]!.applyOperations(batch);
      }
      const { own, sent, loaded } = loading(docs[0]!);
      const other = new Doc(own);
      exchange([other, sent]);
      expect(JSON.stringify(other.toJSON())).toBe(
        JSON.stringify(loaded.toJSON()),
      );
    },
  );
});
