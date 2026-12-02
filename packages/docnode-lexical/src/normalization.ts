import { type Doc, type DocNode } from "@docukit/docnode";
import {
  $getNodeByKey,
  $isElementNode,
  type LexicalNode,
  type NodeKey,
} from "lexical";

import {
  $createLexicalNode,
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
// changes are applied after the merged nodes are split again (see
// `$splitNormalized`), so each DocNode has its Lexical node.

/** The text nodes Lexical merged or removed, not synced back yet. */
export type Normalized = Set<NodeKey>;

/**
 * Keeps the Lexical keys of the text nodes that a DocNode → Lexical update
 * merged or removed: the ones in `normalizedNodes`, and the ones with a
 * DocNode that left the editor (an empty node is removed without a mark).
 */
export function $recordNormalized(
  normalized: Normalized,
  keyBinding: KeyBinding,
  normalizedNodes: Set<NodeKey>,
  dirtyLeaves: Set<NodeKey>,
): void {
  for (const key of normalizedNodes)
    if (keyBinding.lexicalKeyToDocNodeId.has(key)) normalized.add(key);
  for (const key of dirtyLeaves)
    if (
      keyBinding.lexicalKeyToDocNodeId.has(key) &&
      !$getNodeByKey(key)?.isAttached()
    )
      normalized.add(key);
}

/**
 * Gives each DocNode of the merged or removed text nodes its own Lexical
 * node again, with its text, before more DocNode changes are applied.
 * Lexical merges them again at the end of the update. Their keys stay in
 * `normalized`: a node created and removed in the same update is not in the
 * dirty nodes that the update listener gets.
 */
export function $splitNormalized(
  doc: Doc,
  keyBinding: KeyBinding,
  normalized: Normalized,
): void {
  const { lexicalKeyToDocNodeId, docNodeIdToLexicalKey } = keyBinding;
  const missing: DocNode[] = [];
  for (const key of normalized) {
    const id = lexicalKeyToDocNodeId.get(key);
    const docNode = id === undefined ? undefined : doc.getNodeById(id);
    const node = $getNodeByKey(key);
    if (docNode?.is(LexicalDocNode) && node?.isAttached()) {
      $updateLexicalNode(node, docNode);
      continue;
    }
    normalized.delete(key);
    lexicalKeyToDocNodeId.delete(key);
    if (id === undefined) continue;
    if (docNode?.is(LexicalDocNode)) missing.push(docNode);
    else if (docNodeIdToLexicalKey.get(id) === key)
      docNodeIdToLexicalKey.delete(id);
  }

  const $lexicalOf = (docNode: DocNode | undefined) => {
    const key = docNode && docNodeIdToLexicalKey.get(docNode.id);
    const node = key === undefined ? null : $getNodeByKey(key);
    return node?.isAttached() ? node : undefined;
  };
  // From left to right, so that the node before each one is in place.
  const pending = new Set(missing);
  const $place = (docNode: DocNode) => {
    if (!docNode.is(LexicalDocNode)) return;
    const node = $createLexicalNode(docNode);
    lexicalKeyToDocNodeId.set(node.getKey(), docNode.id);
    docNodeIdToLexicalKey.set(docNode.id, node.getKey());
    normalized.add(node.getKey());
    let prev: LexicalNode | undefined;
    for (let sibling = docNode.prev; sibling && !prev; sibling = sibling.prev)
      prev = $lexicalOf(sibling);
    if (prev) return void prev.insertAfter(node);
    let next: LexicalNode | undefined;
    for (let sibling = docNode.next; sibling && !next; sibling = sibling.next)
      next = $lexicalOf(sibling);
    if (next) return void next.insertBefore(node);
    const parent = docNode.parent && $lexicalOf(docNode.parent);
    if ($isElementNode(parent)) parent.append(node);
  };
  for (const docNode of missing) {
    if (!pending.has(docNode)) continue;
    let node: DocNode | undefined = docNode;
    while (node.prev && pending.has(node.prev)) node = node.prev;
    for (; node && pending.delete(node); node = node.next) $place(node);
  }
}
