import { type Doc, type Operations } from "@docukit/docnode";
import { describe, expect, test } from "vitest";
import {
  Box,
  first,
  orderedServer,
  Pair,
  paragraph,
  Paragraph,
  paragraphs,
  texts,
} from "../../text/utils.js";

describe("crdt(), a normalize listener", () => {
  const titled = {
    register: (doc: Doc) =>
      doc.onNormalize(() => {
        for (const node of paragraphs(doc))
          if (node.state.bold.get() && node.state.title.get() === "")
            node.state.title.set("bold");
      }),
  };

  test("can set values when a batch of others comes", () => {
    const { replica, edit } = orderedServer((doc) => paragraph(doc, "a"), true);
    const other = replica();
    const doc = replica({
      extensions: [{ nodes: [Paragraph, Box, Pair] }, titled],
    });
    for (const batch of edit(other, (doc) => first(doc).state.bold.set(true)))
      doc.applyOperations(batch);
    expect(first(doc).state.title.get()).toBe("bold");
    // Also on a node that the batch makes.
    const made = edit(other, (doc) => paragraph(doc, "b").state.bold.set(true));
    for (const batch of made) doc.applyOperations(batch);
    expect(paragraphs(doc).map((node) => node.state.title.get())).toStrictEqual(
      ["bold", "bold"],
    );
  });

  test("sends what it sets in a batch of its own, which others can apply", () => {
    const { replica, edit } = orderedServer((doc) => paragraph(doc, "a"), true);
    const other = replica();
    const doc = replica({
      extensions: [{ nodes: [Paragraph, Box, Pair] }, titled],
    });
    const third = replica();
    const sent: Operations[] = [];
    doc.onChange(({ operations }) => sent.push(operations));
    const byOther = edit(other, (doc) => first(doc).state.bold.set(true));
    for (const batch of byOther) doc.applyOperations(batch);
    doc.forceCommit();
    // It comes before the batch it follows.
    for (const batch of [...sent, ...byOther]) third.applyOperations(batch);
    third.forceCommit();
    expect(third.toJSON()).toStrictEqual(doc.toJSON());
  });

  test("can make nodes when a batch of others comes", () => {
    const { replica, edit } = orderedServer((doc) => paragraph(doc, "a"), true);
    const other = replica();
    const doc = replica({
      extensions: [
        { nodes: [Paragraph, Box, Pair] },
        {
          register: (doc: Doc) =>
            doc.onNormalize(() => {
              const [node, next] = paragraphs(doc);
              if (!node?.state.bold.get() || next) return;
              paragraph(doc, "note").state.title.set("made");
            }),
        },
      ],
    });
    const third = replica();
    const sent: Operations[] = [];
    doc.onChange(({ operations }) => sent.push(operations));
    const byOther = edit(other, (doc) => first(doc).state.bold.set(true));
    for (const batch of byOther) doc.applyOperations(batch);
    doc.forceCommit();
    expect(texts(doc)).toStrictEqual(["a", "note"]);
    for (const batch of [...byOther, ...sent]) third.applyOperations(batch);
    third.forceCommit();
    expect(third.toJSON()).toStrictEqual(doc.toJSON());
  });

  test("does not make a load an edit", () => {
    const { replica } = orderedServer(
      (doc) => paragraph(doc, "a").state.title.set("x"),
      true,
    );
    const plain = replica();
    const listened = replica({
      extensions: [
        { nodes: [Paragraph, Box, Pair] },
        { register: (doc: Doc) => doc.onNormalize(() => undefined) },
      ],
    });
    expect(listened.toJSON()).toStrictEqual(plain.toJSON());
  });
});
