import { Doc } from "@docukit/docnode";
import {
  createLexicalDocNodeConfig,
  LexicalDocNode,
  syncLexicalWithDoc,
} from "@docukit/docnode-lexical";
import {
  fromLegacyLexicalJson,
  fromV05LexicalJson,
} from "@docukit/compat/docnode-lexical";
import { Doc as OldDoc } from "@docukit/docnode-v041";
import type { LegacyJsonDoc } from "@docukit/compat/docnode";
import {
  createLexicalDocNodeConfig as oldLexicalDocNodeConfig,
  syncLexicalWithDoc as oldSyncLexicalWithDoc,
} from "@docukit/docnode-lexical-v041";
import { createHeadlessEditor } from "@lexical/headless";
import { $createLinkNode, LinkNode } from "@lexical/link";
import {
  $createListItemNode,
  $createListNode,
  ListItemNode,
  ListNode,
} from "@lexical/list";
import {
  $createHeadingNode,
  $createQuoteNode,
  HeadingNode,
  QuoteNode,
} from "@lexical/rich-text";
import {
  $createParagraphNode,
  $createTextNode,
  $getRoot,
  $isElementNode,
  $isTextNode,
  ElementNode,
  nodeSchema,
  numberValue,
  stringValue,
  withField,
  type CreateEditorArgs,
  type LexicalEditor,
  type LexicalNode,
} from "lexical";
import type { DocConfig } from "@docukit/docnode";
import { describe, expect, test } from "vitest";
import { stored, v05LexicalDocument } from "./utils.js";
import { only, testMode } from "../utils/mode.js";

const ofOrdered = only(
  "ordered",
  "it converts to documents and operations of ordered()",
);

/** A custom element with props of its own: a title, and a level at 0 by default. */
class CardNode extends ElementNode {
  __title = "";
  __level = 0;

  override $config() {
    return this.config("card", {
      extends: ElementNode,
      json: nodeSchema<CardNode>()({
        title: withField(stringValue(), { field: "__title" }),
        level: withField(numberValue(), { field: "__level" }),
      }),
    });
  }

  setTitle(title: string) {
    const writable = this.getWritable();
    writable.__title = title;
    return writable;
  }
}

/** A new version of `CardNode`, which does not read the cards saved before. */
class RejectingCardNode extends ElementNode {
  static override getType() {
    return "card";
  }

  static override clone(node: RejectingCardNode) {
    return new RejectingCardNode(node.__key);
  }

  static override importJSON(): RejectingCardNode {
    throw new Error("This card is too old");
  }
}

const NODES = [
  HeadingNode,
  QuoteNode,
  ListNode,
  ListItemNode,
  LinkNode,
  CardNode,
];

const editorOf = (nodes: CreateEditorArgs["nodes"]) =>
  createHeadlessEditor({
    ...(nodes ? { nodes } : {}),
    onError: (error) => {
      throw error;
    },
  });

/** Paragraphs of mixed formats, a heading, a quote, lists, a link, a style, an empty paragraph and a card. */
function $content() {
  const formats = $createParagraphNode().append(
    $createTextNode("plain "),
    $createTextNode("bold").toggleFormat("bold"),
    $createTextNode(" italic").toggleFormat("italic"),
    $createTextNode(" both").toggleFormat("bold").toggleFormat("italic"),
  );
  const nested = $createListNode("bullet").append(
    $createListItemNode().append($createTextNode("nested")),
  );
  const list = $createListNode("number").append(
    $createListItemNode().append($createTextNode("one")),
    $createListItemNode().append(nested),
    $createListItemNode().append($createTextNode("two")),
  );
  const link = $createParagraphNode().append(
    $createTextNode("see "),
    $createLinkNode("https://docukit.dev").append($createTextNode("docs")),
  );
  const styled = $createParagraphNode().append(
    $createTextNode("red").setStyle("color: red;"),
  );
  const card = new CardNode()
    .setTitle("Hello")
    .append($createParagraphNode().append($createTextNode("inside")));
  $getRoot().append(
    $createHeadingNode("h1").append($createTextNode("Title")),
    formats,
    $createQuoteNode().append($createTextNode("A quote")),
    list,
    link,
    styled,
    $createParagraphNode(),
    card,
  );
}

