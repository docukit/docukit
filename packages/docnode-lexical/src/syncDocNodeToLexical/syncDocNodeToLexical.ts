import {
  type Doc,
  _INTERNAL_decodeOperations as decodeOperations,
} from "@docukit/docnode";
import {
  $getNodeByKey,
  $getRoot,
  $isElementNode,
  COLLABORATION_TAG,
  type LexicalEditor,
  type LexicalNode,
  type NodeKey,
} from "lexical";

import {
  $createLexicalNode,
  $updateLexicalNode,
  LexicalDocNode,
} from "../lexicalDocNode.js";
import {
  getIsApplyingOwnChanges,
  setIsApplyingOwnChanges,
} from "../syncLexicalToDocNode.js";
import { $splitNormalized, type Normalized } from "../normalization.js";
import type { KeyBinding } from "../types.js";
import { $letterSelection } from "../letterSelection.js";
import {
  $transformSelection,
  type KeptSelection,
} from "./transformSelection.js";

export function syncDocNodeToLexical(
  doc: Doc,
  editor: LexicalEditor,
  keyBinding: KeyBinding,
  normalized: Normalized,
) {
  // The selection by its letters, read after each update of the editor,
  // once its changes are in the document (this listener comes after the one
  // of `syncLexicalToDocNode`). A remote change puts it back (see
  // `$transformSelection`): the document has changed by then.
  let kept: KeptSelection | undefined;
  const unregisterSelectionListener = editor.registerUpdateListener(
    ({ editorState }) => {
      kept = {
        state: editorState,
        selection: editorState.read(() => $letterSelection(doc, keyBinding)),
      };
    },
  );

  // Sync DocNode → Lexical using operations
  const unregisterDocListener = doc.onChange(({ operations, diff }) => {
    // Skip if this editor is currently applying its own changes to Doc
    // This prevents reapplying changes when using a shared Doc
    if (getIsApplyingOwnChanges(editor)) {
      return;
    }

    // Mark that we're applying remote changes to prevent loops
    setIsApplyingOwnChanges(editor, true);

    try {
      const prevState = editor.getEditorState();

      editor.update(
        () => {
          $splitNormalized(doc, keyBinding, normalized);
          $applyDocNodeOperations(
            doc,
            decodeOperations(operations),
            diff.updated,
            keyBinding,
          );
          $transformSelection(kept, prevState, doc, keyBinding);
        },
        {
          discrete: true,
          skipTransforms: true,
          // Use COLLABORATION_TAG to prevent DOM selection updates when editor is not focused
          tag: COLLABORATION_TAG,
        },
      );
    } finally {
      // Reset flag after update completes (including any triggered updates)
      setIsApplyingOwnChanges(editor, false);
    }
  });

  return () => {
    unregisterDocListener();
    unregisterSelectionListener();
  };
}

/**
 * Apply DocNode operations to Lexical editor
 * Processes operations in order: inserts, deletes, moves, then state updates
 */
