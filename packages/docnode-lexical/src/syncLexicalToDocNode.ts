import { type Doc, type DocNode } from "@docukit/docnode";
import {
  $getNodeByKey,
  $getRoot,
  $getSelection,
  $getSlot,
  $isElementNode,
  $isRangeSelection,
  $isTextNode,
  COLLABORATION_TAG,
  type EditorState,
  type LexicalEditor,
  type LexicalNode,
  type NodeKey,
} from "lexical";

import {
  LexicalDocNode,
  writeLexicalJson,
  writeProps,
} from "./lexicalDocNode.js";
import {
  $planLetterMoves,
  moveLetters,
  splitsPair,
  type LetterMoves,
} from "./letterMoves.js";
import { SKIP_UNDO_TAG } from "./constants.js";
import {
  $joinMerged,
  $lexicalNodeOf,
  $lexicalParentOf,
  $recordNormalized,
  bindKey,
  unbind,
  docNodeOf,
  type Normalized,
} from "./normalization.js";
import {
  $childrenOf,
  $hostOf,
  $isHost,
  $nodesIn,
  $slotsOf,
  childBeside,
  childrenOf,
  contentOf,
  hostOf,
  slotIn,
  slotName,
  slotsOf,
  type Host,
} from "./slots.js";
import type { KeyBinding } from "./types.js";

// Track which editor is currently making changes to prevent reapplying own changes
// without this, a change in lexical would trigger a change in docnode,
// which would trigger a change in lexical, etc.
export const applyingOwnChanges = new WeakSet<LexicalEditor>();

