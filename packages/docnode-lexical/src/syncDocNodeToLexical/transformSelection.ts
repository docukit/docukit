import type { Doc } from "@docukit/docnode";
import {
  $createRangeSelection,
  $getRoot,
  $isElementNode,
  $getNodeByKey,
  $getSelection,
  $isRangeSelection,
  $isTextNode,
  $setSelection,
  type EditorState,
  type ElementNode,
  type NodeKey,
} from "lexical";

import {
  $pointAt,
  $pointOf,
  type Point,
  type SelectionBookmark,
} from "../letterSelection.js";
import { $blockChildren } from "../letters.js";
import type { KeyBinding } from "../types.js";

/** Puts the selection back after a remote change, by its letters. */
export function $transformSelection(
  bookmark: SelectionBookmark | undefined,
  doc: Doc,
  keyBinding: KeyBinding,
): void {
  $clampSelection();
  if (!bookmark) return;
  const { state, backward, collapsed } = bookmark;
  const $point = (point: SelectionBookmark["anchor"], isStart: boolean) =>
    // Lexical moves a point between blocks with them.
    point.isAmongBlocks && $getNodeByKey(point.lexicalKey)?.isAttached()
      ? undefined
      : ($pointOf(point, isStart, doc, keyBinding) ??
        $closestPoint(point.lexicalKey, state));
  const anchor = $point(bookmark.anchor, !collapsed && !backward);
  const focus = collapsed ? anchor : $point(bookmark.focus, backward);
  $select(anchor, focus);
}

/**
 * For a point in a line that is gone: the end of the closest line before it
 * that is still there, or the start of the closest one after it.
 */
function $closestPoint(key: NodeKey, state: EditorState): Point | undefined {
  const { before, after } = state.read(() => {
    const keys = $linesIn($getRoot());
    const at = keys.indexOf(key);
    return { before: keys.slice(0, at).reverse(), after: keys.slice(at + 1) };
  });
  for (const line of before.map((each) => $getNodeByKey(each)))
    if ($isElementNode(line) && line.isAttached())
      return $pointAt(line, Infinity);
  for (const line of after.map((each) => $getNodeByKey(each)))
    if ($isElementNode(line) && line.isAttached()) return $pointAt(line, 0);
  return undefined;
}

/** The keys of the elements without blocks in them, in order. */
function $linesIn(element: ElementNode): NodeKey[] {
  const blocks = $blockChildren(element);
  return blocks.length === 0
    ? [element.getKey()]
    : blocks.flatMap((block) => ($isElementNode(block) ? $linesIn(block) : []));
}

/** Moves the points of the selection that are given. */
export function $select(anchor: Point | undefined, focus: Point | undefined) {
  const current = $getSelection();
  const selection = $isRangeSelection(current)
    ? current
    : anchor && focus && $createRangeSelection();
  if (!selection) return;
  if (selection !== current) $setSelection(selection);
  if (anchor) selection.anchor.set(anchor.key, anchor.offset, anchor.type);
  if (focus) selection.focus.set(focus.key, focus.offset, focus.type);
}

/**
 * Puts each point of the selection that is past the end of its text at its
 * end: the change made the text shorter.
 */
function $clampSelection() {
  const selection = $getSelection();
  if (!$isRangeSelection(selection)) return;
  for (const point of [selection.anchor, selection.focus]) {
    const node = $getNodeByKey(point.key);
    if (point.type !== "text" || !$isTextNode(node)) continue;
    const size = node.getTextContentSize();
    if (point.offset > size) point.set(point.key, size, "text");
  }
}
