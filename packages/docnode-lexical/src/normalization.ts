import { type Doc, type DocNode } from "@docukit/docnode";
import {
  $getNodeByKey,
  $getRoot,
  $isElementNode,
  $isRootOrShadowRoot,
  $isTextNode,
  ElementNode,
  type LexicalNode,
  type NodeKey,
} from "lexical";

import {
  $createLexicalNode,
  $isTextType,
  LexicalDocNode,
} from "./lexicalDocNode.js";
import { longestIncreasing } from "./order.js";
import type { KeyBinding } from "./types.js";
import { $shownType, $viewChildren, $viewParent, $isAbsorbed } from "./view.js";

// Lexical normalizes text nodes at the end of every update, also when it
// applies DocNode changes or loads the document: it merges neighbours with
// the same format and removes empty ones. The document cannot change then
// (it is in its change stage), so the merged nodes are kept here until the
// next local update syncs them back to the document, as `@lexical/y` does
// (`$handleNormalizationMergeConflicts`). Until then, the next DocNode
// changes split the merged nodes again (see `splitNormalized`), so each
// DocNode has its Lexical node.

/** The text nodes Lexical merged or removed, not synced back yet. */
export type Normalized = {
  keys: Set<NodeKey>;
  /**
   * The text nodes that others were merged into, by key, with the ids
   * of the DocNodes merged in each one, in order (its own first).
   */
  merges: Map<NodeKey, string[]>;
};

/**
 * Keeps the Lexical keys of the text nodes that a DocNode → Lexical update
 * merged or removed: the ones in `normalizedNodes`, and the ones with a
 * DocNode that left the editor (an empty node is removed without a mark).
 * Then records the DocNodes merged into each text node (see `Normalized`).
 */
export function $recordNormalized(
  doc: Doc,
  normalized: Normalized,
  keyBinding: KeyBinding,
  normalizedNodes: Set<NodeKey>,
  dirtyLeaves: Set<NodeKey>,
): void {
  const { lexicalKeyToDocNodeId, docNodeIdToLexicalKey } = keyBinding;
  const { keys, merges } = normalized;
  for (const key of normalizedNodes)
    if (lexicalKeyToDocNodeId.has(key)) keys.add(key);
  for (const key of dirtyLeaves)
    if (lexicalKeyToDocNodeId.has(key) && !$getNodeByKey(key)?.isAttached())
      keys.add(key);

  // The DocNodes after the one of a text node whose Lexical nodes left the
  // editor, as long as their texts make its text.
  merges.clear();
  const merged = (docNode: DocNode) => {
    const key = docNodeIdToLexicalKey.get(docNode.id);
    return (
      key !== undefined && keys.has(key) && !$getNodeByKey(key)?.isAttached()
    );
  };
  for (const key of keys) {
    const node = $getNodeByKey(key);
    const id = lexicalKeyToDocNodeId.get(key);
    const first = id === undefined ? undefined : doc.getNodeById(id);
    if (!$isTextNode(node) || !node.isAttached() || !first) continue;
    const text = node.getTextContent();
    const parent = $viewParent(first);
    const siblings = parent ? $viewChildren(parent) : [];
    const members: string[] = [];
    let joined = "";
    for (const docNode of siblings.slice(siblings.indexOf(first))) {
      if (
        !docNode.is(LexicalDocNode) ||
        joined.length >= text.length ||
        (docNode !== first && !merged(docNode))
      )
        break;
      members.push(docNode.id);
      joined += docNode.state.t.get();
    }
    if (members.length > 1 && joined === text) merges.set(key, members);
  }
}

/**
 * Moves the letters of the DocNodes merged into a text node (see
 * `Normalized`) to the end of its own DocNode, in order, if it is still in
 * the editor: its DocNode then has the text Lexical merged, and the local
 * update is synced as an edit of that text. The others are left empty, to
 * be deleted.
 */
export function $joinMerged(doc: Doc, normalized: Normalized): void {
  for (const [key, members] of normalized.merges) {
    const texts = members.flatMap((id) => {
      const docNode = doc.getNodeById(id);
      return docNode?.is(LexicalDocNode) ? [docNode.state.t] : [];
    });
    const [target, ...rest] = texts;
    if (
      !target ||
      texts.length < members.length ||
      !$getNodeByKey(key)?.isAttached()
    )
      continue;
    for (const text of rest)
      if (text.length > 0) text.moveTo(0, text.length, target, target.length);
  }
}

