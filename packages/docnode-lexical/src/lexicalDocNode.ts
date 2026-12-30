import {
  defineNode,
  defineState,
  string,
  text,
  type Doc,
  type DocConfig,
  type DocNode,
  type Json,
} from "@docukit/docnode";
import {
  $getEditor,
  $getRoot,
  $isTextNode,
  $parseSerializedNode,
  getRegisteredNode,
  TextNode,
  type ElementNode,
  type LexicalNode,
  type SerializedPartialNode,
} from "lexical";

import { $shownType } from "./view.js";

/**
 * A Lexical node, stored from its compact JSON (`exportJSON(true)`), which
 * leaves out each prop at its default (parsing restores it):
 * - `k`: its `type` (`text` is the default).
 * - `t`: the text of a `TextNode`, so that the edits of several people to
 *   the same text node all stay (see `text()`).
 * - `additionalState`: each other prop under its own name (see
 *   `keyOfProp`), and each NodeState key as `$` and its name. Two people who change two props, or
 *   two NodeState keys, of a node both keep theirs. Nothing here knows the
 *   props of a node: custom nodes and NodeState sync the same way.
 */
export const LexicalDocNode = defineNode({
  type: "l",
  state: { t: text(), k: string("text") },
  // `unknown`: the immutable type of any JSON is too deep for TypeScript.
  // The values are JSON (see `toJson`), and `null` is the default.
  additionalState: defineState({ fromJSON: (json): unknown => json ?? null }),
});

type LexicalDocNode = DocNode<typeof LexicalDocNode>;

/**
 * The key of `additionalState` that says that the node is absorbed in the one
 * that it is in (see `$isAbsorbed`).
 */
export const ABSORBED = "~";

/** The keys of `LexicalDocNode` that are not props. */
const OWN_KEYS = new Set(["t", "k", ABSORBED]);

/**
 * The key of a prop: its name, or `_` and its name for a name that is one of
 * the node's own keys (see `OWN_KEYS`), that starts with `_` or `$`, or that
 * every object has (`constructor`).
 */
function keyOfProp(name: string) {
  return OWN_KEYS.has(name) ||
    name.startsWith("_") ||
    name.startsWith("$") ||
    name in Object.prototype
    ? `_${name}`
    : name;
}

/** The JSON a prop or NodeState key reads from (see `keyOfProp`). */
function placeOf(key: string): [state: boolean, name: string] {
  if (key.startsWith("$")) return [true, key.slice(1)];
  return [false, key.startsWith("_") ? key.slice(1) : key];
}

/**
 * A value as `additionalState` stores it. `null` is a prop at its default, which compact
 * JSON leaves out: a `null` that is not the default is `[]`, and a list that
 * could be read as one of those (`[]`, or one list) is in a list of its own.
 */
function storedValue(value: Json): Json {
  if (value === null) return [];
  if (
    isList(value) &&
    (value.length === 0 || (value.length === 1 && isList(value[0])))
  )
    return [value];
  return value;
}

/** The value of a stored value (see `storedValue`). */
function valueOf(stored: Json): Json {
  if (!isList(stored)) return stored;
  if (stored.length === 0) return null;
  return stored.length === 1 && isList(stored[0]) ? stored[0] : stored;
}

const isList = (value: Json | undefined): value is readonly Json[] =>
  Array.isArray(value);

/** A new Lexical node from its DocNode (see `$serializedOf`). */
export function $createLexicalNode(docNode: LexicalDocNode) {
  return $parseSerializedNode($serializedOf(docNode));
}

/** Updates a Lexical node from its DocNode (see `$serializedOf`). */
export function $updateLexicalNode(
  lexicalNode: LexicalNode,
  docNode: LexicalDocNode,
) {
  // A flat NodeState key at its default is left out: Lexical resets every
  // NodeState key it knows to its default before it reads the JSON.
  const json = $serializedOf(docNode);
  // Any other level, also none, would move it to another list.
  if ($isListItem(lexicalNode)) json.indent = lexicalNode.getIndent();
  lexicalNode.getWritable().updateFromJSON(json);
}

