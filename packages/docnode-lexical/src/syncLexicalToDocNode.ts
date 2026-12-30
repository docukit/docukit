import type { Doc, DocNode } from "@docukit/docnode";
import { _INTERNAL_nextLetter as nextLetter } from "@docukit/docnode/internal";
import {
  $getNodeByKey,
  $getRoot,
  $getSelection,
  $isElementNode,
  $isRangeSelection,
  $isRootNode,
  COLLABORATION_TAG,
  type ElementNode,
  type EditorState,
  type LexicalEditor,
  type LexicalNode,
  type NodeKey,
} from "lexical";

import { SKIP_UNDO_TAG } from "./constants.js";
import {
  $blockChildren,
  $inlineChildren,
  $isLetter,
  $lineOfElement,
  runsOf,
} from "./letters.js";
import {
  $lineAround,
  $offsetIn,
  $selectionBookmark,
} from "./letterSelection.js";
import {
  LexicalDocNode,
  $writeLexicalNode,
  $writeProps,
} from "./lexicalDocNode.js";
import {
  matchLetters,
  splitsPair,
  type Join,
  type Segment,
} from "./matchLetters.js";
import { longestIncreasing } from "./order.js";
import {
  $isLetterShown,
  $lexicalNodeOf,
  $showElements,
  textRangesOf,
  type Binding,
} from "./show.js";
import { $transformSelection } from "./syncDocNodeToLexical/transformSelection.js";
import type { KeyBinding } from "./types.js";
import {
  $hasContent,
  $isBlock,
  $isInPlace,
  $isLine,
  $placesOf,
  $textsOf,
  $viewChildren,
  $viewParent,
  $viewSiblings,
  $absorption,
  BETWEEN_BLOCKS,
  IN_LINE,
  setAbsorbed,
  $isAbsorbed,
  $ownerOf,
  type Absorption,
} from "./view.js";
import { $writeLooks, writeLetters, type Line } from "./writeLetters.js";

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

