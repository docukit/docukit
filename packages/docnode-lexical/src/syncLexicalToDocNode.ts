import { type Doc, type DocNode } from "@docukit/docnode";
import {
  $getRoot,
  $getSelection,
  $isElementNode,
  $isRangeSelection,
  $isTextNode,
  COLLABORATION_TAG,
  type ElementNode,
  type LexicalEditor,
  type LexicalNode,
  type NodeKey,
  type SerializedLexicalNode,
} from "lexical";

import { LexicalDocNode } from "./lexicalDocNode.js";
import { SKIP_UNDO_TAG } from "./constants.js";
import type { KeyBinding } from "./types.js";

// Track which editor is currently making changes to prevent reapplying own changes
// without this, a change in lexical would trigger a change in docnode,
// which would trigger a change in lexical, etc.
const isApplyingOwnChanges = new WeakMap<LexicalEditor, boolean>();

export function getIsApplyingOwnChanges(editor: LexicalEditor): boolean {
  return isApplyingOwnChanges.get(editor) === true;
}

export function setIsApplyingOwnChanges(
  editor: LexicalEditor,
  value: boolean,
): void {
  isApplyingOwnChanges.set(editor, value);
}

export function syncLexicalToDocNode(
  doc: Doc,
  editor: LexicalEditor,
  keyBinding: KeyBinding,
) {
  // Sync Lexical → DocNode
  const unregisterEditorListener = editor.registerUpdateListener(
    ({ editorState, dirtyElements, dirtyLeaves, tags }) => {
      // Skip if update is remote (from another editor) to avoid infinite loop
      if (tags.has(COLLABORATION_TAG)) {
        return;
      }

      // Skip if this editor is currently applying its own changes
      if (isApplyingOwnChanges.get(editor)) {
        return;
      }

      // Only sync if root has changes
      if (!dirtyElements.has("root")) {
        return;
      }

      // Mark that this editor is making changes
      isApplyingOwnChanges.set(editor, true);

      try {
        const syncToDocNode = () => {
          // Read Lexical state and sync to DocNode
          editorState.read(() => {
            const lexicalRoot = $getRoot();
            $syncLexicalToDocNode(
              doc,
              doc.root,
              lexicalRoot,
              dirtyElements,
              dirtyLeaves,
              keyBinding,
            );
          });
        };

        if (tags.has(SKIP_UNDO_TAG)) {
          doc.forceCommit(syncToDocNode, { skipUndo: true });
        } else {
          syncToDocNode();
          // Force commit to trigger onChange handlers
          doc.forceCommit();
        }
      } finally {
        // Clear the flag synchronously after doc.forceCommit() completes
        isApplyingOwnChanges.set(editor, false);
      }
    },
  );

  return unregisterEditorListener;
}

/**
 * Sync Lexical node tree to DocNode using simple DFS with dirty checking
 */
function $syncLexicalToDocNode(
  doc: Doc,
  docParentNode: DocNode,
  lexicalNode: ElementNode,
  dirtyElements: Map<NodeKey, boolean>,
  dirtyLeaves: Set<NodeKey>,
  keyBinding: KeyBinding,
): void {
  const { lexicalKeyToDocNodeId, docNodeIdToLexicalKey } = keyBinding;
  const lexicalChildren = lexicalNode.getChildren();

  // Build map of existing DocNode children for O(1) lookup
  const docChildrenMap = new Map<string, DocNode>();
  let docChild = docParentNode.first;
  while (docChild) {
    docChildrenMap.set(docChild.id, docChild);
    docChild = docChild.next;
  }

  // Track which DocNodes we've processed (to delete unused ones later)
  const seenDocNodeIds = new Set<string>();

  // Process each Lexical child in order
  let prevDocChild: DocNode | undefined;
  for (const lexicalChild of lexicalChildren) {
    const lexicalKey = lexicalChild.getKey();
    const mappedDocNodeId = lexicalKeyToDocNodeId.get(lexicalKey);

    if (mappedDocNodeId && docChildrenMap.has(mappedDocNodeId)) {
      // Node exists - update content and position
      const existingDocNode = docChildrenMap.get(mappedDocNodeId)!;
      seenDocNodeIds.add(mappedDocNodeId);

      // Update content if dirty
      $syncNodeContent(
        doc,
        existingDocNode,
        lexicalChild,
        dirtyElements,
        dirtyLeaves,
        keyBinding,
      );

      // Ensure correct position (handle moves)
      if (prevDocChild) {
        // Should be right after prevDocChild
        if (existingDocNode.prev !== prevDocChild) {
          existingDocNode.move(prevDocChild, "after");
        }
      } else {
        // Should be first child
        if (docParentNode.first !== existingDocNode) {
          // Move to first by moving before current first child
          const currentFirst = docParentNode.first;
          if (currentFirst && currentFirst !== existingDocNode) {
            existingDocNode.move(currentFirst, "before");
          }
        }
      }

      prevDocChild = existingDocNode;
    } else {
      // Node doesn't exist - create it
      const created: [NodeKey, DocNode][] = [];
      const newDocNode = createDocNodeFromLexical(doc, lexicalChild, created);

      // Insert at correct position
      if (prevDocChild) {
        prevDocChild.insertAfter(newDocNode);
      } else {
        docParentNode.prepend(newDocNode);
      }

      // A node gets its id when it is inserted: map the keys only now.
      for (const [key, docNode] of created) {
        lexicalKeyToDocNodeId.set(key, docNode.id);
        docNodeIdToLexicalKey.set(docNode.id, key);
      }

      seenDocNodeIds.add(newDocNode.id);
      prevDocChild = newDocNode;
    }
  }

  // Delete DocNodes that no longer exist in Lexical
  for (const [docNodeId, docNode] of docChildrenMap) {
    if (!seenDocNodeIds.has(docNodeId)) {
      // Clean up mappings
      const mappedKey = docNodeIdToLexicalKey.get(docNodeId);
      if (mappedKey) {
        lexicalKeyToDocNodeId.delete(mappedKey);
        docNodeIdToLexicalKey.delete(docNodeId);
      }
      docNode.delete();
    }
  }
}

