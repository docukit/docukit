import {
  Doc,
  boolean,
  defineNode,
  defineState,
  number,
  string,
  text,
  type DocConfig,
  type DocNode,
  type Json,
  type JsonDoc,
} from "@docukit/docnode";
import type { LegacyJsonDoc, upgradeOperations } from "@docukit/compat/docnode";
import {
  Doc as OldDoc,
  boolean as oldBoolean,
  defineNode as oldDefineNode,
  defineState as oldDefineState,
  number as oldNumber,
  string as oldString,
} from "@docukit/docnode-v041";
import { testMode } from "../utils/mode.js";

type Style = { color: string; size: number };

/** An object state: a style, black of size 1 by default. */
const styleFromJson = (json: unknown): Style =>
  typeof json === "object" &&
  json !== null &&
  "color" in json &&
  typeof json.color === "string" &&
  "size" in json &&
  typeof json.size === "number"
    ? { color: json.color, size: json.size }
    : { color: "black", size: 1 };

/** A node with a state of each kind. */
export const Item = defineNode({
  type: "item",
  state: {
    title: string(""),
    count: number(0),
    done: boolean(false),
    style: defineState({ fromJSON: styleFromJson }),
  },
});

export const Note = defineNode({ type: "note", state: { body: string("") } });

/** The app's config, in the current version. */
export const config: DocConfig = {
  type: "root",
  mode: testMode(),
  extensions: [{ nodes: [Item, Note] }],
};

/** The app's config after `Note`'s body became a `text()`. */
const TextNote = defineNode({ type: "note", state: { body: text() } });

export const textNoteConfig: DocConfig = {
  type: "root",
  mode: testMode(),
  extensions: [{ nodes: [Item, TextNote] }],
};

/**
 * A node id generator as a class: its methods read `this`. Its ids are the
 * prefix and a counter, for all nodes.
 */
export class PrefixGenerator {
  readonly prefix: string;
  readonly allNodes = true;
  private _count = 0;

  constructor(prefix: string) {
    this.prefix = prefix;
  }

  generate() {
    return `${this.prefix}${this._count++}`;
  }

  validate(id: string) {
    return id.startsWith(this.prefix);
  }
}

/** `Item` and `Note`, as the app defined them with DocNode 0.4.1. */
const OldItem = oldDefineNode({
  type: "item",
  state: {
    title: oldString(""),
    count: oldNumber(0),
    done: oldBoolean(false),
    style: oldDefineState({ fromJSON: styleFromJson }),
  },
});

const OldNote = oldDefineNode({ type: "note", state: { body: oldString("") } });

/**
 * A document made with DocNode 0.4.1: an item with every state set, an
 * item with its states at their defaults but its title, with a note that
 * has an item, and a note.
 */
export function oldDocument() {
  const doc = new OldDoc({
    type: "root",
    extensions: [{ nodes: [OldItem, OldNote] }],
  });
  const full = doc.createNode(OldItem);
  full.state.title.set("Full");
  full.state.count.set(3);
  full.state.done.set(true);
  full.state.style.set({ color: "red", size: 2 });
  const plain = doc.createNode(OldItem);
  plain.state.title.set("Plain");
  const inner = doc.createNode(OldNote);
  inner.state.body.set("inner");
  const deepest = doc.createNode(OldItem);
  deepest.state.count.set(7);
  inner.append(deepest);
  plain.append(inner);
  const last = doc.createNode(OldNote);
  last.state.body.set("last");
  doc.root.append(full, plain, last);
  doc.forceCommit();
  return { doc, OldItem, OldNote };
}

/** A document of the current version as a tree: `[id, type, state, children?]`. */
export function treeOf(node: DocNode): Json {
  const [id, type, state] = node.toJSON();
  const children: Json[] = [];
  node.children().forEach((child) => children.push(treeOf(child)));
  return children.length > 0 ? [id, type, state, children] : [id, type, state];
}

/** A legacy document as `treeOf` gives it: each state value parsed. */
export function legacyTreeOf([id, type, state, children]: LegacyJsonDoc): Json {
  const values: Record<string, Json> = {};
  for (const key in state) values[key] = parseJson(state[key]!);
  return children?.length
    ? [id, type, values, children.map(legacyTreeOf)]
    : [id, type, values];
}