/**
 * Whether a node is a list item of Lexical (or extends it). Its level is
 * where it is: `getIndent` counts the lists around it, and `setIndent` moves
 * it. The document has its place, so it does not store its `indent`: when two
 * people indent items at the same time, it would say another level.
 */
function $isListItem(node: LexicalNode): node is ElementNode {
  const klass = getRegisteredNode($getEditor(), "listitem")?.klass;
  return klass !== undefined && node instanceof klass;
}

/**
 * The node's JSON as Lexical reads it (see `LexicalDocNode`). Lexical
 * creates a text node with its text: setting the text afterwards would make
 * Lexical write the node twice.
 */
function $serializedOf(docNode: LexicalDocNode): SerializedPartialNode {
  const type = $shownType(docNode);
  // One that shows with another type has none of the props of that one.
  const json: SerializedPartialNode =
    type === docNode.state.k.get()
      ? propsOf(docNode.additionalState, type)
      : { type };
  if ($isTextType(json.type)) json.text = docNode.state.t.get();
  else json.children = [];
  return json;
}

/**
 * The JSON of a DocNode, without its text or children. Each value is a copy
 * (see `toJson`): Lexical can keep it, and change it.
 */
function propsOf(
  props: LexicalDocNode["additionalState"],
  type: string,
): SerializedPartialNode {
  const json: SerializedPartialNode = { type };
  let nodeState: Record<string, Json> | undefined;
  for (const key of props.keys()) {
    if (key === ABSORBED) continue;
    const [inState, name] = placeOf(key);
    const value = valueOf(toJson(props.get(key)) ?? null);
    setOwn(inState ? (nodeState ??= {}) : json, name, value);
  }
  if (nodeState) json.$ = nodeState;
  return json;
}

/** Lexical owns the root. Update it in place without replacing its children. */
export function $updateLexicalRoot(root: DocNode) {
  $getRoot()
    .getWritable()
    .updateFromJSON(propsOf(root.additionalState, "root"));
}

/**
 * Sets `name` of `object` as a prop of its own: `object.__proto__ = value`
 * would set its prototype instead.
 */
function setOwn(object: Record<string, unknown>, name: string, value: Json) {
  if (name !== "__proto__") object[name] = value;
  else
    Object.defineProperty(object, name, {
      value,
      writable: true,
      enumerable: true,
      configurable: true,
    });
}

/** Whether a text node has the props of a DocNode, all but its text. */
export function $hasTextPropsOf(textNode: TextNode, docNode: LexicalDocNode) {
  const { text: _, ...props } = textNode.exportJSON(true);
  return equalJson(
    toJson(props),
    propsOf(docNode.additionalState, docNode.state.k.get()),
  );
}

/** Whether nodes of `type` are `TextNode`s in the current editor. */
export function $isTextType(type: string) {
  const klass = getRegisteredNode($getEditor(), type)?.klass;
  return klass === TextNode || klass?.prototype instanceof TextNode;
}

/**
 * Writes the compact JSON of a Lexical node (`exportJSON(true)`) into its
 * DocNode, but not the text of a `TextNode` (see `LexicalDocNode`): each
 * prop and NodeState key that changed. Values that JSON cannot store are
 * left out, as JSON.stringify does (see `toJson`).
 *
 * Lexical can mark nodes dirty while initializing plugins even when their
 * serialized content did not change. Those updates write nothing: during
 * stale-while-revalidate, a redundant local state operation could overwrite
 * newer server content.
 */
export function $writeLexicalJson(
  docNode: LexicalDocNode,
  lexicalNode: LexicalNode,
  json: SerializedPartialNode,
  $jsonBefore: JsonBefore,
) {
  const { state } = docNode;
  const isRetyped = state.k.get() !== json.type;
  if (isRetyped) state.k.set(json.type);
  if ($isListItem(lexicalNode)) delete json.indent;
  $writeProps(
    docNode.additionalState,
    lexicalNode,
    json,
    isRetyped ? () => undefined : $jsonBefore,
  );
}

/** The compact JSON of a node before the update, if it was in the editor. */
type JsonBefore = () => SerializedPartialNode | undefined;

