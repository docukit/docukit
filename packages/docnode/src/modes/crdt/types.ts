import type {
  DeleteNodes,
  InsertNodes,
  MoveNodes,
  Operations,
  StatePatch,
  TextRef,
} from "../../operations.js";
import type { Json } from "../../types.js";

// The rows of letters of `crdt()` (see `text.ts`), as a document records
// them. They have numbers of their own (7, 8 and 9), not the 4, 5 and 6 of
// `ordered()`: both kinds of rows are in the same lists of the document, and
// the number tells them apart. They travel as rows 4, 5 and 6 (see
// `wire.ts`). The rows of nodes are the same in both modes.

/**
 * An insert of `text`, whose letters take the clocks from `start` on, in their
 * life `life`: at `place`, right after a letter, or right before it with
 * `isBefore`, or at the start of a text that has none. Letters with a `life`
 * over 0 were deleted, and come back where their marks are: a `place` of `0`.
 */
export type CrdtInsertLetters = [
  operation: 7,
  start: string,
  text: string,
  life: number,
  place: TextRef | string | 0,
  isBefore: boolean,
];

/**
 * A delete of the letters from `start` to `end` (`0` is `start` alone), which
 * were in their life `life`: one that came back after is not deleted.
 */
export type CrdtDeleteLetters = [
  operation: 8,
  start: string,
  end: string | 0,
  life: number,
];

/**
 * Where a move hangs the letter `letter`, and what hangs from it, from (see
 * "Links" in `text.ts`): after the letter `parent`, or before it
 * (`before`), or at the start of `text` if it is `0`. `slot` says where among
 * the ones there, `0` as the newest, or at the end (`low`). A repair has in
 * `real` the last move of the letter that its author had seen, `0` if none.
 * The link names `length` letters from `letter`, of one session with
 * consecutive clocks: each one after the one before it, as they were.
 */
export type LetterLink = {
  text: TextRef;
  letter: string;
  length: number;
  parent: string | 0;
  before: boolean;
  low: boolean;
  slot: string | 0;
  real: string | 0 | undefined;
};

/**
 * A move of letters: new links for some, each with the next clock from
 * `stamp` on, which says which of two moves is newer. It is "" in an inverse,
 * which takes it when it is applied.
 */
export type CrdtMoveLetters = [
  operation: 9,
  links: LetterLink[],
  stamp: string,
];

/**
 * The lives that the values of a batch were set in (see `nodes.ts`), of
 * its nodes that are not in life 0: a value does nothing in a later one.
 */
export type CrdtValueLives = [
  operation: 3,
  lives: [node: string, life: number][],
];

/** A row that only `crdt()` has. */
export type CrdtLetterRow =
  | CrdtInsertLetters
  | CrdtDeleteLetters
  | CrdtMoveLetters
  | CrdtValueLives;

/** An operation of `crdt()`, as the document records it. */
export type CrdtOperation =
  | InsertNodes
  | DeleteNodes
  | MoveNodes
  | CrdtLetterRow;

/** The operations of a transaction of `crdt()` (see `DraftOperations`). */
export type CrdtDraft = readonly [CrdtOperation[], StatePatch];

/** The rows of `crdt()` that `ordered()` does not have (see `wire.ts`). */
export type CrdtRow = readonly [op: 0 | 1 | 3 | 4 | 5 | 6, ...items: Json[]];

/**
 * What the letters of the texts hang from (see "Links" in `text.ts`),
 * where the order of the letters does not say it, as rows of numbers (see
 * `stored.ts`), the parts at the end that are empty left out:
 *
 * - `links`: a row for each run that needs it (see `LINK_COLUMNS`).
 * - `texts`: the texts of the links that go to another one if they are cut.
 * - `lives`: the runs that came back: how many runs after the row before, and
 *   their life.
 * - `hidden`, `keys` and `hiddenTexts`: the texts of deleted nodes that are
 *   kept (see `hiddenIn` in `hidden.ts`), in the order of their node ids,
 *   then keys. A row is the node's id, its clock from the row before, and 2
 *   times the index of its key in `keys`, plus 1 if its text is not empty: the
 *   next one of `hiddenTexts`.
 */
export type StoredLinks = [
  links: string,
  texts?: TextRef[],
  lives?: string,
  hidden?: string,
  keys?: string[],
  hiddenTexts?: string[],
];

/**
 * What the tree of a stored document does not say (see `nodes.ts`), as rows
 * of numbers (see `stored.ts`), the parts at the end that are empty left out:
 *
 * - `covered`: the clocks of the batches applied, by session, three numbers
 *   for each range: the index of its session in `sessions`, from the one of
 *   the range before, its start from the end of the one before of that
 *   session, and its length. Before them, a 0 (see `writeLinks`).
 * - `links`: the links of its nodes that are not the default one (right
 *   after the node before, since its insert), of its deleted nodes and of
 *   its ghosts, in the order of their ids. A row is the node's id (its clock
 *   from the row before), a code (see `nodes.ts`), the place of its move in
 *   its edit (0 if it did not move), its anchor (from the node's clock; none
 *   for the start), its box (from the box before; none for the root) and the
 *   stamp of its move (from the node's clock).
 * - `ghosts`: the type and values of each ghost, in the order of its rows.
 * - `stamps` and `keys`: the stamps of values set after their node's insert:
 *   the node's id (from the row before; none for the root), the index of the
 *   key in `keys`, and the stamp (from the node's clock). And the lives of the
 *   nodes that came back (see `nodes.ts`): the same, with minus the life as
 *   the index, and the stamp of what gave it (none if the node is deleted).
 * - `pending`: the batches that wait.
 */
export type JsonNodeLinks = [
  covered: string,
  links?: string,
  ghosts?: [type: string, state: Record<string, Json>][],
  stamps?: string,
  keys?: string[],
  pending?: Operations[],
];
