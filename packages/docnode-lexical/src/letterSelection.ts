import type { Doc } from "@docukit/docnode";
import {
  $getNodeByKey,
  $getSelection,
  $isRangeSelection,
  $isTextNode,
  type NodeKey,
  type PointType,
} from "lexical";

import { $nodeOfId, lexicalDocNodeOf } from "./normalization.js";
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

type ElementBookmark = {
  docNodeId: string;
  lexicalKey: NodeKey;
  offset: number;
};

/**
 * A text point, with the key of its text node, and the ids of the nodes of its line that it is in, inner
 * first: links, and the block. Not what the block is in: with its line gone, a
 * caret in a list would write out of the items.
 */
type TextBookmark = LetterPoint & { lexicalKey: NodeKey; line: string[] };

type PointBookmark = TextBookmark | ElementBookmark;

/** A range by its letters or, for element points, its DocNode IDs. */
export type SelectionBookmark = {
  anchor: PointBookmark | undefined;
  focus: PointBookmark | undefined;
  backward: boolean;
  collapsed: boolean;
};

/** Read the selection after the editor's changes are in the document. */
export function $selectionBookmark(
  doc: Doc,
  keyBinding: KeyBinding,
): SelectionBookmark | undefined {
  const selection = $getSelection();
  if (!$isRangeSelection(selection)) return undefined;

  const $bookmark = (point: PointType) => {
    if (point.type === "text") {
      const letters = $lettersAt(point, doc, keyBinding);
      const line: string[] = [];
      let node = $getNodeByKey(point.key)?.getParent();
      while (node) {
        const id = keyBinding.lexicalKeyToDocNodeId.get(node.getKey());
        if (id !== undefined) line.push(id);
        node = node.isInline() ? node.getParent() : undefined;
      }
      return letters && { ...letters, lexicalKey: point.key, line };
    }
    const docNodeId = keyBinding.lexicalKeyToDocNodeId.get(point.key);
    if (docNodeId === undefined) return undefined;
    return { docNodeId, lexicalKey: point.key, offset: point.offset };
  };

  return {
    anchor: $bookmark(selection.anchor),
    focus: $bookmark(selection.focus),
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
  doc: Doc,
  keyBinding: KeyBinding,
): PresenceSelection["anchor"] | undefined {
  const key = keyBinding.lexicalKeyToDocNodeId.get(point.key);
  if (key === undefined || !$getNodeByKey(point.key)) return undefined;
  const letters = $lettersAt(point, doc, keyBinding);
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
  doc: Doc,
  keyBinding: KeyBinding,
) {
  const letters = { prev: letterOf(point.prev), next: letterOf(point.next) };
  return $pointOf(letters, false, doc, keyBinding);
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
  const docNode = lexicalDocNodeOf(point.key, { doc, keyBinding });
  if (!docNode) return none;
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
 * A caret and the end of a range prefer the letter before them, and the start
 * of a range the letter after it: a range keeps to the letters in it, so it
 * does not grow with what someone else types at its edges (its owner could
 * delete it unseen).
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
  const node = $nodeOfId(letter.node.id, keyBinding);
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

/**
 * Reads the current Lexical selection as stable positions: DocNode IDs, and
 * the letters around each point (see `PresenceSelection`). An undo puts
 * deleted letters back with their ids, so the letters find the place again.
 */
export function $presenceSelection(
  doc: Doc,
  keyBinding: KeyBinding,
): PresenceSelection | undefined {
  const sel = $getSelection();
  if (!$isRangeSelection(sel)) return undefined;
  const anchor = $presencePoint(sel.anchor, doc, keyBinding);
  const focus = $presencePoint(sel.focus, doc, keyBinding);
  return anchor && focus && { anchor, focus };
}
