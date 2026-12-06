import { type Doc, type DocNode } from "@docukit/docnode";
import {
  $getNodeByKey,
  $getRoot,
  $isElementNode,
  $isTextNode,
  $parseSerializedNode,
  type LexicalNode,
  type NodeKey,
} from "lexical";

import {
  $createLexicalNode,
  $serializedOf,
  $updateLexicalNode,
  LexicalDocNode,
} from "./lexicalDocNode.js";
import type { KeyBinding } from "./types.js";

// Lexical normalizes text nodes at the end of every update, also when it
// applies DocNode changes or loads the document: it merges neighbours with
// the same format and removes empty ones. The document cannot change then
// (it is in its change stage), so the merged nodes are kept here until the
// next local update syncs them back to the document, as `@lexical/y` does
// (`$handleNormalizationMergeConflicts`). Until then, the next DocNode
// changes are applied after the merged nodes are split again as they were
// (see `$splitNormalized`), so each DocNode has its Lexical node.

/** A text DocNode that Lexical merged into another text node, as it was. */
type Member = ReturnType<typeof $memberOf>;

/** The text nodes Lexical merged or removed, not synced back yet. */
export type Normalized = {
  keys: Set<NodeKey>;
  /**
   * The text nodes that others were merged into, by key, with the DocNodes
   * merged in each one, in order (its own first).
   */
  merges: Map<NodeKey, Member[]>;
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
    const members: Member[] = [];
    let joined = "";
    for (
      let docNode: DocNode | undefined = first;
      docNode?.is(LexicalDocNode) &&
      joined.length < text.length &&
      (docNode === first || merged(docNode));
      docNode = docNode.next
    ) {
      const member = $memberOf(docNode);
      members.push(member);
      joined += member.text;
    }
    if (members.length > 1 && joined === text) merges.set(key, members);
  }
}

/**
 * A text DocNode as it is now: its id, its JSON as Lexical reads it, and
 * its text.
 */
