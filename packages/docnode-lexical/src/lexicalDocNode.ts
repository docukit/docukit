import {
  defineNode,
  defineState,
  dynamicKeys,
  string,
  text,
  type DocConfig,
  type DocNode,
  type Json,
} from "@docukit/docnode";
import {
  $getEditor,
  $isTextNode,
  $parseSerializedNode,
  getRegisteredNode,
  TextNode,
  type LexicalEditor,
  type LexicalNode,
  type SerializedPartialNode,
} from "lexical";

import type { ExcludedProperties } from "./types.js";

/**
 * A Lexical node, stored from its compact JSON (`exportJSON(true)`), which
 * leaves out each prop at its default (parsing restores it):
 * - `y`: its `type` (`text` is the default).
 * - `t`: the text of a `TextNode`, so that the edits of several people to
 *   the same text node all stay (see `text()`).
 * - `p`: each other prop under its own name (see `keyOfProp`), and each
 *   NodeState key as `$` and its name. Two people who change two props, or
 *   two NodeState keys, of a node both keep theirs. Nothing here knows the
 *   props of a node: custom nodes and NodeState sync the same way.
 */
export const LexicalDocNode = defineNode({
  type: "l",
  state: {
    t: text(),
    y: string("text"),
    // `unknown`: the immutable type of any JSON is too deep for TypeScript.
    // The values are JSON (see `toJson`), and `null` is the default.
    p: dynamicKeys(defineState({ fromJSON: (json): unknown => json ?? null })),
  },
});

type LexicalDocNode = DocNode<typeof LexicalDocNode>;

/** The keys of `LexicalDocNode` that are not props. */
const OWN_KEYS = new Set(["t", "y"]);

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
 * A value as `p` stores it. `null` is a prop at its default, which compact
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

/** The props each editor keeps for itself (see `ExcludedProperties`). */
const excludedOf = new WeakMap<LexicalEditor, ExcludedProperties>();

/** Sets the props an editor keeps for itself (see `ExcludedProperties`). */
export function setExcludedProperties(
  editor: LexicalEditor,
  excluded: ExcludedProperties | undefined,
) {
  if (excluded) excludedOf.set(editor, excluded);
  else excludedOf.delete(editor);
}

/** The props of a node that the current editor keeps for itself. */
function $excludedOf(node: LexicalNode) {
  const excluded = excludedOf.get($getEditor());
  if (excluded)
    for (const [klass, names] of excluded)
      if (node.constructor === klass) return names;
  return undefined;
}

/** A new Lexical node from its DocNode (see `$serializedOf`). */
export function $createLexicalNode(docNode: LexicalDocNode) {
  return $parseSerializedNode($serializedOf(docNode));
}

/**
 * Updates a Lexical node from its DocNode (see `$serializedOf`). The props
 * it keeps for itself keep their value (see `ExcludedProperties`).
 */
export function $updateLexicalNode(
  lexicalNode: LexicalNode,
  docNode: LexicalDocNode,
) {
  const json = $serializedOf(docNode);
  const excluded = $excludedOf(lexicalNode);
  if (excluded) {
    const own: Record<string, unknown> = lexicalNode.exportJSON(true);
    for (const name of excluded)
      if (Object.hasOwn(own, name)) json[name] = own[name];
  }
  // A flat NodeState key at its default is left out, and Lexical applies
  // one only when the JSON has it.
  const { sharedConfigMap, flatKeys } =
    getRegisteredNode($getEditor(), json.type)?.sharedNodeState ?? {};
  for (const key of flatKeys ?? []) {
    const config = sharedConfigMap?.get(key);
    if (config && !Object.hasOwn(json, key))
      json[key] = config.unparse(config.defaultValue);
  }
  lexicalNode.getWritable().updateFromJSON(json);
}

/**
 * The node's JSON as Lexical reads it (see `LexicalDocNode`). Lexical
 * creates a text node with its text: setting the text afterwards would make
 * Lexical write the node twice.
 */
export function $serializedOf(docNode: LexicalDocNode): SerializedPartialNode {
  const json = propsOf(docNode);
  if ($isTextType(json.type)) json.text = docNode.state.t.get();
  else json.children = [];
  return json;
}

/** The JSON of a DocNode that is not in `j`, without its text or children. */
function propsOf(docNode: LexicalDocNode): SerializedPartialNode {
  const { y, p } = docNode.state;
  const json: SerializedPartialNode = { type: y.get() };
  let nodeState: Record<string, Json> | undefined;
  for (const key of p.keys()) {
    const [inState, name] = placeOf(key);
    const value = valueOf(toJson(p.get(key)) ?? null);
    if (inState) (nodeState ??= {})[name] = value;
    else json[name] = value;
  }
  if (nodeState) json.$ = nodeState;
  return json;
}

/**
 * Whether a text node has the props of a DocNode, all but its text: the
 * letters that move between them keep their format (see `letterMoves.ts`).
 */
export function $hasTextPropsOf(textNode: TextNode, docNode: LexicalDocNode) {
  const stored: Record<string, unknown> = propsOf(docNode);
  const json: Record<string, unknown> = textNode.exportJSON(true);
  for (const name of new Set([...Object.keys(json), ...Object.keys(stored)]))
    if (name !== "text" && !equalJson(toJson(json[name]), toJson(stored[name])))
      return false;
  return true;
}

/** Whether nodes of `type` are `TextNode`s in the current editor. */
function $isTextType(type: string) {
  const klass = getRegisteredNode($getEditor(), type)?.klass;
  return klass === TextNode || klass?.prototype instanceof TextNode;
}

/**
 * Writes a Lexical node into its DocNode, but not its text (see
 * `LexicalDocNode`): each prop and NodeState key that changed, from its
 * compact JSON, but the props it keeps for itself (see
 * `ExcludedProperties`). Values that JSON cannot store are left out, as
 * JSON.stringify does (see `toJson`).
 *
 * Lexical can mark nodes dirty while initializing plugins even when their
 * serialized content did not change. Those updates write nothing: during
 * stale-while-revalidate, a redundant local state operation could overwrite
 * newer server content.
 */
export function $writeLexicalJson(
  docNode: LexicalDocNode,
  lexicalNode: LexicalNode,
) {
  const { state } = docNode;
  const json = lexicalNode.exportJSON(true);
  if (state.y.get() !== json.type) state.y.set(json.type);
  const excluded = $excludedOf(lexicalNode);
  const props = new Map<string, Json>();
  for (const [name, value] of Object.entries(json)) {
    if (name === "type" || name === "children" || name === "$slots") continue;
    if (excluded?.has(name)) continue;
    if (name === "text" && $isTextNode(lexicalNode)) continue;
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
  const { p } = state;
  for (const [key, value] of props)
    if (!equalJson(p.get(key), value)) p.set(key, value);
  for (const key of p.keys()) if (!props.has(key)) p.set(key, null);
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
