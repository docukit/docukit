import {
  $createRangeSelection,
  $getNodeByKey,
  $getRoot,
  $getSelection,
  $isElementNode,
  $isRangeSelection,
  $isTextNode,
  $setSelection,
  INTERNAL_isInlineContent,
  type ElementNode,
  type LexicalNode,
  type NodeKey,
  type PointType,
} from "lexical";
import type { Binding } from "./binding.js";
import type { Holder } from "./config.js";
import { common, findLetter, idAt, isBareIn, linesAt } from "./docLines.js";
import { $isGroup } from "./editorLines.js";
import { countLetters, OBJECT, withoutMarks } from "./marks.js";
import type { Run } from "./ranges.js";
import type { PresenceSelection } from "./types.js";

// Edits of other people must not shift the cursor of the user, and a
// comparison of two texts cannot tell where a letter went when it repeats the
// one next to it. So a selection is kept by the ids of its letters, as
// `@lexical/y` does with the positions of Yjs.

type Point = PresenceSelection["anchor"];

/** A point of Lexical. */
type Spot = Pick<PointType, "key" | "offset" | "type">;

/** A place in a text of the document, which its edits move (see `Dirt`). */
type TextPlace = { holder: Holder; index: number };

/** The letters of the line of a point, and how many of them are before it. */
type Around = { runs: readonly Run[]; offset: number };

type KeptPoint = {
  spot: Spot;
  point: Point;
  around: Around | undefined;
  place: TextPlace | undefined;
};

/** The selection after the last update of the editor. */
export type Kept = {
  anchor: KeptPoint;
  focus: KeptPoint;
  isBackward: boolean;
  isCollapsed: boolean;
  /** What is typed there gets them. */
  format: number;
  style: string;
};

/** A selection that a step of the undo brings back. */
export type Selected = Pick<PresenceSelection, "anchor" | "focus"> &
  Partial<Pick<Kept, "format" | "style">>;

/** The letters of a node in a line, as `$pushLeaves` has them. */
function $lettersOf(node: LexicalNode): string {
  if (!INTERNAL_isInlineContent(node)) return "";
  if ($isTextNode(node)) return withoutMarks(node.getTextContent());
  if ($isElementNode(node)) return $lettersIn(node) || OBJECT;
  return node.getTextContent() === "\n" ? "\n" : OBJECT;
}

const $lettersIn = (element: ElementNode) =>
  element.getChildren().map($lettersOf).join("");

/** The line that a point is in, and how many letters are before it there. */
function $lineOf({ key, offset, type }: Spot, { names }: Binding) {
  let node = $getNodeByKey(key);
  let before = type === "text" ? offset : 0;
  if (type === "element" && $isElementNode(node)) {
    const children = node.getChildren().slice(0, offset);
    if ($isGroup(node)) return $lineInList(node, offset);
    for (const child of children) before += $lettersOf(child).length;
  }
  for (; node; node = node.getParent()) {
    if (names.has(node.getKey())) return { node, offset: before };
    if (!INTERNAL_isInlineContent(node)) return undefined;
    let other = node.getPreviousSibling();
    for (; other && INTERNAL_isInlineContent(other); ) {
      before += $lettersOf(other).length;
      // Inline nodes without a block are a line of the name of the first one.
      if (names.has(other.getKey())) return { node: other, offset: before };
      other = other.getPreviousSibling();
    }
  }
  return undefined;
}

/** The line of a point between two items of a list. */
function $lineInList(
  list: ElementNode,
  offset: number,
): { node: LexicalNode; offset: number } | undefined {
  const item = list.getChildAtIndex(offset) ?? list.getLastChild();
  const first = $isElementNode(item) ? item.getFirstChild() : null;
  if ($isGroup(first)) return $lineInList(first, 0);
  return item ? { node: item, offset: 0 } : undefined;
}

/** The letters of a line of the editor, or `undefined` for a table or a cell. */
function letters(binding: Binding, key: NodeKey) {
  const line = binding.bare.get(key) ?? binding.shown.get(key);
  return line?.isContainer ? undefined : line;
}

/** A point as the document has it. */
function $pointOf(
  spot: Spot,
  binding: Binding,
): Pick<KeptPoint, "point" | "around"> | undefined {
  const line = $lineOf(spot, binding);
  const own = line && letters(binding, line.node.getKey());
  if (!line || !own) {
    // Between two blocks.
    const holder = binding.holderOf(spot.key);
    if (!holder) return undefined;
    const isRoot = holder === binding.root;
    const key = isRoot ? holder.id : holder.state.l.get();
    return { point: { key, offset: spot.offset }, around: undefined };
  }
  const { node, offset } = line;
  const text = $isElementNode(node) ? $lettersIn(node) : own.text;
  const runs = common(own, text);
  const prev = lastBefore(runs, offset) ?? own.start;
  const next = firstFrom(runs, offset) ?? own.end;
  const key = binding.names.get(node.getKey()) ?? "";
  return {
    point: { key, offset, ...idsOf(prev, next) },
    around: { runs, offset },
  };
}