/**
 * Writes the props of `json`, and removes the ones that it does not have. A
 * prop that the class of the node does not know stays: a newer version of the
 * app wrote it (see `$knownKeys`). Without a JSON before, none stays: the ones
 * of another type are not of this one.
 */
export function $writeProps(
  additional: LexicalDocNode["additionalState"],
  lexicalNode: LexicalNode,
  json: SerializedPartialNode,
  $jsonBefore: JsonBefore,
) {
  const isText = $isTextNode(lexicalNode);
  const props = new Map<string, Json>();
  for (const [name, value] of Object.entries(json)) {
    if (name === "type" || name === "children" || name === "$slots") continue;
    if (name === "text" && isText) continue;
    if (name === "$") {
      if (isRecord(value))
        for (const [key, item] of Object.entries(value)) {
          const stored = toJson(item);
          if (stored !== undefined) props.set(`$${key}`, storedValue(stored));
        }
      continue;
    }
    const stored = toJson(value);
    if (stored !== undefined) props.set(keyOfProp(name), storedValue(stored));
  }
  for (const [key, value] of props)
    if (!equalJson(additional.get(key), value)) additional.set(key, value);
  const missing = [...additional.keys()].filter(
    (key) => !props.has(key) && key !== ABSORBED,
  );
  if (missing.length === 0) return;
  const known = $knownKeys(lexicalNode, $jsonBefore());
  for (const key of missing)
    // Lexical keeps the keys of `$` that it does not know.
    if (!known || known.has(key) || key.startsWith("$"))
      additional.set(key, null);
}

/**
 * The keys of the props that the class of a node knows: the ones of its whole
 * JSON (compact JSON leaves out a prop at its default), and the ones that it
 * wrote before the update (a class can leave out a prop that it does not
 * have). `undefined`, for all, if the node was not in the editor then.
 */
function $knownKeys(
  lexicalNode: LexicalNode,
  before: SerializedPartialNode | undefined,
) {
  if (!before) return undefined;
  const names = [
    ...Object.keys(lexicalNode.exportJSON()),
    ...Object.keys(before),
  ];
  return new Set(names.map(keyOfProp));
}

/**
 * `value` as JSON stores it, a copy made with JSON.stringify and JSON.parse:
 * a Date is its ISO string, a hole in a list is `null`, and every prop is
 * the object's own, `__proto__` too. `undefined` for a value JSON cannot
 * store (`undefined`, a function, a symbol, a bigint): in a list it is
 * `null`, and an object leaves it out, as JSON.stringify does.
 */
function toJson(value: unknown): Json | undefined {
  const text = JSON.stringify(value, withoutBigInts);
  return text === undefined ? undefined : parseJson(text);
}

/** JSON.stringify writes no bigint, as it writes no function or symbol. */
const withoutBigInts = (_name: string, value: unknown) =>
  typeof value === "bigint" ? undefined : value;

const parseJson: (text: string) => Json = JSON.parse;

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

// Check the factory's registration before Lexical clears the editor. A
// document can be bound more than once, including after a React remount.
const lexicalDocs = new WeakSet<Doc>();

export function assertLexicalConfig(doc: Doc) {
  if (!lexicalDocs.has(doc))
    throw new Error(
      "Missing Lexical root configuration. Use createLexicalDocNodeConfig({ type, mode: ordered() }).",
    );
}

/**
 * Configure both the root and its children for syncLexicalWithDoc and
 * DocNodePlugin. `mode` is required, as in `DocConfig`.
 */
export function createLexicalDocNodeConfig(
  config: Omit<Partial<DocConfig>, "extensions" | "mode"> &
    Pick<DocConfig, "mode">,
): DocConfig {
  // DocNode reserves the document type for the root. Lexical already knows
  // its type and it cannot hold text, so only its props need storage.
  // A call written for 0.5, or in JavaScript, may give no config: `Doc` then
  // says that it needs a mode.
  const type = config?.type ?? "docnode-lexical";
  const root = defineNode({
    type,
    additionalState: LexicalDocNode.additionalState,
  });
  return {
    ...config,
    type,
    extensions: [
      {
        nodes: [LexicalDocNode, root],
        register(doc) {
          if (doc.root.type === type) lexicalDocs.add(doc);
        },
      },
    ],
  };
}