function $applyDocNodeOperations(
  doc: Doc,
  operations: ReturnType<typeof decodeOperations>,
  updated: Set<string>,
  keyBinding: KeyBinding,
): void {
  const { lexicalKeyToDocNodeId, docNodeIdToLexicalKey } = keyBinding;
  const [orderedOps] = operations;
  const lexicalRoot = $getRoot();

  // Helper: Get Lexical node by DocNode ID
  const getLexicalNode = (docNodeId: string | 0) => {
    if (docNodeId === 0) {
      return lexicalRoot;
    }
    const lexicalKey = docNodeIdToLexicalKey.get(docNodeId);
    if (!lexicalKey) {
      return null;
    }
    return $getNodeByKey(lexicalKey);
  };

  // Helper: Create Lexical nodes from DocNode (NON-recursive, children are inserted via separate operations)
  const createLexicalNodes = (docNodeIds: string[]): LexicalNode[] => {
    const nodes: LexicalNode[] = [];

    for (const docNodeId of docNodeIds) {
      const docNode = doc.getNodeById(docNodeId);

      // Skip if node doesn't exist (may have been deleted)
      if (!docNode?.is(LexicalDocNode)) {
        continue;
      }

      const lexicalNode = $createLexicalNode(docNode);

      // Update mappings
      const lexicalKey = lexicalNode.getKey();
      lexicalKeyToDocNodeId.set(lexicalKey, docNodeId);
      docNodeIdToLexicalKey.set(docNodeId, lexicalKey);

      nodes.push(lexicalNode);
    }

    return nodes;
  };

  // Process ordered operations
  for (const op of orderedOps) {
    switch (op[0]) {
      // INSERT: [0, nodes, parent, prev, next]
      case 0: {
        const [, nodeInfos, parentId, prevId, nextId] = op;
        const nodeIds = nodeInfos.map(([id]) => id);
        const lexicalNodes = createLexicalNodes(nodeIds);

        // Determine insertion point
        if (prevId !== 0) {
          const prevNode = getLexicalNode(prevId);
          if (prevNode) {
            // Insert each node after the previous one
            let insertAfter = prevNode;
            lexicalNodes.forEach((node) => {
              insertAfter.insertAfter(node);
              insertAfter = node;
            });
          }
        } else if (nextId !== 0) {
          const nextNode = getLexicalNode(nextId);
          // Each one right before nextNode, after the ones before it.
          if (nextNode)
            for (const node of lexicalNodes) nextNode.insertBefore(node);
        } else {
          // Append to parent
          const parent = getLexicalNode(parentId);
          if (parent && $isElementNode(parent)) {
            parent.append(...lexicalNodes);
          }
        }
        break;
      }

      // DELETE: [1, start, end]
      case 1: {
        const [, startId, endId] = op;
        const startKey = docNodeIdToLexicalKey.get(startId);
        if (!startKey) {
          break;
        }

        const startNode = $getNodeByKey(startKey);
        if (!startNode) {
          break;
        }

        // Delete range from start to end (inclusive)
        if (endId === 0) {
          // Single node delete
          lexicalKeyToDocNodeId.delete(startKey);
          docNodeIdToLexicalKey.delete(startId);
          startNode.remove();
        } else {
          // Range delete
          const endKey = docNodeIdToLexicalKey.get(endId);
          if (!endKey) {
            break;
          }

          // Collect all nodes to delete
          const nodesToDelete: NodeKey[] = [startKey];
          let current = startNode.getNextSibling();
          while (current && current.getKey() !== endKey) {
            nodesToDelete.push(current.getKey());
            current = current.getNextSibling();
          }
          if (current) {
            nodesToDelete.push(endKey);
          }

          // Delete and clean up mappings
          nodesToDelete.forEach((key) => {
            const node = $getNodeByKey(key);
            const docNodeId = lexicalKeyToDocNodeId.get(key);
            if (docNodeId) {
              lexicalKeyToDocNodeId.delete(key);
              docNodeIdToLexicalKey.delete(docNodeId);
            }
            node?.remove();
          });
        }
        break;
      }

      // MOVE: [2, start, end, parent, prev, next]
      case 2: {
        const [, startId, endId, parentId, prevId, nextId] = op;
        const startKey = docNodeIdToLexicalKey.get(startId);
        if (!startKey) {
          break;
        }

        const startNode = $getNodeByKey(startKey);
        if (!startNode) {
          break;
        }

        // Collect nodes to move
        const nodesToMove: LexicalNode[] = [startNode];
        if (endId !== 0) {
          const endKey = docNodeIdToLexicalKey.get(endId);
          let current = startNode.getNextSibling();
          while (current && current.getKey() !== endKey) {
            nodesToMove.push(current);
            current = current.getNextSibling();
          }
          if (current) {
            nodesToMove.push(current);
          }
        }

        // Determine new position. Inserting a node takes it out of its old
        // parent; remove() would also remove an old parent left empty that
        // cannot be empty (a list, a link), which the document keeps.
        if (prevId !== 0) {
          let prevNode = getLexicalNode(prevId);
          for (const node of nodesToMove) {
            if (!prevNode) break;
            prevNode.insertAfter(node);
            prevNode = node;
          }
        } else if (nextId !== 0) {
          const nextNode = getLexicalNode(nextId);
          for (const node of nodesToMove) nextNode?.insertBefore(node);
        } else {
          // Append to parent
          const parent = getLexicalNode(parentId);
          if (parent && $isElementNode(parent)) {
            parent.append(...nodesToMove);
          }
        }
        break;
      }
    }
  }

  // Apply the nodes whose state changed: their JSON, or the text of a
  // TextNode (`diff.updated` has both). updateFromJSON() safely updates
  // properties while preserving children.
  for (const docNodeId of updated) {
    const lexicalKey = docNodeIdToLexicalKey.get(docNodeId);
    if (!lexicalKey) {
      continue;
    }

    const lexicalNode = $getNodeByKey(lexicalKey);
    if (!lexicalNode) {
      continue;
    }

    const docNode = doc.getNodeById(docNodeId);
    if (!docNode?.is(LexicalDocNode)) {
      continue;
    }
    $updateLexicalNode(lexicalNode, docNode);
  }
}
