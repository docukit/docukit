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
  $getState,
  $setState,
  createState,
  ElementNode,
  nodeSchema,
  numberValue,
  ParagraphNode,
  stringValue,
  withField,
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

type SerializedDataNode = SerializedElementNode & { data: unknown };

/** A custom element that writes any JSON value it has. */
class DataNode extends ElementNode {
  __data: unknown;

  static override getType() {
    return "data";
  }

  static override clone(node: DataNode) {
    return new DataNode(node.__data, node.__key);
  }

  constructor(data: unknown = "", key?: NodeKey) {
    super(key);
    this.__data = data;
  }

  static override importJSON(json: SerializedDataNode) {
    return new DataNode().updateFromJSON(json);
  }

  override updateFromJSON(json: LexicalUpdateJSON<SerializedDataNode>) {
    const self = super.updateFromJSON(json).getWritable();
    self.__data = json.data;
    return self;
  }

  override exportJSON(): SerializedDataNode {
    return { ...super.exportJSON(), data: this.getLatest().__data };
  }
}

/**
 * A custom element declared with a schema, as Lexical 0.51 added: its
 * compact JSON leaves out each prop at its default. `y` is also the name of
 * a key of the binding's own.
 */
class PinNode extends ElementNode {
  __x = 0;
  __y = 0;
  __label = "";

  $config() {
    return this.config("pin", {
      extends: ElementNode,
      json: nodeSchema<PinNode>()({
        x: withField(numberValue(), { field: "__x" }),
        y: withField(numberValue(), { field: "__y" }),
        label: withField(stringValue(), { field: "__label" }),
      }),
    });
  }
}

const colorState = createState("color", {
  parse: (value) => (typeof value === "string" ? value : ""),
});
const sizeState = createState("size", {
  parse: (value) => (typeof value === "number" ? value : 0),
});

