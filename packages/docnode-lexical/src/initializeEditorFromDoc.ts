import { type Doc } from "@docukit/docnode";
import { $getRoot, COLLABORATION_TAG, type LexicalEditor } from "lexical";

import { $updateLexicalRoot } from "./lexicalDocNode.js";
import {
  $recordNormalized,
  $showChildren,
  type Normalized,
} from "./normalization.js";
import type { KeyBinding } from "./types.js";
import {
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
        $updateLexicalRoot(doc.root);

        try {
          $showChildren(doc.root, root, keyBinding, normalized);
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
