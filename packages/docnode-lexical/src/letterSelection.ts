import type { Doc } from "@docukit/docnode";
import {
  $getNodeByKey,
  $getSelection,
  $isRangeSelection,
  $isTextNode,
  type NodeKey,
  type PointType,
} from "lexical";

import { LexicalDocNode } from "./lexicalDocNode.js";
import type { KeyBinding, PresenceSelection } from "./types.js";

// A selection kept by its letters, as `@lexical/y` keeps it with relative
// positions of Yjs: each text point by the ids (`idAt`) of the letters
// around it in the text of its text node. Edits of other people around a
// point do not shift it (a comparison of strings cannot tell where a letter
// typed next to the cursor went when it repeats one), and the point follows
// its letters when they move to another text node (Enter, Backspace, a
// format). DocNode has no tombstones: a deleted letter is gone, so a point
// keeps both letters, and uses the other one when one is gone.

/** A text point by its letters: the one before it and the one after it. */
export type LetterPoint = {
  prev: string | undefined;
  next: string | undefined;
};

/**
 * A range selection by its letters. An element point (an empty paragraph)
 * has no letters: it is `undefined`, and stays as Lexical has it.
 */
export type LetterSelection = {
  anchor: LetterPoint | undefined;
  focus: LetterPoint | undefined;
  backward: boolean;
  collapsed: boolean;
};

/**
 * The current selection by its letters. The document must have the letters
 * of the editor state: call it after the editor's changes are in it.
 */
export function $letterSelection(
  doc: Doc,
  keyBinding: KeyBinding,
): LetterSelection | undefined {
  const selection = $getSelection();
  if (!$isRangeSelection(selection)) return undefined;
  return {
    anchor: $lettersAt(selection.anchor, doc, keyBinding),
    focus: $lettersAt(selection.focus, doc, keyBinding),
    backward: selection.isBackward(),
    collapsed: selection.isCollapsed(),
  };
}

/**
 * A point as presence and the undo manager keep it (see
 * `PresenceSelection`): its DocNode and offset, and the letters around it.
 * `undefined` if its node is not there or has no DocNode yet.
 */
export function $presencePoint(
  point: PointType,
  doc: Doc | undefined,
  keyBinding: KeyBinding,
): PresenceSelection["anchor"] | undefined {
  const key = keyBinding.lexicalKeyToDocNodeId.get(point.key);
  if (key === undefined || !$getNodeByKey(point.key)) return undefined;
  const letters = doc && $lettersAt(point, doc, keyBinding);
  return {
    key,
    offset: point.offset,
    ...(letters?.prev === undefined ? {} : { prev: letters.prev }),
    ...(letters?.next === undefined ? {} : { next: letters.next }),
  };
}

/**
 * Where a point of presence or of the undo manager (see `$presencePoint`)
 * is now, by its letters (see `$pointOf`, the letter before it first).
 * `undefined` without them, or when they are gone. The point comes from
 * another client: its letters are checked.
 */
export function $presencePointOf(
  point: { prev?: unknown; next?: unknown },
  doc: Doc | undefined,
  keyBinding: KeyBinding,
) {
  const letters = { prev: letterOf(point.prev), next: letterOf(point.next) };
  return doc && $pointOf(letters, false, doc, keyBinding);
}

const letterOf = (id: unknown) => (typeof id === "string" ? id : undefined);

/** The letters around a text point (no letters if it cannot have them). */
function $lettersAt(
  point: PointType,
  doc: Doc,
  keyBinding: KeyBinding,
): LetterPoint | undefined {
  if (point.type !== "text") return undefined;
  const none = { prev: undefined, next: undefined };
  const id = keyBinding.lexicalKeyToDocNodeId.get(point.key);
  const docNode = id === undefined ? undefined : doc.getNodeById(id);
  if (!docNode?.is(LexicalDocNode)) return none;
  const text = docNode.state.t;
  // A text node that Lexical merged with the next one (see `Normalized`)
  // has another text: its offsets are not those of the letters.
  const node = $getNodeByKey(point.key);
  if (!$isTextNode(node) || node.getTextContentSize() !== text.length)
    return none;
  const { offset } = point;
  return {
    prev: offset > 0 ? text.idAt(offset - 1) : undefined,
    next: offset < text.length ? text.idAt(offset) : undefined,
  };
}

/**
 * Where a point is now: right after its letter before, else right before
 * its letter after; with `preferNext`, the other way round. `undefined` when
 * both are gone.
 *
 * A caret and the start of a range prefer the letter before them, and the
 * end of a range the letter after it: what someone types at the edge of the
 * selection goes outside a caret (after it stays what its owner typed) and
 * inside a range (it replaced the selected letters).
 */
export function $pointOf(
  letters: LetterPoint,
  preferNext: boolean,
  doc: Doc,
  keyBinding: KeyBinding,
): { key: NodeKey; offset: number } | undefined {
  const after = () =>
    letters.prev === undefined
      ? undefined
      : $placeOf(letters.prev, 1, doc, keyBinding);
  const before = () =>
    letters.next === undefined
      ? undefined
      : $placeOf(letters.next, 0, doc, keyBinding);
  return preferNext ? (before() ?? after()) : (after() ?? before());
}

/** The point `shift` letters after the letter `id`, in its text node. */
function $placeOf(id: string, shift: number, doc: Doc, keyBinding: KeyBinding) {
  const letter = doc.getLetterById(id);
  if (!letter) return undefined;
  const key = keyBinding.docNodeIdToLexicalKey.get(letter.node.id);
  const node = key === undefined ? null : $getNodeByKey(key);
  const offset = letter.index + shift;
  // A text node of the editor that does not have the text of its DocNode
  // yet: its offsets are not those of the letters.
  if (
    !$isTextNode(node) ||
    !node.isAttached() ||
    offset > node.getTextContentSize()
  )
    return undefined;
  return { key: node.getKey(), offset };
}
