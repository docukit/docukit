import {
  defineNode,
  defineState,
  text,
  type DocConfig,
  type DocNode,
} from "@docukit/docnode";
import {
  $isTextNode,
  $parseSerializedNode,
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

/** A new Lexical node from its DocNode (see `$readLexicalNode`). */
export function $createLexicalNode(docNode: DocNode<typeof LexicalDocNode>) {
  const json = docNode.state.j.get();
  return $setText($parseSerializedNode(json), json, docNode);
}

/** Updates a Lexical node from its DocNode (see `$readLexicalNode`). */
export function $updateLexicalNode(
  lexicalNode: LexicalNode,
  docNode: DocNode<typeof LexicalDocNode>,
) {
  const json = docNode.state.j.get();
  $setText(lexicalNode.getWritable().updateFromJSON(json), json, docNode);
}

/**
 * Lexical reads a node from `j`, and a `TextNode` then takes the text of
 * `t`; a `j` that has a `text` of its own (a document written before `t`)
 * is read as it is. Setting the text after the rest, rather than reading a
 * copy of `j` with it, saves a copy of every node on load.
 */
function $setText(
  lexicalNode: LexicalNode,
  json: SerializedLexicalNode,
  docNode: DocNode<typeof LexicalDocNode>,
) {
  if ($isTextNode(lexicalNode) && !Object.hasOwn(json, "text"))
    lexicalNode.setTextContent(docNode.state.t.get());
  return lexicalNode;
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
