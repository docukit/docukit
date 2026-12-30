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
import { _INTERNAL_valuesOf as valuesOf } from "@docukit/docnode/internal";
import {
  $getEditor,
  $getRoot,
  $parseSerializedNode,
  getRegisteredNode,
  type ElementNode,
  type LexicalNode,
  type SerializedPartialNode,
} from "lexical";

import { equalJson, jsonOfProps, propsOfJson, toJson } from "./props.js";
import { $shownType } from "./view.js";

/**
 * A block of a Lexical document (a paragraph, a list, a rule), stored from its
 * compact JSON (`exportJSON(true)`), which leaves out each prop at its default
 * (parsing restores it):
 * - `k`: its `type` (`paragraph` is the default).
 * - `t`: its line, the letters of all of its text (see `letters.ts`). How they
 *   look (bold, in a link) is a key of the root (see `says.ts`).
 * - `additionalState`: each other prop under its own name, and each NodeState
 *   key as `$` and its name (see `propsOfJson`). Two people who change two
 *   props, or two NodeState keys, of a node both keep theirs. Nothing here
 *   knows the props of a node: custom nodes and NodeState sync the same way.
 */
export const LexicalDocNode = defineNode({
  type: "l",
  state: { t: text(), k: string("paragraph") },
  // `unknown`: the immutable type of any JSON is too deep for TypeScript.
  // The values are JSON (see `toJson`), and `null` is the default.
  additionalState: defineState({ fromJSON: (json): unknown => json ?? null }),
});

export type LexicalDocNode = DocNode<typeof LexicalDocNode>;

/**
 * How the keys of `additionalState` that are not props start. In a block, it is
 * the whole key, which says that it is absorbed in the one that it is in (see
 * `$isAbsorbed`). In the root, each one is a say (see `says.ts`).
 */
export const OWN_KEY = "~";

/** The props that the document has of a block, or of the root, by key. */
function propsOf(docNode: DocNode) {
  const props: [string, Json][] = [];
  for (const [key, value] of Object.entries(valuesOf(docNode))) {
    if (key === "t" || key === "k" || key.startsWith(OWN_KEY)) continue;
    // A copy: Lexical can keep it, and change it.
    const json = value === null ? undefined : toJson(value);
    if (json !== undefined) props.push([key, json]);
  }
  return props;
}

/** The JSON of a block as Lexical reads it (see `LexicalDocNode`). */
function $serializedOf(docNode: LexicalDocNode): SerializedPartialNode {
  const type = $shownType(docNode);
  // One that shows with another type has none of the props of that one.
  const props = type === docNode.state.k.get() ? propsOf(docNode) : [];
  return { ...jsonOfProps(type, props), children: [] };
}

/** A new Lexical node of a block, without what is in it. */
export function $createLexicalNode(docNode: LexicalDocNode) {
  return $parseSerializedNode($serializedOf(docNode));
}

/** Gives a Lexical node the props of its block, if it does not have them. */
export function $updateLexicalNode(
  lexicalNode: LexicalNode,
  docNode: LexicalDocNode,
) {
  const json = $serializedOf(docNode);
  // Any other level, also none, would move it to another list.
  const indent = $isListItem(lexicalNode) ? lexicalNode.getIndent() : 0;
  if (indent) json.indent = indent;
  return $updateProps(lexicalNode, json);
}

/** Lexical owns the root. Update it in place without replacing its children. */
export const $updateLexicalRoot = (root: DocNode) =>
  $updateProps($getRoot(), jsonOfProps("root", propsOf(root)));

/** Gives a node the props of `json`. Returns whether it had others. */
export function $updateProps(
  lexicalNode: LexicalNode,
  json: SerializedPartialNode,
) {
  const isSame = equalJson(
    Object.fromEntries(propsOfJson(lexicalNode.exportJSON(true))),
    Object.fromEntries(propsOfJson(json)),
  );
  // A flat NodeState key at its default is left out: Lexical resets every
  // NodeState key it knows to its default before it reads the JSON.
  if (!isSame) lexicalNode.getWritable().updateFromJSON(json);
  return !isSame;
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
 * Writes the compact JSON of a Lexical block (`exportJSON(true)`) into its
 * DocNode, but not what is in it: each prop and NodeState key that changed.
 *
 * Lexical can mark nodes dirty while initializing plugins even when their
 * serialized content did not change. Those updates write nothing: during
 * stale-while-revalidate, a redundant local state operation could overwrite
 * newer server content.
 */
export function $writeLexicalNode(
  docNode: LexicalDocNode,
  lexicalNode: LexicalNode,
  $jsonBefore: JsonBefore,
) {
  const { state } = docNode;
  const type = lexicalNode.getType();
  const isRetyped = state.k.get() !== type;
  if (isRetyped) state.k.set(type);
  $writeProps(docNode, lexicalNode, isRetyped ? () => undefined : $jsonBefore);
}

/** The compact JSON of a node before the update, if it was in the editor. */
type JsonBefore = () => SerializedPartialNode | undefined;

/**
 * Writes the props of a Lexical node, and removes the ones that it does not
 * have. A prop that its class does not know stays: a newer version of the
 * app wrote it (see `$knownKeys`). Without a JSON before, none stays: the ones
 * of another type are not of this one.
 */
export function $writeProps(
  docNode: DocNode,
  lexicalNode: LexicalNode,
  $jsonBefore: JsonBefore,
) {
  const additional: LexicalDocNode["additionalState"] = docNode.additionalState;
  const props = propsOfJson(lexicalNode.exportJSON(true));
  if ($isListItem(lexicalNode)) props.delete("indent");
  for (const [key, value] of props)
    if (!equalJson(additional.get(key), value)) additional.set(key, value);
  const missing = propsOf(docNode).filter(([key]) => !props.has(key));
  if (missing.length === 0) return;
  const known = $knownKeys(lexicalNode, $jsonBefore());
  for (const [key] of missing)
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
  return new Set([
    ...propsOfJson(lexicalNode.exportJSON()).keys(),
    ...propsOfJson(before).keys(),
  ]);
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
