import type { DocNode } from "../main.js";
import { updatedId, withTransaction } from "../utils.js";

// What `node.state[key]` gives for a `text()` key, the same in both modes.
// What depends on how a mode keeps its letters, its `TextParts`, comes from
// `../modes/ordered/text.ts` (`ordered()`) or `../modes/crdt/text.ts` (`crdt()`).

/**
 * The change of a text in a transaction, as Quill's `Delta` (Yjs and Loro
 * give the change of a text this way too): from its start, letters kept
 * (`retain`), inserted and deleted.
 */
export type TextDelta = (
  | { retain: number }
  | { insert: string }
  | { delete: number }
)[];

/** A change as the transaction keeps it, with the letters it deleted. */
export type Splice = [index: number, deleted: string, inserted: string];

/** A part of what `TextParts.diff` gives: letters kept, inserted or deleted. */
type DiffPart = number | { insert: string } | { delete: number };

/** What every mode's text has: `S` of `TextParts`. */
type TextLike = {
  readonly length: number;
  /** Its runs of letters (see `TextTree`). */
  readonly tree: {
    /** The letters before the run that `find` gave last. */
    readonly before: number;
    find(index: number): { s: number; c: number; text: string };
  };
};

/**
 * What `TextMethods` asks of the texts of a mode, whose text is `S` (its
 * `TextState`). Its members are methods, not function properties:
 * TypeScript checks the parameters of methods both ways, so the parts of a
 * mode fit in `TextParts<TextLike>`, as `TextMethods` keeps them. That is
 * safe: a text and its parts come from the same document, never two modes.
 */
export type TextParts<S extends TextLike> = {
  /** Whether a state value is a text of the mode, not a string yet. */
  isState(value: unknown): value is S;
  /** The text of the node's key, which becomes `S` the first time. */
  stateOf(node: DocNode, key: string): S;
  /** The string of a text. */
  textOf(state: S): string;
  /** The code unit of the letter at `index` of the text. */
  codeAt(state: S, index: number): number;
  /** The id of the letter at `index` of the text. */
  letterAt(state: S, index: number): string;
  /**
   * Inserts `text` at `index` with new ids of the document's session; none
   * if it is empty.
   */
  insert(state: S, index: number, text: string): void;
  /** Deletes `length` letters from `index`. */
  delete(state: S, index: number, length: number): void;
  /**
   * Moves `length` letters from `index` of `source` to `target`, where they
   * start at `to` after the move: at `at` of `target` as it is now.
   */
  move(
    source: S,
    index: number,
    length: number,
    target: S,
    to: number,
    at: number,
  ): void;
  /**
   * Letters deleted and inserted at one place of a delta (see `deltaOf`),
   * when `crdt()` sees a move in the text: the letters that keep their order
   * are kept (a number). Else, or without it, an insert, then a delete.
   */
  diff?(removed: string, inserted: string): DiffPart[] | undefined;
};

type Parts = TextParts<TextLike>;

/**
 * A piece of the text at the start of a transaction (see `deltaOf`): kept
 * letters (a number), new ones (a string) or deleted ones.
 */
type Piece = number | string | { deleted: string };

/** The letters a piece of `deltaOf` has in the text now. */
const sizeNow = (piece: Piece) =>
  typeof piece === "number"
    ? piece
    : typeof piece === "string"
      ? piece.length
      : 0;

/**
 * The changes of a transaction as one delta over the text it started with.
 * Inserts go before the deletes at the same place, and letters inserted and
 * deleted in the transaction are left out.
 */
