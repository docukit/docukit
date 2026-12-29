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
// children: the title of a card. Each slot has one node, with its own content.
// In the document, a slot is a node too, a child of its host that only has its
// name (see `SLOT_KEY`), and what is in the slot is its child. So a node goes
// into a slot, or out of it, with a move as any other, and two people who move
// it at once cannot leave it in the place of one with the name of the other.
//
// A slot has no Lexical node, and where it is among the children of its host
// means nothing. It stays when nothing is in it.

/** A node of Lexical that can have others in it: children, or slots. */
export type Host = ElementNode | DecoratorNode<unknown>;

export const $isHost = (node: LexicalNode | undefined): node is Host =>
  $isElementNode(node) || $isDecoratorNode(node);

/** The nodes of the slots of a node, and its children after them. */
export const $nodesIn = (host: Host) => [
  ...$slotsOf(host).map(([, node]) => node),
  ...$childrenOf(host),
];

export const $childrenOf = (host: Host) =>
  $isElementNode(host) ? host.getChildren() : [];

/** The slots of a node, by name, with what is in them. */
export const $slotsOf = (host: Host) =>
  $getSlotNames(host).flatMap((name): [string, LexicalNode][] => {
    const node = $getSlot(host, name);
    return node ? [[name, node]] : [];
  });

/** The node that has `node` as a child or in a slot. */
export const $hostOf = (node: LexicalNode) =>
  node.getParent() ?? $getSlotHost(node) ?? undefined;

/** The name of a DocNode that is a slot, or `undefined` for another one. */
export function slotName(docNode: DocNode | undefined) {
  if (!docNode?.is(LexicalDocNode)) return undefined;
  const name = docNode.additionalState.get(SLOT_KEY);
  return typeof name === "string" ? name : undefined;
}

/** The DocNode that has `docNode` as a child or in a slot. */
export const hostOf = ({ parent }: DocNode): DocNode | undefined =>
  parent && slotName(parent) !== undefined ? hostOf(parent) : parent;

/** The slots of `host` with this name: two people can make one at once. */
export const slotsOf = (host: DocNode, name: string) =>
  childrenOf(host).filter((child) => slotName(child) === name);

/**
 * The DocNode of the slot `name` of `host`. Two people can fill it at once,
 * and the editor shows one: the first one. The other one is hidden, with all
 * that is in it, and has no Lexical node, until someone edits: it goes out of
 * the slot then (see `takeOutHidden`).
 *
 * A slot made next to a node that another person moves goes with it, maybe into
 * another slot: it is hidden there.
 */
export const docNodeInSlot = (host: DocNode, name: string) =>
  allInSlot(host, name)[0];

/** What is in the slot `name` of `host`, with what it hides. */
export const allInSlot = (host: DocNode, name: string) =>
  slotsOf(host, name)
    .flatMap(childrenOf)
    .filter((child) => slotName(child) === undefined);

/**
 * The slot `name` of `host`, a new one if it has none. What goes at the start
 * of it is what the editor shows (see `docNodeInSlot`).
 */
export function slotIn(host: DocNode, name: string) {
  const [slot] = slotsOf(host, name);
  if (slot) return slot;
  const created = host.doc.createNode(LexicalDocNode);
  created.additionalState.set(SLOT_KEY, name);
  // Not after a child: in `crdt()`, it would go with it if that moves.
  host.prepend(created);
  return created;
}

export function childrenOf(docNode: DocNode) {
  const children: DocNode[] = [];
  docNode.children().forEach((child) => void children.push(child));
  return children;
}

/** The children of `host`, and what is in its slots. */
export const contentOf = (host: DocNode) =>
  childrenOf(host).flatMap((child) =>
    slotName(child) === undefined ? [child] : childrenOf(child),
  );

/** The child before or after `docNode` that is not a slot. */
export function childBeside(docNode: DocNode, side: "prev" | "next") {
  let child = docNode[side];
  while (child && slotName(child) !== undefined) child = child[side];
  return child;
}

/** The host and the name of the slot that `node` is in, if it is in one. */
export function $slotPlaceOf(node: LexicalNode) {
  const host = $getSlotHost(node);
  const name = $getSlotNameWithinHost(node);
  return host && name !== null ? ([host, name] as const) : undefined;
}

/** Puts `node` in the slot `name` of `host`. */
export function $putInSlot(host: Host, name: string, node: LexicalNode) {
  if ($isHost(node)) $setSlot(host, name, node);
}

/** Takes `node` out of the slot that it is in, if any: returns whether it was. */
export function $takeOutOfSlot(node: LexicalNode) {
  const place = $slotPlaceOf(node);
  if (place) $removeSlot(...place);
  return !!place;
}

/** Takes `node` out of the editor, from its slot or its parent. */
export function $takeOut(node: LexicalNode) {
  if (!$takeOutOfSlot(node)) node.remove();
}
