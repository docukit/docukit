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

import { $createLexicalNode, LexicalDocNode } from "./lexicalDocNode.js";
import {
  $isHost,
  $putInSlot,
  $slotPlaceOf,
  $slotsOf,
  $takeOut,
  $takeOutOfSlot,
  allInSlot,
  docNodeInSlot,
  hostOf,
  slotName,
} from "./slots.js";
import type { KeyBinding } from "./types.js";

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
  /** The ids of DocNodes that a slot can hide (see `takeOutHidden`). */
  hidden: Set<string>;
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
    const first = docNodeOf(key, { doc, keyBinding });
    if (!$isTextNode(node) || !node.isAttached() || !first) continue;
    const text = node.getTextContent();
    const members: string[] = [];
    let joined = "";
    for (
      let docNode: DocNode | undefined = first;
      docNode?.is(LexicalDocNode) &&
      joined.length < text.length &&
      (docNode === first || merged(docNode));
      docNode = docNode.next
    ) {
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
 * their own text again, and the ones `missing` in the editor, to be placed
 * again (see `$placeNodes`). Lexical merges them again at the end of the
 * update.
 */
export function splitNormalized(
  doc: Doc,
  keyBinding: KeyBinding,
  { keys, merges }: Normalized,
) {
  const merged = new Set<DocNode>();
  const missing = new Set<DocNode>();
  for (const key of keys) {
    // A deleted one leaves the editor with the rest (see `$showChanges`).
    const docNode = docNodeOf(key, { doc, keyBinding });
    if (docNode && $getNodeByKey(key)?.isAttached()) merged.add(docNode);
    else {
      keys.delete(key);
      if (docNode) missing.add(docNode);
    }
  }
  merges.clear();
  return { merged, missing };
}

/**
 * Puts the Lexical node of each of `docNodes` where its DocNode is in the
 * document: right after the node of the sibling before it, first, or in its
 * slot. One
 * without a Lexical node gets one. A parent goes before its children, and
 * siblings go from left to right, so what each one goes next to is already
 * in its place. A parent left empty that cannot be (see `$cannotBeEmpty`)
 * leaves the editor.
 */
export function $placeNodes(
  docNodes: Iterable<DocNode>,
  keyBinding: KeyBinding,
  normalized: Normalized,
): void {
  const pending = new Set(docNodes);
  const oldParents = new Set<ElementNode>();
  const $place = (docNode: DocNode) => {
    const parent = hostOf(docNode);
    // All that it is in goes first: one of them can still be in this one.
    if (parent && parent !== docNode.doc.root) $place(parent);
    if (!pending.has(docNode)) {
      if ($lexicalNodeOf(docNode, keyBinding)) return;
      pending.add(docNode);
    }
    // From the first one to place since the sibling that is in its place.
    let node: DocNode | undefined = docNode;
    for (let prev = docNode.prev; prev; prev = prev.prev)
      if (pending.has(prev)) node = prev;
      else if ($lexicalNodeOf(prev, keyBinding)) break;
    for (; node && pending.has(docNode); node = node.next)
      if (pending.delete(node)) {
        const oldParent = $lexicalNodeOf(node, keyBinding)?.getParent();
        if (oldParent) oldParents.add(oldParent);
        $placeNode(node, keyBinding, normalized);
      }
  };
  for (const docNode of [...pending]) if (pending.has(docNode)) $place(docNode);
  for (const parent of oldParents)
    if (parent.isAttached() && parent.isEmpty() && $cannotBeEmpty(parent))
      parent.remove();
}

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
  let child = docNode.first;
  while (
    child &&
    (!child.is(LexicalDocNode) ||
      slotName(child) !== undefined ||
      $isHidden(child, $createLexicalNode(child)))
  )
    child = child.next;
  return !child;
}

/**
 * Has the methods that only place a node. A list item has its own ones: they
 * take the children out of a paragraph, or split the list.
 */
export const placing = ElementNode.prototype;

