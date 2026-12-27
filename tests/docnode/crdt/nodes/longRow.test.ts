import { type Doc } from "@docukit/docnode";
import { describe, expect, test } from "vitest";
import {
  inEveryOrder,
  orderedServer,
  paragraph,
  Paragraph,
  paragraphs,
  texts,
} from "../../text/utils.js";

describe("crdt(), a long row of nodes, each one after the one before", () => {
  const at = (doc: Doc, index: number) => paragraphs(doc)[index]!;
  const last = (doc: Doc) => doc.root.last!;
  type Move = (doc: Doc) => void;
  test.each<[string, string, ...Move[]]>([
    [
      "two people move the same node to its end",
      "0 2-39 1",
      (doc) => at(doc, 1).move(last(doc), "after"),
      (doc) => at(doc, 1).move(last(doc), "after"),
    ],
    [
      "one moves a node away, and another puts one before it",
      "0 x 2-39 1",
      (doc) => at(doc, 1).move(last(doc), "after"),
      (doc) => {
        const node = doc.createNode(Paragraph);
        node.state.body.set("x");
        at(doc, 0).insertAfter(node);
      },
    ],
    [
      "one moves its second half to its start",
      "0 20-39 1-19",
      (doc) => at(doc, 20).to(last(doc)).move(at(doc, 0), "after"),
    ],
    [
      "one moves its first half towards its end",
      "20-25 0-19 26-39",
      (doc) => at(doc, 0).to(at(doc, 19)).move(at(doc, 25), "after"),
    ],
  ])("%s", (_, expected, ...edits) => {
    const { server, replica, edit } = orderedServer((doc) => {
      for (let i = 0; i < 40; i++) paragraph(doc, String(i));
    }, true);
    const batches = edits.flatMap((move) => edit(replica(), move));
    expect(inEveryOrder(server, batches)).toHaveLength(1);
    for (const batch of batches) server.applyOperations(batch);
    // "2-39" is each number from 2 to 39.
    const all = expected.split(" ").flatMap((part) => {
      const [from, to] = part.split("-").map(Number);
      return to === undefined
        ? [part]
        : Array.from({ length: to - from! + 1 }, (_, i) => String(from! + i));
    });
    expect(texts(server)).toStrictEqual(all);
  });

  test("put before another node, goes after it", () => {
    const row = Array.from({ length: 20 }, (_, i) => String(i));
    const { server, replica, edit } = orderedServer((doc) => {
      const end = paragraph(doc, "end");
      for (const value of row) paragraph(doc, value).move(end, "before");
    }, true);
    const batches = edit(replica(), (doc) =>
      at(doc, 0).to(at(doc, 19)).move(last(doc), "after"),
    );
    for (const batch of batches) server.applyOperations(batch);
    expect(texts(server)).toStrictEqual(["end", ...row]);
  });
});
