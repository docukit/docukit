import { Doc } from "@docukit/docnode";
import {
  createLexicalDocNodeConfig,
  syncLexicalWithDoc,
} from "@docukit/docnode-lexical";
import { fromLegacyLexicalJson } from "@docukit/compat/docnode-lexical";
import { Doc as OldDoc } from "@docukit/docnode-v041";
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
  ElementNode,
  nodeSchema,
  numberValue,
  stringValue,
  withField,
  type CreateEditorArgs,
} from "lexical";
import { describe, expect, test } from "vitest";
import { stored } from "./utils.js";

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
    $createTextNode("red").setStyle("color: red"),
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

/** A document saved by docnode-lexical 0.4.1, and its editor's state. */
function oldDocument() {
  const doc = new OldDoc(oldLexicalDocNodeConfig());
  const editor = editorOf(NODES);
  const unbind = oldSyncLexicalWithDoc(editor, doc);
  editor.update($content, { discrete: true });
  doc.forceCommit();
  unbind();
  const legacy = stored(doc.toJSON());
  return { legacy, state: editor.getEditorState().toJSON() };
}

describe("fromLegacyLexicalJson", () => {
  test("a document of docnode-lexical 0.4.1 loads in the editor as it was", () => {
    const { legacy, state } = oldDocument();
    const json = fromLegacyLexicalJson(legacy, { nodes: NODES });
    const doc = Doc.fromJSON(
      { ...createLexicalDocNodeConfig(), id: legacy[0] },
      json,
    );
    const editor = editorOf(NODES);
    syncLexicalWithDoc(editor, doc);
    expect(doc.root.id).toBe(legacy[0]);
    expect(state.root.children).toHaveLength(8);
    expect(editor.getEditorState().toJSON()).toStrictEqual(state);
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
