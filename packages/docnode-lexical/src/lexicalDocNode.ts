import {
  defineNode,
  defineState,
  number,
  string,
  text,
  type DocConfig,
  type DocNode,
  type Json,
} from "@docukit/docnode";
import {
  $getEditor,
  $parseSerializedNode,
  ElementNode,
  getRegisteredNode,
  TextNode,
  type LexicalNode,
  type SerializedLexicalNode,
} from "lexical";

/**
 * A prop of a Lexical node's JSON in a key of its own. The default is the
 * value the prop usually has, so it is never stored or sent, and a change of
 * one prop sends only that key.
 */
const prop = (defaultValue: Json) =>
  defineState({
    fromJSON: (json) => (json === undefined ? defaultValue : json),
  });

/**
 * The props with a key of their own (see `PROPS_OF`). The props of a text
 * node have a key of one letter, as `j` and `t`: `format` changes with each
 * bold, and its key is in each of those operations.
 */
const PROPS = {
  f: prop(0),
  d: prop(0),
  m: prop("normal"),
  s: prop(""),
  direction: prop(null),
  /** The `format` of an element: its alignment, a string. */
  align: prop(""),
  indent: prop(0),
  textFormat: prop(0),
  textStyle: prop(""),
  tag: prop(""),
  listType: prop("bullet"),
  start: prop(1),
  value: prop(1),
  checked: prop(null),
  url: prop(""),
  rel: prop(null),
  target: prop(null),
  title: prop(null),
  ids: prop([]),
};

const NO_PROPS: Record<string, unknown> = {};

/**
 * A Lexical node. Its `exportJSON()` is stored as:
 * - `type` in `y` and `version` in `v`.
 * - The common props of its kind in keys of their own (see `PROPS_OF`):
 *   `TextNode` (`detail` in `d`, `format` in `f`, `mode` in `m`, `style` in
 *   `s`), `ElementNode` (`direction`, `format` in `align`, `indent`,
 *   `textFormat`, `textStyle`), and the props of the core elements (heading,
 *   list, list item, link, mark). Two people who change two props of a node
 *   both keep theirs.
 * - `j`: the other props (of custom nodes), if any. A document written
 *   before the keys has the whole JSON here, and it is read as it is.
 * - `t`: the text of a `TextNode`, so that the edits of several people to
 *   the same text node all stay (see `text()`).
 */
export const LexicalDocNode = defineNode({
  type: "l",
  state: {
    t: text(),
    y: string("text"),
    ...PROPS,
    j: defineState({ fromJSON: (json) => (isRecord(json) ? json : NO_PROPS) }),
    v: number(1),
  },
});

type LexicalDocNode = DocNode<typeof LexicalDocNode>;

/** A prop of the JSON, its key, and whether the JSON has it when it is the default. */
type Split = readonly [prop: string, key: keyof typeof PROPS, always: boolean];

const LINK: Split[] = [
  ["url", "url", true],
  ["rel", "rel", true],
  ["target", "target", true],
  ["title", "title", true],
];

/**
 * The props of the core nodes, as their `exportJSON()` writes them. An
 * element writes `textFormat` and `textStyle` only when they are not the
 * default, a paragraph always; a list item writes `checked` only in a check
 * list.
 */
const PROPS_OF = {
  text: [
    ["detail", "d", true],
    ["format", "f", true],
    ["mode", "m", true],
    ["style", "s", true],
  ],
  element: [
    ["direction", "direction", true],
    ["format", "align", true],
    ["indent", "indent", true],
    ["textFormat", "textFormat", false],
    ["textStyle", "textStyle", false],
  ],
  other: [],
} satisfies Record<Kind, Split[]>;

const ELEMENT_PROPS_OF: Record<string, Split[] | undefined> = {
  paragraph: [
    ["textFormat", "textFormat", true],
    ["textStyle", "textStyle", true],
  ],
  heading: [["tag", "tag", true]],
  list: [
    ["listType", "listType", true],
    ["start", "start", true],
    ["tag", "tag", true],
  ],
  listitem: [
    ["value", "value", true],
    ["checked", "checked", false],
  ],
  link: LINK,
  autolink: LINK,
  mark: [["ids", "ids", true]],
};

type Kind = "text" | "element" | "other";

const splitsCache: Record<Kind, Map<string, Map<string, Split>>> = {
  text: new Map(),
  element: new Map(),
  other: new Map(),
};

/** The props of a node of `kind` and `type` that have a key of their own. */
function splitsOf(kind: Kind, type: string) {
  let splits = splitsCache[kind].get(type);
  if (!splits) {
    splits = new Map();
    const own = kind === "element" ? ELEMENT_PROPS_OF[type] : undefined;
    for (const split of [...PROPS_OF[kind], ...(own ?? [])])
      splits.set(split[0], split);
    splitsCache[kind].set(type, splits);
  }
  return splits;
}

/** A new Lexical node from its DocNode (see `$serializedOf`). */
export function $createLexicalNode(docNode: LexicalDocNode) {
  return $parseSerializedNode($serializedOf(docNode));
}

/** Updates a Lexical node from its DocNode (see `$serializedOf`). */
export function $updateLexicalNode(
  lexicalNode: LexicalNode,
  docNode: LexicalDocNode,
) {
  lexicalNode.getWritable().updateFromJSON($serializedOf(docNode));
}

/**
 * The node's JSON as Lexical reads it (see `LexicalDocNode`): the props of
 * its keys, the text of `t` for a `TextNode`, and `j` over them. Lexical
 * creates a text node with its text: setting the text afterwards would make
 * Lexical write the node twice.
 */
