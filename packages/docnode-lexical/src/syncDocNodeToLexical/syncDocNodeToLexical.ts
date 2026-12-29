import { type Doc, type DocNode } from "@docukit/docnode";
import {
  $getNodeByKey,
  $getSlotHost,
  $hasUpdateTag,
  COLLABORATION_TAG,
  COMMAND_PRIORITY_CRITICAL,
  SELECTION_CHANGE_COMMAND,
  type EditorState,
  type LexicalEditor,
} from "lexical";

import {
  $updateLexicalNode,
  $updateLexicalRoot,
  LexicalDocNode,
} from "../lexicalDocNode.js";
import {
  getIsApplyingOwnChanges,
  setIsApplyingOwnChanges,
} from "../syncLexicalToDocNode.js";
import {
  $lexicalNodeOf,
  $placeNodes,
  $retype,
  splitNormalized,
  type Normalized,
} from "../normalization.js";
import { $slotOf, $takeOutOfSlot, docNodeInSlot, slotOf } from "../slots.js";
import type { KeyBinding } from "../types.js";
import { $selectionBookmark } from "../letterSelection.js";
import {
  $transformSelection,
  type KeptSelection,
} from "./transformSelection.js";

export function syncDocNodeToLexical(
  doc: Doc,
  editor: LexicalEditor,
  keyBinding: KeyBinding,
  normalized: Normalized,
  onNotShown: () => void,
) {
  // The selection bookmark, read after each update of the editor,
  // once its changes are in the document (this listener comes after the one
  // of `syncLexicalToDocNode`). A remote change puts it back (see
  // `$transformSelection`): the document has changed by then.
  const keepSelection = (state: EditorState): KeptSelection => ({
    state,
    selection: state.read(() => $selectionBookmark(doc, keyBinding)),
  });
  let kept = keepSelection(editor.getEditorState());
  const unregisterSelectionListener = editor.registerUpdateListener(
    ({ editorState }) => {
      kept = keepSelection(editorState);
    },
  );

  // Sync DocNode → Lexical
  const unregisterDocListener = doc.onChange(({ diff }) => {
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
          try {
            $showChanges(doc, diff, keyBinding, normalized);
          } catch (error) {
            onNotShown();
            throw error;
          }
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

  // Lexical says that the selection moved in another update inside the one of
  // a remote change, and that one runs the transforms: the editor would show
  // something else than the document. An update in it without them skips them.
  const unregisterSkipTransforms = editor.registerCommand(
    SELECTION_CHANGE_COMMAND,
    () => {
      if ($hasUpdateTag(COLLABORATION_TAG))
        editor.update(() => undefined, { skipTransforms: true });
      return false;
    },
    COMMAND_PRIORITY_CRITICAL,
  );

  return {
    getSelection: () => kept,
    unsubscribe() {
      unregisterSkipTransforms();
      unregisterDocListener();
      unregisterSelectionListener();
    },
  };
}

/**
 * Shows the changes of a transaction: each node that was inserted or moved
 * goes where the document has it now, the deleted ones leave the editor, and
 * the ones whose state changed are read again. It does not replay the
 * operations: they say where a node was next to others as they were then,
 * and the editor may show those as one node, or not at all (see
 * `Normalized`).
 */
function $showChanges(
  doc: Doc,
  {
    inserted,
    moved,
    deleted,
    updated,
  }: Parameters<Parameters<Doc["onChange"]>[0]>[0]["diff"],
  keyBinding: KeyBinding,
  normalized: Normalized,
): void {
  const { lexicalKeyToDocNodeId, docNodeIdToLexicalKey } = keyBinding;
  const { missing: placed, merged: changed } = splitNormalized(
    doc,
    keyBinding,
    normalized,
  );
  for (const ids of [inserted, moved])
    for (const id of ids) {
      const docNode = doc.getNodeById(id);
      if (docNode) placed.add(docNode);
    }
  for (const id of updated) {
    if (id === doc.root.id) {
      $updateLexicalRoot(doc.root);
      continue;
    }
    const docNode = doc.getNodeById(id);
    if (!docNode?.is(LexicalDocNode)) continue;
    const shown = $lexicalNodeOf(docNode, keyBinding);
    if (shown && shown.getType() !== docNode.state.k.get())
      $retype(docNode, shown, keyBinding);
    else if (shown) changed.add(docNode);
    if (shown && $slotOf(shown) !== slotOf(docNode)) placed.add(docNode);
    // An empty text has no Lexical node: it gets one with its first letters.
    if (!shown && docNode.state.t.length > 0) placed.add(docNode);
  }
  $placeNodes(placed, keyBinding, normalized);

  // After the nodes that were in them have left.
  const uncovered: DocNode[] = [];
  for (const id of deleted.keys()) {
    const key = docNodeIdToLexicalKey.get(id);
    if (key === undefined) continue;
    docNodeIdToLexicalKey.delete(id);
    lexicalKeyToDocNodeId.delete(key);
    const lexicalNode = $getNodeByKey(key);
    if (!lexicalNode?.isAttached()) continue;
    const host = $getSlotHost(lexicalNode);
    if (!host) {
      lexicalNode.remove();
      continue;
    }
    // Someone else can have filled the slot too: now that node is shown.
    const slot = $slotOf(lexicalNode);
    $takeOutOfSlot(lexicalNode);
    const parent = doc.getNodeById(
      lexicalKeyToDocNodeId.get(host.getKey()) ?? doc.root.id,
    );
    const other = parent && docNodeInSlot(parent, slot);
    other
      ?.descendants({ includeSelf: true })
      .forEach((docNode) => void uncovered.push(docNode));
  }

  $placeNodes(uncovered, keyBinding, normalized);

  // The texts last: until then, the selection of the editor is in them.
  for (const docNode of changed) {
    const lexicalNode = $lexicalNodeOf(docNode, keyBinding);
    if (lexicalNode && docNode.is(LexicalDocNode))
      $updateLexicalNode(lexicalNode, docNode);
  }
}
