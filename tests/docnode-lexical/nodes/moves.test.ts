import { $wrapSelectionInMarkNode } from "@lexical/mark";
import {
  $create,
  $createParagraphNode,
  $createTextNode,
  $getRoot,
  booleanValue,
  nodeSchema,
  ParagraphNode,
} from "lexical";
import { describe, expect, test } from "vitest";

import {
  $paragraphAt,
  $textAt,
  createParagraphPeers,
  createPeers,
  createTextPeers,
  editorJsonOf,
  letterOperationsSent,
  nodeOperationsSent,
  paragraphsOf,
  replicasInServerOrders,
  sync,
  syncAsOne,
  update,
  type Peer,
} from "../utils.js";

/** A paragraph with a bold "one" and a plain "two". */
const $oneTwo = () => {
  $getRoot().append(
    $createParagraphNode().append(
      $createTextNode("one").toggleFormat("bold"),
      $createTextNode("two"),
    ),
  );
};

/** A paragraph with a bold "one", and a paragraph with a plain "two". */
const $oneAndTwo = () => {
  $getRoot().append(
    $createParagraphNode().append($createTextNode("one").toggleFormat("bold")),
    $createParagraphNode().append($createTextNode("two")),
  );
};

/**
 * Types `text` after the first letter of a text node, in its format (as the
 * cursor of an editor in the browser does).
 */
const typeIn = (peer: Peer, paragraph: number, child: number, text: string) =>
  update(peer, () => {
    const node = $textAt(paragraph, child);
    const selection = node.select(1, 1);
    selection.format = node.getFormat();
    selection.insertText(text);
  });

