import {
  defineNode,
  defineState,
  Doc,
  ordered,
  string,
  text,
  type DocNode,
  type JsonDoc,
  type NodeIdGenerator,
} from "@docukit/docnode";
import { _INTERNAL_jsonOfProps as jsonOfProps } from "@docukit/docnode-lexical/internal";
import type { CreateEditorArgs } from "lexical";
import { fromV05Json } from "../docnode/v05Json.js";
import { convertLexical, type OldNode } from "./convertLexical.js";

/** The value of each prop, by its key (see `propsOfJson` of docnode-lexical). */
const additionalState = defineState({
  fromJSON: (json): unknown => json ?? null,
});

/** A Lexical node in 0.5: its type, its text if it is one, and its props. */
const V05Node = defineNode({
  type: "l",
  state: { t: text(), k: string("text") },
  additionalState,
});

/**
 * Converts a document saved by `@docukit/docnode-lexical` 0.5 (its
 * `doc.toJSON()`) to the current format, ready for `Doc.fromJSON` with
 * `createLexicalDocNodeConfig`. In 0.5, each text of a format was a node; now
 * a line is one text. Its nodes take new ids. Do not call `fromV05Json` first:
 * this does it too.
 *
 * Unlike `fromV05Json`, convert each document only once: a converted document
 * looks like one of 0.5.
 *
 * `options.id` is the id of the document. As in `fromLegacyLexicalJson`,
 * `options.nodes` must have the class of each Lexical node that it uses, and
 * `options.nodeIdGenerator` is the one of the app's config, if it has one.
 *
 * Operations of 0.5 are not converted: apply every pending operation to the
 * stored document, with 0.5, before converting it.
 *
 * @throws if a Lexical node's class is not in `options.nodes`, or if
 * `options.nodeIdGenerator` gives an id again.
 *
 * @example
 * ```ts
 * const json = fromV05LexicalJson(stored, { id, nodes: [HeadingNode] });
 * const doc = Doc.fromJSON(
 *   { ...createLexicalDocNodeConfig({ mode: ordered() }), id },
 *   json,
 * );
 * ```
 */
export function fromV05LexicalJson(
  json: JsonDoc,
  {
    id,
    nodes,
    nodeIdGenerator,
  }: {
    id: string;
    nodes: NonNullable<CreateEditorArgs["nodes"]>;
    nodeIdGenerator?: NodeIdGenerator;
  },
): JsonDoc {
  const [type] = json;
  const root = defineNode({ type, additionalState });
  const generator = nodeIdGenerator ? { nodeIdGenerator } : {};
  const doc = Doc.fromJSON(
    {
      ...generator,
      id,
      type,
      mode: ordered(),
      extensions: [{ nodes: [root, V05Node] }],
    },
    fromV05Json(json),
  );
  return convertLexical({
    ...generator,
    id,
    type,
    nodes,
    root: jsonOfProps("root", Object.entries(doc.root.toJSON()[2])),
    children: () => childrenOf(doc.root),
  });
}

function childrenOf(parent: DocNode) {
  const children: OldNode[] = [];
  parent.children().forEach((node) => {
    if (!node.is(V05Node)) return;
    const { t, k } = node.state;
    const props = Object.entries(node.toJSON()[2]).filter(
      ([key]) => key !== "t" && key !== "k",
    );
    const json = jsonOfProps(k.get(), props);
    if (t.length > 0) json.text = t.get();
    children.push({ id: node.id, json, children: childrenOf(node) });
  });
  return children;
}
