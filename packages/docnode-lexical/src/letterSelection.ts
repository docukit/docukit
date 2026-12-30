import type { Doc, DocNode } from "@docukit/docnode";
import { _INTERNAL_letterId as letterId } from "@docukit/docnode/internal";
import {
  $getNodeByKey,
  $getRoot,
  $getSelection,
  $isElementNode,
  $isRangeSelection,
  $isTextNode,
  type EditorState,
  type ElementNode,
  type LexicalNode,
  type NodeKey,
  type PointType,
} from "lexical";

import { $inlineChildren } from "./letters.js";
import { $lettersOf, $lexicalNodeOf, type TextRange } from "./show.js";
import type { KeyBinding, PresenceSelection } from "./types.js";
import { $isAbsorbed, $ownerOf, $textsOf } from "./view.js";

// A selection kept by its letters, as `@lexical/y` keeps it with relative
// positions of Yjs: each point in a line by the ids of the letters around it.
// Edits of other people around a point do not shift it (a comparison of
// strings cannot tell where a letter typed next to the cursor went when it
// repeats one), and the point follows its letters when they move to another
// line (Enter, Backspace). A line break or an image is a letter too.

/** A point in the editor. */
export type Point = { key: NodeKey; offset: number; type: "text" | "element" };

/** A point, with all the letters of its line at that time. */
type PointBookmark = {
  key: string;
  offset: number;
  prev?: string | undefined;
  next?: string | undefined;
  letters: TextRange[];
  /** The key of its line, or of the element with the blocks. */
  lexicalKey: NodeKey;
  isAmongBlocks: boolean;
};

export type SelectionBookmark = {
  /** The editor when it was read. */
  state: EditorState;
  anchor: PointBookmark;
  focus: PointBookmark;
  backward: boolean;
  collapsed: boolean;
};

/** Reads the selection once the changes of the editor are in the document. */
export function $selectionBookmark(
  state: EditorState,
  doc: Doc,
  keyBinding: KeyBinding,
): SelectionBookmark | undefined {
  const selection = $getSelection();
  if (!$isRangeSelection(selection)) return undefined;
  const anchor = $bookmarkOf(selection.anchor, doc, keyBinding);
  const focus = $bookmarkOf(selection.focus, doc, keyBinding);
  if (!anchor || !focus) return undefined;
  return {
    state,
    anchor,
    focus,
    backward: selection.isBackward(),
    collapsed: selection.isCollapsed(),
  };
}

/**
 * A point as presence and the undo manager keep it (see
 * `PresenceSelection`). `undefined` if its node is not there or has no
 * DocNode yet.
 */
export function $presencePoint(
  point: PointType,
  doc: Doc,
  keyBinding: KeyBinding,
): PresenceSelection["anchor"] | undefined {
  const bookmark = $bookmarkOf(point, doc, keyBinding);
  if (!bookmark) return undefined;
  const { key, offset, prev, next } = bookmark;
  return {
    key,
    offset,
    ...(prev === undefined ? {} : { prev }),
    ...(next === undefined ? {} : { next }),
  };
}

function $bookmarkOf(
  point: PointType,
  doc: Doc,
  keyBinding: KeyBinding,
): PointBookmark | undefined {
  const node = $getNodeByKey(point.key);
  if (!node) return undefined;
  const line = $lineAround(node, keyBinding);
  const key = line && keyBinding.lexicalKeyToDocNodeId.get(line.getKey());
  if (!line || key === undefined) return undefined;
  if ($isAmongBlocks(line, point))
    return {
      key,
      offset: point.offset,
      letters: [],
      lexicalKey: line.getKey(),
      isAmongBlocks: true,
    };
  const offset = $offsetIn(line, point);
  const docNode = doc.getNodeById(key);
  const letters = docNode ? $lettersOf(docNode) : [];
  return {
    key,
    offset,
    prev: letterAt(letters, offset - 1),
    next: letterAt(letters, offset),
    letters,
    lexicalKey: line.getKey(),
    isAmongBlocks: false,
  };
}

/** The element with a DocNode that `node` is, or is in the line of. */
export function $lineAround(
  node: LexicalNode,
  { lexicalKeyToDocNodeId }: KeyBinding,
) {
  const line = [node, ...node.getParents()].find((each) =>
    lexicalKeyToDocNodeId.has(each.getKey()),
  );
  return $isElementNode(line) ? line : undefined;
}

/** Whether a point is between blocks: in the root, or in a list. */
function $isAmongBlocks(line: ElementNode, { key, offset }: PointType) {
  return (
    key === line.getKey() &&
    !line.isEmpty() &&
    offset >= $inlineChildren(line).length &&
    line.getChildrenSize() > $inlineChildren(line).length
  );
}

/** How many letters of the line are before a point in it. */
export function $offsetIn(line: ElementNode, point: PointType) {
  let offset = 0;
  // Whether the point is found.
  const $visit = (element: ElementNode): boolean => {
    const children = $inlineChildren(element);
    for (const [i, child] of children.entries()) {
      if (element.getKey() === point.key && point.offset === i) return true;
      if (child.getKey() === point.key && $isTextNode(child)) {
        offset += point.offset;
        return true;
      }
      if ($isElementNode(child) && $visit(child)) return true;
      if (!$isElementNode(child) || child.isEmpty()) offset += $sizeOf(child);
    }
    return element.getKey() === point.key;
  };
  $visit(line);
  return offset;
}

