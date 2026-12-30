import { type Doc, type DocNode } from "@docukit/docnode";
import {
  $getNodeByKey,
  $getRoot,
  $getSelection,
  $isElementNode,
  $isRangeSelection,
  $isRootNode,
  $isTextNode,
  COLLABORATION_TAG,
  type ElementNode,
  type EditorState,
  type LexicalEditor,
  type LexicalNode,
  type NodeKey,
} from "lexical";

import {
  LexicalDocNode,
  $writeLexicalJson,
  $writeProps,
} from "./lexicalDocNode.js";
import {
  $planLetterMoves,
  moveLetters,
  splitsPair,
  type LetterMoves,
} from "./letterMoves.js";
import { SKIP_UNDO_TAG } from "./constants.js";
import { longestIncreasing } from "./order.js";
import {
  $joinMerged,
  $lexicalNodeOf,
  $recordNormalized,
  $showElements,
  type Normalized,
} from "./normalization.js";
import type { KeyBinding } from "./types.js";
import {
  $hasContent,
  $isBlock,
  $isInPlace,
  $isLine,
  $placesOf,
  $viewChildren,
  $viewParent,
  $viewSiblings,
  BETWEEN_BLOCKS,
  IN_LINE,
  setAbsorbed,
  $isAbsorbed,
  $ownerOf,
} from "./view.js";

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
  normalized: Normalized,
) {
  // Sync Lexical → DocNode
  const unregisterEditorListener = editor.registerUpdateListener(
    ({
      editorState,
      prevEditorState,
      dirtyElements,
      dirtyLeaves,
      normalizedNodes,
      tags,
    }) => {
      // Skip if update is remote (from another editor) to avoid infinite
      // loop. Its text nodes merged by Lexical are synced back with the next
      // local update.
      if (tags.has(COLLABORATION_TAG)) {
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

      const misplaced = new Set<DocNode>();
      try {
        const syncToDocNode = () => {
          // Read Lexical state and sync to DocNode
          editorState.read(
            () => {
              const sync: Sync = {
                doc,
                editor,
                keyBinding,
                dirtyElements,
                dirtyLeaves,
                prevState: prevEditorState,
                removed: [],
                absorbing: new Map(),
                forced: new Set(),
              };
              if (normalized.keys.size > 0) $addNormalized(sync, normalized);
              $keepReplaced(sync);
              // Structure first, letters next (both DocNodes of a move must
              // be in the document), deletes last.
              sync.letterMoves = $planLetterMoves(sync);
              $planAbsorbed(sync);
              const root = $getRoot();
              if (sync.prevState._nodeMap.get("root") !== root)
                $writeProps(
                  doc.root.additionalState,
                  root,
                  root.exportJSON(true),
                  $jsonBefore(root, sync),
                );
              $syncChildren(doc.root, root, sync);
              if (sync.letterMoves)
                moveLetters(sync.letterMoves, (key) => docNodeOf(key, sync));
              $deleteRemoved(sync);
              $addMisplaced(misplaced, sync);
            },
            { editor },
          );
        };

        if (tags.has(SKIP_UNDO_TAG)) {
          doc.forceCommit(syncToDocNode, { skipUndo: true });
        } else {
          syncToDocNode();
          // Force commit to trigger onChange handlers
          doc.forceCommit();
        }
        // The document shows some block in another place.
        if (misplaced.size > 0)
          editor.update(
            () => $showElements(misplaced, keyBinding, normalized),
            { discrete: true, skipTransforms: true, tag: COLLABORATION_TAG },
          );
      } finally {
        // Clear the flag synchronously after doc.forceCommit() completes
        isApplyingOwnChanges.set(editor, false);
      }
    },
  );

  return unregisterEditorListener;
}

/** What one Lexical update changed, and where to write it. */
type Sync = {
  doc: Doc;
  editor: LexicalEditor;
  keyBinding: KeyBinding;
  dirtyElements: Map<NodeKey, boolean>;
  dirtyLeaves: Set<NodeKey>;
  /** The editor before the update: Lexical copies a node to change it. */
  prevState: EditorState;
  /** The old key of each node that got the DocNode of another (`$keepReplaced`). */
  replaced?: Map<NodeKey, NodeKey>;
  /** The dirty nodes under each parent (see `$dirtyChildrenByParent`). */
  dirtyChildren?: Map<NodeKey, LexicalNode[]>;
  /**
   * The DocNodes that left their parent. They are deleted at the end of the
   * update, unless their Lexical node went to another parent (see
   * `$deleteRemoved`).
   */
  removed: DocNode[];
  /**
   * The blocks that left the editor and whose children are all in one other
   * element now, by its key (see `$planAbsorbed`).
   */
  absorbing: Map<DocNode, NodeKey>;
  /** The letters that go from one text node to another (see `$planLetterMoves`). */
  letterMoves?: LetterMoves | undefined;
  /**
   * Nodes synced as if Lexical had copied them: the text nodes that Lexical
   * merged while applying the document, and their parents.
   */
  forced: Set<NodeKey>;
};

/**
 * Adds the text nodes Lexical merged or removed while applying the document
 * (see `Normalized`) to the update: the letters of the merged ones move to
 * the node they were merged into (see `$joinMerged`), and the DocNodes of
 * the removed ones are deleted.
 */
function $addNormalized(sync: Sync, normalized: Normalized) {
  $joinMerged(sync.doc, normalized);
  const dirtyElements = new Map(sync.dirtyElements);
  const dirtyLeaves = new Set(sync.dirtyLeaves);
  const $addParent = (key: NodeKey | undefined) => {
    if (key === undefined) return;
    sync.forced.add(key);
    for (let node = $getNodeByKey(key); node; node = node.getParent())
      dirtyElements.set(node.getKey(), true);
  };
  for (const key of normalized.keys) {
    const node = $getNodeByKey(key);
    dirtyLeaves.add(key);
    if (node?.isAttached()) {
      sync.forced.add(key);
      $addParent(node.getParent()?.getKey());
      continue;
    }
    const docNode = docNodeOf(key, sync);
    const parent = docNode && $viewParent(docNode);
    $addParent(parent && sync.keyBinding.docNodeIdToLexicalKey.get(parent.id));
  }
  normalized.keys.clear();
  normalized.merges.clear();
  sync.dirtyElements = dirtyElements;
  sync.dirtyLeaves = dirtyLeaves;
}

/**
 * Lexical changes the type of a block (a paragraph into a heading) with a new
 * node, which gets its children and its place. The DocNode of the old one
 * goes to the new one, and changes its type: what other people do to the
 * block at the same time is still done to it.
 *
 * Not for an element that cannot be empty (a list, a link): the document can
 * have one with nothing in it, which the editor does not show.
 */
function $keepReplaced(sync: Sync) {
  const { lexicalKeyToDocNodeId, docNodeIdToLexicalKey } = sync.keyBinding;
  const keys = [...sync.dirtyElements.keys()];
  for (const key of keys) {
    const old = sync.prevState._nodeMap.get(key);
    const docNode = docNodeOf(key, sync);
    if (!docNode || !$isElementNode(old) || $getNodeByKey(key)?.isAttached())
      continue;
    const node = $replacementOf(docNode, sync.keyBinding);
    if (
      !$isElementNode(node) ||
      docNodeOf(node.getKey(), sync) ||
      // What is in a new block in the place of an empty one was not in it: a
      // paste is not the block that it replaces.
      (!docNode.first && !node.isEmpty()) ||
      // A block can answer from its props, which it had before the update.
      !sync.prevState.read(() => old.canBeEmpty(), { editor: sync.editor }) ||
      !node.canBeEmpty() ||
      node.getParent()?.getKey() !== old.__parent
    )
      continue;
    lexicalKeyToDocNodeId.delete(key);
    lexicalKeyToDocNodeId.set(node.getKey(), docNode.id);
    docNodeIdToLexicalKey.set(docNode.id, node.getKey());
    (sync.replaced ??= new Map()).set(node.getKey(), key);
    // An empty one next to it can be found now.
    const { prev, next } = $viewSiblings(docNode);
    for (const beside of [prev, next])
      keys.push(docNodeIdToLexicalKey.get(beside?.id ?? "") ?? "");
  }
}

/**
 * The node that has the children of the block of `docNode`, which left the
 * editor, or what is in its place if it was empty. None if its children left
 * the editor too: it was deleted, and what is there now is something else.
 */
function $replacementOf(docNode: DocNode, keyBinding: KeyBinding) {
  const children = $viewChildren(docNode);
  if (children.length > 0) {
    for (const child of children) {
      const parent = $lexicalNodeOf(child, keyBinding)?.getParent();
      if (parent) return parent;
    }
    return null;
  }
  const { doc } = docNode;
  const { prev, next } = $viewSiblings(docNode);
  const parent = $viewParent(docNode);
  const element =
    parent === doc.root
      ? $getRoot()
      : parent && $lexicalNodeOf(parent, keyBinding);
  if (!$isElementNode(element)) return null;
  const before = prev && $lexicalNodeOf(prev, keyBinding);
  if (before) return before.getNextSibling();
  const after = next && $lexicalNodeOf(next, keyBinding);
  if (after) return after.getPreviousSibling();
  if (prev && next) return null;
  return prev ? element.getLastChild() : element.getFirstChild();
}

/**
 * Syncs the children of a Lexical element to its DocNode. Lexical copies an
 * element to add, remove or move one of its children; an element it did not
 * copy has the same children as before, so only its dirty children are
 * visited (as `@lexical/y` does), and a keystroke does not walk every
 * paragraph of the document.
 */
function $syncChildren(
  docParentNode: DocNode,
  lexicalNode: ElementNode,
  sync: Sync,
): void {
  const key = lexicalNode.getKey();
  if (
    !sync.forced.has(key) &&
    sync.prevState._nodeMap.get(key) === lexicalNode &&
    $syncDirtyChildren(docParentNode, lexicalNode, sync)
  ) {
    return;
  }
  $reconcileChildren(docParentNode, lexicalNode, sync);
}

/**
 * Syncs the dirty children of an element whose children did not change.
 * Returns false, without writing anything, if one of them has no DocNode
 * under `docParentNode`.
 */
function $syncDirtyChildren(
  docParentNode: DocNode,
  lexicalNode: ElementNode,
  sync: Sync,
): boolean {
  sync.dirtyChildren ??= $dirtyChildrenByParent(sync);
  const lexicalChildren = sync.dirtyChildren.get(lexicalNode.getKey()) ?? [];
  const pairs: [DocNode, LexicalNode][] = [];
  for (const lexicalChild of lexicalChildren) {
    const docNodeId = sync.keyBinding.lexicalKeyToDocNodeId.get(
      lexicalChild.getKey(),
    );
    const docNode = docNodeId && sync.doc.getNodeById(docNodeId);
    if (!docNode || !$isInPlace(docNode, docParentNode)) return false;
    pairs.push([docNode, lexicalChild]);
  }
  for (const [docNode, lexicalChild] of pairs) {
    $syncNodeContent(docNode, lexicalChild, sync);
  }
  return true;
}

/** The dirty nodes of the update in the editor, under each parent's key. */
function $dirtyChildrenByParent({ dirtyElements, dirtyLeaves }: Sync) {
  const byParent = new Map<NodeKey, LexicalNode[]>();
  const add = (key: NodeKey) => {
    const node = $getNodeByKey(key);
    const parentKey = node?.getParent()?.getKey();
    if (!node || parentKey === undefined) return;
    const children = byParent.get(parentKey);
    if (children) children.push(node);
    else byParent.set(parentKey, [node]);
  };
  for (const key of dirtyElements.keys()) add(key);
  for (const key of dirtyLeaves) add(key);
  return byParent;
}

/**
 * Makes the DocNode children of `docParentNode` the same list as the
 * children of `lexicalNode`, and syncs the dirty ones. A child whose Lexical
 * key has a DocNode keeps it, also when it comes from another parent, so
 * what other people type in it stays. Only the children that left the
 * longest run in the old order are moved: moving one paragraph is one move.
 */
function $reconcileChildren(
  docParentNode: DocNode,
  lexicalNode: ElementNode,
  sync: Sync,
): void {
  const lexicalChildren = lexicalNode.getChildren();
  const docNodes = lexicalChildren.map((child) =>
    docNodeOf(child.getKey(), sync),
  );

  const oldIndex = new Map<DocNode, number>();
  let index = 0;
  const stays = new Set(docNodes);
  for (const child of $viewChildren(docParentNode)) {
    if (stays.has(child)) {
      // One that shows out of the line that it is in goes where it shows.
      if ($isInPlace(child, docParentNode)) oldIndex.set(child, index++);
    } else if (
      child.parent === docParentNode ||
      $isBlock(child) ||
      $hasContent(child)
    )
      sync.removed.push(child);
    // Others can write in an empty text of a block that is absorbed.
  }
  const kept = longestIncreasing(
    docNodes.map((docNode) => (docNode && oldIndex.get(docNode)) ?? -1),
  );

  // New children next to each other are inserted together: one row.
  let prev: DocNode | undefined;
  let fresh: LexicalNode[] = [];
  const $insertFresh = () => {
    if (fresh.length === 0) return;
    prev = $insertDocNodes(fresh, docParentNode, prev, sync);
    fresh = [];
  };
  // How many of the next children moved with one before them.
  let moving = 0;
  lexicalChildren.forEach((lexicalChild, i) => {
    const docNode = docNodes[i];
    if (!docNode) {
      fresh.push(lexicalChild);
      return;
    }
    $insertFresh();
    if (moving) moving--;
    else if (!kept.has(i))
      moving = place(
        docNode,
        docParentNode,
        prev,
        (next, k) => next === docNodes[i + k],
        sync,
      );
    $syncNodeContent(docNode, lexicalChild, sync);
    prev = docNode;
  });
  $insertFresh();
}

/**
 * Reads the compact JSON that a node had before the update, or the one that
 * it replaced (see `$keepReplaced`).
 */
const $jsonBefore =
  (node: LexicalNode, { prevState, replaced, editor }: Sync) =>
  () => {
    const key = node.getKey();
    const before = prevState._nodeMap.get(replaced?.get(key) ?? key);
    return before && prevState.read(() => before.exportJSON(true), { editor });
  };

const keyOf = (docNode: DocNode, { doc, keyBinding }: Sync) =>
  docNode === doc.root
    ? "root"
    : keyBinding.docNodeIdToLexicalKey.get(docNode.id);

/** The DocNode of a Lexical key, if it has one in the document. */
function docNodeOf(key: NodeKey, { doc, keyBinding }: Sync) {
  const docNodeId = keyBinding.lexicalKeyToDocNodeId.get(key);
  return docNodeId === undefined ? undefined : doc.getNodeById(docNodeId);
}

/**
 * Moves `start` under `parent`, right after `prev` or first, with the
 * siblings after it that `follows` takes (`k` from 1, `last` the one before
 * `next`): one move of them all, so what another replica inserts between
 * them at the same time goes with them (Backspace at the start of a
 * paragraph moves its text nodes and deletes it). Returns how many siblings
 * went with it.
 *
 * With them goes the block that they were in, if it left the editor and all
 * that it had goes to `parent` (see `$planAbsorbed`).
 */
function place(
  start: DocNode,
  parent: DocNode,
  prev: DocNode | undefined,
  follows: (next: DocNode, k: number, last: DocNode) => boolean,
  sync: Sync,
) {
  // It shows: someone else moved it out of the line that it was absorbed in.
  setAbsorbed(start);
  let end = start;
  let count = 0;
  for (let next = end.next; next && follows(next, count + 1, end); ) {
    end = next;
    setAbsorbed(end);
    next = end.next;
    count++;
  }
  const block = $ownerOf(start);
  if (
    block &&
    sync.absorbing.has(block) &&
    sync.absorbing.get(block) === keyOf(parent, sync) &&
    !isInside(parent, block)
  ) {
    sync.absorbing.delete(block);
    // An empty block in it that left the editor would show again.
    for (const child of $viewChildren(block))
      if ($isBlock(child) && !$lexicalNodeOf(child, sync.keyBinding))
        sync.removed.push(child);
    if (!prev) block.move(parent, "prepend");
    else if (block.prev !== prev) block.move(prev, "after");
    setAbsorbed(block, $isBlock(start) ? BETWEEN_BLOCKS : IN_LINE);
  } else if (prev) {
    if (start.prev !== prev) start.to(end).move(prev, "after");
  } else if (parent.first !== start) {
    start.to(end).move(parent, "prepend");
  }
  return count;
}

/**
 * Inserts the DocNodes of new Lexical nodes under `parent`, right after
 * `prev` or first, with their descendants, and returns the last one. A
 * descendant that already has a DocNode is moved into its new parent.
 */
function $insertDocNodes(
  lexicalNodes: LexicalNode[],
  parent: DocNode,
  prev: DocNode | undefined,
  sync: Sync,
): DocNode | undefined {
  const { lexicalKeyToDocNodeId, docNodeIdToLexicalKey } = sync.keyBinding;
  const created: [NodeKey, DocNode][] = [];
  const moved: Moved[] = [];
  const newDocNodes = lexicalNodes.map((lexicalNode) =>
    createDocNodeFromLexical(lexicalNode, created, moved, sync),
  );

  if (prev) {
    prev.insertAfter(...newDocNodes);
  } else {
    parent.prepend(...newDocNodes);
  }

  // A node gets its id when it is inserted: map the keys only now.
  for (const [key, docNode] of created) {
    lexicalKeyToDocNodeId.set(key, docNode.id);
    docNodeIdToLexicalKey.set(docNode.id, key);
  }

  // From the top down and from left to right: a node's previous sibling is
  // in place before it. Siblings that go right after each other into the
  // same parent are one move (see `place`).
  let moving = 0;
  moved.forEach(([child, docNode, newParent, newPrev], i) => {
    if (moving) moving--;
    else
      moving = place(
        docNode,
        newParent,
        newPrev,
        (next, k, last) => {
          const after = moved[i + k];
          return (
            after?.[1] === next && after[2] === newParent && after[3] === last
          );
        },
        sync,
      );
    $syncNodeContent(docNode, child, sync);
  });

  return newDocNodes.at(-1);
}

/**
 * A Lexical node that already has a DocNode, under a new Lexical node: its
 * DocNode, the new parent, and its previous sibling there.
 */
type Moved = [LexicalNode, DocNode, DocNode, DocNode | undefined];

/**
 * Finds the blocks that left the editor and whose children are all in one
 * other element now (a paragraph joined to the one before it, a list that
 * became paragraphs): they go there with them (see `place`), and are absorbed.
 */
function $planAbsorbed(sync: Sync) {
  for (const key of sync.dirtyElements.keys()) {
    const docNode = docNodeOf(key, sync);
    if (!docNode || $getNodeByKey(key)?.isAttached() || !$isBlock(docNode))
      continue;
    const parents = new Set<LexicalNode | undefined>();
    for (const child of $viewChildren(docNode)) {
      const node = $lexicalNodeOf(child, sync.keyBinding);
      if (node) parents.add(node.getParent() ?? undefined);
      else if ($hasContent(child)) parents.add(undefined);
    }
    const [parent] = parents;
    if (parents.size === 1 && parent && !parent.isInline())
      sync.absorbing.set(docNode, parent.getKey());
  }
}

/**
 * Absorbs a block that left the editor in the line that got letters of it,
 * right after them, or for an empty one in the line where the cursor is now:
 * what others write in it at the same time shows there. Returns whether any
 * line did.
 */
function $absorbInLine(block: DocNode, sync: Sync) {
  if (!$isBlock(block)) return false;
  const receiver = sync.letterMoves?.receivers.find(({ segments }) =>
    segments.some(
      (segment) =>
        "source" in segment &&
        segment.source.docNode &&
        isInside(segment.source.docNode, block),
    ),
  );
  let place = receiver && docNodeOf(receiver.change.key, sync);
  let side: "before" | "after" | "append" = "after";
  const selection = $getSelection();
  if (!place && !$hasContent(block) && $isRangeSelection(selection)) {
    const { key, offset, type } = selection.anchor;
    place = docNodeOf(key, sync);
    if (type === "element") side = "append";
    else if (offset === 0) side = "before";
  }
  // Next to the link that has them, not in it.
  while (side !== "append" && place?.parent && !$isBlock(place.parent))
    place = place.parent;
  if (!place || isInside(place, block)) return false;
  if (side === "append" && !$isLine(place)) return false;
  block.move(place, side);
  // The rest of it was deleted.
  const $empty = (docNode: DocNode) => {
    if ($lexicalNodeOf(docNode, sync.keyBinding)) return;
    if ($isBlock(docNode)) setAbsorbed(docNode, IN_LINE);
    for (let child = docNode.first; child; ) {
      const { next } = child;
      $empty(child);
      child = next;
    }
    if (!$hasContent(docNode) || docNode.first) return;
    // The other kinds of text (a tab) are never empty.
    if (docNode.is(LexicalDocNode) && docNode.state.k.get() === "text")
      docNode.state.t.delete(0, docNode.state.t.length);
    else docNode.delete();
  };
  $empty(block);
  return true;
}

/**
 * Adds the elements that the document shows with other children than the
 * editor of this user, and the ones that show those: Lexical can put a list in
 * a paragraph (see `$viewChildren`).
 */
function $addMisplaced(misplaced: Set<DocNode>, sync: Sync) {
  for (const key of sync.dirtyElements.keys()) {
    const element = $getNodeByKey(key);
    const docNode = docNodeOf(key, sync);
    if (!docNode || !$isElementNode(element) || !element.isAttached()) continue;
    for (const lexicalChild of element.getChildren()) {
      const child = docNodeOf(lexicalChild.getKey(), sync);
      if (!child || $isInPlace(child, docNode)) continue;
      misplaced.add(docNode);
      for (const place of $placesOf(child)) misplaced.add(place);
    }
  }
}

function isInside(docNode: DocNode, block: DocNode) {
  let node: DocNode | undefined = docNode;
  while (node && node !== block) node = node.parent;
  return node === block;
}

/**
 * Deletes the DocNodes that left their parent, unless their Lexical node is
 * still in the editor (it went to another parent, and its DocNode was moved
 * there), or a line absorbs them.
 */
function $deleteRemoved(sync: Sync) {
  const { doc, keyBinding, removed } = sync;
  const absorbed = new Set<DocNode>();
  // From the last one: the undo puts them back from the first one, each next
  // to one that is already there.
  for (const docNode of removed.reverse()) {
    if ($lexicalNodeOf(docNode, keyBinding)) continue;
    // Already deleted with an ancestor.
    if (!doc.getNodeById(docNode.id)) continue;
    $forget(docNode, keyBinding);
    if ($isAbsorbed(docNode) || $absorbInLine(docNode, sync))
      absorbed.add(docNode);
    else {
      $keepShown(docNode, sync);
      docNode.delete();
    }
  }
  const owners = new Set([...absorbed].map($ownerOf));
  for (const owner of owners)
    if (owner) $dropOldAbsorbed(owner, absorbed, sync);
}

/** How many empty blocks a block keeps absorbed in it. */
const MAX_ABSORBED = 20;

/**
 * Deletes the empty blocks that were absorbed in `owner` before this update,
 * if there are many: joining lines again and again does not make the document
 * grow without end.
 */
function $dropOldAbsorbed(owner: DocNode, absorbed: Set<DocNode>, sync: Sync) {
  let count = 0;
  const old: DocNode[] = [];
  const $visit = (docNode: DocNode, inOld: boolean) => {
    for (let child = docNode.first; child; child = child.next) {
      if (!$isAbsorbed(child)) continue;
      count++;
      const isOld = !inOld && !absorbed.has(child) && !$hasContent(child);
      if (isOld) old.push(child);
      $visit(child, inOld || isOld);
    }
  };
  $visit(owner, false);
  if (count <= MAX_ABSORBED) return;
  for (const docNode of old) {
    $keepShown(docNode, sync);
    docNode.delete();
  }
}

/**
 * Moves what is in `docNode` but shows somewhere else to where it shows, since
 * `docNode` goes: a block that is misplaced in it (see `$viewChildren`).
 */
function $keepShown(docNode: DocNode, sync: Sync) {
  for (let child = docNode.first; child; ) {
    const { next } = child;
    const node = $lexicalNodeOf(child, sync.keyBinding);
    if (!node) $keepShown(child, sync);
    else {
      const before = node.getPreviousSibling();
      const parent = node.getParent();
      const place = before && docNodeOf(before.getKey(), sync);
      const into =
        parent &&
        ($isRootNode(parent)
          ? sync.doc.root
          : docNodeOf(parent.getKey(), sync));
      if (place) child.move(place, "after");
      else if (into) child.move(into, "prepend");
    }
    child = next;
  }
}

/** Forgets the Lexical nodes of `docNode` and of what is in it. */
function $forget(docNode: DocNode, keyBinding: KeyBinding) {
  const { lexicalKeyToDocNodeId, docNodeIdToLexicalKey } = keyBinding;
  const key = docNodeIdToLexicalKey.get(docNode.id);
  if (key !== undefined && !$lexicalNodeOf(docNode, keyBinding)) {
    lexicalKeyToDocNodeId.delete(key);
    docNodeIdToLexicalKey.delete(docNode.id);
  }
  for (let child = docNode.first; child; child = child.next)
    $forget(child, keyBinding);
}

/**
 * Update an existing DocNode's content from LexicalNode
 * Only processes dirty nodes to avoid unnecessary work. A node Lexical did
 * not copy has the same JSON as before: only its children can have changed.
 */
function $syncNodeContent(
  docNode: DocNode,
  lexicalNode: LexicalNode,
  sync: Sync,
): void {
  const lexicalKey = lexicalNode.getKey();
  const isDirty =
    sync.dirtyElements.has(lexicalKey) || sync.dirtyLeaves.has(lexicalKey);

  if (!isDirty) {
    return;
  }

  if (
    (sync.forced.has(lexicalKey) ||
      sync.prevState._nodeMap.get(lexicalKey) !== lexicalNode) &&
    docNode.is(LexicalDocNode)
  ) {
    writeLexicalNode(docNode, lexicalNode, sync);
  }

  // Recurse into children if element
  if ($isElementNode(lexicalNode)) {
    $syncChildren(docNode, lexicalNode, sync);
  }
}

/**
 * Writes a Lexical node into its DocNode: its JSON (see `$writeLexicalJson`),
 * and the text of a `TextNode` in `t`, with the smallest edit (`set` keeps
 * the start and the end the old and the new text share). The text is the
 * one its JSON writes, as Lexical reads it back: a node's `exportJSON` can
 * write another text than `getTextContent()`. Compact JSON leaves out a text
 * at its default (a `TabNode`'s `\t`): then it is `getTextContent()`.
 */
function writeLexicalNode(
  docNode: DocNode<typeof LexicalDocNode>,
  lexicalNode: LexicalNode,
  sync: Sync,
): void {
  if (!$isTextNode(lexicalNode)) {
    const json = lexicalNode.exportJSON(true);
    $writeLexicalJson(
      docNode,
      lexicalNode,
      json,
      $jsonBefore(lexicalNode, sync),
    );
    return;
  }
  const json = lexicalNode.exportJSON(true);
  const key = lexicalNode.getKey();
  // The letters of a move are written once the structure is in place.
  if (!sync.letterMoves?.keys.has(key))
    writeText(
      docNode,
      json.text ?? lexicalNode.getTextContent(),
      cursorIn(key),
    );
  $writeLexicalJson(docNode, lexicalNode, json, $jsonBefore(lexicalNode, sync));
}

/**
 * Where the cursor is in the text node of `key` after the edit, if it is a
 * collapsed cursor there, or right before it, at the end of the text next to
 * it (a delete that starts there ends in this one); `Infinity` otherwise.
 */
function cursorIn(key: NodeKey): number {
  const selection = $getSelection();
  if (!$isRangeSelection(selection) || !selection.isCollapsed())
    return Infinity;
  const { anchor } = selection;
  if (anchor.type !== "text") return Infinity;
  if (anchor.key === key) return anchor.offset;
  const before = $getNodeByKey(key)?.getPreviousSibling();
  return before?.getKey() === anchor.key &&
    before.getTextContentSize() === anchor.offset
    ? 0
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

/**
 * Create a new DocNode from a LexicalNode, and add each Lexical key with its
 * new DocNode to `created`: the DocNodes get their ids once inserted. A
 * descendant that already has a DocNode is added to `moved` instead.
 */
function createDocNodeFromLexical(
  lexicalNode: LexicalNode,
  created: [NodeKey, DocNode][],
  moved: Moved[],
  sync: Sync,
): DocNode {
  const newDocNode = sync.doc.createNode(LexicalDocNode);

  writeLexicalNode(newDocNode, lexicalNode, sync);
  created.push([lexicalNode.getKey(), newDocNode]);

  // Recursively create children if element
  if ($isElementNode(lexicalNode)) {
    let prev: DocNode | undefined;
    for (const child of lexicalNode.getChildren()) {
      const docNode = docNodeOf(child.getKey(), sync);
      if (docNode) {
        moved.push([child, docNode, newDocNode, prev]);
        prev = docNode;
      } else {
        prev = createDocNodeFromLexical(child, created, moved, sync);
        newDocNode.append(prev);
      }
    }
  }

  return newDocNode;
}
