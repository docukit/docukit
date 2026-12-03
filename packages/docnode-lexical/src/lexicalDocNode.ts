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
  type LexicalNode,
  type SerializedPartialNode,
} from "lexical";

const NO_PROPS: Record<string, unknown> = {};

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
 * - `j`: the whole JSON of a node of a document written before the props had
 *   keys. It keeps it there (see `writeLexicalJson`).
 */
export const LexicalDocNode = defineNode({
  type: "l",
  state: {
    t: text(),
    y: string("text"),
    j: defineState({ fromJSON: (json) => (isRecord(json) ? json : NO_PROPS) }),
    // `unknown`: the immutable type of any JSON is too deep for TypeScript.
    // The values are JSON (see `toJson`), and `null` is the default.
    p: dynamicKeys(defineState({ fromJSON: (json): unknown => json ?? null })),
  },
});

type LexicalDocNode = DocNode<typeof LexicalDocNode>;

/** The keys of `LexicalDocNode` that are not props. */
const OWN_KEYS = new Set(["t", "y", "j"]);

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
    Array.isArray(value) &&
    (value.length === 0 || (value.length === 1 && isList(value[0])))
  )
    return [value];
  return value;
}

/** The value of a stored value (see `storedValue`). */
function valueOf(stored: Json): Json {
  if (!Array.isArray(stored)) return stored;
  if (stored.length === 0) return null;
  return stored.length === 1 && isList(stored[0]) ? stored[0] : stored;
}

const isList = (value: Json | undefined) => Array.isArray(value);

/** A new Lexical node from its DocNode (see `$serializedOf`). */
export function $createLexicalNode(docNode: LexicalDocNode) {
  return $parseSerializedNode($serializedOf(docNode));
}

/** Updates a Lexical node from its DocNode (see `$serializedOf`). */
export function $updateLexicalNode(
  lexicalNode: LexicalNode,
  docNode: LexicalDocNode,
) {
  const json = $serializedOf(docNode);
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
  const { state } = docNode;
  const j = state.j.get();
  if (isLegacy(j)) {
    if (Object.hasOwn(j, "text") || !$isTextType(j.type)) return { ...j };
    return { ...j, text: state.t.get() };
  }
  const json = propsOf(docNode);
  if ($isTextType(json.type)) json.text = state.t.get();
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

/** Whether `j` is the whole JSON of a node (see `LexicalDocNode`). */
function isLegacy(
  j: Record<string, unknown>,
): j is Record<string, unknown> & { type: string } {
  return typeof j.type === "string";
}

/**
 * Whether a DocNode is in the old form, with its whole JSON in `j` (see
 * `writeLexicalJson`).
 */
export function isLegacyNode(docNode: LexicalDocNode) {
  return isLegacy(docNode.state.j.get());
}

/**
 * Whether a text node has the props of a DocNode, all but its text: the
 * letters that move between them keep their format (see `letterMoves.ts`).
 */
export function $hasTextPropsOf(textNode: TextNode, docNode: LexicalDocNode) {
  const j = docNode.state.j.get();
  const legacy = isLegacy(j);
  const stored: Record<string, unknown> = legacy ? j : propsOf(docNode);
  const json: Record<string, unknown> = textNode.exportJSON(!legacy);
  for (const name of new Set([...Object.keys(json), ...Object.keys(stored)])) {
    if (name === "text" || name === "version") continue;
    // A node of an old document has the props of its time.
    if (legacy && !(Object.hasOwn(json, name) && Object.hasOwn(stored, name)))
      continue;
    if (!equalJson(toJson(json[name]), toJson(stored[name]))) return false;
  }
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
 * compact JSON. Values that JSON cannot store are left out, as
 * JSON.stringify does (see `toJson`).
 *
 * A node of a document written before the props had keys (its `j` has the
 * `type`) keeps writing its whole JSON in `j`, as before: the last write
 * wins. A text node stored before `t` (its `j` has a `text`) also keeps its
 * text there (see `writeLexicalNode`). Moving the props to keys with the
 * first change would copy every prop: the copy of a prop another person
 * changed at the same time would undo that change.
 *
 * Lexical can mark nodes dirty while initializing plugins even when their
 * serialized content did not change. Those updates write nothing: during
 * stale-while-revalidate, a redundant local state operation could overwrite
 * newer server content.
 */
export function writeLexicalJson(
  docNode: LexicalDocNode,
  lexicalNode: LexicalNode,
) {
  const { state } = docNode;
  const j = state.j.get();
  if (isLegacy(j)) {
    const textInJ = Object.hasOwn(j, "text");
    const whole: Record<string, Json> = {};
    for (const [name, value] of Object.entries(lexicalNode.exportJSON())) {
      const stored = toJson(value);
      if (stored !== undefined && (name !== "text" || textInJ))
        whole[name] = stored;
    }
    if (!equalJson(j, whole)) state.j.set(whole);
    return;
  }
  const json = lexicalNode.exportJSON(true);
  if (state.y.get() !== json.type) state.y.set(json.type);
  const props = new Map<string, Json>();
  for (const [name, value] of Object.entries(json)) {
    if (name === "type" || name === "children" || name === "$slots") continue;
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