type OldConfig = Omit<Partial<DocConfig>, "extensions">;

/** A node id generator whose ids are `custom-` and a counter. */
function customIds() {
  let count = 0;
  return {
    generate: () => `custom-${count++}`,
    validate: (id: string) => id.startsWith("custom-"),
    allNodes: true,
  };
}

/** Two numbered lists next to each other: from 1, and from 10. */
function $twoLists() {
  $getRoot().append(
    $createListNode("number", 1).append(
      $createListItemNode().append($createTextNode("one")),
    ),
    $createListNode("number", 10).append(
      $createListItemNode().append($createTextNode("ten")),
    ),
  );
}

/**
 * A document saved by docnode-lexical 0.4.1 with `$write`'s content (by
 * default, `$content`'s), and its editor's state. With `skipTransforms`,
 * the nodes stay as `$write` makes them, as when they come from other
 * replicas.
 */
function oldDocument(
  $write = $content,
  {
    skipTransforms = false,
    ...config
  }: OldConfig & { skipTransforms?: boolean } = {},
) {
  const doc = new OldDoc(oldLexicalDocNodeConfig(config));
  const editor = editorOf(NODES);
  const unbind = oldSyncLexicalWithDoc(editor, doc);
  editor.update($write, {
    discrete: true,
    ...(skipTransforms ? { skipTransforms } : {}),
  });
  doc.forceCommit();
  unbind();
  const legacy = stored(doc.toJSON());
  return { legacy, state: editor.getEditorState().toJSON() };
}

/** `legacy` as DocNode 0.4.1 reads it. */
const readOld: (text: string) => Parameters<typeof OldDoc.fromJSON>[1] =
  JSON.parse;

/** The state of an editor bound to `legacy` with docnode-lexical 0.4.1. */
function oldLoadedState(legacy: LegacyJsonDoc) {
  const doc = OldDoc.fromJSON(
    { ...oldLexicalDocNodeConfig(), id: legacy[0] },
    readOld(JSON.stringify(legacy)),
  );
  const editor = editorOf(NODES);
  oldSyncLexicalWithDoc(editor, doc);
  return editor.getEditorState().toJSON();
}

/** `legacy` with `change` applied to each of its nodes. */
function mapNodes(
  legacy: LegacyJsonDoc,
  change: (node: LegacyJsonDoc) => LegacyJsonDoc,
): LegacyJsonDoc {
  const [id, type, state, children] = change(legacy);
  return children
    ? [id, type, state, children.map((child) => mapNodes(child, change))]
    : [id, type, state];
}

const parseJson: (text: string) => unknown = JSON.parse;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** The type of the Lexical node of a legacy node. */
function lexicalType([, , { j }]: LegacyJsonDoc) {
  const json = j === undefined ? undefined : parseJson(j);
  return isRecord(json) ? json.type : undefined;
}

/** The converted document, and the state of an editor bound to it. */
function loadedState(
  json: ReturnType<typeof fromLegacyLexicalJson>,
  id: string,
  config = createLexicalDocNodeConfig({ mode: testMode() }),
) {
  const doc = Doc.fromJSON({ ...config, id }, json);
  const editor = editorOf(NODES);
  syncLexicalWithDoc(editor, doc);
  return { doc, editor, state: editor.getEditorState().toJSON() };
}