const parseJson: (text: string) => Json = JSON.parse;

/**
 * A document of a 0.4.1 version as an app reads it back from storage. While
 * the workspace's DocNode has the same version (0.4.1), TypeScript gives the
 * published package the workspace's types, so `toJSON()` of an old document
 * has the current type.
 */
export const stored = (json: unknown) => readStored(JSON.stringify(json));

const readStored: (text: string) => LegacyJsonDoc = JSON.parse;

/** What the old document sends, as `upgradeOperations` takes it (see `stored`). */
export type OldOperations = Parameters<typeof upgradeOperations>[0];

/** The document `json` converted from `legacy`, loaded with `config`. */
export const loaded = (legacy: LegacyJsonDoc, json: JsonDoc) =>
  Doc.fromJSON({ ...config, id: legacy[0] }, json);

/**
 * A document that DocNode 0.5.1 saved, which two sessions edited: an item
 * with an item in it, and a note whose text() has letters of both. Its
 * sessions, "-d1A" and "-deZ", share their first 2 characters. It was made
 * with `@docukit/docnode@0.5.1`, with the config of `textNoteConfig` but
 * only the `title` and `count` of each item:
 *
 * ```ts
 * const first = new Doc(config);
 * // An item "First" with count 3, and a note "Hello".
 * const second = Doc.fromJSON({ ...config, id }, first.toJSON());
 * // An item "Second" in the first one, and ", world" at the end of the note.
 * ```
 */
export const v05Document = () => ({
  id: "01maap728fa5s9fk5bq0smckk5",
  json: [
    "root",
    {},
    [
      ["item", "title", "count"],
      ["note", "body"],
    ],
    "-01",
    "31-0",
    "510",
    ["First", 0, "Second", "Hello, world"],
    "70,--d1A1eZ",
    "-32,13,53",
    "AQM",
    [],
    "-3,73,J-",
  ] satisfies JsonDoc,
  /** Its tree, as `treeOf` gives it. */
  tree: [
    "01maap728fa5s9fk5bq0smckk5",
    "root",
    {},
    [
      [
        "-d1A.-",
        "item",
        { title: "First", count: 3 },
        [["-deZ.-", "item", { title: "Second" }]],
      ],
      ["-d1A.0", "note", { body: "Hello, world" }],
    ],
  ],
});

/**
 * A document that `@docukit/docnode-lexical@0.5.1` saved, made with its
 * `createLexicalDocNodeConfig()` and lexical 0.54.0: a root from right to left
 * with a heading, a centered paragraph with a NodeState key `color` and texts
 * of several formats, a check list with another one in it, a paragraph with a
 * link, and an empty one.
 */
export const v05LexicalDocument = () => ({
  id: "01mb498rm0tpjn0m81ac4pbp9g",
  json: [
    "docnode-lexical",
    { direction: "rtl" },
    [
      [
        "l",
        "t",
        "k",
        "$color",
        "checked",
        "format",
        "indent",
        "listType",
        "style",
        "tag",
        "url",
        "value",
      ],
    ],
    "-d0",
    "91-B-831-12-3-3-2",
    "ZF1g01X0035X7Z3J1oV1Z3o1131ZV01X03",
    [
      "heading",
      "h2",
      "Trip",
      "paragraph",
      "blue",
      "center",
      "Pack ",
      "the",
      0,
      " red",
      0,
      "linebreak",
      "\t",
      "tab",
      "tent",
      "color: red;",
      "list",
      "check",
      "listitem",
      true,
      "Food",
      "listitem",
      false,
      0,
      "list",
      "check",
      "listitem",
      false,
      0,
      "Rice",
      "paragraph",
      "See ",
      "link",
      "https://a.example",
      "the ",
      "map",
      0,
      "paragraph",
    ],
    "7,-0jTy",
    "1B,-FZ1H3R,7RBFB73",
    "AQEDAgEI",
    [],
    "1J,7R15BFB7-,1J",
  ] satisfies JsonDoc,
});
