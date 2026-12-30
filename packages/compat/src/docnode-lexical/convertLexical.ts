import { Doc, ordered, type NodeIdGenerator } from "@docukit/docnode";
import {
  createLexicalDocNodeConfig,
  syncLexicalWithDoc,
} from "@docukit/docnode-lexical";
import { createHeadlessEditor } from "@lexical/headless";
import {
  $getRoot,
  $isElementNode,
  $parseSerializedNode,
  type CreateEditorArgs,
  type LexicalEditor,
  type LexicalNode,
  type SerializedPartialNode,
} from "lexical";

/** A node of an old document: its Lexical JSON, and its children. */
export type OldNode = {
  id: string;
  json: SerializedPartialNode;
  children: OldNode[];
};

/**
 * A document of the current format with the nodes of an old one, as a
 * headless Lexical editor writes them.
 */
export function convertLexical({
  id,
  type,
  nodes,
  nodeIdGenerator,
  root,
  children,
}: {
  id: string;
  type: string;
  nodes: NonNullable<CreateEditorArgs["nodes"]>;
  nodeIdGenerator?: NodeIdGenerator;
  /** The props of the Lexical root. */
  root: Record<string, unknown>;
  /** Reads the old nodes: each type must be one of the editor. */
  children: (editor: LexicalEditor) => OldNode[];
}) {
  const editor = createHeadlessEditor({
    nodes,
    // Thrown, not logged: a node that does not load would be lost.
    onError: (error) => {
      throw error;
    },
  });
  const old = children(editor);
  // Documents of older versions are all of the ordered mode.
  const doc = new Doc(
    createLexicalDocNodeConfig({
      ...(nodeIdGenerator ? { nodeIdGenerator } : {}),
      id,
      type,
      mode: ordered(),
    }),
  );
  // Bound first: the binding makes the editor match the document, which is
  // empty. The nodes then go into the document as the editor writes them.
  const unbind = syncLexicalWithDoc(editor, doc);
  editor.update(
    () => {
      $getRoot()
        .updateFromJSON(root)
        .append(...old.map($lexicalNode));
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

/**
 * The Lexical node of `node`, with its children appended, as the old version
 * loaded it: even when its JSON has no `children`.
 */
function $lexicalNode({ id, json, children }: OldNode): LexicalNode {
  const node = $parseSerializedNode(json);
  if (children.length === 0) return node;
  if (!$isElementNode(node))
    throw new Error(
      `The node '${id}' has children, but its Lexical node '${json.type}' is not an element.`,
    );
  return node.append(...children.map($lexicalNode));
}