export function syncLexicalToDocNode(
  doc: Doc,
  editor: LexicalEditor,
  keyBinding: KeyBinding,
  normalized: Normalized,
) {
  /**
   * Takes the nodes that a slot hides out of it, right after the block of the
   * root that has it, where any node can be: a slot shows one node, and gets
   * others when two people fill it at once, or when one adds a line after the
   * one that another puts in it. It is a change of its own, which the editor
   * shows as one of another person, and it waits for a local update, as
   * `Normalized`: who only looks does not write.
   */
  let isDue = false;
  const takeOutHidden = () => {
    const { hidden } = normalized;
    // With an update that is not done yet, after it.
    isDue = !!editor._pendingEditorState;
    if (isDue || hidden.size === 0) return;
    // From the last one: each one goes right after the block.
    const ids = [...hidden].reverse();
    hidden.clear();
    const $takeOutAll = () => {
      for (const id of ids) {
        const docNode = doc.getNodeById(id);
        if (
          !docNode ||
          slotName(docNode.parent) === undefined ||
          $lexicalNodeOf(docNode, keyBinding) ||
          // What is in a hidden one goes out with it.
          !$lexicalParentOf(docNode, keyBinding)
        )
          continue;
        let block = docNode;
        while (block.parent && block.parent !== doc.root) block = block.parent;
        place(docNode, doc.root, block);
      }
    };
    doc.forceCommit(() => editor.getEditorState().read($takeOutAll), {
      skipUndo: true,
    });
    // One that went out can have slots that hide others.
    takeOutHidden();
  };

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
      // Not in this listener: Lexical would join it with what the app updates
      // in its own ones, and take that for a change of another person.
      isDue ||= !tags.has(COLLABORATION_TAG) && dirtyElements.has("root");
      if (isDue) queueMicrotask(takeOutHidden);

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
      if (applyingOwnChanges.has(editor)) {
        return;
      }

      // Only sync if root has changes
      if (!dirtyElements.has("root")) {
        return;
      }

      // Mark that this editor is making changes
      applyingOwnChanges.add(editor);

      try {
        const sync: Sync = {
          doc,
          editor,
          keyBinding,
          dirtyElements,
          dirtyLeaves,
          prevState: prevEditorState,
          removed: [],
          forced: new Set(),
        };
        editorState.read(
          () => {
            $keepReplaced(sync);
            $addSlots(sync);
          },
          { editor },
        );
        const syncToDocNode = () => {
          // Read Lexical state and sync to DocNode
          editorState.read(
            () => {
              if (normalized.keys.size > 0) $addNormalized(sync, normalized);
              // Structure first, letters next (both DocNodes of a move must
              // be in the document), deletes last.
              sync.letterMoves = $planLetterMoves(sync);
              const root = $getRoot();
              if (sync.prevState._nodeMap.get("root") !== root)
                writeProps(
                  doc.root.additionalState,
                  root.exportJSON(true),
                  false,
                );
              $syncChildren(doc.root, root, sync);
              if (sync.letterMoves)
                moveLetters(sync.letterMoves, (key) => docNodeOf(key, sync));
              $deleteRemoved(sync);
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
      } finally {
        // Clear the flag synchronously after doc.forceCommit() completes
        applyingOwnChanges.delete(editor);
      }
    },
  );

  return unregisterEditorListener;
}

/**
 * Adds the slots that a DocNode does not have yet. Apart from what is put in
 * them: an undo of that does not take the slot away, as others can have filled
 * it.
 */
function $addSlots(sync: Sync) {
  const { doc, prevState } = sync;
  for (const node of $dirtyNodes(sync)) {
    const key = node.getKey();
    // Lexical copies a node to change its slots.
    if (!$isHost(node) || prevState._nodeMap.get(key) === node) continue;
    const host = docNodeOf(key, sync);
    for (const [name] of $slotsOf(node))
      if (host && !slotsOf(host, name)[0])
        doc.forceCommit(() => void slotIn(host, name), { skipUndo: true });
  }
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
  /** The dirty nodes under each parent (see `$dirtyChildrenByParent`). */
  dirtyChildren?: Map<NodeKey, LexicalNode[]>;
  /**
   * The DocNodes that left their parent. They are deleted at the end of the
   * update, unless their Lexical node went to another parent (see
   * `$deleteRemoved`).
   */
  removed: DocNode[];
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
    for (let node = $getNodeByKey(key) ?? undefined; node; node = $hostOf(node))
      dirtyElements.set(node.getKey(), true);
  };
  for (const key of normalized.keys) {
    const node = $getNodeByKey(key);
    dirtyLeaves.add(key);
    if (node?.isAttached()) {
      sync.forced.add(key);
      $addParent($hostOf(node)?.getKey());
      continue;
    }
    const parent = docNodeOf(key, sync)?.parent;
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
  const { docNodeIdToLexicalKey } = sync.keyBinding;
  const keys = [...sync.dirtyElements.keys()];
  for (const key of keys) {
    const old = sync.prevState._nodeMap.get(key);
    const docNode = docNodeOf(key, sync);
    if (!docNode || !$isElementNode(old) || $getNodeByKey(key)?.isAttached())
      continue;
    const node = $replacementOf(docNode, sync.keyBinding);
    const hostKey = node && $hostOf(node)?.getKey();
    if (
      !$isElementNode(node) ||
      docNodeOf(node.getKey(), sync) ||
      // What is in a new block in the place of an empty one was not in it: a
      // paste is not the block that it replaces.
      (contentOf(docNode).length === 0 && $nodesIn(node).length > 0) ||
      !node.canBeEmpty() ||
      // A block can answer from its props, which it had before the update.
      !sync.prevState.read(
        () => old.canBeEmpty() && $hostOf(old)?.getKey() === hostKey,
        { editor: sync.editor },
      )
    )
      continue;
    bindKey(sync.keyBinding, docNode.id, node.getKey());
    // An empty one next to it can be found now.
    for (const side of ["prev", "next"] as const)
      keys.push(
        docNodeIdToLexicalKey.get(childBeside(docNode, side)?.id ?? "") ?? "",
      );
  }
}

/**
 * The node that has the children of the block of `docNode`, which left the
 * editor, or what is in its place if it was empty. None if its children left
 * the editor too: it was deleted, and what is there now is something else.
 */
function $replacementOf(docNode: DocNode, keyBinding: KeyBinding) {
  const content = contentOf(docNode);
  for (const child of content) {
    const lexicalChild = $lexicalNodeOf(child, keyBinding);
    if (lexicalChild) return $hostOf(lexicalChild);
  }
  if (content.length > 0) return;
  const element = $lexicalParentOf(docNode, keyBinding);
  if (!$isHost(element)) return;
  const slot = slotName(docNode.parent);
  if (slot !== undefined) return $getSlot(element, slot);
  if (!$isElementNode(element)) return;
  const prev = childBeside(docNode, "prev");
  const next = childBeside(docNode, "next");
  const before = prev && $lexicalNodeOf(prev, keyBinding);
  if (before) return before.getNextSibling();
  const after = next && $lexicalNodeOf(next, keyBinding);
  if (after) return after.getPreviousSibling();
  if (prev && next) return;
  return prev ? element.getLastChild() : element.getFirstChild();
}

/**
 * Syncs the slots and children of a Lexical element to its DocNode. Lexical copies an
 * element to add, remove or move one of its children; an element it did not
 * copy has the same children as before, so only its dirty children are
 * visited (as `@lexical/y` does), and a keystroke does not walk every
 * paragraph of the document.
 */
function $syncChildren(
  docParentNode: DocNode,
  lexicalNode: Host,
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
  $reconcile(docParentNode, lexicalNode, sync);
}

/**
 * Syncs the dirty children of an element whose children did not change.
 * Returns false, without writing anything, if one of them has no DocNode
 * under `docParentNode`.
 */
function $syncDirtyChildren(
  docParentNode: DocNode,
  lexicalNode: Host,
  sync: Sync,
): boolean {
  sync.dirtyChildren ??= $dirtyChildrenByParent(sync);
  const lexicalChildren = sync.dirtyChildren.get(lexicalNode.getKey()) ?? [];
  const pairs: [DocNode, LexicalNode][] = [];
  for (const lexicalChild of lexicalChildren) {
    const docNode = docNodeOf(lexicalChild.getKey(), sync);
    if (!docNode || hostOf(docNode) !== docParentNode) return false;
    pairs.push([docNode, lexicalChild]);
  }
  for (const [docNode, lexicalChild] of pairs) {
    $syncNodeContent(docNode, lexicalChild, sync);
  }
  return true;
}

/** The dirty nodes of the update in the editor, under each parent's key. */
function $dirtyChildrenByParent(sync: Sync) {
  const byParent = new Map<NodeKey, LexicalNode[]>();
  for (const node of $dirtyNodes(sync)) {
    const parentKey = $hostOf(node)?.getKey();
    if (parentKey === undefined) continue;
    const children = byParent.get(parentKey);
    if (children) children.push(node);
    else byParent.set(parentKey, [node]);
  }
  return byParent;
}

/** The dirty nodes of the update that are in the editor state. */
const $dirtyNodes = ({ dirtyElements, dirtyLeaves }: Sync) =>
  [...dirtyElements.keys(), ...dirtyLeaves].flatMap(
    (key) => $getNodeByKey(key) ?? [],
  );

/** Makes the children and the slots of a DocNode the ones of its Lexical node. */
function $reconcile(docParentNode: DocNode, lexicalNode: Host, sync: Sync) {
  $reconcileChildren(docParentNode, $childrenOf(lexicalNode), sync);
  // What was in the slots, but not what they hide: nobody saw it.
  for (const child of childrenOf(docParentNode))
    if (slotName(child) !== undefined)
      sync.removed.push(
        ...childrenOf(child).filter(({ id }) =>
          sync.prevState._nodeMap.has(
            sync.keyBinding.docNodeIdToLexicalKey.get(id) ?? "",
          ),
        ),
      );
  for (const [name, node] of $slotsOf(lexicalNode)) {
    const docNode = docNodeOf(node.getKey(), sync);
    const slot = slotIn(docParentNode, name);
    if (!docNode) $insertDocNodes([node], slot, undefined, sync);
    else {
      place(docNode, slot);
      $syncNodeContent(docNode, node, sync);
    }
  }
}

/**
 * Makes the DocNode children of `docParentNode`, but its slots, the same list
 * as `lexicalChildren`, and syncs the dirty ones. A child whose Lexical
 * key has a DocNode keeps it, also when it comes from another parent, so
 * what other people type in it stays. Only the children that left the
 * longest run in the old order are moved: moving one paragraph is one move.
 */
function $reconcileChildren(
  docParentNode: DocNode,
  lexicalChildren: LexicalNode[],
  sync: Sync,
): void {
  const docNodes = lexicalChildren.map((child) =>
    docNodeOf(child.getKey(), sync),
  );

  const oldIndex = new Map<DocNode, number>();
  for (const child of childrenOf(docParentNode))
    if (slotName(child) === undefined) oldIndex.set(child, oldIndex.size);
  const kept = longestIncreasing(
    docNodes.map((docNode) => (docNode && oldIndex.get(docNode)) ?? -1),
  );
  const stays = new Set(docNodes);
  for (const child of oldIndex.keys())
    if (!stays.has(child)) sync.removed.push(child);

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
      );
    $syncNodeContent(docNode, lexicalChild, sync);
    prev = docNode;
  });
  $insertFresh();
}

