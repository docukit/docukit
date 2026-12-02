import { $createAutoLinkNode, $createLinkNode } from "@lexical/link";
import { $createListItemNode, $createListNode } from "@lexical/list";
import { $createMarkNode } from "@lexical/mark";
import { $createHeadingNode, $createQuoteNode } from "@lexical/rich-text";
import {
  $createLineBreakNode,
  $createParagraphNode,
  $createTabNode,
  $createTextNode,
  $getRoot,
  ElementNode,
  type LexicalUpdateJSON,
  type NodeKey,
  type SerializedElementNode,
} from "lexical";
import { describe, expect, test } from "vitest";

import type { JsonDoc } from "@docukit/docnode";

import {
  $paragraphAt,
  $textAt,
  createLegacyTextPeers,
  createPeer,
  createPeers,
  editorJsonOf,
  serverOrder,
  stateKeysSent,
  storedAt,
  sync,
  textOf,
  update,
} from "./utils.js";

type SerializedBannerNode = SerializedElementNode & {
  color: string;
  tag: string;
};

/** A custom element with props of its own, one of them named as a prop of core nodes. */
class BannerNode extends ElementNode {
  __color: string;

  static override getType() {
    return "banner";
  }

  static override clone(node: BannerNode) {
    return new BannerNode(node.__color, node.__key);
  }

  constructor(color = "", key?: NodeKey) {
    super(key);
    this.__color = color;
  }

  static override importJSON(json: SerializedBannerNode) {
    return new BannerNode().updateFromJSON(json);
  }

  override updateFromJSON(json: LexicalUpdateJSON<SerializedBannerNode>) {
    return super.updateFromJSON(json).setColor(json.color);
  }

  override exportJSON(): SerializedBannerNode {
    return { ...super.exportJSON(), color: this.getColor(), tag: "aside" };
  }

  getColor() {
    return this.getLatest().__color;
  }

  setColor(color: string) {
    const self = this.getWritable();
    self.__color = color;
    return self;
  }
}

type SerializedCardNode = SerializedElementNode & {
  meta: { title: string; ignored: string | undefined };
};

/** A custom element with an object prop that has an `undefined` prop. */
class CardNode extends ElementNode {
  __title: string;

  static override getType() {
    return "card";
  }

  static override clone(node: CardNode) {
    return new CardNode(node.__title, node.__key);
  }

  constructor(title = "", key?: NodeKey) {
    super(key);
    this.__title = title;
  }

  static override importJSON(json: SerializedCardNode) {
    return new CardNode().updateFromJSON(json);
  }

  override updateFromJSON(json: LexicalUpdateJSON<SerializedCardNode>) {
    const self = super.updateFromJSON(json).getWritable();
    self.__title = json.meta.title;
    return self;
  }

  override exportJSON(): SerializedCardNode {
    const meta = { title: this.getLatest().__title, ignored: undefined };
    return { ...super.exportJSON(), meta };
  }
}

/** Every core node, with props that are not their usual values. */
function $buildCoreNodes() {
  $getRoot().append(
    $createHeadingNode("h2").append($createTextNode("Title")),
    $createQuoteNode().append($createTextNode("Quote")),
    $createParagraphNode()
      .setFormat("center")
      .setIndent(2)
      .setDirection("rtl")
      .append(
        $createTextNode("Bold")
          .toggleFormat("bold")
          .setStyle("color: red")
          .setMode("token")
          .setDetail(2),
        $createLineBreakNode(),
        $createTabNode(),
        $createLinkNode("https://a.com", {
          rel: "noopener",
          target: "_blank",
          title: "A",
        }).append($createTextNode("link")),
        $createLinkNode("https://b.com").append($createTextNode("plain")),
        $createAutoLinkNode("https://c.com", { isUnlinked: true }).append(
          $createTextNode("auto"),
        ),
        $createMarkNode(["c1", "c2"]).append($createTextNode("marked")),
      ),
    $createListNode("number", 3).append(
      $createListItemNode().append($createTextNode("three")),
      $createListItemNode().append($createTextNode("four")),
    ),
    $createListNode("check").append(
      $createListItemNode(true).append($createTextNode("done")),
      $createListItemNode(false).append($createTextNode("todo")),
    ),
    $createParagraphNode().setTextFormat(1).setTextStyle("color: blue"),
    $createHeadingNode("h3").setTextFormat(2),
  );
}

