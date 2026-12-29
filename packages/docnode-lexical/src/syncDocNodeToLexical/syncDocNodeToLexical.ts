import { type Doc } from "@docukit/docnode";
import {
  $getEditor,
  $getNodeByKey,
  $hasUpdateTag,
  $isElementNode,
  COLLABORATION_TAG,
  COMMAND_PRIORITY_CRITICAL,
  SELECTION_CHANGE_COMMAND,
  type EditorState,
  type LexicalEditor,
  type LexicalNode,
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
  $isHidden,
  $lexicalNodeOf,
  $placeNodes,
  $retype,
  placing,
  splitNormalized,
  type Normalized,
} from "../normalization.js";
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
    // An empty text has no Lexical node: it gets one with its first letters.
    else if (docNode.state.t.length > 0) placed.add(docNode);
  }
  $placeNodes(placed, keyBinding, normalized);

  // After the nodes that were in them have left.
  for (const id of deleted.keys()) {
    const key = docNodeIdToLexicalKey.get(id);
    if (key === undefined) continue;
    docNodeIdToLexicalKey.delete(id);
    lexicalKeyToDocNodeId.delete(key);
    const lexicalNode = $getNodeByKey(key);
    // The `remove` of a list item joins the lists around it: the document does
    // not have that.
    if (lexicalNode?.isAttached()) placing.remove.call(lexicalNode);
  }

  // The texts last: until then, the selection of the editor is in them.
  for (const docNode of changed) {
    const lexicalNode = $lexicalNodeOf(docNode, keyBinding);
    if (lexicalNode && docNode.is(LexicalDocNode))
      $updateLexicalNode(lexicalNode, docNode);
  }
  $matchDocument(doc, keyBinding);
}

/**
 * Gives each element that this update touched the children that the document
 * has in it. A Lexical node runs code of its own when it reads its props, and
 * that code can move, join or add nodes: what the document has wins.
 */
function $matchDocument(
  doc: Doc,
  { lexicalKeyToDocNodeId, docNodeIdToLexicalKey }: KeyBinding,
) {
  // A copy: putting a child back touches more elements.
  for (const [key, isTouched] of [...$getEditor()._dirtyElements]) {
    // An element that is not touched itself has a node that is.
    if (!isTouched) continue;
    const element = $getNodeByKey(key);
    const id = key === "root" ? doc.root.id : lexicalKeyToDocNodeId.get(key);
    const docNode = id === undefined ? undefined : doc.getNodeById(id);
    if (!docNode || !$isElementNode(element)) continue;
    const children: LexicalNode[] = [];
    for (let child = docNode.first; child; child = child.next) {
      const childKey = docNodeIdToLexicalKey.get(child.id);
      const node = childKey === undefined ? null : $getNodeByKey(childKey);
      if (node && (node.isAttached() || !$isHidden(child, node)))
        children.push(node);
    }
    const shown = element.getChildrenKeys();
    if (
      shown.length !== children.length ||
      children.some((child, index) => child.getKey() !== shown[index])
    )
      placing.splice.call(element, 0, shown.length, children);
  }
}
