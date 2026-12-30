import { type Doc, type DocNode } from "@docukit/docnode";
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
  type NodeKey,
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
  $showChildren,
  $showElements,
  placing,
  splitNormalized,
  type Normalized,
} from "../normalization.js";
import type { KeyBinding } from "../types.js";
import {
  $isStray,
  $placesOf,
  $shownType,
  $viewParent,
  $isAbsorbed,
  $ownerOf,
} from "../view.js";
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
 * Shows the changes of a transaction: each element where something came, left
 * or moved gets the children that the document shows in it (see
 * `$showChildren`), the deleted nodes leave the editor, and the ones whose
 * state changed are read again. It does not replay the operations: they say
 * where a node was next to others as they were then, and the editor may show
 * those as one node, or not at all (see `Normalized`).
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
  const { missing, merged: changed } = splitNormalized(
    doc,
    keyBinding,
    normalized,
  );
  const touched = new Set<DocNode>();
  /** An element that is not in the editor yet comes with the one it is in. */
  const $touch = (docNode: DocNode | undefined): void => {
    for (let node = docNode; node; node = $viewParent(node)) {
      // The children of an absorbed one show in the one that it is in.
      if ($isAbsorbed(node)) return $touch($ownerOf(node));
      touched.add(node);
      if (node === doc.root || $lexicalNodeOf(node, keyBinding)) return;
    }
  };
  /** The element where the editor shows the Lexical node of `docNode`. */
  const $touchShown = (docNode: DocNode) => {
    const parent = $lexicalNodeOf(docNode, keyBinding)?.getParent();
    if (parent) $touch(docNodeOf(parent.getKey(), doc, keyBinding));
  };
  const $touchPlace = (docNode: DocNode) => {
    $touchShown(docNode);
    for (const node of $placesOf(docNode)) $touch(node);
    $touchChildren(docNode);
  };
  /**
   * What is in a block changes place when the block is absorbed, or is not any
   * more, and when it gets another type: a list goes out of a list item that
   * becomes a paragraph.
   */
  const $touchChildren = (docNode: DocNode) => {
    for (let child = docNode.first; child; child = child.next) {
      $touchShown(child);
      if (!child.is(LexicalDocNode)) continue;
      const shown = $lexicalNodeOf(child, keyBinding);
      if (shown?.getType() === $shownType(child)) continue;
      $touch(child);
      $touchChildren(child);
    }
  };
  for (const docNode of missing) $touchPlace(docNode);
  for (const ids of [inserted, moved])
    for (const id of ids) {
      const docNode = doc.getNodeById(id);
      if (docNode) $touchPlace(docNode);
    }
  for (const id of updated) {
    if (id === doc.root.id) {
      $updateLexicalRoot(doc.root);
      continue;
    }
    const docNode = doc.getNodeById(id);
    if (!docNode?.is(LexicalDocNode)) continue;
    const shown = $lexicalNodeOf(docNode, keyBinding);
    // An empty text has no Lexical node: it gets one with its first letters.
    if (shown?.getType() !== $shownType(docNode) || $isAbsorbed(docNode))
      $touchPlace(docNode);
    if (shown) changed.add(docNode);
  }

  for (const docNode of [...touched])
    for (let child = docNode.first; child; child = child.next)
      if ($isStray(child)) $touchPlace(child);

  $showElements(touched, keyBinding, normalized);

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
  let isOnlyText = true;
  for (const docNode of changed) {
    const lexicalNode = $lexicalNodeOf(docNode, keyBinding);
    if (!lexicalNode || !docNode.is(LexicalDocNode)) continue;
    $updateLexicalNode(lexicalNode, docNode);
    isOnlyText &&= docNode.state.k.get() === "text";
  }
  if (!isOnlyText) $matchDocument(doc, keyBinding, normalized);
}

/**
 * Gives each element that this update touched the children that the document
 * shows in it. A Lexical node runs code of its own when it reads its props,
 * and that code can move, join or add nodes: what the document has wins.
 */
function $matchDocument(
  doc: Doc,
  keyBinding: KeyBinding,
  normalized: Normalized,
) {
  // A copy: putting a child back touches more elements.
  for (const [key, isTouched] of [...$getEditor()._dirtyElements]) {
    // An element that is not touched itself has a node that is.
    if (!isTouched) continue;
    const element = $getNodeByKey(key);
    const docNode = docNodeOf(key, doc, keyBinding);
    if (!docNode || !$isElementNode(element) || !element.isAttached()) continue;
    const left = $showChildren(docNode, element, keyBinding, normalized);
    for (const node of left) node.remove(true);
  }
}

function docNodeOf(key: NodeKey, doc: Doc, keyBinding: KeyBinding) {
  if (key === "root") return doc.root;
  const id = keyBinding.lexicalKeyToDocNodeId.get(key);
  return id === undefined ? undefined : doc.getNodeById(id);
}
