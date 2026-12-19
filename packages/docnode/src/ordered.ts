import type { Doc, DocNode } from "./main.js";
import { Mode, type ModeEngine } from "./mode.js";
import type {
  InsertLetters,
  MoveLetters,
  OrderedOperation,
  TextRef,
} from "./operations.js";
import type { Run, TextState } from "./text.js";
import type { TextEngine } from "./types.js";
import { numberToBase64 } from "./idGenerator.js";
import { decodeOperations, encodeOperations } from "./wire.js";

/**
 * The nodes from `startId` to `endId` (`0`: `startId` alone), if the last one
 * is the first one or a later sibling of it. Else there is no such range, and
 * the operation does nothing: THE RANGE RULE (see `applyRows`). It is
 * checked before anything changes: an error would undo the operations before
 * it too (see `withTransaction`).
 */
function nodesBetween(doc: Doc, startId: string, endId: string | 0) {
  const start = doc.getNodeById(startId);
  const end = doc.getNodeById(endId || startId);
  if (!start?.parent) return undefined;
  const nodes = new Set<DocNode>();
  for (let node: DocNode | undefined = start; node; node = node.next) {
    nodes.add(node);
    if (node === end) return { start, end, nodes };
  }
  return undefined;
}

// How this mode applies the rows of letters (`4`, `5`, `6`): with what
// `text()` gives (`TextEngine`), which only a document with texts has. The
// rest of the letter code is the same in every mode, and stays in `text.ts`.

/** A place in a text: its letter at `index`, or its end. */
type LetterPlace = { state: TextState; index: number };

/** The text that an operation names, if its node is in the document. */
function textIn(doc: Doc, text: TextEngine, [nodeId, key]: TextRef) {
  const node = nodeId === 0 ? doc.root : doc.getNodeById(nodeId);
  const keys = node && doc["_resolvedNodeDefs"].get(node.type)!.textKeys;
  return keys?.includes(key) ? text.stateOf!(node!, key) : undefined;
}

/**
 * Where an insert or a move puts letters: right after `prev`, or if it is gone
 * right before `next`, wherever they are now, or if it is gone too at the
 * start of `parent`. If that is gone too, or not named, nowhere.
 */
function placeIn(
  doc: Doc,
  text: TextEngine,
  parent: TextRef | 0,
  prev: string | 0,
  next: string | 0,
): LetterPlace | undefined {
  const before = prev === 0 ? undefined : text.indexOf!(doc, prev);
  if (before) return { state: before.state, index: before.index + 1 };
  const after = next === 0 ? undefined : text.indexOf!(doc, next);
  if (after) return after;
  const state = parent === 0 ? undefined : textIn(doc, text, parent);
  return state && { state, index: 0 };
}

/** Applies an insert of letters. */
function insertLetters(doc: Doc, text: TextEngine, operation: InsertLetters) {
  const [, start, letters, parent, prev, next] = operation;
  const ids = doc["_nodeIds"]!;
  const s = ids.split(start);
  const c = ids.splitClock;
  // Letters that are here already are left as they are, like nodes: a row
  // with some of them here puts back only the others (`insertMissing`).
  const all = text.lettersOf!(doc);
  const here = all.from(s, c);
  if (here && here.c < c + letters.length)
    return insertMissing(doc, text, operation, here, s, c);
  const target = placeIn(doc, text, parent, prev, next);
  if (!target) return;
  // A letter of this session past what it made: another replica has it.
  const last = `${ids.session(s)}.${numberToBase64(c + letters.length - 1)}`;
  if (ids.collides(last)) ids.renew();
  text.insert!(target.state, target.index, letters, s, c);
}

/**
 * Applies an insert of letters of session `s` from clock `c` of which some
 * are here already, from `here` on: the others go together where its row
 * says, as the nodes of an insert do. Apart from `insertLetters`, which runs
 * for every row, so that it stays small.
 */
