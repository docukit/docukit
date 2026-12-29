import {
  Doc,
  ordered,
  type JsonDoc,
  type NodeIdGenerator,
} from "@docukit/docnode";
import {
  createLexicalDocNodeConfig,
  syncLexicalWithDoc,
} from "@docukit/docnode-lexical";
import { createHeadlessEditor } from "@lexical/headless";
import {
  $getRoot,
  $isElementNode,
  $parseSerializedNode,
  getRegisteredNode,
  type CreateEditorArgs,
  type LexicalEditor,
  type LexicalNode,
  type SerializedPartialNode,
} from "lexical";
import type { LegacyJsonDoc } from "../docnode/legacyJson.js";

/**
 * Converts a document saved by `@docukit/docnode-lexical` 0.4 (its
 * `doc.toJSON()`) to the current format, ready for `Doc.fromJSON` with
 * `createLexicalDocNodeConfig`. The document keeps its id (the first item of
 * the legacy document, which the new format does not have), but its other
 * nodes take new ids.
 *
 * If a 0.4 extension saved the Lexical root's JSON in `j`, its properties
 * are restored too. The children always come from the document tree.
 *
 * It opens the document in a headless Lexical editor bound to an empty
 * document, so `options.nodes` must have the class of each Lexical node the
 * document uses, as the app's editor registers them (`HeadingNode`,
 * `ListNode`, custom nodes...).
 *
 * The nodes go in as they were saved: Lexical's transforms (which merge two
 * lists next to each other, for example) do not run. With a custom
 * `nodeIdGenerator`, pass it in `options`, as in the app's config: it checks
 * the document id and, with `allNodes: true`, makes the ids of the other
 * nodes.
 *
 * Operations of the old version are not converted: apply every pending
 * operation to the stored document before converting it.
 *
 * @throws if the stored root is invalid, a Lexical node's class is not in
 * `options.nodes`, or if `options.nodeIdGenerator` gives an id again.
 *
 * @example
 * ```ts
 * const json = fromLegacyLexicalJson(stored, { nodes: [HeadingNode] });
 * const doc = Doc.fromJSON(
 *   { ...createLexicalDocNodeConfig({ mode: ordered() }), id: stored[0] },
 *   json,
 * );
 * ```
 */
export function fromLegacyLexicalJson(
  legacy: LegacyJsonDoc,
  options: {
    nodes: NonNullable<CreateEditorArgs["nodes"]>;
    nodeIdGenerator?: NodeIdGenerator;
  },
): JsonDoc {
  const [id, type, state, children = []] = legacy;
  const root = legacyRoot(state.j);
  const { nodes: classes, ...config } = options;
  const editor = createHeadlessEditor({
    nodes: classes,
    // Thrown, not logged: a node that does not load would be lost.
    onError: (error) => {
      throw error;
    },
  });
  const nodes = children.map((child) => legacyNode(editor, child));
  // Documents of older versions are all of the ordered mode.
  const doc = new Doc(
    createLexicalDocNodeConfig({ ...config, id, type, mode: ordered() }),
  );
  // Bound first: the binding makes the editor match the document, which is
  // empty. The nodes then go into the document as the editor writes them.
  const unbind = syncLexicalWithDoc(editor, doc);
  editor.update(
    () => {
      $getRoot()
        .updateFromJSON(root)
        .append(...nodes.map($lexicalNode));
    },
    { discrete: true, skipTransforms: true },
  );
  unbind();
  doc.forceCommit();
  // A generator that gives an id again (one that starts over, for example)
  // makes a document that `Doc.fromJSON` cannot load: it throws here, before
  // the app saves it.
  const ids = new Set([doc.root.id]);
  doc.root.descendants().forEach(({ id: nodeId }) => {
    if (ids.has(nodeId))
      throw new Error(
        `The nodeIdGenerator gave the id '${nodeId}' to two nodes: it must not give an id again, nor the document id.`,
      );
    ids.add(nodeId);
  });
  return doc.toJSON();
}

function legacyRoot(value: string | undefined) {
  if (value === undefined) return {};
  let root: unknown;
  try {
    root = parseJson(value);
  } catch {
    // A syntax error can quote part of the document.
    throw new Error("Invalid Lexical root");
  }
  if (!isRecord(root) || (root.type !== undefined && root.type !== "root"))
    throw new Error("Invalid Lexical root");
  return root;
}

/** A node of the legacy document: its Lexical JSON, and its children. */
type LegacyNode = {
  id: string;
  json: SerializedPartialNode;
  children: LegacyNode[];
};

/**
 * The legacy node of `[id, type, state, children]`: its JSON (`j`) without
 * the children, which are the DocNode children, as 0.4 loaded them.
 */
function legacyNode(
  editor: LexicalEditor,
  [id, type, state, children = []]: LegacyJsonDoc,
): LegacyNode {
  const json: unknown = state.j === undefined ? {} : parseJson(state.j);
  if (type !== "l" || !isRecord(json) || typeof json.type !== "string")
    throw new Error(`The node '${id}' is not a node of a Lexical document.`);
  if (!getRegisteredNode(editor, json.type))
    throw new Error(
      `The Lexical node type '${json.type}' is not registered: add its class to options.nodes.`,
    );
  return {
    id,
    json:
      "children" in json
        ? { ...json, type: json.type, children: [] }
        : { ...json, type: json.type },
    children: children.map((child) => legacyNode(editor, child)),
  };
}

/**
 * The Lexical node of `node`, with its children appended, as 0.4 loaded it:
 * even when its JSON has no `children`.
 */
function $lexicalNode({ id, json, children }: LegacyNode): LexicalNode {
  const node = $parseSerializedNode(json);
  if (children.length === 0) return node;
  if (!$isElementNode(node))
    throw new Error(
      `The node '${id}' has children, but its Lexical node '${json.type}' is not an element.`,
    );
  return node.append(...children.map($lexicalNode));
}

const parseJson: (text: string) => unknown = JSON.parse;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