/**
 * Moves `start` under `parent`, right after `prev` or first, with the
 * siblings after it that `follows` takes (`k` from 1, `last` the one before
 * `next`): one move of them all, so what another replica inserts between
 * them at the same time goes with them (Backspace at the start of a
 * paragraph moves its text nodes and deletes it). Returns how many siblings
 * went with it.
 */
function place(
  start: DocNode,
  parent: DocNode,
  prev?: DocNode,
  follows = (_next: DocNode, _k: number, _last: DocNode) => false,
) {
  let end = start;
  let count = 0;
  for (let next = end.next; next && follows(next, count + 1, end); ) {
    end = next;
    next = end.next;
    count++;
  }
  if (prev) {
    if (start.prev !== prev) start.to(end).move(prev, "after");
  } else if (parent.first !== start) {
    start.to(end).move(parent, "prepend");
  }
  return count;
}

/**
 * The positions of the longest run of `order` that only goes up (its longest
 * increasing subsequence), without the negative values.
 */
function longestIncreasing(order: number[]): Set<number> {
  // tails[k]: the position where the lowest run of length k + 1 ends.
  const tails: number[] = [];
  const before: number[] = [];
  order.forEach((value, i) => {
    if (value < 0) return;
    let low = 0;
    let high = tails.length;
    while (low < high) {
      const middle = (low + high) >> 1;
      if ((order[tails[middle] ?? 0] ?? 0) < value) low = middle + 1;
      else high = middle;
    }
    before[i] = low > 0 ? (tails[low - 1] ?? -1) : -1;
    tails[low] = i;
  });
  const positions = new Set<number>();
  for (let i = tails.at(-1) ?? -1; i >= 0; i = before[i] ?? -1) {
    positions.add(i);
  }
  return positions;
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
  for (const [key, docNode] of created)
    bindKey(sync.keyBinding, docNode.id, key);

  // From the top down and from left to right: a node's previous sibling is
  // in place before it. Siblings that go right after each other into the
  // same parent are one move (see `place`).
  let moving = 0;
  moved.forEach(([child, docNode, newParent, newPrev], i) => {
    if (moving) moving--;
    else
      moving = place(docNode, newParent, newPrev, (next, k, last) => {
        const after = moved[i + k];
        return (
          after?.[1] === next && after[2] === newParent && after[3] === last
        );
      });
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
 * Deletes the DocNodes that left their parent, unless their Lexical node is
 * still in the editor: then it went to another parent, and its DocNode was
 * moved there.
 */
function $deleteRemoved({ doc, keyBinding, removed }: Sync) {
  // From the last one: the undo puts them back from the first one, each next
  // to one that is already there.
  for (const docNode of removed.reverse()) {
    if ($lexicalNodeOf(docNode, keyBinding)) continue;
    // Already deleted with an ancestor.
    if (!doc.getNodeById(docNode.id)) continue;
    unbind(keyBinding, docNode.id);
    docNode.delete();
  }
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

  // Recurse into its slots and children
  if ($isHost(lexicalNode)) {
    $syncChildren(docNode, lexicalNode, sync);
  }
}

/**
 * Writes a Lexical node into its DocNode: its JSON (see `writeLexicalJson`),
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
    writeLexicalJson(docNode, lexicalNode.exportJSON(true), false);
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
  writeLexicalJson(docNode, json, true);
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

  // Recursively create its slots and children
  if ($isHost(lexicalNode)) {
    const addTo = (parent: DocNode, children: LexicalNode[]) => {
      let prev: DocNode | undefined;
      for (const child of children) {
        const docNode = docNodeOf(child.getKey(), sync);
        if (docNode) moved.push([child, docNode, parent, prev]);
        else
          parent.append(createDocNodeFromLexical(child, created, moved, sync));
        prev = docNode ?? parent.last;
      }
    };
    addTo(newDocNode, $childrenOf(lexicalNode));
    for (const [name, node] of $slotsOf(lexicalNode))
      addTo(slotIn(newDocNode, name), [node]);
  }

  return newDocNode;
}
