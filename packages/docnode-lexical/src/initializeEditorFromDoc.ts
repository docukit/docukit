import { $getRoot, COLLABORATION_TAG, type LexicalEditor } from "lexical";

import type { SelectionBookmark } from "./letterSelection.js";
import { $updateLexicalRoot } from "./lexicalDocNode.js";
import { $showElements, type Binding } from "./show.js";
import { $transformSelection } from "./syncDocNodeToLexical/transformSelection.js";

/** Loads the document into the editor, and maps the keys of its nodes. */
export function initializeEditorFromDoc(
  editor: LexicalEditor,
  binding: Binding,
  onNotShown: () => void,
  previousSelection?: SelectionBookmark,
) {
  const { doc, keyBinding } = binding;
  editor.update(
    () => {
      $getRoot().clear();
      $updateLexicalRoot(doc.root);

      try {
        $showElements([doc.root], binding);
      } catch (error) {
        onNotShown();
        throw error;
      }
      $transformSelection(previousSelection, doc, keyBinding);
    },
    // Without transforms, as remote changes: the document has what those of
    // its authors' editors did, and the editor shows the document.
    { discrete: true, skipTransforms: true, tag: COLLABORATION_TAG },
  );
}