describe("a node that moves keeps its DocNode", () => {
  test("moving a paragraph to the end is one move", () => {
    const [a, b] = createParagraphPeers(["1", "2", "3", "4", "5"]);
    update(a!, () => $getRoot().append($paragraphAt(0)));
    expect(nodeOperationsSent(a!)).toStrictEqual(["move"]);
    sync([a!, b!]);
    expect(paragraphsOf(b!)).toStrictEqual(["2", "3", "4", "5", "1"]);
  });

  test("swapping two paragraphs is one move", () => {
    const [a, b] = createParagraphPeers(["1", "2", "3"]);
    update(a!, () => $paragraphAt(0).insertBefore($paragraphAt(1)));
    expect(nodeOperationsSent(a!)).toStrictEqual(["move"]);
    sync([a!, b!]);
    expect(paragraphsOf(b!)).toStrictEqual(["2", "1", "3"]);
  });

  test("a text node moved to another paragraph keeps what another person types in it", () => {
    const [a, b] = createPeers($oneAndTwo);
    update(a!, () => $paragraphAt(1).append($textAt(0)));
    typeIn(b!, 0, 0, "!");
    expect(nodeOperationsSent(a!)).toStrictEqual([]);
    expect(letterOperationsSent(a!)).toStrictEqual(["move"]);
    sync([a!, b!]);
    expect(paragraphsOf(a!)).toStrictEqual(["", "twoo!ne"]);
    expect(paragraphsOf(b!)).toStrictEqual(["", "twoo!ne"]);
  });

  test("Enter that moves a text node to a new paragraph keeps what another person types in it", () => {
    const [a, b] = createPeers($oneTwo);
    update(a!, () => $textAt(0, 0).select(3, 3).insertParagraph());
    typeIn(b!, 0, 1, "!");
    sync([a!, b!]);
    expect(paragraphsOf(a!)).toStrictEqual(["one", "t!wo"]);
    expect(paragraphsOf(b!)).toStrictEqual(["one", "t!wo"]);
  });

  test("Backspace that joins two paragraphs keeps what another person types in the second one", () => {
    const [a, b] = createPeers($oneAndTwo);
    update(a!, () => $textAt(1).select(0, 0).deleteCharacter(true));
    typeIn(b!, 1, 0, "!");
    sync([a!, b!]);
    expect(paragraphsOf(a!)).toStrictEqual(["onet!wo"]);
    expect(paragraphsOf(b!)).toStrictEqual(["onet!wo"]);
  });

  test("Backspace keeps the text nodes another person splits in the second paragraph", () => {
    // "three" is bold: a plain "!" in it splits it in three text nodes.
    const $setup = () => {
      $getRoot().append(
        $createParagraphNode().append($createTextNode("one")),
        $createParagraphNode().append(
          $createTextNode("two"),
          $createTextNode("three").toggleFormat("bold"),
          $createTextNode("four"),
        ),
      );
    };
    const backspace = (peer: Peer) =>
      update(peer, () => $textAt(1).select(0, 0).deleteCharacter(true));
    const typePlain = (peer: Peer) =>
      update(peer, () => $textAt(1, 1).select(1, 1).insertText("!"));
    const replicas = replicasInServerOrders($setup, backspace, typePlain);
    expect(replicas.map(paragraphsOf)).toStrictEqual([
      ["onetwot!hreefour"],
      ["onetwot!hreefour"],
    ]);
  });

  test("Enter keeps the text nodes another person splits after the cursor", () => {
    const $setup = () => {
      $getRoot().append(
        $createParagraphNode().append(
          $createTextNode("one"),
          $createTextNode("two").toggleFormat("bold"),
          $createTextNode("three"),
        ),
      );
    };
    const enter = (peer: Peer) =>
      update(peer, () => $textAt(0).select(1, 1).insertParagraph());
    const typePlain = (peer: Peer) =>
      update(peer, () => $textAt(0, 1).select(1, 1).insertText("!"));
    const replicas = replicasInServerOrders($setup, enter, typePlain);
    expect(replicas.map(paragraphsOf)).toStrictEqual([
      ["o", "net!wothree"],
      ["o", "net!wothree"],
    ]);
  });

  test("nodes inserted before a node arrive in their order", () => {
    // A comment on the start of a text node: a mark and the rest of the text
    // are inserted before it, and the text node moves into the mark.
    const [a, b] = createTextPeers("The Peritext editor");
    update(a!, () =>
      $wrapSelectionInMarkNode($textAt(0).select(0, 12), false, "c"),
    );
    sync([a!, b!]);
    expect(paragraphsOf(b!)).toStrictEqual(["The Peritext editor"]);
  });
});

/** A paragraph that goes to the start of the document when it is pinned. */
class PinnedNode extends ParagraphNode {
  __pinned = false;

  override $config() {
    return this.config("pinned", {
      extends: ParagraphNode,
      json: nodeSchema<PinnedNode>()({ pinned: booleanValue() }),
    });
  }

  override afterCloneFrom(node: this) {
    super.afterCloneFrom(node);
    this.__pinned = node.__pinned;
  }

  getPinned() {
    return this.getLatest().__pinned;
  }

  setPinned(pinned: boolean) {
    const self = this.getWritable();
    self.__pinned = pinned;
    const first = self.getParent()?.getFirstChild();
    if (pinned && first && !first.is(self)) first.insertBefore(self);
    return self;
  }
}

test("a node that moves itself is where the document has it", () => {
  const [a, b] = createPeers(
    () => {
      for (const text of ["one", "two"])
        $getRoot().append($create(PinnedNode).append($createTextNode(text)));
    },
    2,
    [PinnedNode],
  );
  update(a!, () => {
    const two = $getRoot().getLastChild();
    if (two instanceof PinnedNode) two.setPinned(true);
  });
  update(a!, () => {
    const title = $createParagraphNode().append($createTextNode("title"));
    $getRoot().getFirstChild()?.insertBefore(title);
  });
  syncAsOne(a!, b!);
  expect(editorJsonOf(b!, [PinnedNode])).toStrictEqual(
    editorJsonOf(a!, [PinnedNode]),
  );
});
