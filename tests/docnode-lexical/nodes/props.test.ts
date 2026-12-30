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
  TextNode,
  withField,
  type LexicalUpdateJSON,
  type NodeKey,
  type SerializedElementNode,
  type SerializedTextNode,
} from "lexical";
import { describe, expect, test } from "vitest";

import {
  $paragraphAt,
  $textAt,
  createPeers,
  editorJsonOf,
  looksStored,
  serverOrder,
  type Peer,
  stateKeysSent,
  storedAt,
  sync,
  update,
} from "../utils.js";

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
 * compact JSON leaves out each prop at its default. `k` is also the name of
 * a key of the binding's own.
 */
class PinNode extends ElementNode {
  __x = 0;
  __k = 0;
  __label = "";

  override $config() {
    return this.config("pin", {
      extends: ElementNode,
      json: nodeSchema<PinNode>()({
        x: withField(numberValue(), { field: "__x" }),
        k: withField(numberValue(), { field: "__k" }),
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
  override $config() {
    return this.config("level", {
      extends: ParagraphNode,
      stateConfigs: [{ stateConfig: sizeState, flat: true }],
    });
  }
}

/** A custom element with a prop named `__proto__`, as JSON.parse can give. */
class ProtoNode extends ElementNode {
  __value: unknown = "";

  static override getType() {
    return "proto";
  }

  static override clone(node: ProtoNode) {
    const clone = new ProtoNode(node.__key);
    clone.__value = node.__value;
    return clone;
  }

  static override importJSON(json: SerializedElementNode) {
    return new ProtoNode().updateFromJSON(json);
  }

  override updateFromJSON(json: LexicalUpdateJSON<SerializedElementNode>) {
    const self = super.updateFromJSON(json).getWritable();
    self.__value = Object.getOwnPropertyDescriptor(json, "__proto__")?.value;
    return self;
  }

  override exportJSON(): SerializedElementNode {
    const json = super.exportJSON();
    Object.defineProperty(json, "__proto__", {
      value: this.getLatest().__value,
      enumerable: true,
    });
    return json;
  }
}

/** "MIXED" as "MiXeD": each other letter in lower case. */
const mixedCase = (text: string) =>
  [...text]
    .map((letter, index) => (index % 2 ? letter.toLowerCase() : letter))
    .join("");

/** A text node whose JSON writes its text in mixed case (see `mixedCase`). */
class MixedNode extends TextNode {
  static override getType() {
    return "mixed";
  }

  static override clone(node: MixedNode) {
    return new MixedNode(node.__text, node.__key);
  }

  static override importJSON(json: SerializedTextNode) {
    return new MixedNode().updateFromJSON(json);
  }

  override exportJSON(): SerializedTextNode {
    return { ...super.exportJSON(), text: mixedCase(this.getTextContent()) };
  }
}

/**
 * A flat NodeState key whose default ("default") is not what it reads from
 * the JSON of its default: that reads as "invalid".
 */
const toneState = createState("tone", {
  parse: (value) =>
    value === undefined
      ? "default"
      : typeof value === "string" && value !== "default"
        ? value
        : "invalid",
});

/** A paragraph with the flat NodeState key `toneState`. */
class ToneNode extends ParagraphNode {
  override $config() {
    return this.config("tone", {
      extends: ParagraphNode,
      stateConfigs: [{ stateConfig: toneState, flat: true }],
    });
  }
}

/** The data of the `DataNode` at `index` of the root, in the peer's editor. */
function dataAt(peer: Peer, index: number) {
  return peer.editor.getEditorState().read(() => {
    const node = $getRoot().getChildAtIndex(index);
    if (!(node instanceof DataNode)) throw new Error("No data node");
    return node.__data;
  });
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
          .setStyle("color: red;")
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
    $createParagraphNode().setTextFormat(1).setTextStyle("color: blue;"),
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
    expect(storedAt(a!, 0)).toStrictEqual({
      k: "heading",
      t: "Title",
      tag: "h2",
    });
    // A paragraph writes the format and style of its first text.
    expect(storedAt(a!, 2)).toStrictEqual({
      t: "Bold\n\tlinkplainautomarked",
      direction: "rtl",
      format: "center",
      indent: 2,
      textFormat: 1,
      textStyle: "color: red;",
    });
    // What a link or a comment has is of its letters, as the format of a text.
    expect(looksStored(a!)).toStrictEqual([
      { "+1": 1, ":color": "red", detail: 2, mode: "token" },
      {
        "<link": {
          url: "https://a.com",
          rel: "noopener",
          target: "_blank",
          title: "A",
        },
      },
      { "<link": { url: "https://b.com" } },
      { "<autolink": { url: "https://c.com", isUnlinked: true } },
      { "@c1": "mark", "@c2": "mark" },
    ]);
    // A numbered list is the default, and its tag comes from its type.
    expect(storedAt(a!, 3)).toStrictEqual({ k: "list", start: 3 });
    expect(storedAt(a!, 3, 1)).toStrictEqual({
      k: "listitem",
      t: "four",
      value: 4,
    });
    expect(storedAt(a!, 4, 0)).toStrictEqual({
      k: "listitem",
      t: "done",
      checked: true,
    });
  });

  test("a custom node declared with a schema syncs, and stores only what is not its default", () => {
    const nodes = [PinNode];
    const [a, b] = createPeers(() => undefined, 2, nodes);
    update(a!, () => {
      const pin = new PinNode();
      pin.__x = 3;
      pin.__k = 5;
      $getRoot().append(pin, new PinNode());
    });
    sync([a!, b!]);
    // `_k`: `k` is the key of the type.
    expect(storedAt(a!, 0)).toStrictEqual({ k: "pin", x: 3, _k: 5 });
    expect(storedAt(a!, 1)).toStrictEqual({ k: "pin" });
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
    expect(storedAt(a!, 0)).toStrictEqual({ k: "pin", x: 7, label: "home" });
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
      k: "banner",
      t: "Hi",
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
      k: "card",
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
    const stored = [[], [[]], [[[1]]], [[1], [2]], ["a"], { t: 1 }, "x"];
    expect(values.map((_, index) => storedAt(a!, index))).toMatchObject(
      stored.map((data) => ({ data })),
    );
    expect(editorJsonOf(b!, nodes)).toStrictEqual(editorJsonOf(a!, nodes));
  });

  test("a Date is stored as its ISO string, as JSON.stringify writes it", () => {
    const nodes = [DataNode];
    const [a, b] = createPeers(() => undefined, 2, nodes);
    update(a!, () => $getRoot().append(new DataNode(new Date(0))));
    sync([a!, b!]);
    const iso = "1970-01-01T00:00:00.000Z";
    expect(storedAt(a!, 0)).toMatchObject({ k: "data", data: iso });
    expect(dataAt(b!, 0)).toBe(iso);
  });

  test("a list with holes is stored with nulls, and a change of them is sent", () => {
    const nodes = [DataNode];
    const [a, b] = createPeers(() => undefined, 2, nodes);
    update(a!, () => $getRoot().append(new DataNode(new Array(2))));
    sync([a!, b!]);
    expect(storedAt(a!, 0)).toMatchObject({ k: "data", data: [null, null] });
    update(a!, () => {
      const node = $getRoot().getFirstChild();
      if (node instanceof DataNode) node.getWritable().__data = [1, null];
    });
    sync([a!, b!]);
    expect(dataAt(b!, 0)).toStrictEqual([1, null]);
  });

  test("a prop named __proto__ is kept, in a value and as a prop", () => {
    const nodes = [DataNode, ProtoNode];
    const data: unknown = JSON.parse('{"__proto__": {"a": 1}}');
    const [a, b] = createPeers(() => undefined, 2, nodes);
    update(a!, () => {
      const proto = new ProtoNode();
      proto.__value = "own";
      $getRoot().append(new DataNode(data), proto);
    });
    sync([a!, b!]);
    expect(dataAt(b!, 0)).toStrictEqual(data);
    expect(Object.getOwnPropertyNames(dataAt(b!, 0))).toStrictEqual([
      "__proto__",
    ]);
    b!.editor.getEditorState().read(() => {
      const proto = $getRoot().getChildAtIndex(1);
      expect(proto instanceof ProtoNode && proto.__value).toBe("own");
      expect(Object.getPrototypeOf(proto)).toBe(ProtoNode.prototype);
    });
  });

  test("a text node stores the text its JSON writes", () => {
    const nodes = [MixedNode];
    const [a, b] = createPeers(
      () => $getRoot().append($createParagraphNode()),
      2,
      nodes,
    );
    update(a!, () => $paragraphAt(0).append(new MixedNode("MIXED")));
    sync([a!, b!]);
    expect(storedAt(a!, 0)).toStrictEqual({ t: "MiXeD" });
    expect(looksStored(a!)).toMatchObject([{ type: "mixed" }]);
    expect(editorJsonOf(b!, nodes)).toStrictEqual(editorJsonOf(a!, nodes));
  });

  test("a change of one prop sends only its key, and one of a text a new key of the root", () => {
    const [a] = createPeers(
      () =>
        $getRoot().append($createParagraphNode().append($createTextNode("Hi"))),
      1,
    );
    update(a!, () => $paragraphAt(0).setFormat("right"));
    update(a!, () => $textAt(0).toggleFormat("italic"));
    const sent = stateKeysSent(a!).map((keys) =>
      keys.map((key) => (key.startsWith("~") ? "~" : key)),
    );
    expect(sent).toStrictEqual([["format"], ["~"]]);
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
      $textAt(0).setStyle("color: red;");
      $paragraphAt(0).setIndent(2);
    });
    sync([a!, b!]);
    expect(editorJsonOf(b!)).toStrictEqual(editorJsonOf(a!));
    expect(storedAt(a!, 0)).toStrictEqual({
      t: "Hi",
      format: "center",
      indent: 2,
      textFormat: 1,
      textStyle: "color: red;",
    });
    expect(new Set(looksStored(a!))).toStrictEqual(
      new Set([{ "+1": 1 }, { ":color": "red" }]),
    );
  });

  test("an unbold and a color of the same text node both stay, in either server order", () => {
    for (const order of ["unbold first", "color first"] as const)
      expect(unboldAndColor(order)).toStrictEqual({
        bold: false,
        style: "color: red;",
      });
  });

  test("the root keeps both peers' changes across edits, reload and reset", () => {
    const [a, b] = createPeers(() =>
      $getRoot().append($createParagraphNode().append($createTextNode("Hi"))),
    );
    update(a!, () => $getRoot().setDirection("rtl"));
    update(b!, () => $setState($getRoot(), colorState, "red"));
    expect(stateKeysSent(a!)).toStrictEqual([["direction"]]);
    expect(stateKeysSent(b!)).toStrictEqual([["$color"]]);
    sync([a!, b!]);
    expect(storedAt(a!)).toStrictEqual({ direction: "rtl", $color: "red" });
    expect(editorJsonOf(b!).root).toMatchObject({
      direction: "rtl",
      $: { color: "red" },
    });
    expect(editorJsonOf(a!)).toStrictEqual(editorJsonOf(b!));
    update(b!, () => {
      $getRoot().setDirection(null);
      $setState($getRoot(), colorState, "");
      $textAt(0).setTextContent("Updated");
    });
    sync([a!, b!]);
    expect(storedAt(a!)).toStrictEqual({});
    expect(editorJsonOf(a!)).toStrictEqual(editorJsonOf(b!));
    expect(editorJsonOf(a!).root.direction).toBeNull();
    expect(
      a!.editor.getEditorState().read(() => $getRoot().getTextContent()),
    ).toBe("Updated");
  });

  test("two people who change two NodeState keys of the same node keep both", () => {
    const [a, b] = createPeers(() =>
      $getRoot().append($createParagraphNode().append($createTextNode("Hi"))),
    );
    update(a!, () => $setState($paragraphAt(0), colorState, "red"));
    update(b!, () => $setState($paragraphAt(0), sizeState, 2));
    sync([a!, b!]);
    expect(storedAt(a!, 0)).toStrictEqual({ t: "Hi", $color: "red", $size: 2 });
    expect(editorJsonOf(b!)).toStrictEqual(editorJsonOf(a!));
    update(b!, () => $setState($paragraphAt(0), colorState, ""));
    sync([a!, b!]);
    expect(storedAt(a!, 0)).toStrictEqual({ t: "Hi", $size: 2 });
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
    expect(storedAt(a!, 0)).toStrictEqual({ k: "level", size: 3 });
    update(a!, () => $setState($level(), sizeState, 0));
    sync([a!, b!]);
    expect(storedAt(a!, 0)).toStrictEqual({ k: "level" });
    b!.editor.getEditorState().read(() => {
      expect($getState($level(), sizeState)).toBe(0);
    });
  });

  test("a flat NodeState key goes back to its default, even one that does not read its own JSON", () => {
    const nodes = [ToneNode];
    const [a, b] = createPeers(
      () => $getRoot().append(new ToneNode()),
      2,
      nodes,
    );
    const $tone = () => {
      const node = $getRoot().getFirstChildOrThrow();
      if (!(node instanceof ToneNode)) throw new Error("No tone node");
      return node;
    };
    update(a!, () => $setState($tone(), toneState, "loud"));
    sync([a!, b!]);
    expect(storedAt(a!, 0)).toStrictEqual({ k: "tone", tone: "loud" });
    update(a!, () => $setState($tone(), toneState, "default"));
    sync([a!, b!]);
    expect(storedAt(a!, 0)).toStrictEqual({ k: "tone" });
    b!.editor.getEditorState().read(() => {
      expect($getState($tone(), toneState)).toBe("default");
    });
  });
});

/**
 * Two replicas of a bold "Hello" and "world": one unbolds "Hello", the other
 * colors it, and the server applies them in `order`. Both editors must end
 * the same. Returns the format and style of "Hello".
 */
function unboldAndColor(order: "unbold first" | "color first") {
  const [unbold, color] = createPeers(() =>
    $getRoot().append(
      $createParagraphNode().append(
        $createTextNode("Hello ").toggleFormat("bold"),
        $createTextNode("world"),
      ),
    ),
  );
  update(unbold!, () => $textAt(0, 0).toggleFormat("bold"));
  update(color!, () => $textAt(0, 0).setStyle("color: red;"));
  const [first, second] =
    order === "unbold first" ? [unbold!, color!] : [color!, unbold!];
  const rebased = serverOrder(first, second);
  expect(editorJsonOf(first)).toStrictEqual(editorJsonOf(rebased));
  return rebased.editor
    .getEditorState()
    .read(() => ({
      bold: $textAt(0, 0).hasFormat("bold"),
      style: $textAt(0, 0).getStyle(),
    }));
}
