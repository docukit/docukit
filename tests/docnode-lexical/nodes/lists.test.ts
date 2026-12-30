import {
  $createListItemNode,
  $createListNode,
  $isListItemNode,
} from "@lexical/list";
import {
  $createParagraphNode,
  $createTextNode,
  $getRoot,
  $isElementNode,
  type ElementNode,
  type LexicalNode,
} from "lexical";
import { describe, expect, test } from "vitest";

import {
  createPeers,
  editorJsonOf,
  type Peer,
  serverOrder,
  storedAt,
  sync,
  syncAsOne,
  update,
} from "../utils.js";

const $item = (text: string) =>
  $createListItemNode().append($createTextNode(text));

test("two paragraphs pasted in a nested item are there when it is opened again", () => {
  const [a, b] = createPeers(() => {
    const nested = $item("two");
    $getRoot().append($createListNode("bullet").append($item("one"), nested));
    nested.setIndent(1);
  });
  update(a!, () => {
    const [, two] = $getRoot().getAllTextNodes();
    two!
      .select(3, 3)
      .insertNodes(
        [" first", "second"].map((text) =>
          $createParagraphNode().append($createTextNode(text)),
        ),
      );
  });
  sync([a!, b!]);
  // Also checks a new editor that loads the document.
  expect(editorJsonOf(b!)).toStrictEqual(editorJsonOf(a!));
  expect(JSON.stringify(editorJsonOf(b!))).toContain("second");
});

test("a paragraph that is the first one in an item is there for others", () => {
  const [a, b] = createPeers(() => undefined);
  update(a!, () => {
    const item = $createListItemNode();
    $getRoot().append($createListNode("bullet").append(item));
    item.splice(0, 0, [$createParagraphNode().append($createTextNode("one"))]);
  });
  syncAsOne(a!, b!);
  expect(editorJsonOf(b!)).toStrictEqual(editorJsonOf(a!));
});

describe("the level of a list item is where it is in the list", () => {
  const $listOf = (...texts: string[]) => {
    const items = texts.map($item);
    $getRoot().append($createListNode("bullet").append(...items));
    return items;
  };
  const $list = () => void $listOf("one", "two", "three");

  /** Indents the item with `text`, as Tab does. */
  const indent = (peer: Peer, text: string) =>
    update(peer, () => {
      const item = $getRoot()
        .getAllTextNodes()
        .find((node) => node.getTextContent() === text)
        ?.getParent();
      if (!$isListItemNode(item)) throw new Error(`No item ${text}`);
      item.setIndent(item.getIndent() + 1);
    });

  /** The items with text of the list, each one after a `-` for each level. */
  const levelsOf = (peer: Peer) => {
    const levels = (node: LexicalNode): string[] =>
      $isListItemNode(node) && node.getFirstChild()?.getType() === "text"
        ? ["-".repeat(node.getIndent()) + node.getTextContent()]
        : $isElementNode(node)
          ? node.getChildren().flatMap(levels)
          : [];
    return peer.editor.getEditorState().read(() => levels($getRoot()));
  };

  test("two people who indent two items see the same list", () => {
    for (const isReversed of [false, true]) {
      const [a, b] = createPeers($list);
      indent(a!, "two");
      indent(b!, "three");
      const [first, second] = isReversed ? [b!, a!] : [a!, b!];
      const rebased = serverOrder(first, second);
      expect(editorJsonOf(first)).toStrictEqual(editorJsonOf(rebased));
      expect(levelsOf(first)[0]).toBe("one");
      expect(levelsOf(first)[1]).toBe("-two");
    }
  });

  test("two people who indent several items see the list of the document", () => {
    for (const isReversed of [false, true]) {
      const [a, b] = createPeers(() => {
        const [, two] = $listOf("one", "two", "three", "four", "five");
        two!.setIndent(1);
      });
      indent(a!, "five");
      indent(a!, "four");
      indent(b!, "four");
      indent(b!, "three");
      const [first, second] = isReversed ? [b!, a!] : [a!, b!];
      const rebased = serverOrder(first, second);
      // Also checks a new editor that loads the document.
      expect(editorJsonOf(first)).toStrictEqual(editorJsonOf(rebased));
    }
  });

  test("the document does not store it", () => {
    const [a, b] = createPeers($list);
    indent(a!, "two");
    sync([a!, b!]);
    expect(levelsOf(b!)).toStrictEqual(["one", "-two", "three"]);
    // The item that wraps the nested list, and `two`.
    expect(storedAt(a!, 0, 1)).not.toHaveProperty("indent");
    expect(storedAt(a!, 0, 1, 0, 0)).not.toHaveProperty("indent");
  });
});

describe("a list that is written again (a paste over everything, a Markdown import)", () => {
  /** A line, or a list with its items. */
  type Block = string | Block[];

  const $block = (block: Block): ElementNode =>
    typeof block === "string"
      ? $createParagraphNode().append($createTextNode(block))
      : $createListNode("bullet").append(
          ...block.map((item) =>
            typeof item === "string"
              ? $item(item)
              : $createListItemNode().append($block(item)),
          ),
        );
  const $write = (blocks: Block[]) =>
    void $getRoot()
      .clear()
      .append(...blocks.map($block))
      .selectEnd();
  const linesOf = (peer: Peer) =>
    peer.editor.getEditorState().read(() =>
      $getRoot()
        .getAllTextNodes()
        .map((node) => node.getTextContent()),
    );

  const NESTED = [["one", ["two", "three"], "four"]];

  test.each<[name: string, from: Block[], to: Block[]]>([
    ["the same", NESTED, NESTED],
    ["as paragraphs", NESTED, ["one", "two", "three", "four"]],
    ["with text before", NESTED, [["- one", ["- two", "- three"], "- four"]]],
    ["as paragraphs with text", NESTED, ["- one", "- two", "- three"]],
    ["in another order", [["one", "two"]], ["- two", ["- one"]]],
  ])("has all its text: %s", (_, from, to) => {
    const [a, b] = createPeers(() => $write(from));
    update(a!, () => $write(to));
    sync([a!, b!]);
    expect(linesOf(a!)).toStrictEqual(to.flat(2));
    expect(editorJsonOf(b!)).toStrictEqual(editorJsonOf(a!));
  });

  test("keeps what others type in its items at the same time", () => {
    const [a, b] = createPeers(() => $write([["one", "two"]]));
    update(a!, () => $write([["one", "two"]]));
    update(b!, () => $getRoot().getAllTextNodes()[1]!.spliceText(3, 0, " B"));
    const rebased = serverOrder(a!, b!);
    expect(linesOf(a!)).toStrictEqual(["one", "two B"]);
    expect(linesOf(rebased)).toStrictEqual(["one", "two B"]);
  });
});
