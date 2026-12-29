import { $createHeadingNode } from "@lexical/rich-text";
import {
  $create,
  $createParagraphNode,
  $createTextNode,
  $getRoot,
  $getSlot,
  $getSlotNames,
  $isDecoratorNode,
  $isElementNode,
  $isTextNode,
  $removeSlot,
  $setSlot,
  DecoratorNode,
  ElementNode,
  type LexicalNode,
} from "lexical";
import { describe, expect, test } from "vitest";

import {
  createPeer,
  createPeers,
  nodeOperationsSent,
  serverOrder,
  sync,
  update,
  type Peer,
} from "../utils.js";

/** A quote with its author in a slot, besides its children. */
class QuoteCardNode extends ElementNode {
  override $config() {
    return this.config("quote-card", { extends: ElementNode });
  }
}

/** A card with no children: all that it has is in slots. */
class CardNode extends DecoratorNode<undefined> {
  override $config() {
    return this.config("card", { extends: DecoratorNode });
  }
  override isInline() {
    return false;
  }
}

const NODES = [QuoteCardNode, CardNode];

const $line = (text: string) =>
  $createParagraphNode().append($createTextNode(text));

/** The host of the document, its first node. */
function $host() {
  const host = $getRoot().getFirstChild();
  if (!$isElementNode(host) && !$isDecoratorNode(host))
    throw new Error("No host");
  return host;
}

function $inSlot(name: string) {
  const node = $getSlot($host(), name);
  if (!$isElementNode(node)) throw new Error(`Nothing in ${name}`);
  return node;
}

/**
 * What the editor shows, as `card[title: paragraph(a)]`: one that loads the
 * document must show the same.
 */
function shownIn(peer: Peer) {
  const shown = (node: LexicalNode): string => {
    if ($isTextNode(node)) return node.getTextContent();
    const slots =
      $isElementNode(node) || $isDecoratorNode(node)
        ? $getSlotNames(node).map(
            (name) => `${name}: ${shown($getSlot(node, name)!)}`,
          )
        : [];
    const children = $isElementNode(node)
      ? `(${node.getChildren().map(shown).join(" ")})`
      : "";
    return `${node.getType()}${slots.length > 0 ? `[${slots.join(", ")}]` : ""}${children}`;
  };
  const read = ({ editor }: Peer) =>
    editor
      .getEditorState()
      .read(() => $getRoot().getChildren().map(shown).join(" "));
  expect(read(createPeer(peer.doc.toJSON(), NODES))).toBe(read(peer));
  return read(peer);
}

const $card = () => {
  const card = $create(CardNode);
  $getRoot().append(card);
  $setSlot(card, "title", $line("Trip"));
};

const type = (name: string, at: number, text: string) => (peer: Peer) =>
  update(peer, () => {
    const node = $inSlot(name).getFirstChild();
    if (!$isTextNode(node)) throw new Error("No text");
    node.spliceText(at, 0, text);
  });

const fill = (name: string, text: string) => (peer: Peer) =>
  update(peer, () => void $setSlot($host(), name, $line(text)));

/** Both peers show the same after `edits`, one at a time. */
function after($build: () => void, ...edits: ((peer: Peer) => void)[]) {
  const [a, b] = createPeers($build, 2, NODES);
  for (const edit of edits) {
    edit(a!);
    sync([a!, b!]);
    expect(shownIn(b!)).toBe(shownIn(a!));
  }
  return shownIn(b!);
}

describe("named slots", () => {
  test("are in the document, with children or without", () => {
    expect(after($card)).toBe("card[title: paragraph(Trip)]");
    expect(
      after(() => {
        const quote = $create(QuoteCardNode).append($line("To be"));
        $getRoot().append(quote);
        $setSlot(quote, "author", $line("Will"));
      }),
    ).toBe("quote-card[author: paragraph(Will)](paragraph(To be))");
  });

  test("sync what is typed in them, filled, replaced and removed", () => {
    expect(after($card, type("title", 4, "s"))).toBe(
      "card[title: paragraph(Trips)]",
    );
    expect(after($card, fill("body", "Pack"), fill("title", "Walk"))).toBe(
      "card[body: paragraph(Pack), title: paragraph(Walk)]",
    );
    const remove = (peer: Peer) =>
      update(peer, () => void $removeSlot($host(), "title"));
    expect(after($card, remove)).toBe("card");
  });

  test("keep their node when it goes to another slot, or out of it", () => {
    const [a, b] = createPeers($card, 2, NODES);
    update(a!, () => void $setSlot($host(), "body", $inSlot("title")));
    sync([a!, b!]);
    expect(shownIn(b!)).toBe("card[body: paragraph(Trip)]");
    update(a!, () => {
      const line = $inSlot("body");
      $removeSlot($host(), "body");
      $getRoot().append(line);
    });
    expect(nodeOperationsSent(a!)).toStrictEqual(["move"]);
    sync([a!, b!]);
    expect(shownIn(b!)).toBe("card paragraph(Trip)");
    update(a!, () => {
      const line = $getRoot().getLastChild();
      if ($isElementNode(line)) $setSlot($host(), "title", line);
    });
    sync([a!, b!]);
    expect(shownIn(b!)).toBe("card[title: paragraph(Trip)]");
  });

  test("a node in one can change its type", () => {
    const [a, b] = createPeers($card, 2, NODES);
    update(a!, () => {
      const line = $inSlot("title");
      const heading = $createHeadingNode("h1").append(...line.getChildren());
      $setSlot($host(), "title", heading);
    });
    type("title", 4, "s")(b!);
    sync([a!, b!]);
    expect(shownIn(a!)).toBe("card[title: heading(Trips)]");
    expect(shownIn(b!)).toBe("card[title: heading(Trips)]");
  });
});

describe("two people at once", () => {
  /** What all see in the end, for each order of the server. */
  const together = (a: (peer: Peer) => void, b: (peer: Peer) => void) =>
    [false, true].map((isReversed) => {
      const [peerA, peerB] = createPeers($card, 2, NODES);
      a(peerA!);
      b(peerB!);
      const [first, second] = isReversed ? [peerB!, peerA!] : [peerA!, peerB!];
      const rebased = serverOrder(first, second);
      expect(shownIn(first)).toBe(shownIn(rebased));
      return shownIn(rebased);
    });

  test("type in the same slot: both texts stay", () => {
    const shown = "card[title: paragraph(A Trips)]";
    expect(
      together(type("title", 0, "A "), type("title", 4, "s")),
    ).toStrictEqual([shown, shown]);
  });

  test("fill the same slot: one of the two is shown", () => {
    for (const shown of together(fill("body", "one"), fill("body", "two")))
      expect(shown).toMatch(
        /^card\[body: paragraph\((one|two)\), title: paragraph\(Trip\)\]$/,
      );
  });

  test("fill the same slot, and the one that is shown is undone", () => {
    const [a, b] = createPeers($card, 2, NODES, { undo: true });
    fill("body", "one")(a!);
    fill("body", "two")(b!);
    sync([a!, b!]);
    const shown = shownIn(a!);
    const [undone, left] = shown.includes("one") ? [a!, "two"] : [b!, "one"];
    undone.doc.undoManager.undo();
    undone.doc.forceCommit();
    sync([a!, b!]);
    for (const peer of [a!, b!])
      expect(shownIn(peer)).toBe(
        `card[body: paragraph(${left}), title: paragraph(Trip)]`,
      );
  });
});