describe("the props of a Lexical node have keys of their own", () => {
  test("each core node is read back as Lexical wrote it", () => {
    const [a, b] = createPeers(() => undefined);
    update(a!, $buildCoreNodes);
    sync([a!, b!]);
    expect(editorJsonOf(b!)).toStrictEqual(editorJsonOf(a!));
    expect(JSON.stringify(editorJsonOf(a!))).toContain('"rel":"noopener"');
  });

  test("only what is not Lexical's usual value is stored", () => {
    const [a] = createPeers($buildCoreNodes, 1);
    expect(storedAt(a!, 0)).toStrictEqual({ y: "heading", tag: "h2" });
    expect(storedAt(a!, 0, 0)).toStrictEqual({ t: "Title" });
    // A paragraph writes the format and style of its first text.
    expect(storedAt(a!, 2)).toStrictEqual({
      y: "paragraph",
      direction: "rtl",
      align: "center",
      indent: 2,
      textFormat: 1,
      textStyle: "color: red",
    });
    expect(storedAt(a!, 2, 0)).toStrictEqual({
      t: "Bold",
      f: 1,
      d: 2,
      m: "token",
      s: "color: red",
    });
    expect(storedAt(a!, 2, 3)).toStrictEqual({
      y: "link",
      url: "https://a.com",
      rel: "noopener",
      target: "_blank",
      title: "A",
    });
    expect(storedAt(a!, 2, 5)).toStrictEqual({
      y: "autolink",
      url: "https://c.com",
      j: { isUnlinked: true },
    });
    expect(storedAt(a!, 3)).toStrictEqual({
      y: "list",
      listType: "number",
      start: 3,
      tag: "ol",
    });
    expect(storedAt(a!, 3, 1)).toStrictEqual({ y: "listitem", value: 4 });
    expect(storedAt(a!, 4, 0)).toStrictEqual({ y: "listitem", checked: true });
  });

  test("a custom node keeps its own props in j", () => {
    const nodes = [BannerNode];
    const [a, b] = createPeers(() => undefined, 2, nodes);
    update(a!, () =>
      $getRoot().append(
        new BannerNode("red").setIndent(1).append($createTextNode("Hi")),
      ),
    );
    sync([a!, b!]);
    expect(storedAt(a!, 0)).toStrictEqual({
      y: "banner",
      indent: 1,
      j: { color: "red", tag: "aside" },
    });
    expect(editorJsonOf(b!, nodes)).toStrictEqual(editorJsonOf(a!, nodes));
  });

  test("a custom prop keeps what JSON can store", () => {
    const nodes = [CardNode];
    const [a, b] = createPeers(() => undefined, 2, nodes);
    update(a!, () => $getRoot().append(new CardNode("Saved title")));
    sync([a!, b!]);
    expect(storedAt(a!, 0)).toStrictEqual({
      y: "card",
      j: { meta: { title: "Saved title" } },
    });
    expect(editorJsonOf(b!, nodes)).toStrictEqual(editorJsonOf(a!, nodes));
  });

  test("a change of one prop sends only its key", () => {
    const [a] = createPeers(
      () =>
        $getRoot().append($createParagraphNode().append($createTextNode("Hi"))),
      1,
    );
    update(a!, () => $paragraphAt(0).setFormat("right"));
    update(a!, () => $textAt(0).toggleFormat("italic"));
    expect(stateKeysSent(a!)).toStrictEqual([["align"], ["f"]]);
  });

  test("two people who change two props of the same node keep both", () => {
    const [a, b] = createPeers(() =>
      $getRoot().append($createParagraphNode().append($createTextNode("Hi"))),
    );
    update(a!, () => {
      $textAt(0).toggleFormat("bold");
      $paragraphAt(0).setFormat("center");
    });
    update(b!, () => {
      $textAt(0).setStyle("color: red");
      $paragraphAt(0).setIndent(2);
    });
    sync([a!, b!]);
    expect(editorJsonOf(b!)).toStrictEqual(editorJsonOf(a!));
    expect(storedAt(a!, 0)).toStrictEqual({
      y: "paragraph",
      align: "center",
      indent: 2,
      textFormat: 1,
      textStyle: "color: red",
    });
    expect(storedAt(a!, 0, 0)).toStrictEqual({
      t: "Hi",
      f: 1,
      s: "color: red",
    });
  });
});