/**
 * The DocNodes of the text nodes Lexical merged or removed, to show the next
 * DocNode changes: the ones that others were `merged` into, whose nodes get
 * their own text again, and the ones `missing` in the editor, to be shown
 * again (see `$showChildren`). Lexical merges them again at the end of the
 * update.
 */
export function splitNormalized(
  doc: Doc,
  { lexicalKeyToDocNodeId }: KeyBinding,
  { keys, merges }: Normalized,
) {
  const merged = new Set<DocNode>();
  const missing = new Set<DocNode>();
  for (const key of keys) {
    const id = lexicalKeyToDocNodeId.get(key);
    // A deleted one leaves the editor with the rest (see `$showChanges`).
    const docNode = id === undefined ? undefined : doc.getNodeById(id);
    if (docNode && $getNodeByKey(key)?.isAttached()) merged.add(docNode);
    else {
      keys.delete(key);
      if (docNode) missing.add(docNode);
    }
  }
  merges.clear();
  return { merged, missing };
}

/** Shows the children of each of `docNodes` (see `$showChildren`). */
export function $showElements(
  docNodes: Iterable<DocNode>,
  keyBinding: KeyBinding,
  normalized: Normalized,
) {
  const $depth = (docNode: DocNode): number => {
    const parent = $viewParent(docNode);
    return parent ? $depth(parent) + 1 : 0;
  };
  // From the top down: what an element gets is not above it any more.
  const sorted = [...docNodes]
    .map((docNode) => ({ docNode, depth: $depth(docNode) }))
    .sort((a, b) => a.depth - b.depth);
  const $elementOf = (docNode: DocNode) =>
    docNode === docNode.doc.root
      ? $getRoot()
      : $lexicalNodeOf(docNode, keyBinding);
  const left: [LexicalNode, ElementNode][] = [];
  for (const { docNode } of sorted) {
    const element = $elementOf(docNode);
    if (!$isElementNode(element)) continue;
    for (const node of $showChildren(docNode, element, keyBinding, normalized))
      left.push([node, element]);
  }
  // The ones that no element got: deleted, or a block that is absorbed.
  for (const [node, element] of left)
    if (node.getParent()?.is(element)) placing.remove.call(node);
  for (const { docNode } of sorted) {
    const element = $elementOf(docNode);
    if ($isElementNode(element) && element.isEmpty() && $cannotBeEmpty(element))
      element.remove();
  }
}

/**
 * Gives the element of `docNode` the children that the document shows in it
 * (see `$viewChildren`), each with the type that it has there. One without a
 * Lexical node gets one, with its children. Only the ones that are not in
 * their order move. The ones that the document does not show in it stay, and
 * are returned: they can go to another element.
 */
export function $showChildren(
  docNode: DocNode,
  element: ElementNode,
  keyBinding: KeyBinding,
  normalized: Normalized,
): LexicalNode[] {
  const children = $viewChildren(docNode);
  // The ones at the start and at the end that are shown already stay: in a
  // long document, most of them.
  const isShown = (child: DocNode | undefined, node: LexicalNode) =>
    child?.is(LexicalDocNode) &&
    keyBinding.docNodeIdToLexicalKey.get(child.id) === node.getKey() &&
    node.getType() === $shownType(child);
  let prev: LexicalNode | undefined;
  let first = element.getFirstChild();
  let start = 0;
  for (; first && isShown(children[start], first); start++) {
    prev = first;
    first = first.getNextSibling();
  }
  let last = first && element.getLastChild();
  let end = children.length;
  for (; last && end > start && isShown(children[end - 1], last); end--)
    last = last.is(first) ? null : last.getPreviousSibling();
  const shown: LexicalNode[] = [];
  for (let node = last && first; node; node = node.getNextSibling()) {
    shown.push(node);
    if (node.is(last)) break;
  }

  const created: [DocNode, ElementNode][] = [];
  const nodes: LexicalNode[] = [];
  for (const child of children.slice(start, end)) {
    if (!child.is(LexicalDocNode))
      throw new Error("Expected child to be a LexicalDocNode");
    let node = $lexicalNodeOf(child, keyBinding);
    if (node && node.getType() !== $shownType(child))
      node = $retype(child, node, keyBinding);
    if (!node) {
      // What others write in an empty text of a block that is absorbed shows.
      if (isEmptyText(child) && child.parent && $isAbsorbed(child.parent))
        continue;
      node = $createLexicalNode(child);
      if ($isElementNode(node)) {
        if ($isHidden(child, node)) continue;
        created.push([child, node]);
      }
      bind(child, node, keyBinding);
      // Lexical removes an empty one at the end of the update, without a mark:
      // `$recordNormalized` finds it here.
      if (isEmptyText(child)) normalized.keys.add(node.getKey());
    }
    nodes.push(node);
  }

  if (shown.length === 0) placing.splice.call(element, start, 0, nodes);
  else $placeInOrder(element, prev, shown, nodes);
  for (const [child, node] of created)
    $showChildren(child, node, keyBinding, normalized);

  const stays = new Set(nodes.map((node) => node.getKey()));
  return shown.filter((node) => !stays.has(node.getKey()));
}

