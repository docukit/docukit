import { type Doc, type DocNode } from "@docukit/docnode";
import {
  $getRoot,
  $isElementNode,
  $removeSlot,
  COLLABORATION_TAG,
  type LexicalEditor,
} from "lexical";

import {
  $createLexicalNode,
  $updateLexicalRoot,
  LexicalDocNode,
} from "./lexicalDocNode.js";
import {
  $recordNormalized,
  $isHidden,
  bindKey,
  placing,
  type Normalized,
} from "./normalization.js";
import {
  $isHost,
  $putInSlot,
  $slotsOf,
  allInSlot,
  docNodeInSlot,
  slotName,
  type Host,
} from "./slots.js";
import type { KeyBinding } from "./types.js";
import {
  $fixSelection,
  $transformSelection,
  type KeptSelection,
} from "./syncDocNodeToLexical/transformSelection.js";

/**
 * Loads the DocNode document into the Lexical editor and returns the key binding
 * mapping Lexical keys to DocNode IDs (and vice versa).
 */
export function initializeEditorFromDoc(
  editor: LexicalEditor,
  doc: Doc,
  normalized: Normalized,
  onNotShown: () => void,
  previousSelection?: KeptSelection,
): KeyBinding {
  const keyBinding: KeyBinding = {
    lexicalKeyToDocNodeId: new Map<string, string>(),
    docNodeIdToLexicalKey: new Map<string, string>(),
  };

  // Lexical merges neighbour text nodes with the same format when it loads
  // them: they are synced back with the next local update.
  const offNormalized = editor.registerUpdateListener(
    ({ editorState, normalizedNodes, dirtyLeaves }) => {
      editorState.read(
        () =>
          $recordNormalized(
            doc,
            normalized,
            keyBinding,
            normalizedNodes,
            dirtyLeaves,
          ),
        { editor },
      );
    },
  );
  const previousState = previousSelection && editor.getEditorState();
  try {
    editor.update(
      () => {
        const root = $getRoot();
        root.clear();
        for (const [name] of $slotsOf(root)) $removeSlot(root, name);
        $fixSelection();
        $updateLexicalRoot(doc.root);

        const processChildren = (
          parentDocNode: DocNode,
          parentLexicalNode: Host,
        ) => {
          parentDocNode.children().forEach((docNode) => {
            const slot = slotName(docNode);
            const child =
              slot === undefined ? docNode : docNodeInSlot(parentDocNode, slot);
            if (slot !== undefined)
              for (const { id } of allInSlot(parentDocNode, slot))
                normalized.hidden.add(id);
            // An empty slot, or the one that is hidden of two.
            if (!child || (slot !== undefined && child.parent !== docNode))
              return;
            if (!child.is(LexicalDocNode))
              throw new Error("Expected child to be a LexicalDocNode");
            const lexicalNode = $createLexicalNode(child);
            if ($isElementNode(lexicalNode) && $isHidden(child, lexicalNode))
              return;
            bindKey(keyBinding, child.id, lexicalNode.getKey());

            if (slot !== undefined)
              $putInSlot(parentLexicalNode, slot, lexicalNode);
            else if ($isElementNode(parentLexicalNode)) {
              placing.append.call(parentLexicalNode, lexicalNode);
            }

            if ($isHost(lexicalNode)) {
              processChildren(child, lexicalNode);
            }
          });
        };

        try {
          processChildren(doc.root, root);
        } catch (error) {
          onNotShown();
          throw error;
        }
        if (previousState) {
          $transformSelection(
            previousSelection,
            previousState,
            doc,
            keyBinding,
          );
        }
      },
      // Without transforms, as remote changes: the document has what those of
      // its authors' editors did, and the editor shows the document.
      { discrete: true, skipTransforms: true, tag: COLLABORATION_TAG },
    );
  } finally {
    offNormalized();
  }

  return keyBinding;
}
