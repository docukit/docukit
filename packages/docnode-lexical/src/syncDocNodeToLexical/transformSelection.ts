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
  type TextNode,
} from "lexical";

import { $pointOf, type SelectionBookmark } from "../letterSelection.js";
import type { KeyBinding } from "../types.js";

type TextReplacement = { start: number; oldEnd: number; newEnd: number };

const BLOCK_SEPARATOR = "\n\n";

type SelectionPoint = { key: string; offset: number };

type DocumentTextBookmark = {
  text: string;
  anchorOffset: number;
  focusOffset: number;
};

type TextSnapshot = { text: string; spans: TextSpan[] };

type TextSpan = { node: TextNode; start: number; end: number };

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
    if (byText) setRangeSelection(byText.anchor, byText.focus);
    return;
  }
  const bookmark = kept.selection;
  if (!bookmark) return;

  let byText: { value: ReturnType<typeof $selectionByText> } | undefined;
  const $point = (
    point: SelectionBookmark["anchor"],
    preferNext: boolean,
    which: "anchor" | "focus",
  ): (SelectionPoint & { type: "text" | "element" }) | undefined => {
    if (!point) return undefined;
    if ("docNodeId" in point) {
      const key = keyBinding.docNodeIdToLexicalKey.get(point.docNodeId);
      // If the block survived in Lexical, keep its own selection adjustment.
      if (key === undefined || key === point.lexicalKey) return undefined;
      const node = $getNodeByKey(key);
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
      .map((id) =>
        $getNodeByKey(keyBinding.docNodeIdToLexicalKey.get(id) ?? ""),
      )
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
    byText ??= { value: $selectionByText(prevState) };
    const text = byText.value?.[which];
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
 * diff of the text of the whole document (see `getTextReplacement`).
 */
function $selectionByText(prevState: EditorState) {
  const bookmark = prevState.read(() => {
    const selection = $getSelection();
    if (!$isRangeSelection(selection)) return undefined;
    return captureDocumentTextBookmark(
      selection.anchor.key,
      selection.anchor.offset,
      selection.focus.key,
      selection.focus.offset,
    );
  });
  return bookmark && resolveSelectionFromDocumentText(bookmark);
}

function setRangeSelection(
  anchor: SelectionPoint,
  focus: SelectionPoint,
): void {
  const nextSelection = $createRangeSelection();
  nextSelection.anchor.set(anchor.key, anchor.offset, "text");
  nextSelection.focus.set(focus.key, focus.offset, "text");
  $setSelection(nextSelection);
}

function captureDocumentTextBookmark(
  anchorKey: string,
  anchorPointOffset: number,
  focusKey: string,
  focusPointOffset: number,
): DocumentTextBookmark | undefined {
  const snapshot = getDocumentTextSnapshot();
  const anchorOffset = getSnapshotOffset(
    snapshot,
    anchorKey,
    anchorPointOffset,
  );
  const focusOffset = getSnapshotOffset(snapshot, focusKey, focusPointOffset);
  if (anchorOffset === undefined || focusOffset === undefined) {
    return;
  }

  return { text: snapshot.text, anchorOffset, focusOffset };
}

function resolveSelectionFromDocumentText(
  bookmark: DocumentTextBookmark,
): { anchor: SelectionPoint; focus: SelectionPoint } | undefined {
  const snapshot = getDocumentTextSnapshot();
  const replacement = getTextReplacement(bookmark.text, snapshot.text);
  const selectionStart = Math.min(bookmark.anchorOffset, bookmark.focusOffset);
  const selectionEnd = Math.max(bookmark.anchorOffset, bookmark.focusOffset);
  const anchorOffset = remapSelectionEndpoint({
    offset: bookmark.anchorOffset,
    role: "anchor",
    selectionStart,
    selectionEnd,
    replacement,
  });
  const focusOffset = remapSelectionEndpoint({
    offset: bookmark.focusOffset,
    role: "focus",
    selectionStart,
    selectionEnd,
    replacement,
  });
  const isForward = bookmark.anchorOffset <= bookmark.focusOffset;
  const anchor = pointFromSnapshotOffset(
    snapshot,
    anchorOffset,
    isForward ? "forward" : "backward",
  );
  const focus = pointFromSnapshotOffset(
    snapshot,
    focusOffset,
    isForward ? "backward" : "forward",
  );
  if (!anchor || !focus) {
    return;
  }

  return { anchor, focus };
}

function getDocumentTextSnapshot(): TextSnapshot {
  const spans: TextSpan[] = [];
  const parts: string[] = [];
  let offset = 0;

  const appendText = (text: string) => {
    parts.push(text);
    offset += text.length;
  };

  const appendNode = (node: LexicalNode) => {
    if ($isTextNode(node)) {
      const text = node.getTextContent();
      spans.push({ node, start: offset, end: offset + text.length });
      appendText(text);
      return;
    }

    if (!$isElementNode(node)) {
      return;
    }

    for (const child of node.getChildren()) {
      appendNode(child);
    }
  };

  const children = $getRoot().getChildren();
  for (const [index, child] of children.entries()) {
    if (index > 0) {
      appendText(BLOCK_SEPARATOR);
    }
    appendNode(child);
  }

  return { text: parts.join(""), spans };
}

function getSnapshotOffset(
  snapshot: TextSnapshot,
  key: string,
  offset: number,
): number | undefined {
  for (const span of snapshot.spans) {
    if (span.node.getKey() !== key) {
      continue;
    }

    return span.start + Math.min(offset, span.end - span.start);
  }
}

function pointFromSnapshotOffset(
  snapshot: TextSnapshot,
  offset: number,
  affinity: "forward" | "backward",
): SelectionPoint | undefined {
  const boundedOffset = Math.max(0, Math.min(offset, snapshot.text.length));
  let previous: TextSpan | undefined;

  for (const span of snapshot.spans) {
    if (boundedOffset < span.start) {
      return affinity === "backward" && previous
        ? pointAtEndOfSpan(previous)
        : { key: span.node.getKey(), offset: 0 };
    }

    if (boundedOffset <= span.end) {
      return { key: span.node.getKey(), offset: boundedOffset - span.start };
    }

    previous = span;
  }

  return previous ? pointAtEndOfSpan(previous) : undefined;
}

function pointAtEndOfSpan(span: TextSpan): SelectionPoint {
  return { key: span.node.getKey(), offset: span.end - span.start };
}

function getTextReplacement(oldText: string, newText: string): TextReplacement {
  // This intentionally models the update as one contiguous replacement.
  // That is enough for the current DocSync path where remote editor updates are
  // applied one at a time. If future batching can combine independent edits in
  // different parts of the document, this should become a multi-hunk diff or
  // leave the selection to Lexical's own node-removal selection normalization.
  let start = 0;
  while (
    start < oldText.length &&
    start < newText.length &&
    oldText[start] === newText[start]
  ) {
    start++;
  }

  let oldEnd = oldText.length;
  let newEnd = newText.length;
  while (
    oldEnd > start &&
    newEnd > start &&
    oldText[oldEnd - 1] === newText[newEnd - 1]
  ) {
    oldEnd--;
    newEnd--;
  }

  return { start, oldEnd, newEnd };
}

function remapSelectionEndpoint({
  offset,
  role,
  selectionStart,
  selectionEnd,
  replacement,
}: {
  offset: number;
  role: "anchor" | "focus";
  selectionStart: number;
  selectionEnd: number;
  replacement: TextReplacement;
}): number {
  if (replacement.start < selectionStart && replacement.oldEnd > selectionEnd) {
    return replacement.start;
  }

  const delta =
    replacement.newEnd -
    replacement.start -
    (replacement.oldEnd - replacement.start);

  if (offset < replacement.start) {
    return offset;
  }
  if (offset > replacement.oldEnd) {
    return offset + delta;
  }

  if (offset === replacement.start) {
    return replacement.start;
  }
  if (offset === replacement.oldEnd) {
    return replacement.newEnd;
  }

  if (role === "anchor") {
    return replacement.start < selectionStart
      ? replacement.newEnd
      : replacement.start;
  }

  return replacement.oldEnd > selectionEnd
    ? replacement.start
    : replacement.newEnd;
}
