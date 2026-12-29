import type { Doc } from "@docukit/docnode";
import {
  $createRangeSelection,
  $getNodeByKey,
  $getRoot,
  $getSelection,
  $isElementNode,
  $isRangeSelection,
  $isTextNode,
  $setSelection,
  type EditorState,
  type LexicalNode,
  type NodeKey,
  type PointType,
} from "lexical";

import { $nodeOfId } from "../normalization.js";
import { $pointOf, type SelectionBookmark } from "../letterSelection.js";
import type { KeyBinding } from "../types.js";

const BLOCK_SEPARATOR = "\n\n";

type SelectionPoint = { key: string; offset: number };

/** The selection bookmark and the editor state it was read in. */
export type KeptSelection = {
  state: EditorState;
  selection: SelectionBookmark | undefined;
};

/**
 * Puts the selection back after a remote change by its letters or its block
 * if Lexical rebuilt it. A text point whose letters are both gone stays in its
 * line if that has no text left. If it has some, or for a
 * selection not kept for `prevState` (the editor state before the change),
 * is mapped by a diff of the text of the whole document before and after
 * the change instead (see `$selectionByText`), which costs as much as the
 * document.
 */
export function $transformSelection(
  kept: KeptSelection | undefined,
  prevState: EditorState,
  doc: Doc,
  keyBinding: KeyBinding,
): void {
  $fixSelection();
  if (kept?.state !== prevState) {
    const byText = $selectionByText(prevState);
    if (byText) {
      const selection = $createRangeSelection();
      const { anchor, focus } = byText;
      selection.anchor.set(anchor.key, anchor.offset, "text");
      selection.focus.set(focus.key, focus.offset, "text");
      $setSelection(selection);
    }
    return;
  }
  const bookmark = kept.selection;
  if (!bookmark) return;

  const $point = (
    point: SelectionBookmark["anchor"],
    preferNext: boolean,
    which: "anchor" | "focus",
  ): (SelectionPoint & { type: "text" | "element" }) | undefined => {
    if (!point) return undefined;
    if ("docNodeId" in point) {
      const node = $nodeOfId(point.docNodeId, keyBinding);
      const key = node?.getKey();
      // If the block survived in Lexical, keep its own selection adjustment.
      if (!key || key === point.lexicalKey) return undefined;
      if (!$isElementNode(node) || !node.isAttached()) return undefined;
      return {
        key,
        offset: Math.min(point.offset, node.getChildrenSize()),
        type: "element",
      };
    }
    const byLetter = $pointOf(point, preferNext, doc, keyBinding);
    if (byLetter) return { ...byLetter, type: "text" };
    // Its letters are gone: in its line, if no text is left in it, after what
    // it had before it (an icon).
    const line = point.line
      .map((id) => $nodeOfId(id, keyBinding))
      .find((node) => node?.isAttached());
    if (
      $isElementNode(line) &&
      line.getAllTextNodes().every((text) => text.getTextContentSize() === 0)
    ) {
      const before = keysBefore(prevState, point.lexicalKey)
        .map((key) => $getNodeByKey(key))
        .find((node) => node?.getParent()?.is(line));
      return {
        key: line.getKey(),
        offset: before ? before.getIndexWithinParent() + 1 : 0,
        type: "element",
      };
    }
    const text = $selectionByText(prevState)?.[which];
    return text && { ...text, type: "text" };
  };
  // A caret and the end of a range prefer the letter before them, the start of
  // a range the letter after it (see `$pointOf`).
  const anchor = $point(
    bookmark.anchor,
    !bookmark.collapsed && !bookmark.backward,
    "anchor",
  );
  const focus = bookmark.collapsed
    ? anchor
    : $point(bookmark.focus, bookmark.backward, "focus");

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
 * The nodes before the one of `key` in `state`, the closest first: its
 * siblings, and those of what it is in.
 */
const keysBefore = (state: EditorState, key: NodeKey) =>
  state.read(() => {
    const keys: NodeKey[] = [];
    let node = $getNodeByKey(key);
    while (node) {
      const before = node.getPreviousSiblings().reverse();
      keys.push(...before.map((sibling) => sibling.getKey()));
      node = node.getParent();
    }
    return keys;
  });

/**
 * Puts each point of the selection that is past the end of its text at its
 * end: the change made the text shorter. Takes away a selection in a node that
 * left the editor: Lexical moves the one of a child that leaves to what is next
 * to it, but not the one of a slot, and then its update fails.
 */
export function $fixSelection() {
  const selection = $getSelection();
  if (!$isRangeSelection(selection)) return;
  for (const point of [selection.anchor, selection.focus]) {
    const node = $getNodeByKey(point.key);
    if (!node?.isAttached()) return void $setSelection(null);
    if (point.type !== "text" || !$isTextNode(node)) continue;
    const size = node.getTextContentSize();
    if (point.offset > size) point.set(point.key, size, "text");
  }
}

/**
 * The selection of `prevState`, mapped to the current editor state by a
 * diff of the text of the whole document.
 */
function $selectionByText(prevState: EditorState) {
  const old = prevState.read(() => {
    const selection = $getSelection();
    if (!$isRangeSelection(selection)) return undefined;
    const { text, spans } = $documentText();
    const offsetOf = ({ key, offset }: PointType) => {
      const span = spans.find((each) => each.key === key);
      return span && Math.min(span.start + offset, span.end);
    };
    const anchor = offsetOf(selection.anchor);
    const focus = offsetOf(selection.focus);
    if (anchor === undefined || focus === undefined) return undefined;
    return { text, anchor, focus };
  });
  if (!old) return undefined;
  const { text, spans } = $documentText();

  // This intentionally models the update as one contiguous replacement, of
  // `start` to `oldEnd` by `start` to `newEnd`.
  // That is enough for the current DocSync path where remote editor updates are
  // applied one at a time. If future batching can combine independent edits in
  // different parts of the document, this should become a multi-hunk diff or
  // leave the selection to Lexical's own node-removal selection normalization.
  let start = 0;
  let oldEnd = old.text.length;
  let newEnd = text.length;
  const shortest = Math.min(oldEnd, newEnd);
  while (start < shortest && old.text[start] === text[start]) start++;
  while (
    oldEnd > start &&
    newEnd > start &&
    old.text[oldEnd - 1] === text[newEnd - 1]
  ) {
    oldEnd--;
    newEnd--;
  }

  const first = Math.min(old.anchor, old.focus);
  const last = Math.max(old.anchor, old.focus);
  const mapped = (offset: number, isAnchor: boolean) => {
    if ((start < first && oldEnd > last) || offset === start) return start;
    if (offset < start) return offset;
    if (offset >= oldEnd) return offset - oldEnd + newEnd;
    if (isAnchor) return start < first ? newEnd : start;
    return oldEnd > last ? start : newEnd;
  };
  /** Between two texts, the start of a range goes to the next one. */
  const pointAt = (offset: number, isStart: boolean) => {
    let before: SelectionPoint | undefined;
    for (const { key, start, end } of spans) {
      if (offset < start && !isStart && before) break;
      if (offset <= end) return { key, offset: Math.max(offset - start, 0) };
      before = { key, offset: end - start };
    }
    return before;
  };
  const isForward = old.anchor <= old.focus;
  const anchor = pointAt(mapped(old.anchor, true), isForward);
  const focus = pointAt(mapped(old.focus, false), !isForward);
  return anchor && focus && { anchor, focus };
}

/** The text of the document, and where each text node is in it. */
function $documentText() {
  const spans: { key: NodeKey; start: number; end: number }[] = [];
  let text = "";
  const $add = (node: LexicalNode) => {
    if ($isElementNode(node)) node.getChildren().forEach($add);
    if (!$isTextNode(node)) return;
    const start = text.length;
    text += node.getTextContent();
    spans.push({ key: node.getKey(), start, end: text.length });
  };
  for (const child of $getRoot().getChildren()) {
    if (!child.is($getRoot().getFirstChild())) text += BLOCK_SEPARATOR;
    $add(child);
  }
  return { text, spans };
}
