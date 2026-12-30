import { type Doc } from "@docukit/docnode";
import { type LexicalEditor } from "lexical";
import { initializeEditorFromDoc } from "./initializeEditorFromDoc.js";
import { assertLexicalConfig } from "./lexicalDocNode.js";
import { setupUndoManager } from "./setupUndoManager.js";
import { syncDocNodeToLexical } from "./syncDocNodeToLexical/syncDocNodeToLexical.js";
import { syncLexicalToDocNode } from "./syncLexicalToDocNode.js";
import { syncPresence } from "./presence/index.js";

import type { SelectionBookmark } from "./letterSelection.js";
import { createSays } from "./says.js";
import type { Binding } from "./show.js";
import type { syncLexicalWithDocPresenceOptions } from "./types.js";

/**
 * Sync Lexical and DocNode. Returns a cleanup function to unbind.
 * Create or load the document with `createLexicalDocNodeConfig({ mode })`.
 */
export function syncLexicalWithDoc(
  editor: LexicalEditor,
  doc: Doc,
  options?: syncLexicalWithDocPresenceOptions,
): () => void {
  return bindLexicalToDoc(editor, doc, options).unbind;
}

export function bindLexicalToDoc(
  editor: LexicalEditor,
  doc: Doc,
  options?: syncLexicalWithDocPresenceOptions,
  previousSelection?: SelectionBookmark,
) {
  assertLexicalConfig(doc);

  const keyBinding = {
    lexicalKeyToDocNodeId: new Map<string, string>(),
    docNodeIdToLexicalKey: new Map<string, string>(),
  };
  const binding: Binding = {
    doc,
    keyBinding,
    says: createSays(doc.root),
    ignored: new Set(),
    shownIn: new Map(),
  };

  // Lexical shows nothing of a document, or of a change, with a node that it
  // cannot create: an app of an older version does not have its class, and
  // `onError` gets the error. What the editor shows is not the document then,
  // and an edit in it would delete the rest for everyone. So nothing is synced
  // until it is bound again, and the editor is read-only.
  let wasEditable: boolean | undefined;
  let unsync: (() => void) | undefined;
  const onNotShown = () => {
    unsync?.();
    wasEditable = editor.isEditable();
    editor.setEditable(false);
  };
  const unbind = () => {
    unsync?.();
    if (wasEditable) editor.setEditable(true);
    wasEditable = undefined;
  };

  // 1. Set Lexical content to match DocNode and build key binding
  try {
    initializeEditorFromDoc(editor, binding, onNotShown, previousSelection);
  } catch (error) {
    // An `onError` that throws: no one gets `unbind`.
    unbind();
    throw error;
  }
  if (wasEditable !== undefined)
    return { getSelection: () => undefined, unbind };

  // 2. Wire UNDO/REDO + selection capture. Registered FIRST so its update
  //    listener fires before syncLexicalToDocNode's — that way the pre-edit
  //    selection is captured before the doc is mutated and onPush fires.
  const offUndoManager = setupUndoManager(editor, doc, keyBinding);

  // 3. Sync Lexical → DocNode. Every time Lexical content changes, DocNode is updated.
  const offLexicalListener = syncLexicalToDocNode(editor, binding);

  // 4. Sync DocNode → Lexical. Every time DocNode changes, Lexical is updated.
  const docSync = syncDocNodeToLexical(editor, binding, onNotShown);

  // 5. Sync presence (optional). Handles local selection → presence and remote cursors.
  const offSyncPresence = syncPresence(editor, keyBinding, doc, options);

  unsync = () => {
    unsync = undefined;
    offSyncPresence?.();
    offLexicalListener();
    docSync.unsubscribe();
    offUndoManager();
    keyBinding.lexicalKeyToDocNodeId.clear();
    keyBinding.docNodeIdToLexicalKey.clear();
  };
  return { getSelection: docSync.getSelection, unbind };
}
