import type { InsertNodes, Operations, StatePatch } from "../../operations.js";
import type { Json, JsonDoc } from "../../types.js";

// The rows of `crdt()`, as a document records them. The inserts of nodes and
// of letters are apart, as what they carry is (types and values, or a
// string). A delete and a move are the same for both: they name items by
// their ids. Their numbers (7, 8 and 9) are not ones of `ordered()`: the rows
// of both modes are in the same lists of the document. `wire.ts` has how they
// travel.

/** A sequence: the text of a node's key, or its children without a key. */
export type SeqRef = readonly [node: string | 0, key?: string | undefined];

/**
 * An insert of `text`, whose letters take the clocks from `start` on, in their
 * life `life`: right after the letter `left`, or at the start of a text that
 * has none. With `next`, right before that letter: `left` is 0 if it is the one
 * that they go with mostly (see `usualLeft`). Letters with a `life` over 0 were
 * deleted, and come back where their marks are: both are 0.
 */
export type CrdtInsertLetters = [
  operation: 7,
  start: string,
  text: string,
  life: number,
  left: SeqRef | string | 0,
  next: string | 0,
];

/**
 * A delete of the items from `start` to `end` (`0` is `start` alone), nodes
 * and letters, which were in their life `life`: one that came back after is
 * not deleted.
 */
export type CrdtDelete = [
  operation: 8,
  start: string,
  end: string | 0,
  life: number,
];

/**
 * A move of the items `items`, each entry `length` ones from `start` on: they
 * get new places (see `seq.ts`), one after the other, whose ids are the next
 * ones from `stamp` on. The first one goes after the place `left`, or at the
 * start of a sequence. With `next`, right before that place: `left` is 0 if it is
 * the one that `next` was put after, as mostly. `isLow`: after what others put
 * there at the same time.
 *
 * `stays` has what was next to the items and does not go with them: the place
 * `id` stays next to the place `at`.
 */
export type CrdtMove = [
  operation: 9,
  items: [start: string, length: number][],
  left: SeqRef | string | 0,
  next: string | 0,
  isLow: boolean,
  stays: [id: string, at: string][],
  stamp: string,
];

/**
 * What undoes a move: each entry of `items` goes back to right after the places
 * that it left, from the one of `places` on, or right after the entry before with
 * `0`: it only went with that. Never sent: applying it makes a new move.
 */
export type CrdtBack = [
  operation: 11,
  items: [start: string, length: number][],
  places: (string | 0)[],
];

/**
 * The lives that the values of a batch were set in, of its nodes that are not
 * in life 0: a value does nothing in a later one.
 */
export type CrdtValueLives = [
  operation: 3,
  lives: [node: string, life: number][],
];

/** A row that only `crdt()` has. */
export type CrdtLetterRow =
  | CrdtInsertLetters
  | CrdtDelete
  | CrdtMove
  | CrdtBack
  | CrdtValueLives;

/**
 * An operation of `crdt()`, as the document records it. An insert of nodes
 * goes after the place `prev`, or at the start of `parent` without it. With
 * `next`, right before that place, and `prev` is 0 if it is the one that `next`
 * was put after, as mostly.
 */
export type CrdtOperation = InsertNodes | CrdtLetterRow;

/** The operations of a transaction of `crdt()` (see `DraftOperations`). */
export type CrdtDraft = readonly [CrdtOperation[], StatePatch];

/** The rows of `crdt()` as they travel (see `wire.ts`). */
export type CrdtRow = readonly [op: number, ...items: Json[]];

/** A stored document with nodes, letters or batches. */
export type LongJson = Exclude<JsonDoc, { length: 2 }>;

/**
 * What a stored document of `crdt()` has besides its nodes and letters, as rows
 * of numbers (see `stored.ts`), the parts at the end that are empty left out:
 *
 * - `covered`: up to where the batches of each session were applied, two
 *   numbers: the index of the session in `sessions`, from the one after the
 *   session before, and the clock after the last one.
 * - `links`: a row for each run that does not hang from where it seems to, or
 *   that a move put there.
 * - `marks`: the deleted nodes in the boxes of the tree: how many runs after
 *   the mark before, and its session, clock and length.
 * - `stamps`: the stamps of values set after their node's insert: the node's
 *   id (none for the root), the index of the key in `keys` (-1 for what gave
 *   the node its life), and the stamp.
 * - `lives`: the runs that came back: how many runs after the row before, and
 *   their life.
 * - `hidden`: the sequences of the nodes that are out of the tree: the node's
 *   id, and 2 times the index of the key in `keys`, plus 1 if its text, the
 *   next one of `texts`, is not empty; or minus how many runs its children are.
 * - `runs`: their runs, as the ones of the `letters` column.
 * - `names`: more of the rows of `links`, the ids that few of them have.
 * - `ghosts`: the type and values of each node in `hidden`.
 * - `pending`: the batches that wait.
 * - `held`: the values that the type of their node does not have (see
 *   `setValueStamp` in `tree.ts`): the index of their keys in `stamps` is
 *   -2 minus it.
 */
export type JsonNodeLinks = [
  covered: string,
  links?: string,
  marks?: string,
  stamps?: string,
  keys?: string[],
  lives?: string,
  hidden?: string,
  runs?: string,
  texts?: string[],
  names?: string,
  ghosts?: [type: string, state: Record<string, Json>][],
  pending?: Operations[],
  held?: Json[],
];