function deltaOf(parts: Parts, splices: readonly Splice[]) {
  // The text at the start, in pieces. The rest of it is kept.
  const pieces: Piece[] = [];
  // Where the edit before was, since edits are usually near each other:
  // the pieces before `at` have `before` letters of the text now.
  let at = 0;
  let before = 0;
  for (const [index, deleted, inserted] of splices) {
    if (index < before) at = before = 0;
    // The piece where `index` falls, cut in two there.
    let i = at;
    let offset = index - before;
    while (i < pieces.length && offset >= sizeNow(pieces[i]!)) {
      offset -= sizeNow(pieces[i]!);
      i++;
    }
    if (offset > 0) {
      const piece = pieces[i];
      if (typeof piece === "number")
        pieces.splice(i, 1, offset, piece - offset);
      else if (typeof piece === "string")
        pieces.splice(i, 1, piece.slice(0, offset), piece.slice(offset));
      // After the pieces (a deleted one has no letters now: the loop went
      // past it).
      else pieces.splice(i, 0, offset);
      i++;
    }
    at = i;
    before = index;
    // Kept letters it deletes become deleted; new ones are left out.
    for (let left = deleted.length; left > 0; ) {
      const piece = pieces[i];
      const from = deleted.length - left;
      if (piece === undefined) {
        pieces.push({ deleted: deleted.slice(from) });
        left = 0;
      } else if (typeof piece === "string") {
        const size = Math.min(piece.length, left);
        if (size === piece.length) pieces.splice(i, 1);
        else pieces[i] = piece.slice(size);
        left -= size;
      } else if (typeof piece !== "number") i++;
      else if (piece <= left) {
        pieces[i++] = { deleted: deleted.slice(from, from + piece) };
        left -= piece;
      } else {
        pieces.splice(i, 1, { deleted: deleted.slice(from) }, piece - left);
        left = 0;
      }
    }
    if (inserted === "") continue;
    const prev = pieces[at - 1];
    if (typeof prev === "string") {
      pieces[at - 1] = prev + inserted;
      before += inserted.length;
    } else pieces.splice(at, 0, inserted);
  }
  const delta: TextDelta = [];
  // Kept letters are written before the next change: the ones at the end
  // are left out.
  let kept = 0;
  let insert = "";
  let removed = "";
  const push = (part: DiffPart) => {
    if (typeof part === "number") kept += part;
    else {
      if (kept) delta.push({ retain: kept });
      kept = 0;
      delta.push(part);
    }
  };
  const flush = () => {
    const moved = parts.diff?.(removed, insert);
    if (moved) for (const part of moved) push(part);
    else {
      if (insert) push({ insert });
      if (removed) push({ delete: removed.length });
    }
    insert = removed = "";
  };
  for (const piece of pieces) {
    if (typeof piece === "number") {
      flush();
      kept += piece;
    } else if (typeof piece === "string") insert += piece;
    else removed += piece.deleted;
  }
  flush();
  return delta;
}

/** The state value of the node's key. */
export function valueAt(node: DocNode, key: string) {
  const state: Record<string, unknown> = node["_state"];
  return state[key];
}

/** Whether the node is in its document. */
export function isAttached(node: DocNode) {
  const id = node["_id"];
  return id !== undefined && node.doc["_nodeMap"].get(id) === node;
}

/** The first index of `runs` whose clock is `c` or more. */
export function lowerBound(runs: readonly { readonly c: number }[], c: number) {
  let low = 0;
  let high = runs.length;
  while (low < high) {
    const mid = (low + high) >> 1;
    if (runs[mid]!.c < c) low = mid + 1;
    else high = mid;
  }
  return low;
}

const isHighSurrogate = (code: number) => code >= 0xd800 && code <= 0xdbff;
const isLowSurrogate = (code: number) => code >= 0xdc00 && code <= 0xdfff;

const outOfRange = (what: string, index: number, length: number) =>
  new RangeError(
    `The ${what} ${index} is out of the range of a text of length ${length}.`,
  );

/**
 * Throws unless `length` letters from `index` are letters of the text, or of
 * the string of one that is not a mode's text yet.
 */
function checkRange(
  parts: Parts,
  state: TextLike | string,
  index: number,
  length: number,
  what: "delete" | "move",
) {
  checkIndex(parts, state, index, "index");
  checkLength(length, what);
  checkIndex(parts, state, index + length, "end");
}

/** Throws unless `index` is a place of the text that splits no letter pair. */
function checkIndex(
  parts: Parts,
  state: TextLike | string,
  index: number,
  what: string,
) {
  const { length } = state;
  if (!Number.isInteger(index) || index < 0 || index > length)
    throw outOfRange(what, index, length);
  if (index === 0 || index === length) return;
  const codeAt = (at: number) =>
    typeof state === "string" ? state.charCodeAt(at) : parts.codeAt(state, at);
  if (isHighSurrogate(codeAt(index - 1)) && isLowSurrogate(codeAt(index)))
    throw new RangeError(
      `The ${what} ${index} splits a surrogate pair: a letter written with two code units.`,
    );
}

/** Throws unless `length` letters can be deleted or moved. */
function checkLength(length: number, what: "delete" | "move") {
  if (!Number.isInteger(length) || length < 0)
    throw new RangeError(`Cannot ${what} ${length} letters.`);
}

