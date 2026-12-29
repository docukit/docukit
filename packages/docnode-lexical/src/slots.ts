import type { DocNode } from "@docukit/docnode";
import {
  $getSlot,
  $getSlotHost,
  $getSlotNames,
  $getSlotNameWithinHost,
  $isDecoratorNode,
  $isElementNode,
  $removeSlot,
  $setSlot,
  type DecoratorNode,
  type ElementNode,
  type LexicalNode,
} from "lexical";

import { LexicalDocNode, SLOT_KEY } from "./lexicalDocNode.js";

// An element or a decorator of Lexical can have named slots besides its
// children: the title of a card. Each slot has one node, with its own
// content. In the document, the node of a slot is a child as the others,
// before them, that has the name of its slot (see `SLOT_KEY`).

/** A node of Lexical that can have others in it: children, or slots. */
export type Host = ElementNode | DecoratorNode<unknown>;

export const $isHost = (node: LexicalNode | undefined): node is Host =>
  $isElementNode(node) || $isDecoratorNode(node);

/** The nodes of the slots of a node, and its children after them. */
export function $nodesIn(host: Host): LexicalNode[] {
  const children = $isElementNode(host) ? host.getChildren() : [];
  const slots = $getSlotNames(host).flatMap(
    (name) => $getSlot(host, name) ?? [],
  );
  return slots.length > 0 ? [...slots, ...children] : children;
}

/** The node that has `node` as a child or in a slot. */
export const $hostOf = (node: LexicalNode) =>
  node.getParent() ?? $getSlotHost(node) ?? undefined;

/** The name of the slot that a node is in, or `""` for a child. */
export const $slotOf = (node: LexicalNode) =>
  $getSlotNameWithinHost(node) ?? "";

/** The name of the slot of a DocNode, or `""` for a child. */
export function slotOf(docNode: DocNode) {
  if (!docNode.is(LexicalDocNode)) return "";
  const slot = docNode.additionalState.get(SLOT_KEY);
  return typeof slot === "string" ? slot : "";
}

/**
 * The DocNode of the slot `name` of `parent`. Two people can fill it at once,
 * and the editor shows one: the last one.
 */
export function docNodeInSlot(parent: DocNode, name: string) {
  let child = parent.last;
  while (child && slotOf(child) !== name) child = child.prev;
  return child;
}

/** Puts `node` in the slot `name` of `host`. */
export function $putInSlot(host: Host, name: string, node: LexicalNode) {
  if ($isHost(node)) $setSlot(host, name, node);
}

/** Takes `node` out of the slot that it is in, if any. */
export function $takeOutOfSlot(node: LexicalNode) {
  const host = $getSlotHost(node);
  if (host) $removeSlot(host, $slotOf(node));
}