describe.runIf(ofOrdered)("fromLegacyLexicalJson", () => {
  test("keeps a 0.4 root extension's metadata and the document's own type", () => {
    const { legacy, state } = oldDocument(
      () => {
        $getRoot().setDirection("rtl").setIndent(2).setFormat("right");
        $content();
      },
      { type: "note" },
    );
    // Some 0.4 apps stored the serialized root in j, with its children separate.
    legacy[2].j = JSON.stringify({ ...state.root, children: [] });
    const json = fromLegacyLexicalJson(legacy, { nodes: NODES });
    expect(json[0]).toBe("note");
    expect(json[1]).toMatchObject({
      direction: "rtl",
      indent: 2,
      format: "right",
    });
    expect(
      loadedState(
        json,
        legacy[0],
        createLexicalDocNodeConfig({ type: "note", mode: testMode() }),
      ).state,
    ).toStrictEqual(state);
  });

  test("an empty document keeps its root properties", () => {
    const { legacy, state } = oldDocument(() => {
      $getRoot().setDirection("rtl");
    });
    legacy[2].j = JSON.stringify(state.root);
    const json = fromLegacyLexicalJson(legacy, { nodes: NODES });
    expect(loadedState(json, legacy[0]).state).toStrictEqual(state);
  });

  test.each([JSON.stringify({ type: "paragraph" }), "private text", "null"])(
    "rejects malformed legacy root metadata without quoting it (case %#)",
    (value) => {
      const { legacy } = oldDocument();
      legacy[2].j = value;
      expect(() => fromLegacyLexicalJson(legacy, { nodes: NODES })).toThrow(
        /^Invalid Lexical root$/,
      );
    },
  );

  test("a document of docnode-lexical 0.4.1 loads in the editor as it was", () => {
    const { legacy, state } = oldDocument();
    const json = fromLegacyLexicalJson(legacy, { nodes: NODES });
    const loaded = loadedState(json, legacy[0]);
    expect(loaded.doc.root.id).toBe(legacy[0]);
    expect(state.root.children).toHaveLength(8);
    expect(loaded.state).toStrictEqual(state);
  });

  test("two lists next to each other stay two lists", () => {
    // 0.4.1 merges them as the editor makes them, but not as they come
    // from two replicas.
    const { legacy, state } = oldDocument($twoLists, { skipTransforms: true });
    const json = fromLegacyLexicalJson(legacy, { nodes: NODES });
    const loaded = loadedState(json, legacy[0]);
    expect(state.root.children).toHaveLength(2);
    expect(loaded.state).toStrictEqual(state);
  });

  test("a custom nodeIdGenerator checks the document id and makes the new ids", () => {
    const generator = customIds();
    const { legacy, state } = oldDocument($content, {
      nodeIdGenerator: generator,
    });
    expect(legacy[0]).toBe("custom-0");
    expect(() => fromLegacyLexicalJson(legacy, { nodes: NODES })).toThrowError(
      "Invalid document id: custom-0.",
    );
    const json = fromLegacyLexicalJson(legacy, {
      nodes: NODES,
      nodeIdGenerator: generator,
    });
    const loaded = loadedState(
      json,
      legacy[0],
      createLexicalDocNodeConfig({
        nodeIdGenerator: generator,
        mode: testMode(),
      }),
    );
    expect(loaded.state).toStrictEqual(state);
    loaded.doc.root.descendants().forEach((node) => {
      expect(node.id).toMatch(/^custom-/);
    });
  });

  test("a nodeIdGenerator that gives an id again throws", () => {
    // Started again: its first id is the document id.
    const { legacy } = oldDocument($content, { nodeIdGenerator: customIds() });
    expect(() =>
      fromLegacyLexicalJson(legacy, {
        nodes: NODES,
        nodeIdGenerator: customIds(),
      }),
    ).toThrowError("The nodeIdGenerator gave the id 'custom-0' to two nodes");
  });

  test("a node whose JSON has no children keeps them, as 0.4.1 loads it", () => {
    const { legacy, state } = oldDocument();
    const withoutChildren = mapNodes(legacy, (node) => {
      const [id, type, { j }, children] = node;
      const json = j === undefined ? undefined : parseJson(j);
      if (!isRecord(json) || json.type !== "card") return node;
      const { children: _, ...withoutKey } = json;
      return [id, type, { j: JSON.stringify(withoutKey) }, children];
    });
    expect(oldLoadedState(withoutChildren)).toStrictEqual(state);
    const json = fromLegacyLexicalJson(withoutChildren, { nodes: NODES });
    expect(loadedState(json, legacy[0]).state).toStrictEqual(state);
  });

  test("a node with children whose Lexical node is not an element throws", () => {
    const { legacy } = oldDocument();
    const textWithChild = mapNodes(legacy, (node) =>
      lexicalType(node) === "text" && node[0] !== "child"
        ? [node[0], node[1], node[2], [["child", "l", node[2]]]]
        : node,
    );
    expect(() =>
      fromLegacyLexicalJson(textWithChild, { nodes: NODES }),
    ).toThrowError(
      "has children, but its Lexical node 'text' is not an element.",
    );
  });

  test("a node whose class is not in options.nodes throws", () => {
    const { legacy } = oldDocument();
    const nodes = NODES.filter((node) => node !== CardNode);
    expect(() => fromLegacyLexicalJson(legacy, { nodes })).toThrowError(
      "The Lexical node type 'card' is not registered: add its class to options.nodes.",
    );
  });

  test("an error of a node's importJSON is thrown, not logged", () => {
    const { legacy } = oldDocument();
    const nodes = [
      ...NODES.filter((node) => node !== CardNode),
      RejectingCardNode,
    ];
    expect(() => fromLegacyLexicalJson(legacy, { nodes })).toThrowError(
      "This card is too old",
    );
  });

  test("a node that is not of a Lexical document throws", () => {
    expect(() =>
      fromLegacyLexicalJson(
        [
          "01kc52hq510g6y44jhq0wqrjb3",
          "docnode-lexical",
          {},
          [["a.0", "l", {}]],
        ],
        { nodes: [] },
      ),
    ).toThrowError("The node 'a.0' is not a node of a Lexical document.");
  });
});

