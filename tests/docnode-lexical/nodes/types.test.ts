import { $createHeadingNode, $createQuoteNode } from "@lexical/rich-text";
import {
  $create,
  $getRoot,
  $isElementNode,
  type LexicalNode,
  TextNode,
} from "lexical";
import { describe, expect, test } from "vitest";

import {
  $paragraphAt,
  $textAt,
  createParagraphPeers,
  createPeer,
  createTextPeers,
  nodeOperationsSent,
  serverOrder,
  sync,
  update,
  type Peer,
} from "../utils.js";

/** A text of another type, as a hashtag. */
class TagNode extends TextNode {
  override $config() {
    return this.config("tag", { extends: TextNode });
  }
}

/** What the editor shows, as `h1(a tag:b)`, and a new one that loads it. */
function shownIn(peer: Peer) {
  const shown = (node: LexicalNode): string => {
    if ($isElementNode(node)) {
      const children = node.getChildren().map(shown).join(" ");
      return `${node.getType()}(${children})${node.getFormatType()}`;
    }
    const text = node.getTextContent();
    return node.getType() === "text" ? text : `${node.getType()}:${text}`;
  };
  const read = ({ editor }: Peer) =>
    editor
      .getEditorState()
      .read(() => $getRoot().getChildren().map(shown).join(" "));
  expect(read(createPeer(peer.doc.toJSON(), [TagNode]))).toBe(read(peer));
  return read(peer);
}

const heading = (peer: Peer) =>
  update(peer, () => {
    $paragraphAt(0).replace($createHeadingNode("h1"), true);
  });

/** `a` and `b` edit the same line at once: what all see, in each order. */
function together(
  text: string,
  a: (peer: Peer) => void,
  b: (peer: Peer) => void,
) {
  const shown = [false, true].map((isReversed) => {
    const [peerA, peerB] = createParagraphPeers([text, "end"]);
    a(peerA!);
    b(peerB!);
    const [first, second] = isReversed ? [peerB!, peerA!] : [peerA!, peerB!];
    const rebased = serverOrder(first, second);
    expect(shownIn(first)).toBe(shownIn(rebased));
    return shownIn(rebased);
  });
  expect(shown[1]).toBe(shown[0]);
  return shown[0];
}

describe("a block that changes its type is the same block", () => {
  test("it sends its type, and the undo gives it back", () => {
    const [a, b] = createParagraphPeers(["title"], 2, { undo: true });
    heading(a!);
    expect(nodeOperationsSent(a!)).toStrictEqual([]);
    sync([a!, b!]);
    expect(shownIn(b!)).toBe("heading(title)");
    a!.doc.undoManager.undo();
    a!.doc.forceCommit();
    sync([a!, b!]);
    expect(shownIn(a!)).toBe("paragraph(title)");
    expect(shownIn(b!)).toBe("paragraph(title)");
  });

  test("two people who make it a heading get one heading", () => {
    expect(together("title", heading, heading)).toBe(
      "heading(title) paragraph(end)",
    );
  });

  test("an empty one gets what another person types in it", () => {
    const type = (peer: Peer) =>
      update(peer, () => {
        $paragraphAt(0).select().insertText("title");
      });
    expect(together("", heading, type)).toBe("heading(title) paragraph(end)");
  });

  test("it keeps the alignment that another person gives it", () => {
    const center = (peer: Peer) =>
      update(peer, () => void $paragraphAt(0).setFormat("center"));
    expect(together("title", heading, center)).toBe(
      "heading(title)center paragraph(end)",
    );
  });

  test("the first and the last one of several change too", () => {
    const [a, b] = createParagraphPeers(["", "", ""]);
    update(a!, () => {
      for (const block of $getRoot().getChildren())
        block.replace($createQuoteNode());
    });
    expect(nodeOperationsSent(a!)).toStrictEqual([]);
    sync([a!, b!]);
    expect(shownIn(b!)).toBe("quote() quote() quote()");
  });
});

test("a text that changes its type changes it in the other editor", () => {
  const [a, b] = createTextPeers("x#tag", 2, [TagNode]);
  update(a!, () => {
    $textAt(0).replace($create(TagNode).setTextContent("#tag"));
  });
  sync([a!, b!]);
  expect(shownIn(b!)).toBe("paragraph(tag:#tag)");
  update(b!, () => {
    $textAt(0).insertAfter($create(TextNode).setTextContent("!"));
  });
  sync([a!, b!]);
  expect(shownIn(a!)).toBe("paragraph(tag:#tag !)");
});
