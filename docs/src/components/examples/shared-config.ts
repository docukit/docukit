import {
  defineNode,
  ordered,
  string,
  type DocConfig,
  type Doc,
} from "@docukit/docnode";
import { createDocId, isValidDocId } from "./utils/docId.ts";

// Shared node definition for both client and server
export const IndexNode = defineNode({
  type: "editor-index",
  state: { value: string("") },
});

// Helper function to create IndexNode
export function createIndexNode(doc: Doc, { value }: { value: string }) {
  const node = doc.createNode(IndexNode);
  node.state.value.set(value);
  return node;
}

// Shared doc configuration
export const indexDocConfig: DocConfig = {
  type: "indexDoc",
  mode: ordered(),
  extensions: [{ nodes: [IndexNode] }],
  // Each node's id is the id of the document it opens.
  nodeIdGenerator: {
    generate: createDocId,
    validate: isValidDocId,
    allNodes: true,
  },
};