function insertMissing(
  doc: Doc,
  text: TextEngine,
  operation: InsertLetters,
  here: Run,
  s: number,
  c: number,
) {
  const [, , letters, parent, prev, next] = operation;
  const all = text.lettersOf!(doc);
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
  const target = placeIn(doc, text, parent, prev, next);
  if (!target) return;
  let index = target.index;
  for (const [clock, length] of missing) {
    const from = clock - c;
    text.insert!(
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
 * nothing: THE RANGE RULE (see `applyRows`).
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

/** Applies a delete of the letters from `start` to `end` (see `DeleteLetters`). */
function deleteLetters(
  doc: Doc,
  text: TextEngine,
  start: string,
  end: string | 0,
) {
  const from = text.indexOf!(doc, start);
  const range = rangeBetween(from, end === 0 ? from : text.indexOf!(doc, end));
  if (range) text.delete!(range.state, range.index, range.length);
}

/**
 * The letters that a move takes (see `MoveLetters`), if any: they are still
 * in the text it says.
 */
function movedBy(
  doc: Doc,
  text: TextEngine,
  [, oldParent, start, end]: MoveLetters,
) {
  const state = textIn(doc, text, oldParent);
  if (!state) return undefined;
  const range = rangeBetween(
    start === 0 ? { state, index: 0 } : text.indexOf!(doc, start),
    end === 0 ? { state, index: state.length - 1 } : text.indexOf!(doc, end),
  );
  return range?.state === state ? range : undefined;
}

/** Applies a move of letters. */
function moveLetters(doc: Doc, text: TextEngine, operation: MoveLetters) {
  const [, , , , parent, prev, next] = operation;
  const target = placeIn(doc, text, parent, prev, next);
  const range = movedBy(doc, text, operation);
  if (!target || !range) return;
  const { state, index, length } = range;
  const inside = state === target.state ? target.index - index : 0;
  // Strictly into the letters it moves, or where they are already.
  if (inside > 0 && inside < length) return;
  const to = inside > 0 ? target.index - length : target.index;
  if (state === target.state && to === index) return;
  text.move!(state, index, length, target.state, to);
}

/**
 * Applies the ordered operations of a batch, in order, right on the document:
 * the server already put every batch in one order (see `ordered`).
 *
 * THE RANGE RULE: an operation with a range (a delete or a move, of nodes or
 * of letters) applies to all of it, or does nothing.
 *
 * - Nodes (`1`, `2`): `end` is `start`, or a later sibling of it.
 * - Letters (`5`, `6`): `end` is `start`, or after it in the same parent, which
 *   is a `text()`. For a move, the one it says (`oldParent`), where a `start`
 *   of `0` is the start of that text, and an `end` of `0` is its end.
 *
 * A range has what is between its ends when the operation is applied.
 *
 * Other replicas can break a range before the operation arrives: they move
 * one end to another parent, or split the text (Enter, a format). The
 * operation then does nothing, and the rest of the batch applies. A range
 * never goes over several parents or several texts, not even over those of
 * sibling nodes: DocNode does not know that they were one, and moving the
 * pieces left texts in another order.
 */
function applyRows(doc: Doc, ordered: readonly OrderedOperation[]) {
  // Up to the length it has now, like `forEach`: an abort applies the inverse
  // batch, and applying it adds to that same batch.
  const length = ordered.length;
  const text = doc["_textEngine"];
  for (let index = 0; index < length; index++) {
    const operation = ordered[index]!;
    switch (operation[0]) {
      case 0:
        // Deleting or moving a missing node skips that operation and keeps
        // applying the batch. Inserting a node that already exists is treated
        // the same way: the intent is already satisfied. Undo steps depend on
        // this when an excluded change restored the node first.
        const list = operation[1];
        const nodes: DocNode[] = [];
        for (const entry of list) {
          if (!doc.getNodeById(entry[0]))
            nodes.push(doc["_insertedNode"](entry[0], entry[1]));
        }
        if (nodes.length === 0) break;
        const prev = operation[3] ? doc.getNodeById(operation[3]) : undefined;
        if (prev) {
          doc["_insertRange"](prev, "after", nodes);
          break;
        }
        const next = operation[4] ? doc.getNodeById(operation[4]) : undefined;
        if (next) {
          doc["_insertRange"](next, "before", nodes);
          break;
        }
        const parent = operation[2] ? doc.getNodeById(operation[2]) : doc.root;
        if (parent) doc["_insertRange"](parent, "append", nodes);
        break;
      case 1:
        const deleted = nodesBetween(doc, operation[1], operation[2]);
        if (deleted) deleted.start.to(deleted.end).delete();
        break;
      case 2:
        const moved = nodesBetween(doc, operation[1], operation[2]);
        if (!moved) break;
        const range = moved.start.to(moved.end);
        // A move is a delete plus an insert. Like an insert, it is dropped
        // when its new parent was deleted by a concurrent change, so the range
        // ends up deleted. Otherwise an anchor deleted concurrently falls back
        // to the next one: previous sibling, next sibling, then the parent.
        const parentNode = operation[3]
          ? doc.getNodeById(operation[3])
          : doc.root;
        const prevNode = operation[4]
          ? doc.getNodeById(operation[4])
          : undefined;
        const nextNode = operation[5]
          ? doc.getNodeById(operation[5])
          : undefined;
        if (!parentNode) {
          range.delete();
          break;
        }
        const target = prevNode ?? nextNode ?? parentNode;
        // Not into itself: another replica moved the target into the range.
        if (
          moved.nodes.has(target) ||
          target.ancestors().find((node) => moved.nodes.has(node))
        )
          break;
        if (prevNode) range.move(prevNode, "after");
        else if (nextNode) range.move(nextNode, "before");
        else range.move(parentNode, "append");
        break;
      case 4:
        if (text) insertLetters(doc, text, operation);
        break;
      case 5:
        if (text) deleteLetters(doc, text, operation[1], operation[2]);
        break;
      case 6:
        if (text) moveLetters(doc, text, operation);
        break;
    }
  }
}

/** What `ordered()` does (see `Mode`). */
const engine: ModeEngine = {
  encode: encodeOperations,
  decode: decodeOperations,
  applyRows,
};

/**
 * The mode where a server puts the operations of all replicas in one order,
 * and every replica applies them in that order, right on the document:
 * nothing is transformed against other operations.
 *
 * ```ts
 * const doc = new Doc({ ...config, mode: ordered() });
 * ```
 *
 * Every replica of a document must use the same mode.
 */
export const ordered = () => new Mode(engine);