/**
 * Update an existing DocNode's content from LexicalNode
 * Only processes dirty nodes to avoid unnecessary work
 */
function $syncNodeContent(
  doc: Doc,
  docNode: DocNode,
  lexicalNode: LexicalNode,
  dirtyElements: Map<NodeKey, boolean>,
  dirtyLeaves: Set<NodeKey>,
  keyBinding: KeyBinding,
): void {
  const lexicalKey = lexicalNode.getKey();
  const isDirty = dirtyElements.has(lexicalKey) || dirtyLeaves.has(lexicalKey);

  if (!isDirty) {
    return;
  }

  const lexicalDocNode = docNode as DocNode<typeof LexicalDocNode>;
  writeLexicalNode(lexicalDocNode, lexicalNode);

  // Recurse into children if element
  if ($isElementNode(lexicalNode)) {
    $syncLexicalToDocNode(
      doc,
      docNode,
      lexicalNode,
      dirtyElements,
      dirtyLeaves,
      keyBinding,
    );
  }
}

function areJsonValuesEqual(left: unknown, right: unknown): boolean {
  if (Object.is(left, right)) {
    return true;
  }

  if (Array.isArray(left) || Array.isArray(right)) {
    if (!Array.isArray(left) || !Array.isArray(right)) {
      return false;
    }

    return (
      left.length === right.length &&
      left.every((value, index) => areJsonValuesEqual(value, right[index]))
    );
  }

  if (
    typeof left !== "object" ||
    left === null ||
    typeof right !== "object" ||
    right === null
  ) {
    return false;
  }

  const leftRecord = left as Record<string, unknown>;
  const rightRecord = right as Record<string, unknown>;
  const leftKeys = Object.keys(leftRecord);
  const rightKeys = Object.keys(rightRecord);

  return (
    leftKeys.length === rightKeys.length &&
    leftKeys.every(
      (key) =>
        Object.hasOwn(rightRecord, key) &&
        areJsonValuesEqual(leftRecord[key], rightRecord[key]),
    )
  );
}

/**
 * Writes a Lexical node into its DocNode: its JSON in `j`, and the text of a
 * `TextNode` in `t`, with the smallest edit (`set` keeps the start and the
 * end the old and the new text share). A text node stored before `t` (its
 * `j` has a `text`) keeps its text in `j`, as `$serializedOf` reads it: the
 * last write wins, as before `t`. Moving its text to `t` would make each
 * replica insert the whole text, so two people's first edits would write it
 * twice.
 *
 * Lexical can mark nodes dirty while initializing plugins even when their
 * serialized content did not change. Avoid turning those normalization
 * updates into local DocNode operations: during stale-while-revalidate, a
 * redundant local state operation could overwrite newer server content.
 * Compare the already-parsed JSON values structurally so object key order
 * does not create a false difference.
 */
