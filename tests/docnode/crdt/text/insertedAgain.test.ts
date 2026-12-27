import type { DocNode } from "@docukit/docnode";
import { describe, expect, test } from "vitest";
import { nodeAt } from "./utils.js";
import {
  exchangeRounds,
  first,
  oneEdits,
  Pair,
  paragraph,
  paragraphs,
} from "../../text/utils.js";

describe("crdt(), a deleted node appended again", () => {
  test("comes back with its letters where they were", () => {
    const texts = oneEdits(
      (doc) => paragraph(doc, "bcdef"),
      (doc) => {
        const node = first(doc);
        // "z" and "f" hang from "e": "z" goes first.
        node.state.body.insert(4, "z");
        doc.forceCommit();
        node.delete();
        doc.root.append(node);
      },
      true,
    );
    expect(texts).toStrictEqual([["bcdezf"], ["bcdezf"]]);
  });

  test("comes back as it was with very many runs", () => {
    const many = "xzy".repeat(70);
    const texts = oneEdits(
      (doc) => paragraph(doc),
      (doc) => {
        const node = first(doc);
        // Each "z" goes between letters typed together: "y" hangs from "x".
        for (let i = 0; i < 70; i++) {
          node.state.body.insert(3 * i, "xy");
          node.state.body.insert(3 * i + 1, "z");
        }
        doc.forceCommit();
        node.delete();
        doc.root.append(node);
      },
      true,
    );
    expect(texts).toStrictEqual([[many], [many]]);
  });

  test("comes back with what the app wrote in it while it was out", () => {
    const texts = oneEdits(
      (doc) => paragraph(doc, "ab"),
      (doc) => {
        const node = first(doc);
        node.delete();
        node.state.body.insert(0, "w");
        doc.root.append(node);
      },
      true,
    );
    expect(texts).toStrictEqual([["wab"], ["wab"]]);
  });

  test("puts letters that an undo put back where others do", () => {
    const texts = oneEdits(
      (doc) => {
        paragraph(doc, "bcdef");
        paragraph(doc, "xy");
      },
      (doc) => {
        const [node, other] = paragraphs(doc);
        node!.state.body.delete(1, 1);
        doc.forceCommit();
        doc.undoManager.undo();
        node!.delete();
        doc.root.append(node!);
        doc.forceCommit();
        node!.state.body.moveTo(0, 5, other!.state.body, 1);
      },
      true,
    );
    expect(texts).toStrictEqual([
      ["xbcdefy", ""],
      ["xbcdefy", ""],
    ]);
  });

  // A appends the node it deleted with the letters it had. "a" stays where B
  // took it: no letter is twice.
  test("has its letters again, but the ones that others took", () => {
    let deleted: DocNode | undefined;
    const texts = exchangeRounds(
      (doc) => {
        paragraph(doc, "abc");
        paragraph(doc);
      },
      [
        (a) => {
          deleted = first(a);
          deleted.delete();
        },
        // B takes "a" to its paragraph, which it deletes and appends again.
        (b) => {
          const [from, to] = paragraphs(b);
          from!.state.body.moveTo(0, 1, to!.state.body, 0);
          to!.delete();
          b.root.append(to!);
        },
      ],
      [(a) => a.root.append(deleted!), () => undefined],
    );
    expect(texts).toStrictEqual(["a", "bc"]);
  });
});

describe("crdt(), a move into a node deleted at the same time", () => {
  test("takes the letters with it, also after something typed between their parts", () => {
    const texts = exchangeRounds(
      (doc) => {
        paragraph(doc, "abcdefg");
        paragraph(doc, "abcdefg");
        const pair = doc.createNode(Pair);
        pair.state.a.insert(0, "ef");
        doc.root.append(pair);
      },
      [
        (a) => nodeAt(a, 2, Pair).delete(),
        (b) => {
          const [from, other] = paragraphs(b);
          const to = nodeAt(b, 2, Pair).state.a;
          from!.state.body.moveTo(5, 2, to, 2);
          other!.state.body.insert(7, "z");
          // After "g", which is in the deleted node now.
          from!.state.body.moveTo(1, 4, to, 4);
        },
      ],
    );
    expect(texts).toStrictEqual(["a", "abcdefgz"]);
  });
});
