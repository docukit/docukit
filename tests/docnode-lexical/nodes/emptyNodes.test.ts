import { type Doc, type DocNode } from "@docukit/docnode";
import { LexicalDocNode } from "@docukit/docnode-lexical";
import { $createLinkNode } from "@lexical/link";
import {
  $create,
  $createParagraphNode,
  $createTextNode,
  $getRoot,
  $getSelection,
  $isElementNode,
  $isRangeSelection,
  ElementNode,
  type LexicalNode,
} from "lexical";
import { describe, expect, test } from "vitest";
import {
  $paragraphAt,
  $textAt,
  createPeer,
  createPeers,
  sync,
  update,
  type Peer,
} from "../utils.js";

/** An element as Lexical's table cell. */
class CellNode extends ElementNode {
  override $config() {
    return this.config("cell", { extends: ElementNode });
  }
  override canBeEmpty() {
    return false;
  }
  override isShadowRoot() {
    return true;
  }
}

/** An element in a line, as a mention, that can have nothing in it. */
class ChipNode extends ElementNode {
  override $config() {
    return this.config("chip", { extends: ElementNode });
  }
  override isInline() {
    return true;
  }
}

const load = (doc: Doc) => createPeer(doc.toJSON(), [CellNode]);

/** What the editor shows, as `paragraph(a link(b))`. */
function shownIn({ editor }: Peer) {
  const shown = (node: LexicalNode): string =>
    $isElementNode(node)
      ? `${node.getType()}(${node.getChildren().map(shown).join(" ")})`
      : node.getTextContent();
  return editor
    .getEditorState()
    .read(() => $getRoot().getChildren().map(shown).join(" "));
}

/**
 * What the editor of `peer` shows after `edit` changes its document. One that
 * loads the document must show the same.
 */
function shownAfter(peer: Peer, edit: (doc: Doc) => void) {
  edit(peer.doc);
  peer.doc.forceCommit();
  const shown = shownIn(peer);
  expect(shownIn(load(peer.doc))).toBe(shown);
  return shown;
}

/** The last node inside the last node... of the document, `depth` times. */
function lastOf(doc: Doc, depth: number) {
  let node: DocNode = doc.root;
  for (let i = 0; i < depth; i++) node = node.last!;
  return node;
}

/** The text of a line of the document. */
function textOf(node: DocNode | undefined) {
  if (!node?.is(LexicalDocNode)) throw new Error("Not a line");
  return node.state.t;
}

describe("a node of the document with nothing in it", () => {
  test("a link is not shown if its text is deleted", () => {
    const [peer] = createPeers(() => {
      const link = $createLinkNode("https://docukit.dev");
      $getRoot().append(
        $createParagraphNode().append(
          $createTextNode("c"),
          link.append($createTextNode("b")),
        ),
      );
    });
    const shown = shownAfter(peer!, (doc) =>
      textOf(doc.root.first).delete(1, 1),
    );
    expect(shown).toBe("paragraph(c)");
  });

  test.each<[string, string, (paragraph: DocNode) => void]>([
    ["deleted", "cell()", (paragraph) => paragraph.delete()],
    [
      "moved out of it",
      "cell() paragraph()",
      (paragraph) => paragraph.move(paragraph.doc.root, "append"),
    ],
  ])("a table cell is shown if its paragraph is %s", (_, expected, empty) => {
    const $build = () => {
      $getRoot().append($create(CellNode).append($createParagraphNode()));
    };
    const [peer] = createPeers($build, 1, [CellNode]);
    expect(shownAfter(peer!, (doc) => empty(lastOf(doc, 2)))).toBe(expected);
  });
});

test("a selection that ends in an empty paragraph stays in a text that gets shorter", () => {
  const [peer] = createPeers(() => {
    $getRoot().append(
      $createParagraphNode().append($createTextNode("abcdef")),
      $createParagraphNode(),
    );
  });
  update(peer!, () => {
    const selection = $textAt(0).select(6, 6);
    selection.focus.set($paragraphAt(1).getKey(), 0, "element");
  });
  shownAfter(peer!, (doc) => textOf(doc.root.first).delete(3, 3));
  update(peer!, () => {
    const selection = $getSelection();
    if ($isRangeSelection(selection)) selection.insertText("X");
  });
  expect(shownIn(peer!)).toBe("paragraph(abcX)");
});

test("an element in a line shows what it has for everyone, also once it has nothing", () => {
  const peers = createPeers(
    () =>
      $getRoot().append(
        $createParagraphNode().append(
          $create(ChipNode).append($createTextNode("tent")),
        ),
      ),
    2,
    [ChipNode],
  );
  const shown = [
    () => void $getRoot().getFirstDescendant()?.remove(),
    () => {
      const chip = $getRoot().getFirstDescendant();
      if ($isElementNode(chip)) chip.append($createTextNode("food"));
    },
  ].map((edit) => {
    update(peers[0]!, edit);
    sync(peers);
    return peers.map(shownIn);
  });
  const [empty, food] = ["paragraph(chip())", "paragraph(chip(food))"];
  expect(shown).toStrictEqual([
    [empty, empty],
    [food, food],
  ]);
});