export function syncLexicalToDocNode(editor: LexicalEditor, binding: Binding) {
  const { doc, keyBinding } = binding;
  // Sync Lexical → DocNode
  const unregisterEditorListener = editor.registerUpdateListener(
    ({ editorState, prevEditorState, dirtyElements, dirtyLeaves, tags }) => {
      // Skip if update is remote (from another editor) to avoid infinite loop.
      if (tags.has(COLLABORATION_TAG)) return;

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

      const differs = new Set<DocNode>();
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
                rescued: [],
                absorbing: new Map(),
                lines: new Map(),
                segments: new Map(),
              };
              const [, clock] = nextLetter(doc);
              $keepReplaced(sync);
              const taken = $keepWithText(sync);
              // Structure first, letters next (both DocNodes of a move must
              // be in the document), deletes and looks last.
              $collectLines(sync, taken);
              const { segments, lost } = matchLetters(
                [...sync.lines.values()],
                $joinOf(sync),
              );
              sync.segments = segments;
              $planJoined(sync);
              $planAbsorbed(sync);
              const root = $getRoot();
              if (sync.prevState._nodeMap.get("root") !== root)
                $writeProps(doc.root, root, $jsonBefore(root, sync));
              $syncChildren(doc.root, root, sync);
              for (const line of sync.lines.values()) {
                const docNode = docNodeOf(line.key, sync);
                if (docNode?.is(LexicalDocNode)) line.docNode = docNode;
              }
              writeLetters(doc, segments, lost);
              $deleteRemoved(sync);
              $writeLooks([...sync.lines.values()], lost, clock, binding);
              $addDifferent(differs, sync, binding);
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
        // The document shows something else: a block in another place, or a
        // link around a comment that is around it.
        if (differs.size > 0) {
          const selection = editorState.read(
            () => $selectionBookmark(editorState, doc, keyBinding),
            { editor },
          );
          editor.update(
            () => {
              $showElements(differs, binding);
              $transformSelection(selection, doc, keyBinding);
            },
            { discrete: true, skipTransforms: true, tag: COLLABORATION_TAG },
          );
        }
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
  /** The lines whose letters can have changed, by their key. */
  lines: Map<NodeKey, Line>;
  /** The blocks that show, and have to show in another place. */
  rescued: DocNode[];
  /** What the letters of each line are made of (see `matchLetters`). */
  segments: Map<Line, Segment<Line>[]>;
};

/** The lines whose letters can have changed, and the ones that left the editor. */
function $collectLines(sync: Sync, taken: Set<DocNode>) {
  const $add = (key: NodeKey) => {
    const node = $getNodeByKey(key);
    if (sync.lines.has(key) || $isRootNode(node)) return;
    const element = node?.isAttached() ? node : undefined;
    const docNode = docNodeOf(key, sync);
    if (element && (!$isElementNode(element) || $isLetter(element))) return;
    const line = docNode?.is(LexicalDocNode) ? docNode : undefined;
    // The letters of one that is not absorbed any more are not of this line.
    const letters = line
      ? $textsOf(line)
          .filter((text) => taken.has(line) || !taken.has(text))
          .flatMap(textRangesOf)
      : [];
    const runs = element ? runsOf($lineOfElement(element)) : [];
    // A link can have no letters: Lexical puts one around a rule.
    if (letters.length > 0 || (element && $inlineChildren(element).length > 0))
      sync.lines.set(key, {
        key,
        element,
        docNode: line,
        letters,
        runs,
        old: letters.map(({ text }) => text).join(""),
        next: element && runs.map(({ text }) => text).join(""),
        cursor: element && $cursorIn(element),
      });
    if (!element && docNode)
      for (const childKey of $keysThatLeft(docNode, sync)) $add(childKey);
  };
  for (const key of sync.dirtyElements.keys()) $add(key);
}

/**
 * The keys of what is in a block that left the editor and left with it:
 * Lexical only says that the block is dirty (a list, not its items).
 */
const $keysThatLeft = (docNode: DocNode, { keyBinding }: Sync) =>
  $viewChildren(docNode).flatMap((child) => {
    const key = keyBinding.docNodeIdToLexicalKey.get(child.id);
    return key === undefined || $getNodeByKey(key)?.isAttached() ? [] : [key];
  });

/**
 * Finds whether this update joined lines at the cursor: Backspace at the start
 * of one, or a delete from the middle of a line to the middle of a later one,
 * maybe with something typed over it. All the lines that left the editor are
 * right after the one with the cursor, and what is after the cursor is the end
 * of the last one.
 */
function $joinOf(sync: Sync): Join<Line> | undefined {
  const { lines, prevState, replaced, editor } = sync;
  let line: Line | undefined;
  let left = 0;
  for (const each of lines.values())
    if (!each.element) left++;
    else if (each.cursor !== undefined) line = each;
    else if (each.next !== each.old) return undefined;
  const { next = "", cursor, key } = line ?? {};
  if (!line || !key || cursor === undefined || left === 0) return undefined;
  const rest = next.slice(cursor);
  if (!rest) return undefined;
  const last = prevState.read(
    () => {
      let found: Line | undefined;
      let node = $getNodeByKey(replaced?.get(key) ?? key) ?? undefined;
      while (node && left > 0) {
        node = $nextBlock(node);
        const each = node && lines.get(node.getKey());
        if (each && !each.element) {
          found = each;
          left--;
        } else if ($isElementNode(node) && $inlineChildren(node).length > 0)
          return undefined;
      }
      return left > 0 ? undefined : found;
    },
    { editor },
  );
  if (!last?.old.endsWith(rest)) return undefined;
  return splitsPair(last.old, last.old.length - rest.length)
    ? undefined
    : { line, last };
}

/** The block after `node` in the document. */
function $nextBlock(node: LexicalNode) {
  const child = $isElementNode(node) && $blockChildren(node)[0];
  if (child) return child;
  let up = node;
  for (;;) {
    const next = up.getNextSibling();
    if (next) return next;
    const parent = up.getParent();
    if (!parent) return undefined;
    up = parent;
  }
}

/** How many letters of a line are before the cursor, if it is there. */
function $cursorIn(line: ElementNode) {
  const selection = $getSelection();
  if (!$isRangeSelection(selection) || !selection.isCollapsed())
    return undefined;
  const { anchor } = selection;
  let node = $getNodeByKey(anchor.key);
  while (node && $isLetter(node)) node = node.getParent();
  return node?.is(line) ? $offsetIn(line, anchor) : undefined;
}

/**
 * Lexical changes the type of a block (a paragraph into a heading) with a new
 * node, which gets its children and its place. The DocNode of the old one
 * goes to the new one, and changes its type: what other people do to the
 * block at the same time is still done to it.
 *
 * Not for an element that cannot be empty (a list): the document can have one
 * with nothing in it, which the editor does not show.
 */
function $keepReplaced(sync: Sync) {
  const { docNodeIdToLexicalKey } = sync.keyBinding;
  const keys = [...sync.dirtyElements.keys()];
  for (const key of keys) {
    const old = sync.prevState._nodeMap.get(key);
    const docNode = docNodeOf(key, sync);
    if (!docNode || !$isElementNode(old) || $getNodeByKey(key)?.isAttached())
      continue;
    const node = $replacementOf(docNode, old, sync);
    if (
      !$isElementNode(node) ||
      docNodeOf(node.getKey(), sync) ||
      // What is in a new block in the place of an empty one was not in it: a
      // paste is not the block that it replaces.
      ($isEmpty(docNode) && !node.isEmpty()) ||
      // A block can answer from its props, which it had before the update.
      !sync.prevState.read(() => old.canBeEmpty(), { editor: sync.editor }) ||
      !node.canBeEmpty() ||
      node.getParent()?.getKey() !== old.__parent
    )
      continue;
    $give(docNode, node, sync);
    // An empty one next to it can be found now.
    const { prev, next } = $viewSiblings(docNode);
    for (const beside of [prev, next])
      keys.push(docNodeIdToLexicalKey.get(beside?.id ?? "") ?? "");
  }
}

/** Makes `node` the one of `docNode`, instead of the one that it had. */
function $give(docNode: DocNode, node: LexicalNode, sync: Sync) {
  const { lexicalKeyToDocNodeId, docNodeIdToLexicalKey } = sync.keyBinding;
  const key = docNodeIdToLexicalKey.get(docNode.id);
  if (key !== undefined) {
    lexicalKeyToDocNodeId.delete(key);
    (sync.replaced ??= new Map()).set(node.getKey(), key);
  }
  lexicalKeyToDocNodeId.set(node.getKey(), docNode.id);
  docNodeIdToLexicalKey.set(docNode.id, node.getKey());
}

const textOf = (docNode: DocNode) =>
  $textsOf(docNode)
    .map((text) => text.state.t.get())
    .join("");

const $isEmpty = (docNode: DocNode) =>
  $viewChildren(docNode).length === 0 && textOf(docNode) === "";

/**
 * Gives to new lines the DocNode of the one that had their text, so that what
 * other people do to it stays in it:
 * - One that left the editor: an item of a list that is a paragraph now.
 * - One that was absorbed in a line (Enter where two lines were joined).
 * - The line where someone pressed Enter at its start: Lexical leaves it
 *   empty, and puts all of its text in a new one.
 *
 * Returns the ones that were absorbed.
 */
function $keepWithText(sync: Sync) {
  const taken = new Set<DocNode>();
  const fresh = new Map<string, ElementNode>();
  const changed: [DocNode, ElementNode | undefined][] = [];
  const $textIn = (element: ElementNode) =>
    runsOf($lineOfElement(element))
      .map(({ text }) => text)
      .join("");
  const $addLeft = (docNode: DocNode) => {
    changed.push([docNode, undefined]);
    for (const key of $keysThatLeft(docNode, sync)) {
      const child = docNodeOf(key, sync);
      if (child && !sync.dirtyElements.has(key)) $addLeft(child);
    }
  };
  for (const key of sync.dirtyElements.keys()) {
    const node = $getNodeByKey(key);
    const docNode = docNodeOf(key, sync);
    if (!node?.isAttached()) {
      if (docNode) $addLeft(docNode);
    } else if ($isElementNode(node) && !$isRootNode(node) && !$isLetter(node))
      if (docNode) changed.push([docNode, node]);
      else fresh.set($textIn(node), node);
  }
  fresh.delete("");
  if (fresh.size === 0) return taken;
  const $take = (docNode: DocNode, text: string) => {
    const node = fresh.get(text);
    if (!node) return;
    fresh.delete(text);
    $give(docNode, node, sync);
  };
  for (const [docNode, element] of changed) {
    const old = textOf(docNode);
    if (!old) continue;
    if (!element) {
      $take(docNode, old);
      continue;
    }
    const now = $textIn(element);
    for (const absorbed of $textsOf(docNode)) {
      if (absorbed === docNode) continue;
      const text = textOf(absorbed);
      if (!fresh.has(text) || now.length > old.length - text.length) continue;
      for (const each of $textsOf(absorbed)) taken.add(each);
      $take(absorbed, text);
    }
    if (now && old.startsWith(now.charAt(0))) continue;
    for (const [text, node] of fresh)
      if (text.endsWith(old) && node.getParent()?.is(element.getParent())) {
        $take(docNode, text);
        break;
      }
  }
  return taken;
}

/**
 * The node that has the children of the block of `docNode`, which left the
 * editor, or what is in its place if it was empty. None if its children left
 * the editor too: it was deleted, and what is there now is something else.
 */
function $replacementOf(
  docNode: DocNode,
  old: ElementNode,
  { prevState, editor, keyBinding }: Sync,
) {
  if (!$isEmpty(docNode)) {
    const keys = prevState.read(() => old.getChildrenKeys(), { editor });
    for (const key of keys) {
      const child = $getNodeByKey(key);
      if (!child?.isAttached()) continue;
      let parent = child.getParent();
      while (parent && $isLetter(parent)) parent = parent.getParent();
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
    if (!node || parentKey === undefined || $isLetter(node)) return;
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
  const lexicalChildren = $blockChildren(lexicalNode);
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
    } else sync.removed.push(child);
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
      if (!$lexicalNodeOf(child, sync.keyBinding)) sync.removed.push(child);
    if (!prev) block.move(parent, "prepend");
    else if (block.prev !== prev) block.move(prev, "after");
    setAbsorbed(block, BETWEEN_BLOCKS);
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
 * other element now (a list that became paragraphs): they go there with them
 * (see `place`), and are absorbed.
 */
function $planAbsorbed(sync: Sync) {
  for (const key of sync.dirtyElements.keys()) {
    const docNode = docNodeOf(key, sync);
    if (!docNode || $getNodeByKey(key)?.isAttached() || !$isBlock(docNode))
      continue;
    if (textOf(docNode)) continue;
    const parents = new Set<LexicalNode | undefined>();
    for (const child of $viewChildren(docNode)) {
      const node = $lexicalNodeOf(child, sync.keyBinding);
      if (node) parents.add(node.getParent() ?? undefined);
      else if ($hasContent(child)) parents.add(undefined);
    }
    const [parent] = parents;
    if (parents.size === 1 && parent)
      sync.absorbing.set(docNode, parent.getKey());
  }
}

/**
 * Finds the lines that left the editor and whose letters, up to the last one,
 * are in their order at the end of another line now (Backspace at the start of
 * a line). They stay in their
 * DocNode, which that line absorbs.
 */
function $planJoined({ segments }: Sync) {
  for (const [line, parts] of segments) {
    const last = parts.at(-1);
    if (!last || !("line" in last) || last.line.element) continue;
    let end = 0;
    const isInOrder = parts.every((part) => {
      if (!("line" in part) || part.line !== last.line) return true;
      const isAfter = part.start >= end;
      end = part.start + part.length;
      return isAfter;
    });
    if (isInOrder && end === last.line.old.length) line.joined = last.line;
  }
}

/**
 * Absorbs a block that left the editor in the line that got letters of it, or
 * for an empty one in the line where the cursor is now: what others write in it
 * at the same time shows there. When several lines of it (the items of a list)
 * are at the end of other ones now, each one goes to its own. Returns what
 * lines absorbed.
 */
function $absorbInLine(block: DocNode, sync: Sync): DocNode[] {
  if (!$isBlock(block)) return [];
  const isOfBlock = (line: Line | undefined) =>
    !!line?.docNode && !line.element && isInside(line.docNode, block);
  const lines = [...sync.segments.keys()].filter(({ joined }) =>
    isOfBlock(joined),
  );
  let line: DocNode | undefined = lines[0]?.docNode;
  for (const [receiver, parts] of sync.segments)
    if (parts.some((part) => "line" in part && isOfBlock(part.line)))
      line ??= receiver.docNode;
  const selection = $getSelection();
  if (!line && !$hasContent(block) && $isRangeSelection(selection)) {
    const node = $getNodeByKey(selection.anchor.key);
    const element = node && $lineAround(node, sync.keyBinding);
    if (element) line = docNodeOf(element.getKey(), sync);
  }
  // The rest of it was deleted.
  const kept = new Set(
    lines.flatMap(({ joined }) =>
      joined?.docNode ? $textsOf(joined.docNode) : [],
    ),
  );
  const $empty = (docNode: DocNode) => {
    if (!docNode.is(LexicalDocNode)) return;
    if ($lexicalNodeOf(docNode, sync.keyBinding)) return;
    if (!$isBlock(docNode)) {
      docNode.delete();
      return;
    }
    setAbsorbed(docNode, IN_LINE);
    const { t } = docNode.state;
    if (t.length > 0 && !kept.has(docNode)) t.delete(0, t.length);
    for (let child = docNode.first; child; ) {
      const { next } = child;
      $empty(child);
      child = next;
    }
  };
  const absorbed: DocNode[] = [];
  const $absorb = (docNode: DocNode, into: DocNode) => {
    if (!$isLine(into) || isInside(into, docNode)) return;
    docNode.move(into, "append");
    $empty(docNode);
    absorbed.push(docNode);
  };
  for (const { docNode, joined } of lines.slice(1))
    if (docNode && joined?.docNode) $absorb(joined.docNode, docNode);
  if (line) $absorb(block, line);
  return absorbed;
}

/**
 * Adds the elements that the document shows with other letters or children
 * than the editor of this user, and the ones that show those: Lexical can put
 * a list in a paragraph (see `$viewChildren`).
 */
function $addDifferent(differs: Set<DocNode>, sync: Sync, binding: Binding) {
  for (const { docNode, element } of sync.lines.values())
    if (docNode && element && !$isLetterShown(docNode, element, binding))
      differs.add(docNode);
  for (const docNode of sync.rescued)
    for (const place of $placesOf(docNode)) differs.add(place);
  for (const key of sync.dirtyElements.keys()) {
    const element = $getNodeByKey(key);
    const docNode = docNodeOf(key, sync);
    if (!docNode || !$isElementNode(element) || !element.isAttached()) continue;
    for (const lexicalChild of $blockChildren(element)) {
      const child = docNodeOf(lexicalChild.getKey(), sync);
      if (!child || $isInPlace(child, docNode)) continue;
      differs.add(docNode);
      for (const place of $placesOf(child)) differs.add(place);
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
    const node = $lexicalNodeOf(docNode, keyBinding);
    if (node) {
      // A block in a link stays where it was.
      const parent = node.getParent();
      if (parent && $isLetter(parent)) sync.rescued.push(docNode);
      continue;
    }
    // Already deleted with an ancestor.
    if (!doc.getNodeById(docNode.id)) continue;
    $forget(docNode, keyBinding);
    const inLines = $isAbsorbed(docNode)
      ? [docNode]
      : $absorbInLine(docNode, sync);
    for (const each of inLines) absorbed.add(each);
    if (!inLines.includes(docNode)) {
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
  const $visit = (docNode: DocNode, inOld: boolean, around?: Absorption) => {
    for (let child = docNode.first; child; child = child.next) {
      const absorption = $absorption(child, () => around);
      if (!absorption) continue;
      count++;
      const isOld = !inOld && !absorbed.has(child) && !$hasContent(child);
      if (isOld) old.push(child);
      $visit(child, inOld || isOld, absorption);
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
      sync.rescued.push(child);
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
    sync.prevState._nodeMap.get(lexicalKey) !== lexicalNode &&
    docNode.is(LexicalDocNode)
  ) {
    $writeLexicalNode(docNode, lexicalNode, $jsonBefore(lexicalNode, sync));
  }

  // Recurse into children if element
  if ($isElementNode(lexicalNode)) {
    $syncChildren(docNode, lexicalNode, sync);
  }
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

  $writeLexicalNode(newDocNode, lexicalNode, $jsonBefore(lexicalNode, sync));
  created.push([lexicalNode.getKey(), newDocNode]);
  // A new text is inserted with its line.
  const line = sync.lines.get(lexicalNode.getKey());
  if (line && sync.segments.get(line)?.every((part) => "text" in part)) {
    newDocNode.state.t.set(line.next ?? "");
    sync.segments.set(line, []);
  }

  // Recursively create children if element
  if ($isElementNode(lexicalNode)) {
    let prev: DocNode | undefined;
    for (const child of $blockChildren(lexicalNode)) {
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