/** How many letters a node without any in it is. */
const $sizeOf = (node: LexicalNode) =>
  $isTextNode(node)
    ? node.getTextContentSize()
    : $isElementNode(node) && !node.canBeEmpty()
      ? 0
      : 1;

/**
 * The point that has `offset` letters of `line` before it. Between two texts,
 * it is at the end of the first one, or with `isAfter` at the start of the
 * second.
 */
export function $pointAt(
  line: ElementNode,
  offset: number,
  isAfter = false,
): Point {
  const leaves: LexicalNode[] = [];
  const $visit = (element: ElementNode) => {
    for (const child of $inlineChildren(element))
      if ($isElementNode(child) && !child.isEmpty()) $visit(child);
      else if ($sizeOf(child) > 0) leaves.push(child);
  };
  $visit(line);
  let left = offset;
  for (const [i, leaf] of leaves.entries()) {
    const size = $sizeOf(leaf);
    const isText = $isTextNode(leaf);
    if (left === size && isAfter && $isTextNode(leaves[i + 1])) {
      left = 0;
      continue;
    }
    if (isText && left <= size)
      return { key: leaf.getKey(), offset: left, type: "text" };
    if (left === 0) return $beside(leaf, 0);
    left -= size;
  }
  const last = leaves.at(-1);
  if (!last) return { key: line.getKey(), offset: 0, type: "element" };
  return $isTextNode(last)
    ? { key: last.getKey(), offset: last.getTextContentSize(), type: "text" }
    : $beside(last, 1);
}

const $beside = (node: LexicalNode, after: number): Point => ({
  key: node.getParentOrThrow().getKey(),
  offset: node.getIndexWithinParent() + after,
  type: "element",
});

/** The id of the letter at `offset` of a line. */
export function letterAt(letters: TextRange[], offset: number) {
  let left = offset;
  if (left < 0) return undefined;
  for (const { session, start, text } of letters) {
    if (left < text.length) return letterId(session, start + left);
    left -= text.length;
  }
  return undefined;
}

/**
 * Where a point is now: right after its letter before, else right before its
 * letter after; with `isStart`, the other way round. When both are gone, after
 * the closest letter before it that is still there, or in its block.
 * `undefined` if that is gone too.
 *
 * A caret and the end of a range prefer the letter before them, and the start
 * of a range the letter after it: a range keeps to the letters in it, so it
 * does not grow with what someone else types at its edges (its owner could
 * delete it unseen).
 *
 * The point can come from another client: its letters are checked.
 */
export function $pointOf(
  point: PresenceSelection["anchor"] | PointBookmark,
  isStart: boolean,
  doc: Doc,
  keyBinding: KeyBinding,
): Point | undefined {
  const { key, offset } = point;
  const letters = "letters" in point ? point.letters : [];
  const $after = (id: unknown) => $placeOf(id, 1, doc, keyBinding);
  const byLetter = isStart
    ? ($placeOf(point.next, 0, doc, keyBinding) ?? $after(point.prev))
    : ($after(point.prev) ?? $placeOf(point.next, 0, doc, keyBinding));
  if (byLetter) return byLetter;
  for (let i = offset - 2; letters.length > 0 && i >= 0; i--) {
    const before = $after(letterAt(letters, i));
    if (before) return before;
  }
  const element = $elementOf(doc.getNodeById(key), keyBinding);
  if (!element) return undefined;
  if (element.getChildrenSize() > $inlineChildren(element).length)
    return {
      key: element.getKey(),
      offset: Math.min(offset, element.getChildrenSize()),
      type: "element",
    };
  return $pointAt(element, letters.length > 0 ? 0 : offset);
}

/** The point `shift` letters after the letter `id`. */
function $placeOf(
  id: unknown,
  shift: 0 | 1,
  doc: Doc,
  keyBinding: KeyBinding,
): Point | undefined {
  const letter = typeof id === "string" ? doc.getLetterById(id) : undefined;
  if (!letter) return undefined;
  let line: DocNode | undefined = letter.node;
  if ($isAbsorbed(line)) line = $ownerOf(line);
  const element = $elementOf(line, keyBinding);
  if (!line || !element) return undefined;
  let offset = letter.index + shift;
  for (const range of $textsBefore(line, letter.node)) offset += range;
  return $pointAt(element, offset, shift === 0);
}

/** The sizes of the texts of a line before the one of `docNode`. */
function $textsBefore(line: DocNode, docNode: DocNode) {
  const texts = $textsOf(line);
  return texts
    .slice(
      0,
      texts.findIndex((text) => text === docNode),
    )
    .map((text) => text.state.t.length);
}

function $elementOf(docNode: DocNode | undefined, keyBinding: KeyBinding) {
  if (!docNode) return undefined;
  if (docNode === docNode.doc.root) return $getRoot();
  const node = $lexicalNodeOf(docNode, keyBinding);
  return $isElementNode(node) ? node : undefined;
}