const idsOf = (prev: string | undefined, next: string | undefined) => ({
  ...(prev !== undefined && { prev }),
  ...(next !== undefined && { next }),
});

function lastBefore(runs: readonly Run[], offset: number) {
  const run = runs.filter(({ at }) => at < offset).at(-1);
  return run && idAt(runs, Math.min(offset, run.at + run.length) - 1);
}

function firstFrom(runs: readonly Run[], offset: number) {
  const run = runs.find(({ at, length }) => at + length > offset);
  return run && idAt(runs, Math.max(offset, run.at));
}

const spotOf = ({ key, offset, type }: PointType): Spot => ({
  key,
  offset,
  type,
});

const isSameSpot = (a: Spot, b: Spot) =>
  a.key === b.key && a.offset === b.offset && a.type === b.type;

/** Reads the selection, once what the user did is in the document. */
export function $keep(binding: Binding): Kept | undefined {
  const selection = $getSelection();
  if (!$isRangeSelection(selection)) return undefined;
  const $keepPoint = (at: PointType): KeptPoint | undefined => {
    const spot = spotOf(at);
    const own = $pointOf(spot, binding);
    if (!own) return undefined;
    const { prev, next } = own.point;
    const before = prev === undefined ? undefined : findLetter(binding, prev);
    const after = next === undefined ? undefined : findLetter(binding, next);
    const place = before
      ? { ...before, index: before.index + 1 }
      : after && { ...after };
    return { spot, ...own, place };
  };
  const anchor = $keepPoint(selection.anchor);
  const focus = selection.isCollapsed() ? anchor : $keepPoint(selection.focus);
  return (
    anchor &&
    focus && {
      anchor,
      focus,
      isBackward: selection.isBackward(),
      isCollapsed: selection.isCollapsed(),
      format: selection.format,
      style: selection.style,
    }
  );
}

/** The selection of now: the kept one, unless the user has just moved it. */
export function $kept(binding: Binding) {
  const { kept } = binding;
  const selection = $getSelection();
  if (!$isRangeSelection(selection)) return undefined;
  return kept &&
    isSameSpot(kept.anchor.spot, selection.anchor) &&
    isSameSpot(kept.focus.spot, selection.focus)
    ? kept
    : $keep(binding);
}

/** The selection as presence has it. */
export const selectionOf = ({ kept }: Binding): PresenceSelection | undefined =>
  kept && { anchor: kept.anchor.point, focus: kept.focus.point };

/** Where a place of the line of the letter at `at` is in the editor. */
function $spotAt(
  { holder, index }: TextPlace,
  at: number,
  binding: Binding,
): Spot | undefined {
  const { state } = holder;
  if (isBareIn(binding, holder)) {
    const element = binding.$elementOf(holder);
    // It has only letters.
    return $isElementNode(element) ? $spotIn(element, index) : undefined;
  }
  const line = linesAt(binding, holder, at)
    .filter(({ from }) => from <= at)
    .at(-1);
  const node = line && binding.$nodeOf(line.name);
  if (!line || !node?.isAttached()) return undefined;
  const offset = countLetters(state.t, line.from, index);
  return $isElementNode(node) ? $spotIn(node, offset) : undefined;
}

/** The point of an element that has `offset` letters before it. */
function $spotIn(element: ElementNode, offset: number): Spot {
  const key = element.getKey();
  let left = offset;
  for (const [index, child] of element.getChildren().entries()) {
    const { length } = $lettersOf(child);
    if (length === 0) continue;
    if ($isTextNode(child) && left <= length)
      return { key: child.getKey(), offset: left, type: "text" };
    if ($isElementNode(child) && $lettersIn(child) !== "" && left <= length)
      return $spotIn(child, left);
    if (left < length) return { key, offset: index, type: "element" };
    left -= length;
  }
  return { key, offset: element.getChildrenSize(), type: "element" };
}

/**
 * Where a point is now: after the letter before it, or else before the one
 * after it; the other way round with `isStart`. The caret and the end of a range
 * keep to the letter before them, and the start of a range to the one after it: a
 * range does not grow with what somebody else types at its edges.
 */
