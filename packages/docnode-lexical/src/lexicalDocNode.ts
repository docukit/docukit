import {
  defineNode,
  defineState,
  text,
  type DocConfig,
  type DocNode,
} from "@docukit/docnode";
import {
  $getEditor,
  $parseSerializedNode,
  getRegisteredNode,
  TextNode,
  type LexicalNode,
  type SerializedLexicalNode,
} from "lexical";

/**
 * A Lexical node. `j` is its `exportJSON()`; a `TextNode` keeps its text in
 * `t` instead, so that the edits of several people to the same text node all
 * stay (see `text()`).
 */
export const LexicalDocNode = defineNode({
  type: "l",
  state: {
    j: defineState({
      fromJSON: (json) =>
        (json ?? {}) as SerializedLexicalNode & { [key: string]: unknown },
    }),
    t: text(),
  },
});

/** A new Lexical node from its DocNode (see `$serializedOf`). */
export function $createLexicalNode(docNode: DocNode<typeof LexicalDocNode>) {
  return $parseSerializedNode($serializedOf(docNode));
}

/** Updates a Lexical node from its DocNode (see `$serializedOf`). */
export function $updateLexicalNode(
  lexicalNode: LexicalNode,
  docNode: DocNode<typeof LexicalDocNode>,
) {
  lexicalNode.getWritable().updateFromJSON($serializedOf(docNode));
}

/**
 * The node's JSON as Lexical reads it: `j`, and for a `TextNode` the text of
 * `t`. A `j` that has a `text` of its own (a document written before `t`) is
 * read as it is. Only a text node's JSON is copied to add the text, and
 * Lexical creates it with its text: setting the text afterwards would make
 * Lexical write the node twice.
 */
function $serializedOf(docNode: DocNode<typeof LexicalDocNode>) {
  const json = docNode.state.j.get();
  if (Object.hasOwn(json, "text") || !$isTextType(json.type)) return json;
  return { ...json, text: docNode.state.t.get() };
}

/** Whether nodes of `type` are `TextNode`s in the current editor. */
function $isTextType(type: string) {
  const klass = getRegisteredNode($getEditor(), type)?.klass;
  return (
    klass !== undefined &&
    (klass === TextNode || klass.prototype instanceof TextNode)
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
