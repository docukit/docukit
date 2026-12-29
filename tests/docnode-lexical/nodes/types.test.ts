import { $createHeadingNode, $createQuoteNode } from "@lexical/rich-text";
import {
  $create,
  $createParagraphNode,
  $createTextNode,
  $getEditor,
  $getRoot,
  $isElementNode,
  type LexicalNode,
  ParagraphNode,
  TextNode,
} from "lexical";
import { describe, expect, test } from "vitest";

import {
  $paragraphAt,
  $textAt,
  createParagraphPeers,
  createPeer,
  createPeers,
  createTextPeers,
  editAt,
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

/** A block that asks its props and the editor if it can be empty. */
class IndentedNode extends ParagraphNode {
  override $config() {
    return this.config("indented", { extends: ParagraphNode });
  }
  override canBeEmpty() {
    return $getEditor().isEditable() && this.getIndent() === 0;
  }
}

const NODES = [TagNode, IndentedNode];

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
  expect(read(createPeer(peer.doc.toJSON(), NODES))).toBe(read(peer));
  return read(peer);
}

const heading = (peer: Peer) =>
  update(peer, () => {
    $paragraphAt(0).replace($createHeadingNode("h1"), true);
  });

/** `a` and `b` edit the lines of `text` at once: what all see, in each order. */
function together(
  text: string,
  a: (peer: Peer) => void,
  b: (peer: Peer) => void,
) {
  const shown = [false, true].map((isReversed) => {
    const [peerA, peerB] = createParagraphPeers([...text.split("\n"), "end"]);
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

  test("a block that asks its props and the editor if it can be empty changes too", () => {
    const [a, b] = createPeers(
      () => {
        $getRoot().append(
          $create(IndentedNode).append($createTextNode("title")),
        );
      },
      2,
      [IndentedNode],
    );
    update(a!, () => {
      $paragraphAt(0).replace($createHeadingNode("h1"), true);
    });
    expect(nodeOperationsSent(a!)).toStrictEqual([]);
    sync([a!, b!]);
    expect(shownIn(b!)).toBe("heading(title)");
    update(b!, () => {
      const block = $getRoot().getFirstChildOrThrow();
      block.replace($create(IndentedNode), true);
    });
    expect(nodeOperationsSent(b!)).toStrictEqual([]);
    sync([a!, b!]);
    expect(shownIn(a!)).toBe("indented(title)");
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

  test("empty ones change in any order", () => {
    const change = (peer: Peer) =>
      update(peer, () => {
        const blocks = $getRoot().getChildren();
        for (const i of [2, 3, 1, 4, 0])
          blocks[i]?.replace($createQuoteNode(), true);
      });
    const type = (peer: Peer) =>
      update(peer, () => {
        $paragraphAt(2).select().insertText("middle");
      });
    expect(together("\n\n\n", change, type)).toBe(
      "quote() quote() quote(middle) quote() quote(end)",
    );
  });
});

describe("what is pasted in an empty line is not that line", () => {
  const paste = (peer: Peer) =>
    editAt(peer, "start\n|\nend", (selection) => {
      selection.insertNodes(
        ["one", "two"].map((text) =>
          $createParagraphNode().append($createTextNode(text)),
        ),
      );
    });

  test("it stays when another person deletes the line", () => {
    const remove = (peer: Peer) => update(peer, () => $paragraphAt(1).remove());
    expect(together("start\n", paste, remove)).toBe(
      "paragraph(start) paragraph(one) paragraph(two) paragraph(end)",
    );
  });

  test("two people who paste there do not write in the same line", () => {
    const pasted = "paragraph(one) paragraph(two)";
    expect(together("start\n", paste, paste)).toBe(
      `paragraph(start) ${pasted} ${pasted} paragraph(end)`,
    );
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