/**
 * The string of a text that may not be a mode's text yet: one never edited
 * of a node in a document is empty (see `stateOf`), and one of a node not
 * inserted yet is a string (see `editLoose`).
 */
export function valueOf(parts: Parts, node: DocNode, key: string) {
  const value = valueAt(node, key);
  if (parts.isState(value)) return parts.textOf(value);
  return typeof value === "string" ? value : "";
}

/** Sets the string of a text of a node that is not in the document. */
function writeLoose(node: DocNode, key: string, value: string) {
  node.doc["_crdt"]?.keep(node);
  node["_values"]()[key] = value;
}

/**
 * Replaces `length` letters from `index` with `text` in the text of a node
 * that is not in the document. It stays a string: its letters take their ids
 * when the node is inserted (see `attach`), after the ids of the nodes.
 */
function editLoose(
  parts: Parts,
  node: DocNode,
  key: string,
  index: number,
  length: number,
  text: string,
) {
  withTransaction(node.doc, () => {
    const value = valueOf(parts, node, key);
    checkRange(parts, value, index, length, "delete");
    writeLoose(
      node,
      key,
      value.slice(0, index) + text + value.slice(index + length),
    );
  });
}

/**
 * The smallest change that makes `current` the text `next`, without their
 * common prefix and suffix. Ported from the closed #113 (`defineText.ts`,
 * `_replaceDiff`).
 */
function spliceOf(current: string, next: string): Splice {
  const max = Math.min(current.length, next.length);
  let prefix = 0;
  while (prefix < max && current.charCodeAt(prefix) === next.charCodeAt(prefix))
    prefix++;
  if (prefix > 0 && isHighSurrogate(current.charCodeAt(prefix - 1))) prefix--;
  let suffix = 0;
  while (
    suffix < max - prefix &&
    current.charCodeAt(current.length - 1 - suffix) ===
      next.charCodeAt(next.length - 1 - suffix)
  )
    suffix++;
  if (suffix > 0 && isLowSurrogate(next.charCodeAt(next.length - suffix)))
    suffix--;
  return [
    prefix,
    current.slice(prefix, current.length - suffix),
    next.slice(prefix, next.length - suffix),
  ];
}

/** Replaces the text with `next` (see `TextMethods.set`). */
export function replace(parts: Parts, state: TextLike, next: string) {
  const [index, removed, inserted] = spliceOf(parts.textOf(state), next);
  // Inserting first keeps the new letters after the one at `index - 1`,
  // even when the deleted ones start right there.
  parts.insert(state, index, inserted);
  if (removed !== "")
    parts.delete(state, index + inserted.length, removed.length);
}

/** The text at the start of a transaction, which made `splices` of it `text`. */
export function textBefore(text: string, splices: readonly Splice[]) {
  for (let i = splices.length - 1; i >= 0; i--) {
    const [index, deleted, inserted] = splices[i]!;
    text = text.slice(0, index) + deleted + text.slice(index + inserted.length);
  }
  return text;
}

/** The changes of the node's key in this transaction. */
function splicesOf(parts: Parts, node: DocNode, key: string) {
  const { doc } = node;
  const before = doc["_crdt"]?.textBefore(node, key);
  return before === undefined
    ? (doc["_textChanges"]?.get(node)?.get(key) ?? [])
    : [spliceOf(before, valueOf(parts, node, key))];
}

/**
 * What `node.state[key]` gives for a `text()` key. Exported as a type: it
 * names the type of a text in declarations, and `moveTo` takes only a text.
 */
export class TextMethods {
  protected readonly _node: DocNode;
  protected readonly _key: string;
  /** What depends on the document's mode (see `TextParts`). */
  protected readonly _parts: Parts;

  constructor(node: DocNode, key: string, parts: Parts) {
    this._node = node;
    this._key = key;
    this._parts = parts;
  }

  /** The text. */
  readonly get = () => valueOf(this._parts, this._node, this._key);

  /**
   * The text at the start of the transaction, rebuilt from `changes`, and
   * whether it differs. Like `getPrev` of other states, only for nodes in
   * `diff.updated`.
   */
  readonly getPrev = (): [changed: boolean, value: string] => {
    const node = this._node;
    updatedId(node);
    const current = valueOf(this._parts, node, this._key);
    const prev = textBefore(current, splicesOf(this._parts, node, this._key));
    return [prev !== current, prev];
  };