function writeLexicalNode(
  docNode: DocNode<typeof LexicalDocNode>,
  lexicalNode: LexicalNode,
): void {
  let serialized: SerializedLexicalNode;
  if (
    $isTextNode(lexicalNode) &&
    !Object.hasOwn(docNode.state.j.get(), "text")
  ) {
    const { text, ...rest } = lexicalNode.exportJSON();
    writeText(docNode, text, cursorIn(lexicalNode.getKey()));
    serialized = rest;
  } else serialized = lexicalNode.exportJSON();
  if (!areJsonValuesEqual(docNode.state.j.get(), serialized)) {
    docNode.state.j.set(serialized);
  }
}

/**
 * Where the cursor is in the text node of `key` after the edit, if it is a
 * collapsed cursor there; `Infinity` otherwise.
 */
function cursorIn(key: NodeKey): number {
  const selection = $getSelection();
  return $isRangeSelection(selection) &&
    selection.isCollapsed() &&
    selection.anchor.type === "text" &&
    selection.anchor.key === key
    ? selection.anchor.offset
    : Infinity;
}

/**
 * Edits the text of `t` into `next` with one delete and one insert. When the
 * text repeats letters, the same new text can come from edits in different
 * places, so the cursor decides where the edit was, as in `@lexical/y`
 * (lib0's `simpleDiffStringWithCursor`): typing or pasting ends at the
 * cursor, and a delete leaves the cursor where it starts. Otherwise (a
 * replaced selection), the shared start stops at the cursor first.
 */
function writeText(
  docNode: DocNode<typeof LexicalDocNode>,
  next: string,
  cursor: number,
): void {
  const text = docNode.state.t;
  const prev = text.get();
  if (prev === next) return;
  const grown = next.length - prev.length;
  if (
    grown > 0 &&
    cursor >= grown &&
    cursor <= next.length &&
    next.startsWith(prev.slice(0, cursor - grown)) &&
    next.endsWith(prev.slice(cursor - grown)) &&
    !splitsPair(prev, cursor - grown)
  ) {
    text.insert(cursor - grown, next.slice(cursor - grown, cursor));
    return;
  }
  if (
    grown < 0 &&
    cursor <= next.length &&
    next === prev.slice(0, cursor) + prev.slice(cursor - grown) &&
    !splitsPair(prev, cursor) &&
    !splitsPair(prev, cursor - grown)
  ) {
    text.delete(cursor, -grown);
    return;
  }
  let start = 0;
  while (
    start < prev.length &&
    start < next.length &&
    start < cursor &&
    prev[start] === next[start]
  )
    start++;
  // An edit cannot cut an emoji in half: the shared start and end stop
  // before one, before the other side is measured.
  if (splitsPair(prev, start)) start--;
  let end = 0;
  while (
    start + end < prev.length &&
    start + end < next.length &&
    prev[prev.length - 1 - end] === next[next.length - 1 - end]
  )
    end++;
  if (splitsPair(prev, prev.length - end)) end--;
  while (
    start + end < prev.length &&
    start + end < next.length &&
    prev[start] === next[start]
  )
    start++;
  if (splitsPair(prev, start)) start--;
  const removed = prev.length - start - end;
  const inserted = next.slice(start, next.length - end);
  // Inserting first keeps the new letters after the one at `start - 1`, as
  // `text().set` does.
  if (inserted) text.insert(start, inserted);
  if (removed > 0) text.delete(start + inserted.length, removed);
}

/** Whether `index` falls between the two halves of a surrogate pair. */
const splitsPair = (text: string, index: number) =>
  index > 0 &&
  isHighSurrogate(text.charCodeAt(index - 1)) &&
  isLowSurrogate(text.charCodeAt(index));
const isHighSurrogate = (code: number) => code >= 0xd800 && code <= 0xdbff;
const isLowSurrogate = (code: number) => code >= 0xdc00 && code <= 0xdfff;

/**
 * Create a new DocNode from a LexicalNode, and add each Lexical key with its
 * new DocNode to `created`: the DocNodes get their ids once inserted.
 */
function createDocNodeFromLexical(
  doc: Doc,
  lexicalNode: LexicalNode,
  created: [NodeKey, DocNode][],
): DocNode {
  const newDocNode = doc.createNode(LexicalDocNode);

  writeLexicalNode(newDocNode, lexicalNode);
  created.push([lexicalNode.getKey(), newDocNode]);

  // Recursively create children if element
  if ($isElementNode(lexicalNode)) {
    lexicalNode.getChildren().forEach((child) => {
      newDocNode.append(createDocNodeFromLexical(doc, child, created));
    });
  }

  return newDocNode;
}