/** Puts the Lexical node of a DocNode in its place (see `$placeNodes`). */
function $placeNode(
  docNode: DocNode,
  keyBinding: KeyBinding,
  normalized: Normalized,
) {
  // A slot has no Lexical node.
  if (slotName(docNode) !== undefined) return;
  const parent = hostOf(docNode);
  const element = $lexicalParentOf(docNode, keyBinding);
  const slot = slotName(docNode.parent);
  let node = $lexicalNodeOf(docNode, keyBinding);
  if (parent && slot !== undefined)
    for (const { id } of [docNode, ...allInSlot(parent, slot)])
      normalized.hidden.add(id);
  if (
    !docNode.is(LexicalDocNode) ||
    !parent ||
    !$isHost(element) ||
    (slot === undefined
      ? !$isElementNode(element)
      : docNodeInSlot(parent, slot) !== docNode)
  ) {
    // It went where it is not shown.
    if (node) $takeOut(node);
    return;
  }

  // One that was in the slot of another one that is already in its place has
  // its node, with all that is in it, out of the editor.
  node ??= $nodeOfId(docNode.id, keyBinding);
  if (!node) {
    node = $createLexicalNode(docNode);
    if ($isElementNode(node) && $isHidden(docNode, node)) return;
    const key = node.getKey();
    bindKey(keyBinding, docNode.id, key);
    // Lexical removes an empty one at the end of the update, without a mark:
    // `$recordNormalized` finds it here.
    if ($isTextNode(node) && node.getTextContentSize() === 0)
      normalized.keys.add(key);
  }

  if (slot !== undefined) return $putInSlot(element, slot, node);
  if (!$isElementNode(element)) return;
  $takeOutOfSlot(node);
  let prev: LexicalNode | undefined;
  for (let child = docNode.prev; child && !prev; child = child.prev)
    prev = $lexicalNodeOf(child, keyBinding);
  if (prev) {
    if (!prev.getNextSibling()?.is(node)) placing.insertAfter.call(prev, node);
    return;
  }
  const first = element.getFirstChild();
  if (!first) placing.append.call(element, node);
  else if (!first.is(node)) placing.insertBefore.call(first, node);
}

/**
 * Puts a node of the type that `docNode` has now in the place of `old`, with
 * its children: a Lexical node cannot change its type.
 */
export function $retype(
  docNode: DocNode<typeof LexicalDocNode>,
  old: LexicalNode,
  keyBinding: KeyBinding,
) {
  const node = $createLexicalNode(docNode);
  if ($isElementNode(old) && $isElementNode(node))
    placing.append.call(node, ...old.getChildren());
  if ($isHost(old) && $isHost(node))
    for (const [name, inSlot] of $slotsOf(old)) $putInSlot(node, name, inSlot);
  const place = $slotPlaceOf(old);
  if (place) $putInSlot(...place, node);
  else {
    placing.insertAfter.call(old, node);
    old.remove(true);
  }
  bindKey(keyBinding, docNode.id, node.getKey());
}

/** The DocNode of a Lexical key, as a `LexicalDocNode` (see `docNodeOf`). */
export function lexicalDocNodeOf(
  key: NodeKey | undefined,
  binding: { doc: Doc; keyBinding: KeyBinding },
) {
  const docNode = docNodeOf(key ?? "", binding);
  return docNode?.is(LexicalDocNode) ? docNode : undefined;
}

/** Gives a DocNode the Lexical node of `key`, and not the one that it had. */
export function bindKey(keyBinding: KeyBinding, id: string, key: NodeKey) {
  unbind(keyBinding, id);
  keyBinding.lexicalKeyToDocNodeId.set(key, id);
  keyBinding.docNodeIdToLexicalKey.set(id, key);
}

/** Leaves the DocNode `id` without the Lexical node that it has, if any. */
export function unbind(
  { lexicalKeyToDocNodeId, docNodeIdToLexicalKey }: KeyBinding,
  id: string,
) {
  lexicalKeyToDocNodeId.delete(docNodeIdToLexicalKey.get(id) ?? "");
  docNodeIdToLexicalKey.delete(id);
}

/** The Lexical node of the DocNode `id`, also if it is out of the editor. */
export const $nodeOfId = (
  id: string,
  { docNodeIdToLexicalKey }: KeyBinding,
): LexicalNode | undefined =>
  $getNodeByKey(docNodeIdToLexicalKey.get(id) ?? "") ?? undefined;

/** The DocNode of a Lexical key, if it has one in the document: the root has. */
export function docNodeOf(
  key: NodeKey,
  { doc, keyBinding }: { doc: Doc; keyBinding: KeyBinding },
) {
  const id = keyBinding.lexicalKeyToDocNodeId.get(key) ?? "";
  return key === "root" ? doc.root : doc.getNodeById(id);
}

/** The Lexical node of the parent of a DocNode, if it has one in the editor. */
export function $lexicalParentOf(docNode: DocNode, keyBinding: KeyBinding) {
  const host = hostOf(docNode);
  return host === docNode.doc.root
    ? $getRoot()
    : host && $lexicalNodeOf(host, keyBinding);
}

/** The Lexical node of a DocNode, if it has one in the editor. */
export function $lexicalNodeOf(docNode: DocNode, keyBinding: KeyBinding) {
  const node = $nodeOfId(docNode.id, keyBinding);
  return node?.isAttached() ? node : undefined;
}