export function $spotOf(
  { key, offset, prev, next }: Point,
  isStart: boolean,
  binding: Binding,
): Spot | undefined {
  const $at = (id: unknown, shift: number) => {
    // It can come from another client.
    const letter = typeof id === "string" ? findLetter(binding, id) : undefined;
    const place = letter && { ...letter, index: letter.index + shift };
    return place && $spotAt(place, letter.index, binding);
  };
  const $byLetters = isStart
    ? ($at(next, 0) ?? $at(prev, 1))
    : ($at(prev, 1) ?? $at(next, 0));
  if ($byLetters) return $byLetters;
  const isRoot = key === binding.root.id;
  const node = $getNodeByKey(isRoot ? "root" : (binding.keys.get(key) ?? ""));
  if (!$isElementNode(node) || !node.isAttached()) return undefined;
  if (letters(binding, node.getKey())) return $spotIn(node, offset);
  const last = node.getChildrenSize();
  return {
    key: node.getKey(),
    offset: Math.min(offset, last),
    type: "element",
  };
}

/** Whether two points are the same place of a line. */
function $isSamePlace(a: Spot, b: Spot, binding: Binding) {
  if (isSameSpot(a, b)) return true;
  const node = $getNodeByKey(a.key);
  if (!node?.isAttached()) return false;
  if ($isTextNode(node) && a.offset > node.getTextContentSize()) return false;
  if ($isElementNode(node) && a.offset > node.getChildrenSize()) return false;
  const [one, other] = [$lineOf(a, binding), $lineOf(b, binding)];
  return (
    one !== undefined &&
    one.node.is(other?.node) &&
    one.offset === other?.offset
  );
}

/**
 * Puts the selection where its letters are, after the editor shows what other
 * people did. It keeps its format, which is the one of what is typed next.
 */
export function $restore(kept: Kept, binding: Binding) {
  const selection = $getSelection();
  if (!$isRangeSelection(selection)) return;
  const { anchor, focus, isBackward, isCollapsed } = kept;
  const composed = binding.$composed();
  const $find = ({ spot, point, place }: KeptPoint, isStart: boolean) => {
    // That line is as it was, and it can be another one in the document.
    if (composed !== undefined) {
      const line = $lineOf(spot, binding);
      if (line?.node.getKey() === composed) return undefined;
    }
    const { prev, next } = point;
    const isThere = [prev, next].some(
      (id) => id !== undefined && findLetter(binding, id),
    );
    // Somebody deleted the letters around it, or also the text that had them.
    const own =
      isThere || !place || !binding.isIn(place.holder)
        ? undefined
        : $spotAt(place, Math.max(0, place.index - 1), binding);
    return own ?? $spotOf(point, isStart, binding);
  };
  const to = $find(anchor, !isCollapsed && !isBackward);
  const from = isCollapsed ? to : $find(focus, isBackward);
  if (to) $set(selection.anchor, anchor.spot, to, binding);
  if (from) $set(selection.focus, focus.spot, from, binding);
}

/** Moves a point, if `was`, where it is, is not the same place. */
function $set(point: PointType, was: Spot, now: Spot, binding: Binding) {
  const { key, offset, type } = $isSamePlace(was, now, binding) ? was : now;
  if (!isSameSpot(point, { key, offset, type })) point.set(key, offset, type);
}

/** Selects what a step of the undo did. */
export function $select(
  { anchor, focus, format = 0, style = "" }: Selected,
  binding: Binding,
) {
  const spots = [
    $spotOf(anchor, false, binding),
    $spotOf(focus, false, binding),
  ] as const;
  // Somebody deleted one of its sides, or both.
  const [a = spots[1], b = a] = spots;
  if (!a || !b) return void $getRoot().selectStart();
  const selection = $createRangeSelection();
  selection.anchor.set(a.key, a.offset, a.type);
  selection.focus.set(b.key, b.offset, b.type);
  selection.format = format;
  selection.style = style;
  $setSelection(selection);
}

/**
 * Selects what was selected when the editor had another copy of the document,
 * which does not say where the letters that somebody deleted since then were:
 * a point goes next to the ones of its line that are still there.
 */
export function $selectAgain(kept: Kept, binding: Binding) {
  const { format, style } = kept;
  const isThere = (id: string | undefined) =>
    id !== undefined && findLetter(binding, id) !== undefined;
  const near = ({ point, around }: KeptPoint): Point => {
    let { prev, next } = point;
    if (!around || isThere(prev) || isThere(next)) return point;
    const { runs, offset } = around;
    const last = runs.at(-1);
    const size = last ? last.at + last.length : 0;
    for (let at = offset - 1; at >= 0 && !isThere(prev); at--)
      prev = idAt(runs, at);
    for (let at = offset; at < size && !isThere(next); at++)
      next = idAt(runs, at);
    return { key: point.key, offset: point.offset, ...idsOf(prev, next) };
  };
  const [anchor, focus] = [near(kept.anchor), near(kept.focus)];
  $select({ anchor, focus, format, style }, binding);
}