describe.runIf(ofOrdered)("fromV05LexicalJson", () => {
  /** What an editor shows, a line for each block. */
  const shown = (editor: LexicalEditor) => {
    const $show = (node: LexicalNode): string => {
      if ($isTextNode(node)) {
        const look = [node.getFormat() || "", node.getStyle()].join("");
        return look
          ? `${node.getTextContent()}{${look}}`
          : node.getTextContent();
      }
      if (!$isElementNode(node)) return `<${node.getType()}>`;
      return `<${node.getType()}>${node.getChildren().map($show).join("")}</>`;
    };
    return editor
      .getEditorState()
      .read(() => $getRoot().getChildren().map($show));
  };

  test("a document of docnode-lexical 0.5.1 shows the same", () => {
    const { id, json } = v05LexicalDocument();
    const { doc, editor, state } = loadedState(
      fromV05LexicalJson(json, { id, nodes: NODES }),
      id,
    );
    expect(doc.root.id).toBe(id);
    expect(shown(editor)).toStrictEqual([
      "<heading>Trip</>",
      "<paragraph>Pack the{1} red{3}<linebreak>\ttent{color: red;}</>",
      "<list><listitem>Food</><listitem><list><listitem>Rice</></></></>",
      "<paragraph>See <link>the map{8}</></>",
      "<paragraph></>",
    ]);
    expect(state.root).toMatchObject({
      direction: "rtl",
      children: [
        { tag: "h2" },
        { format: "center", $: { color: "blue" } },
        { listType: "check", children: [{ checked: true }, {}] },
        { children: [{}, { url: "https://a.example" }] },
        {},
      ],
    });
  });

  test("each line is one text", () => {
    const { id, json } = v05LexicalDocument();
    const { doc } = loadedState(
      fromV05LexicalJson(json, { id, nodes: NODES }),
      id,
    );
    const texts: string[] = [];
    doc.root.descendants().forEach((node) => {
      if (node.is(LexicalDocNode)) texts.push(node.state.t.get());
    });
    expect(texts.filter(Boolean)).toStrictEqual([
      "Trip",
      "Pack the red\n\ttent",
      "Food",
      "Rice",
      "See the map",
    ]);
  });

  test("the nodes take their ids from the app's nodeIdGenerator", () => {
    const { json } = v05LexicalDocument();
    const nodeIdGenerator = customIds();
    const converted = fromV05LexicalJson(json, {
      id: nodeIdGenerator.generate(),
      nodes: NODES,
      nodeIdGenerator: { ...nodeIdGenerator, validate: () => true },
    });
    expect(JSON.stringify(converted)).toContain("custom-1");
  });

  test("a node whose class is not in options.nodes throws", () => {
    const { id, json } = v05LexicalDocument();
    expect(() => fromV05LexicalJson(json, { id, nodes: [] })).toThrowError(
      "heading",
    );
  });
});