function $serializedOf(docNode: LexicalDocNode) {
  const { state } = docNode;
  const j = state.j.get();
  const type = typeof j.type === "string" ? j.type : state.y.get();
  const version = typeof j.version === "number" ? j.version : state.v.get();
  const kind = $kindOf(type);
  const json: SerializedLexicalNode & Record<string, unknown> = {
    type,
    version,
  };
  if (kind === "element") json.children = [];
  for (const [prop, key, always] of splitsOf(kind, type).values()) {
    const value = state[key].get();
    if (always || value !== PROPS[key].fromJSON(undefined)) json[prop] = value;
  }
  if (kind === "text") json.text = state.t.get();
  return Object.assign(json, j);
}

/** Whether nodes of `type` are text nodes or elements in the current editor. */
function $kindOf(type: string): Kind {
  const klass = getRegisteredNode($getEditor(), type)?.klass;
  if (klass === TextNode || klass?.prototype instanceof TextNode) return "text";
  if (klass?.prototype instanceof ElementNode) return "element";
  return "other";
}

/**
 * Writes the JSON of a Lexical node of `kind` into its DocNode, but not its
 * text (see `LexicalDocNode`): each prop that changed, and the other props
 * in `j`. Values that JSON cannot store are left out, as JSON.stringify
 * does (see `toJson`). A text node stored before `t` (its `j` has a `text`)
 * keeps its text in `j`: the last write wins, as before `t` (see
 * `writeLexicalNode`).
 *
 * Lexical can mark nodes dirty while initializing plugins even when their
 * serialized content did not change. Those updates write nothing: during
 * stale-while-revalidate, a redundant local state operation could overwrite
 * newer server content. A document written before the keys moves its props
 * to them only with a real change.
 */
export function writeLexicalJson(
  docNode: LexicalDocNode,
  json: SerializedLexicalNode & Record<string, unknown>,
  kind: Kind,
) {
  const { state } = docNode;
  const splits = splitsOf(kind, json.type);
  const j = state.j.get();
  const textInJ = kind === "text" && Object.hasOwn(j, "text");
  const rest: Record<string, Json> = {};
  for (const [name, value] of Object.entries(json)) {
    if (
      name === "type" ||
      name === "version" ||
      splits.has(name) ||
      (kind === "text" && name === "text" && !textInJ) ||
      (kind === "element" && name === "children")
    )
      continue;
    const stored = toJson(value);
    if (stored !== undefined) rest[name] = stored;
  }
  const valueOf = (name: string, key: keyof typeof PROPS) => {
    const stored = toJson(json[name]);
    return stored === undefined ? PROPS[key].fromJSON(undefined) : stored;
  };
  // The value the DocNode has: `j` holds the old documents' props.
  const current = (name: string, value: unknown) =>
    Object.hasOwn(j, name) ? j[name] : value;
  let changed =
    current("type", state.y.get()) !== json.type ||
    current("version", state.v.get()) !== json.version;
  for (const [name, key] of splits.values())
    changed ||= !equalJson(current(name, state[key].get()), valueOf(name, key));
  if (!changed) {
    const old: Record<string, unknown> = {};
    for (const name in j)
      if (
        name !== "type" &&
        name !== "version" &&
        name !== "children" &&
        !splits.has(name)
      )
        old[name] = j[name];
    if (equalJson(old, rest)) return;
  }
  if (state.y.get() !== json.type) state.y.set(json.type);
  if (state.v.get() !== json.version) state.v.set(json.version);
  for (const [name, key] of splits.values()) {
    const value = valueOf(name, key);
    if (!equalJson(state[key].get(), value)) state[key].set(value);
  }
  if (!equalJson(j, rest)) state.j.set(rest);
}

/**
 * `value` as JSON stores it: without the `undefined` props of its objects,
 * and `null` for an `undefined` in an array, as JSON.stringify does.
 * `undefined` for a value JSON cannot store (`undefined`, a function, a
 * symbol, a bigint).
 */
function toJson(value: unknown): Json | undefined {
  if (value === null || typeof value === "string" || typeof value === "boolean")
    return value;
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (Array.isArray(value)) return value.map((item) => toJson(item) ?? null);
  if (typeof value !== "object") return undefined;
  const object: Record<string, Json> = {};
  for (const [name, item] of Object.entries(value)) {
    const stored = toJson(item);
    if (stored !== undefined) object[name] = stored;
  }
  return object;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Whether two JSON values are the same. Objects are compared by their
 * props, so the order of their keys does not make a false difference.
 */
function equalJson(left: unknown, right: unknown): boolean {
  if (Object.is(left, right)) return true;
  if (Array.isArray(left) || Array.isArray(right))
    return (
      Array.isArray(left) &&
      Array.isArray(right) &&
      left.length === right.length &&
      left.every((value, index) => equalJson(value, right[index]))
    );
  if (!isRecord(left) || !isRecord(right)) return false;
  const leftKeys = Object.keys(left);
  return (
    leftKeys.length === Object.keys(right).length &&
    leftKeys.every(
      (key) => Object.hasOwn(right, key) && equalJson(left[key], right[key]),
    )
  );
}

export function createLexicalDocNodeConfig(
  config?: Omit<Partial<DocConfig>, "extensions">,
): DocConfig {
  return {
    type: "docnode-lexical",
    ...config,
    extensions: [{ nodes: [LexicalDocNode] }],
  };
}
