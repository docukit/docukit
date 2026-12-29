import {
  $getRoot,
  $getSlot,
  $getSlotNames,
  $isDecoratorNode,
  $isElementNode,
  $isTextNode,
  DecoratorNode,
  ElementNode,
  type LexicalNode,
} from "lexical";
import type { Peer } from "./utils.js";

/** A quote with its author in a slot, besides its children. */
export class QuoteCardNode extends ElementNode {
  override $config() {
    return this.config("quote-card", { extends: ElementNode });
  }
}

/** A card with no children: all that it has is in slots. */
export class CardNode extends DecoratorNode<undefined> {
  override $config() {
    return this.config("card", { extends: DecoratorNode });
  }
  override isInline() {
    return false;
  }
}

export const SLOT_NODES = [QuoteCardNode, CardNode];

/** All the nodes under `node`, in its slots too. */
export function $nodesUnder(node: LexicalNode): LexicalNode[] {
  const slots =
    $isElementNode(node) || $isDecoratorNode(node)
      ? $getSlotNames(node).flatMap((name) => $getSlot(node, name) ?? [])
      : [];
  const children = $isElementNode(node) ? node.getChildren() : [];
  return [...slots, ...children].flatMap((child) => [
    child,
    ...$nodesUnder(child),
  ]);
}

/**
 * The nodes that the editor shows, as `card[title: paragraph(a)]`. The root is
 * only written when it has slots.
 */
export function slotTreeOf({ editor }: Peer) {
  const shown = (node: LexicalNode): string => {
    if ($isTextNode(node)) return node.getTextContent();
    const slots =
      $isElementNode(node) || $isDecoratorNode(node)
        ? $getSlotNames(node).map(
            (name) => `${name}: ${shown($getSlot(node, name)!)}`,
          )
        : [];
    const children = $isElementNode(node)
      ? `(${node.getChildren().map(shown).join(" ")})`
      : "";
    return `${node.getType()}${slots.length > 0 ? `[${slots.join(", ")}]` : ""}${children}`;
  };
  return editor
    .getEditorState()
    .read(() => shown($getRoot()))
    .replace(/^root\((.*)\)$/, "$1");
}