  /**
   * Replaces the text with `value`, keeping the common prefix and suffix:
   * the smallest edit. With repeated letters, several places give the same
   * text (typing "a" in "aa"): the edit goes after the common prefix. An
   * editor that knows where the edit was can call `insert` and `delete`.
   */
  readonly set = (value: string | ((prev: string) => string)) => {
    const { _key: key, _parts: parts } = this;
    const node = this._node["_current"]();
    withTransaction(node.doc, () => {
      if (!isAttached(node)) {
        const current = valueOf(parts, node, key);
        const next = typeof value === "function" ? value(current) : value;
        if (next !== current) writeLoose(node, key, next);
        return;
      }
      const state = parts.stateOf(node, key);
      const next =
        typeof value === "function" ? value(parts.textOf(state)) : value;
      if (next !== parts.textOf(state)) replace(parts, state, next);
    });
  };

  /** Inserts `text` at `index` (in UTF-16 code units, like `string.length`). */
  // The checks run in the transaction, as those of the tree's methods: an
  // error rolls back the whole transaction, not only this edit.
  readonly insert = (index: number, text: string) => {
    const { _key: key, _parts: parts } = this;
    const node = this._node["_current"]();
    if (!isAttached(node)) return editLoose(parts, node, key, index, 0, text);
    withTransaction(node.doc, () => {
      const state = parts.stateOf(node, key);
      checkIndex(parts, state, index, "index");
      parts.insert(state, index, text);
    });
  };

  /** Deletes `length` letters from `index`. */
  readonly delete = (index: number, length: number) => {
    const { _key: key, _parts: parts } = this;
    const node = this._node["_current"]();
    if (!isAttached(node))
      return editLoose(parts, node, key, index, length, "");
    withTransaction(node.doc, () => {
      const state = parts.stateOf(node, key);
      checkRange(parts, state, index, length, "delete");
      if (length > 0) parts.delete(state, index, length);
    });
  };

  /**
   * Moves `length` letters from `index` to `target`, a text of a node of the
   * same document (or this text), where they start at `targetIndex` after
   * the move, as in Loro's `MovableList.move`. The letters keep their ids,
   * so what other replicas do to them follows them. Enter moves the letters
   * after the cursor into the empty text of a new paragraph; Backspace at the
   * start of a paragraph moves all of its letters to the end of the one
   * before. Both nodes must be in the document.
   */
  readonly moveTo = (
    index: number,
    length: number,
    target: TextMethods,
    targetIndex: number,
  ) => {
    const { _key: key, _parts: parts } = this;
    const node = this._node["_current"]();
    const { _key: targetKey } = target;
    const targetNode = target._node["_current"]();
    // The checks run in the transaction, as those of `insert` and `delete`.
    withTransaction(node.doc, () => {
      if (
        targetNode.doc !== node.doc ||
        !isAttached(node) ||
        !isAttached(targetNode)
      )
        throw new Error(
          "Letters can only be moved between texts of nodes in the same document.",
        );
      const source = parts.stateOf(node, key);
      checkRange(parts, source, index, length, "move");
      const state = parts.stateOf(targetNode, targetKey);
      // In this text, `targetIndex` is after the letters leave.
      const at =
        state === source && targetIndex > index
          ? targetIndex + length
          : targetIndex;
      checkIndex(parts, state, at, "target index");
      if (length === 0 || (state === source && targetIndex === index)) return;
      parts.move(source, index, length, state, targetIndex, at);
    });
  };

  /**
   * The id of the letter at `index`. The letter keeps it when it moves to
   * another text, and it is gone when the letter is deleted (there are no
   * tombstones). `doc.getLetterById` finds it again: a place in the text
   * kept by its letters, as a Yjs relative position, which edits of other
   * people around it do not shift (a cursor). The node must be in the
   * document.
   */
  readonly idAt = (index: number) => {
    const { _node: node, _parts: parts } = this;
    if (!isAttached(node))
      throw new Error("Only the letters of a node in the document have ids.");
    const state = valueAt(node, this._key);
    if (
      !parts.isState(state) ||
      !Number.isInteger(index) ||
      index < 0 ||
      index >= state.length
    )
      throw outOfRange("index", index, this.length);
    return parts.letterAt(state, index);
  };

  /** The change of this transaction (local, remote or undo), as a delta. */
  readonly changes = (): TextDelta =>
    deltaOf(this._parts, splicesOf(this._parts, this._node, this._key));

  /** The length of the text. */
  get length() {
    const value = valueAt(this._node, this._key);
    if (this._parts.isState(value)) return value.length;
    return typeof value === "string" ? value.length : 0;
  }
}