/** A paragraph with a NodeState key of its own at the top level of its JSON. */
class LevelNode extends ParagraphNode {
  $config() {
    return this.config("level", {
      extends: ParagraphNode,
      stateConfigs: [{ stateConfig: sizeState, flat: true }],
    });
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

describe("each prop of a Lexical node has a key of its own", () => {
  test("each core node is read back as Lexical wrote it", () => {
    const [a, b] = createPeers(() => undefined);
    update(a!, $buildCoreNodes);
    sync([a!, b!]);
    expect(editorJsonOf(b!)).toStrictEqual(editorJsonOf(a!));
    expect(JSON.stringify(editorJsonOf(a!))).toContain('"rel":"noopener"');
  });

  test("only what is not Lexical's usual value is stored, under Lexical's names", () => {
    const [a] = createPeers($buildCoreNodes, 1);
    expect(storedAt(a!, 0)).toStrictEqual({ y: "heading", tag: "h2" });
    expect(storedAt(a!, 0, 0)).toStrictEqual({ t: "Title" });
    // A paragraph writes the format and style of its first text.
    expect(storedAt(a!, 2)).toStrictEqual({
      y: "paragraph",
      direction: "rtl",
      format: "center",
      indent: 2,
      textFormat: 1,
      textStyle: "color: red",
    });
    expect(storedAt(a!, 2, 0)).toStrictEqual({
      t: "Bold",
      format: 1,
      detail: 2,
      mode: "token",
      style: "color: red",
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
      isUnlinked: true,
    });
    expect(storedAt(a!, 2, 6)).toStrictEqual({ y: "mark", ids: ["c1", "c2"] });
    // A numbered list is the default, and its tag comes from its type.
    expect(storedAt(a!, 3)).toStrictEqual({ y: "list", start: 3 });
    expect(storedAt(a!, 3, 1)).toStrictEqual({ y: "listitem", value: 4 });
    expect(storedAt(a!, 4, 0)).toStrictEqual({ y: "listitem", checked: true });
  });

  test("a custom node declared with a schema syncs, and stores only what is not its default", () => {
    const nodes = [PinNode];
    const [a, b] = createPeers(() => undefined, 2, nodes);
    update(a!, () => {
      const pin = new PinNode();
      pin.__x = 3;
      pin.__y = 5;
      $getRoot().append(pin, new PinNode());
    });
    sync([a!, b!]);
    // `_y`: `y` is the key of the type.
    expect(storedAt(a!, 0)).toStrictEqual({ y: "pin", x: 3, _y: 5 });
    expect(storedAt(a!, 1)).toStrictEqual({ y: "pin" });
    expect(editorJsonOf(b!, nodes)).toStrictEqual(editorJsonOf(a!, nodes));
  });

  test("two people who change two props of a custom node keep both", () => {
    const nodes = [PinNode];
    const [a, b] = createPeers(
      () => $getRoot().append(new PinNode()),
      2,
      nodes,
    );
    update(a!, () => {
      const pin = $getRoot().getFirstChildOrThrow();
      if (pin instanceof PinNode) pin.getWritable().__x = 7;
    });
    update(b!, () => {
      const pin = $getRoot().getFirstChildOrThrow();
      if (pin instanceof PinNode) pin.getWritable().__label = "home";
    });
    sync([a!, b!]);
    expect(storedAt(a!, 0)).toStrictEqual({ y: "pin", x: 7, label: "home" });
    expect(editorJsonOf(b!, nodes)).toStrictEqual(editorJsonOf(a!, nodes));
  });

  test("a custom node with its own exportJSON keeps every prop it writes", () => {
    const nodes = [BannerNode];
    const [a, b] = createPeers(() => undefined, 2, nodes);
    update(a!, () =>
      $getRoot().append(
        new BannerNode("red").setIndent(1).append($createTextNode("Hi")),
      ),
    );
    sync([a!, b!]);
    // It ignores the compact form: its `null` direction is `[]`.
    expect(storedAt(a!, 0)).toStrictEqual({
      y: "banner",
      color: "red",
      direction: [],
      format: "",
      indent: 1,
      tag: "aside",
      version: 1,
    });
    expect(editorJsonOf(b!, nodes)).toStrictEqual(editorJsonOf(a!, nodes));
  });

  test("a custom prop keeps what JSON can store", () => {
    const nodes = [CardNode];
    const [a, b] = createPeers(() => undefined, 2, nodes);
    update(a!, () => $getRoot().append(new CardNode("Saved title")));
    sync([a!, b!]);
    expect(storedAt(a!, 0)).toMatchObject({
      y: "card",
      meta: { title: "Saved title" },
    });
    expect(editorJsonOf(b!, nodes)).toStrictEqual(editorJsonOf(a!, nodes));
  });

  test("a null, lists and names of the binding's own keys are read back", () => {
    const nodes = [DataNode];
    const values = [null, [], [[1]], [[1], [2]], ["a"], { t: 1 }, "x"];
    const [a, b] = createPeers(() => undefined, 2, nodes);
    update(a!, () =>
      $getRoot().append(...values.map((value) => new DataNode(value))),
    );
    sync([a!, b!]);
    expect(values.map((_, index) => storedAt(a!, index)["data"])).toStrictEqual(
      [[], [[]], [[[1]]], [[1], [2]], ["a"], { t: 1 }, "x"],
    );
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
    expect(stateKeysSent(a!)).toStrictEqual([["format"], ["format"]]);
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
      format: "center",
      indent: 2,
      textFormat: 1,
      textStyle: "color: red",
    });
    expect(storedAt(a!, 0, 0)).toStrictEqual({
      t: "Hi",
      format: 1,
      style: "color: red",
    });
  });

  test("two people who change two NodeState keys of the same node keep both", () => {
    const [a, b] = createPeers(() =>
      $getRoot().append($createParagraphNode().append($createTextNode("Hi"))),
    );
    update(a!, () => $setState($paragraphAt(0), colorState, "red"));
    update(b!, () => $setState($paragraphAt(0), sizeState, 2));
    sync([a!, b!]);
    expect(storedAt(a!, 0)).toStrictEqual({
      y: "paragraph",
      $color: "red",
      $size: 2,
    });
    expect(editorJsonOf(b!)).toStrictEqual(editorJsonOf(a!));
    update(b!, () => $setState($paragraphAt(0), colorState, ""));
    sync([a!, b!]);
    expect(storedAt(a!, 0)).toStrictEqual({ y: "paragraph", $size: 2 });
    expect(editorJsonOf(b!)).toStrictEqual(editorJsonOf(a!));
  });

  test("a NodeState key at the top level of the JSON goes back to its default for everyone", () => {
    const nodes = [LevelNode];
    const [a, b] = createPeers(
      () => $getRoot().append(new LevelNode()),
      2,
      nodes,
    );
    const $level = () => {
      const node = $getRoot().getFirstChildOrThrow();
      if (!(node instanceof LevelNode)) throw new Error("No level node");
      return node;
    };
    update(a!, () => $setState($level(), sizeState, 3));
    sync([a!, b!]);
    expect(storedAt(a!, 0)).toStrictEqual({ y: "level", size: 3 });
    update(a!, () => $setState($level(), sizeState, 0));
    sync([a!, b!]);
    expect(storedAt(a!, 0)).toStrictEqual({ y: "level" });
    b!.editor.getEditorState().read(() => {
      expect($getState($level(), sizeState)).toBe(0);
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

  test("a format of the start of a bold text moves only the letters it formats", () => {
    const old = createPeer(OLD);
    update(old, () => $textAt(1, 0).select(0, 2).formatText("italic"));
    // The DocNode goes to the rest, which keeps the bold of its j.
    expect(storedAt(old, 1, 0)).toStrictEqual({ t: "He", format: 3 });
    expect(storedAt(old, 1, 1)).toStrictEqual({
      t: "llo ",
      j: {
        detail: 0,
        format: 1,
        mode: "normal",
        style: "",
        type: "text",
        version: 1,
      },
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
