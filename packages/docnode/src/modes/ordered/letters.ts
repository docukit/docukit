import type { Undone } from "../../undoOwn.js";
import type { Doc } from "../../main.js";
import type {
  DeleteLetters,
  InsertLetters,
  MoveLetters,
  TextRef,
} from "../../operations.js";
import {
  deleteLetters,
  indexOf,
  insertLetters,
  lettersOf,
  moveLetters,
  stateOf,
  type Run,
  type TextState,
} from "./text.js";
import { numberToBase64 } from "../../idGenerator.js";
import { seek } from "../../text/runs.js";

// How `ordered()` applies the rows of letters (`4`, `5`, `6`) of other
// replicas: where they land when their neighbours are gone, and THE RANGE
// RULE (see `applyRows` in `index.ts`). Only `text.ts` imports it, so an
// app without texts leaves it out of its bundle. The rest of the letter code
// is the same in every mode, and stays in `text.ts`.

/** A place in a text: its letter at `index`, or its end. */
type LetterPlace = { state: TextState; index: number };

/** The text that an operation names, if its node is in the document. */
function textIn(doc: Doc, [nodeId, key]: TextRef) {
  const node = nodeId === 0 ? doc.root : doc.getNodeById(nodeId);
  const keys = node && doc["_resolvedNodeDefs"].get(node.type)!.textKeys;
  return keys?.includes(key) ? stateOf(node!, key) : undefined;
}

/**
 * Where an insert or a move puts letters: right after `prev`, or if it is gone
 * right before `next`, wherever they are now, or if it is gone too at the
 * start of `parent`. If that is gone too, or not named, nowhere.
 */
function placeIn(
  doc: Doc,
  parent: TextRef | 0,
  prev: string | 0,
  next: string | 0,
): LetterPlace | undefined {
  const before = prev === 0 ? undefined : indexOf(doc, prev);
  if (before) return { state: before.state, index: before.index + 1 };
  const after = next === 0 ? undefined : indexOf(doc, next);
  if (after) return after;
  const state = parent === 0 ? undefined : textIn(doc, parent);
  return state && { state, index: 0 };
}

/** Applies an insert of letters. */
function applyInsert(doc: Doc, operation: InsertLetters) {
  const [, start, letters, parent, prev, next] = operation;
  const ids = doc["_nodeIds"]!;
  const s = ids.split(start);
  const c = ids.splitClock;
  // Letters that are here already are left as they are, like nodes: a row
  // with some of them here puts back only the others (`insertMissing`).
  const here = lettersOf(doc).from(s, c);
  if (here && here.c < c + letters.length)
    return insertMissing(doc, operation, here, s, c);
  const target = placeIn(doc, parent, prev, next);
  if (!target) return;
  // A letter of this session past what it made: another replica has it.
  const last = `${ids.session(s)}.${numberToBase64(c + letters.length - 1)}`;
  if (ids.collides(last)) ids.renew();
  insertLetters(target.state, target.index, letters, s, c);
}

/**
 * Applies an insert of letters of session `s` from clock `c` of which some
 * are here already, from `here` on: the others go together where its row
 * says, as the nodes of an insert do. Apart from `applyInsert`, which runs
 * for every row, so that it stays small.
 */
function insertMissing(
  doc: Doc,
  operation: InsertLetters,
  here: Run,
  s: number,
  c: number,
) {
  const [, , letters, parent, prev, next] = operation;
  const all = lettersOf(doc);
  const end = c + letters.length;
  const missing: [clock: number, length: number][] = [];
  let at = c;
  let run: Run | undefined = here;
  while (run && run.c < end) {
    if (run.c > at) missing.push([at, run.c - at]);
    at = run.c + run.text.length;
    run = at < end ? all.from(s, at) : undefined;
  }
  if (at < end) missing.push([at, end - at]);
  if (missing.length === 0) return;
  const target = placeIn(doc, parent, prev, next);
  if (!target) return;
  let index = target.index;
  for (const [clock, length] of missing) {
    const from = clock - c;
    insertLetters(
      target.state,
      index,
      letters.slice(from, from + length),
      s,
      clock,
    );
    index += length;
  }
}

/**
 * The letters from `start` to `end`, both included, if they are in the same
 * text, in that order. Else there is no such range, and the operation does
 * nothing: THE RANGE RULE (see `applyRows` in `index.ts`).
 */
function rangeBetween(
  start: LetterPlace | undefined,
  end: LetterPlace | undefined,
) {
  if (!start || start.state !== end?.state || end.index < start.index)
    return undefined;
  const { state, index } = start;
  return { state, index, length: end.index - index + 1 };
}

/**
 * Applies a delete of the letters from `start` to `end` (see `DeleteLetters`).
 * In an undo, only of the ones that the step inserted, and not of what
 * others typed between them.
 */
function applyDelete(
  doc: Doc,
  [, start, end]: DeleteLetters,
  undone: Undone | undefined,
) {
  const from = indexOf(doc, start);
  const range = rangeBetween(from, end === 0 ? from : indexOf(doc, end));
  if (!range) return;
  const { state, index, length } = range;
  if (!undone) return deleteLetters(state, index, length);
  const runs: { s: number; c: number; text: string }[] = [];
  for (let at = index; at < index + length; ) {
    const { s, c, text } = seek(state, at);
    const from = at - state.before;
    const part = text.slice(from, from + index + length - at);
    runs.push({ s, c: c + from, text: part });
    at += part.length;
  }
  for (const part of undone.partsIn(runs, runs[0]!.s, index))
    deleteLetters(state, part.index, part.size);
}

/**
 * The letters that a move takes (see `MoveLetters`), if any: they are still
 * in the text it says.
 */
function movedBy(doc: Doc, [, oldParent, start, end]: MoveLetters) {
  const state = textIn(doc, oldParent);
  if (!state) return undefined;
  const range = rangeBetween(
    start === 0 ? { state, index: 0 } : indexOf(doc, start),
    end === 0 ? { state, index: state.length - 1 } : indexOf(doc, end),
  );
  return range?.state === state ? range : undefined;
}

/** Applies a move of letters. */
function applyMove(doc: Doc, operation: MoveLetters) {
  const [, , , , parent, prev, next] = operation;
  const target = placeIn(doc, parent, prev, next);
  const range = movedBy(doc, operation);
  if (!target || !range) return;
  const { state, index, length } = range;
  const inside = state === target.state ? target.index - index : 0;
  // Strictly into the letters it moves, or where they are already.
  if (inside > 0 && inside < length) return;
  const to = inside > 0 ? target.index - length : target.index;
  if (state === target.state && to === index) return;
  moveLetters(state, index, length, target.state, to);
}

/** Applies a row of letters of another replica (see `TextEngine`). */
export function applyLetters(
  doc: Doc,
  operation: InsertLetters | DeleteLetters | MoveLetters,
  undone?: Undone,
) {
  if (operation[0] === 4) applyInsert(doc, operation);
  else if (operation[0] === 5) applyDelete(doc, operation, undone);
  else applyMove(doc, operation);
}