describe("a document whose j holds the whole JSON of each node", () => {
  // Written before the keys: a heading "Title", and a centered paragraph
  // with a bold "Hello " and "world".
  const OLD: JsonDoc = [
    "root",
    {},
    [["l", "j", "t"]],
    "-6",
    "31-3-0",
    "15150",
    [
      {
        children: [],
        tag: "h2",
        direction: null,
        format: "",
        indent: 0,
        type: "heading",
        version: 1,
      },
      {
        detail: 0,
        format: 0,
        mode: "normal",
        style: "",
        type: "text",
        version: 1,
      },
      "Title",
      {
        children: [],
        direction: null,
        format: "center",
        indent: 0,
        textFormat: 1,
        textStyle: "",
        type: "paragraph",
        version: 1,
      },
      {
        detail: 0,
        format: 1,
        mode: "normal",
        style: "",
        type: "text",
        version: 1,
      },
      "Hello ",
      {
        detail: 0,
        format: 0,
        mode: "normal",
        style: "",
        type: "text",
        version: 1,
      },
      "world",
    ],
    "H,-Rf_HsNHEA",
    "11,-J,7B",
    "",
    [],
    "13,7B-,13",
  ];

  /** The same document, written now. */
  const $buildSame = () =>
    $getRoot().append(
      $createHeadingNode("h2").append($createTextNode("Title")),
      $createParagraphNode()
        .setFormat("center")
        .append(
          $createTextNode("Hello ").toggleFormat("bold"),
          $createTextNode("world"),
        ),
    );

  test("still loads", () => {
    const [same] = createPeers($buildSame, 1);
    expect(editorJsonOf(createPeer(OLD))).toStrictEqual(editorJsonOf(same!));
  });

  test("a node keeps its whole JSON in j", () => {
    const old = createPeer(OLD);
    const other = createPeer(OLD);
    const textJson = {
      detail: 0,
      format: 0,
      mode: "normal",
      style: "",
      type: "text",
      version: 1,
    };
    update(old, () => $textAt(1, 1).select(2, 2).insertText("!"));
    expect(storedAt(old, 1, 1)).toStrictEqual({ t: "wo!rld", j: textJson });
    update(old, () => $textAt(1, 1).toggleFormat("italic"));
    expect(stateKeysSent(old)).toStrictEqual([["j"]]);
    expect(storedAt(old, 1, 1)).toStrictEqual({
      t: "wo!rld",
      j: { ...textJson, format: 2 },
    });
    sync([old, other]);
    expect(editorJsonOf(other)).toStrictEqual(editorJsonOf(old));
  });

  test("two changes of the same node: the last one wins, as before the keys", () => {
    // A unbolds "Hello ", B colors it. Each writes the whole JSON in j.
    expect(unboldAndColor(OLD, "unbold first")).toStrictEqual({
      bold: true,
      style: "color: red",
    });
    expect(unboldAndColor(OLD, "color first")).toStrictEqual({
      bold: false,
      style: "",
    });
  });

  test("a text node stored before t keeps its whole JSON and its text in j", () => {
    const [old] = createLegacyTextPeers("Hello", 1);
    update(old!, () => $textAt(0).select(5, 5).insertText("!"));
    update(old!, () => $textAt(0).toggleFormat("italic"));
    expect(storedAt(old!, 0, 0)).toStrictEqual({
      j: {
        detail: 0,
        format: 2,
        mode: "normal",
        style: "",
        text: "Hello!",
        type: "text",
        version: 1,
      },
    });
    expect(textOf(old!)).toBe("Hello!");
    editorJsonOf(old!);
  });

  test("a document written now keeps both changes", () => {
    const [same] = createPeers($buildSame, 1);
    for (const order of ["unbold first", "color first"] as const)
      expect(unboldAndColor(same!.start, order)).toStrictEqual({
        bold: false,
        style: "color: red",
      });
  });
});

/**
 * Two replicas of `json`: one unbolds the first text of the second
 * paragraph, the other colors it, and the server applies them in `order`.
 * Both editors must end the same. Returns the format and style of the text.
 */
function unboldAndColor(json: JsonDoc, order: "unbold first" | "color first") {
  const unbold = createPeer(json);
  const color = createPeer(json);
  update(unbold, () => $textAt(1, 0).toggleFormat("bold"));
  update(color, () => $textAt(1, 0).setStyle("color: red"));
  const [first, second] =
    order === "unbold first" ? [unbold, color] : [color, unbold];
  const rebased = serverOrder(first, second);
  expect(editorJsonOf(first)).toStrictEqual(editorJsonOf(rebased));
  return rebased.editor
    .getEditorState()
    .read(() => ({
      bold: $textAt(1, 0).hasFormat("bold"),
      style: $textAt(1, 0).getStyle(),
    }));
}