/** Puts `nodes` after `prev` in `element`, which shows `shown` there. */
function $placeInOrder(
  element: ElementNode,
  prev: LexicalNode | undefined,
  shown: LexicalNode[],
  nodes: LexicalNode[],
) {
  const index = new Map(shown.map((node, i) => [node.getKey(), i]));
  const stays = longestIncreasing(
    nodes.map((node) => index.get(node.getKey()) ?? -1),
  );
  let before = prev;
  nodes.forEach((node, i) => {
    const first = before ? before.getNextSibling() : element.getFirstChild();
    // One with a new type is in its place already (see `$retype`).
    if (!stays.has(i) && !first?.is(node)) {
      if (before) placing.insertAfter.call(before, node);
      else if (first) placing.insertBefore.call(first, node);
      else placing.append.call(element, node);
    }
    before = node;
  });
}

/** Maps `docNode` to its new Lexical node. */
function bind(
  docNode: DocNode,
  node: LexicalNode,
  { lexicalKeyToDocNodeId, docNodeIdToLexicalKey }: KeyBinding,
) {
  const oldKey = docNodeIdToLexicalKey.get(docNode.id);
  if (oldKey !== undefined) lexicalKeyToDocNodeId.delete(oldKey);
  lexicalKeyToDocNodeId.set(node.getKey(), docNode.id);
  docNodeIdToLexicalKey.set(docNode.id, node.getKey());
}

const isEmptyText = (docNode: DocNode<typeof LexicalDocNode>) =>
  $isTextType(docNode.state.k.get()) && docNode.state.t.length === 0;

/**
 * Whether Lexical removes an element with its last child: a list or a link,
 * but not a table cell. Its commands expect one to have a child. The same
 * rule as Lexical's `$removeNode`, so that an editor that loads the document
 * shows the same as one that gets its changes.
 */
const $cannotBeEmpty = (node: ElementNode) =>
  !node.canBeEmpty() && !$isRootOrShadowRoot(node);

/**
 * Whether the Lexical `node` of a DocNode is not shown: an empty text, or an
 * element that cannot be empty (see `$cannotBeEmpty`) with nothing shown in
 * it.
 */
export function $isHidden(docNode: DocNode, node: LexicalNode): boolean {
  if ($isTextNode(node)) return node.getTextContentSize() === 0;
  if (!$isElementNode(node) || !$cannotBeEmpty(node)) return false;
  return $viewChildren(docNode).every(
    (child) =>
      !child.is(LexicalDocNode) || $isHidden(child, $createLexicalNode(child)),
  );
}

/**
 * Has the methods that only place or remove a node. A list item has its own
 * ones: they take the children out of a paragraph, or split or join lists.
 */
export const placing = ElementNode.prototype;

/**
 * Puts a node of the type that `docNode` has now in the place of `old`, with
 * its children: a Lexical node cannot change its type.
 */
function $retype(
  docNode: DocNode<typeof LexicalDocNode>,
  old: LexicalNode,
  keyBinding: KeyBinding,
) {
  const node = $createLexicalNode(docNode);
  placing.insertAfter.call(old, node);
  if ($isElementNode(old) && $isElementNode(node))
    placing.append.call(node, ...old.getChildren());
  old.remove(true);
  bind(docNode, node, keyBinding);
  return node;
}

/** The Lexical node of a DocNode, if it has one in the editor. */
export function $lexicalNodeOf(
  docNode: DocNode,
  { docNodeIdToLexicalKey }: KeyBinding,
) {
  const key = docNodeIdToLexicalKey.get(docNode.id);
  const node = key === undefined ? null : $getNodeByKey(key);
  return node?.isAttached() ? node : undefined;
}
