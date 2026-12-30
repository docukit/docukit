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
  $showLetters,
  nodesWith,
  placing,
  type Binding,
} from "../show.js";
import {
  $absorption,
  $placesOf,
  $shownType,
  $viewParent,
  $isAbsorbed,
  $ownerOf,
} from "../view.js";
import { $selectionBookmark } from "../letterSelection.js";
import { $transformSelection } from "./transformSelection.js";

export function syncDocNodeToLexical(
  editor: LexicalEditor,
  binding: Binding,
  onNotShown: () => void,
) {
  const { doc, keyBinding } = binding;
  // The selection bookmark, read after each update of the editor,
  // once its changes are in the document (this listener comes after the one
  // of `syncLexicalToDocNode`). A remote change puts it back (see
  // `$transformSelection`): the document has changed by then.
  const keepSelection = (state: EditorState) =>
    state.read(() => $selectionBookmark(state, doc, keyBinding), { editor });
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
      editor.update(
        () => {
          try {
            $showChanges(diff, binding);
          } catch (error) {
            onNotShown();
            throw error;
          }
          $transformSelection(kept, doc, keyBinding);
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
 * or moved gets the letters and the children that the document shows in it (see
 * `$showElements`), the deleted nodes leave the editor, and the ones whose
 * state changed are read again. It does not replay the operations: they say
 * where a node was next to others as they were then.
 */
function $showChanges(
  {
    inserted,
    moved,
    deleted,
    updated,
  }: Parameters<Parameters<Doc["onChange"]>[0]>[0]["diff"],
  binding: Binding,
): void {
  const { doc, keyBinding, says, shownIn } = binding;
  const { lexicalKeyToDocNodeId, docNodeIdToLexicalKey } = keyBinding;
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
    if (parent) $touch(docNodeOf(parent.getKey(), binding));
  };
  /** The line that showed the letters of `docNode`, if it was absorbed. */
  const $touchLine = (id: string) => {
    const line = shownIn.get(id);
    if (line === undefined) return;
    shownIn.delete(id);
    $touch(doc.getNodeById(line));
  };
  const $touchPlace = (docNode: DocNode) => {
    $touchLine(docNode.id);
    $touchShown(docNode);
    for (const node of $placesOf(docNode)) $touch(node);
    $touchChildren(docNode);
  };
  /**
   * What is in a block changes place when the block is absorbed, or is not any
   * more, and when it gets another type: a list goes out of a list item that
   * becomes a paragraph. The one that an absorbed block shows in is touched
   * already.
   */
  const $touchChildren = (
    docNode: DocNode,
    absorption = $absorption(docNode),
  ) => {
    if (docNode.first && !absorption) $touch(docNode);
    for (let child = docNode.first; child; child = child.next) {
      $touchLine(child.id);
      $touchShown(child);
      if (!child.is(LexicalDocNode)) continue;
      const shown = $lexicalNodeOf(child, keyBinding);
      if (shown?.getType() !== $shownType(child))
        $touchChildren(
          child,
          $absorption(child, () => absorption),
        );
    }
  };
  for (const ids of [inserted, moved])
    for (const id of ids) {
      const docNode = doc.getNodeById(id);
      if (docNode) $touchPlace(docNode);
    }
  const changed: LexicalDocNode[] = [];
  for (const id of updated) {
    const docNode = doc.getNodeById(id);
    if (!docNode?.is(LexicalDocNode)) continue;
    const shown = $lexicalNodeOf(docNode, keyBinding);
    if (shown?.getType() !== $shownType(docNode) || $isAbsorbed(docNode))
      $touchPlace(docNode);
    $touch(docNode);
    changed.push(docNode);
  }
  for (const id of deleted.keys()) $touchLine(id);
  if (updated.has(doc.root.id)) {
    $updateLexicalRoot(doc.root);
    for (const docNode of nodesWith(says.refresh(), doc)) $touch(docNode);
  }

  $showElements(touched, binding);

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

  let isUpdated = false;
  for (const docNode of changed) {
    const lexicalNode = $lexicalNodeOf(docNode, keyBinding);
    if (lexicalNode && $updateLexicalNode(lexicalNode, docNode))
      isUpdated = true;
  }
  if (isUpdated) $matchDocument(binding);
}

/**
 * Gives each element that this update touched the letters and the children that
 * the document shows in it. A Lexical node runs code of its own when it reads
 * its props, and that code can move, join or add nodes: what the document has
 * wins.
 */
function $matchDocument(binding: Binding) {
  // A copy: putting a child back touches more elements.
  for (const [key, isTouched] of [...$getEditor()._dirtyElements]) {
    // An element that is not touched itself has a node that is.
    if (!isTouched) continue;
    const element = $getNodeByKey(key);
    const docNode = docNodeOf(key, binding);
    if (!docNode || !$isElementNode(element) || !element.isAttached()) continue;
    if (docNode.is(LexicalDocNode)) $showLetters(docNode, element, binding);
    const left = $showChildren(docNode, element, binding);
    for (const node of left) node.remove(true);
  }
}

function docNodeOf(key: NodeKey, { doc, keyBinding }: Binding) {
  if (key === "root") return doc.root;
  const id = keyBinding.lexicalKeyToDocNodeId.get(key);
  return id === undefined ? undefined : doc.getNodeById(id);
}