function $memberOf(docNode: DocNode<typeof LexicalDocNode>) {
  const json = $serializedOf(docNode);
  const text = typeof json.text === "string" ? json.text : "";
  return { id: docNode.id, json, text };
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
    const texts = members.flatMap(({ id }) => {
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
 * Gives each DocNode of the merged or removed text nodes its own Lexical
 * node again, before the DocNode changes are applied. The merged ones are
 * split as they were before these changes (see `$restoreMerged`); the
 * others get their text after them. Lexical merges them again at the end
 * of the update. Their keys stay in `normalized`: a node created and
 * removed in the same update is not in the dirty nodes that the update
 * listener gets.
 */
export function $splitNormalized(
  doc: Doc,
  keyBinding: KeyBinding,
  normalized: Normalized,
): void {
  const { lexicalKeyToDocNodeId, docNodeIdToLexicalKey } = keyBinding;
  const restored = $restoreMerged(keyBinding, normalized);
  const missing: DocNode[] = [];
  for (const key of normalized.keys) {
    if (restored.has(key)) continue;
    const id = lexicalKeyToDocNodeId.get(key);
    const docNode = id === undefined ? undefined : doc.getNodeById(id);
    const node = $getNodeByKey(key);
    if (docNode?.is(LexicalDocNode) && node?.isAttached()) {
      $updateLexicalNode(node, docNode);
      continue;
    }
    normalized.keys.delete(key);
    lexicalKeyToDocNodeId.delete(key);
    if (id === undefined) continue;
    if (docNode?.is(LexicalDocNode)) missing.push(docNode);
    else if (docNodeIdToLexicalKey.get(id) === key)
      docNodeIdToLexicalKey.delete(id);
  }

  // From left to right, so that the node before each one is in place.
  const pending = new Set(missing);
  for (const docNode of missing) {
    if (!pending.has(docNode)) continue;
    let node: DocNode | undefined = docNode;
    while (node.prev && pending.has(node.prev)) node = node.prev;
    for (; node && pending.delete(node); node = node.next) {
      const placed = $placeLexicalNode(node, keyBinding);
      if (placed) normalized.keys.add(placed.getKey());
    }
  }
}

/**
 * Gives a DocNode a new Lexical node, where it is in the document (see
 * `$putWhereItIs`). Returns it, or nothing if its parent has no element in
 * the editor.
 */
export function $placeLexicalNode(docNode: DocNode, keyBinding: KeyBinding) {
  const { lexicalKeyToDocNodeId, docNodeIdToLexicalKey } = keyBinding;
  if (!docNode.is(LexicalDocNode)) return undefined;
  const node = $createLexicalNode(docNode);
  if (!$putWhereItIs(node, docNode, keyBinding)) return undefined;
  const oldKey = docNodeIdToLexicalKey.get(docNode.id);
  if (oldKey !== undefined && lexicalKeyToDocNodeId.get(oldKey) === docNode.id)
    lexicalKeyToDocNodeId.delete(oldKey);
  lexicalKeyToDocNodeId.set(node.getKey(), docNode.id);
  docNodeIdToLexicalKey.set(docNode.id, node.getKey());
  return node;
}

/**
 * Puts the Lexical node of a DocNode where the DocNode is in the document:
 * after the Lexical node of the sibling before it, else before the one of the
 * sibling after it, else last in its parent. Returns whether its parent has
 * an element in the editor.
 */
export function $putWhereItIs(
  node: LexicalNode,
  docNode: DocNode,
  { docNodeIdToLexicalKey }: KeyBinding,
) {
  const $lexicalOf = (other: DocNode | undefined) => {
    const key = other && docNodeIdToLexicalKey.get(other.id);
    const node = key === undefined ? null : $getNodeByKey(key);
    return node?.isAttached() ? node : undefined;
  };
  const parent =
    docNode.parent === docNode.doc.root
      ? $getRoot()
      : $lexicalOf(docNode.parent);
  if (!$isElementNode(parent)) return false;
  let prev: LexicalNode | undefined;
  for (let sibling = docNode.prev; sibling && !prev; sibling = sibling.prev)
    prev = $lexicalOf(sibling);
  let next: LexicalNode | undefined;
  for (let sibling = docNode.next; sibling && !next; sibling = sibling.next)
    next = $lexicalOf(sibling);
  if (prev) prev.insertAfter(node);
  else if (next) next.insertBefore(node);
  else parent.append(node);
  return true;
}

/**
 * Splits each text node that others were merged into (see `Normalized`) as
 * it was before the DocNode changes being applied: they say where its
 * DocNodes were, and the document has them already as they are after.
 * Returns the keys of the nodes it split.
 */
function $restoreMerged(keyBinding: KeyBinding, normalized: Normalized) {
  const { lexicalKeyToDocNodeId, docNodeIdToLexicalKey } = keyBinding;
  const restored = new Set<NodeKey>();
  for (const [key, [first, ...rest]] of normalized.merges) {
    const node = $getNodeByKey(key);
    if (
      !first ||
      !node?.isAttached() ||
      lexicalKeyToDocNodeId.get(key) !== first.id
    )
      continue;
    node.getWritable().updateFromJSON(first.json);
    restored.add(key);
    let prev: LexicalNode = node;
    for (const { id, json } of rest) {
      const created = $parseSerializedNode(json);
      const oldKey = docNodeIdToLexicalKey.get(id);
      if (oldKey !== undefined) {
        lexicalKeyToDocNodeId.delete(oldKey);
        normalized.keys.delete(oldKey);
      }
      lexicalKeyToDocNodeId.set(created.getKey(), id);
      docNodeIdToLexicalKey.set(id, created.getKey());
      normalized.keys.add(created.getKey());
      restored.add(created.getKey());
      prev.insertAfter(created);
      prev = created;
    }
  }
  normalized.merges.clear();
  return restored;
}
