import {
  defineNode,
  defineState,
  text,
  type DocConfig,
  type DocNode,
} from "@docukit/docnode";
import type { SerializedLexicalNode } from "lexical";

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

/**
 * The node's JSON as Lexical reads it: `j` with the text of `t`. A `j` that
 * has a `text` of its own (a node that is not a `TextNode`, or a document
 * written before `t`) is read as it is.
 */
export function serializedOf(docNode: DocNode<typeof LexicalDocNode>) {
  const json = docNode.state.j.get();
  return Object.hasOwn(json, "text")
    ? json
    : { ...json, text: docNode.state.t.get() };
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
