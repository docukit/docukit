import { describe, expect, test } from "vitest";
import { batch } from "../utils.js";
import {
  orderedServer,
  paragraph,
  paragraphs,
  texts,
} from "../../text/utils.js";

describe("a crdt() delete", () => {
  /** The texts after a delete that `row` says, of ids the replica saw. */
  const textsAfter = (row: (letter: string, node: string) => unknown[]) => {
    const { replica } = orderedServer((doc) => paragraph(doc, "abc"), true);
    const doc = replica();
    const letter = paragraphs(doc)[0]!.state.body.idAt(0);
    // A node of the replica's own session.
    const node = paragraph(doc).id;
    doc.forceCommit();
    doc.applyOperations(batch("zz.9", [8, ...row(letter, node)]));
    doc.forceCommit();
    return paragraphs(doc).map((node) => node.state.body.get());
  };

  test("of the id of a node deletes the node", () => {
    expect(textsAfter((_, node) => [node, 0, 0])).toStrictEqual(["abc"]);
  });

  test("to the id of an edit after the last letter deletes the ones there are", () => {
    const { replica } = orderedServer((doc) => paragraph(doc), true);
    const doc = replica();
    const node = doc.root.first!.id;
    doc.applyOperations(batch("q.1,", `@${node},body|xy`));
    doc.applyOperations(batch("q.3", [3, node, "title", "t"]));
    expect(texts(doc)).toStrictEqual(["xy"]);
    doc.applyOperations(batch("q.4", 8, "q.1", "q.3"));
    expect(texts(doc)).toStrictEqual([""]);
  });

  test("to a letter of another session does nothing", () => {
    expect(textsAfter((letter, node) => [letter, node, 0])).toStrictEqual([
      "abc",
      "",
    ]);
  });
});
