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
 * life `life`: at `place`, right after a letter, or right before it with
 * `isBefore`, or at the start of a text that has none. Letters with a `life`
 * over 0 were deleted, and come back where their marks are: a `place` of `0`.
 */
export type CrdtInsertLetters = [
  operation: 7,
  start: string,
  text: string,
  life: number,
  place: SeqRef | string | 0,
  isBefore: boolean,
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
 * Where a move hangs the item `item`, and what hangs from it, from (see
 * "Links" in `seq.ts`): after the item `parent`, or before it (`before`), or
 * at the start of `to` if it is `0`. `slot` says where among the ones there,
 * `0` as the newest, or at the end (`low`). A repair has in `real` the last
 * move of the item that its author had seen, `0` if none. The link names
 * `length` items from `item`, of one session with consecutive clocks: each
 * one after the one before it, as they were.
 */
export type ItemLink = {
  to: SeqRef;
  item: string;
  length: number;
  parent: string | 0;
  before: boolean;
  low: boolean;
  slot: string | 0;
  real: string | 0 | undefined;
};

/**
 * A move of items: new links for some, each with the next clock from `stamp`
 * on, which says which of two moves is newer. It is "" in an inverse, which
 * takes it when it is applied.
 */
export type CrdtMove = [operation: 9, links: ItemLink[], stamp: string];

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
  | CrdtValueLives;

/**
 * An operation of `crdt()`, as the document records it. An insert of nodes
 * goes after `prev`, or without it at the start of `parent`.
 */
export type CrdtOperation = InsertNodes | CrdtLetterRow;

/** The operations of a transaction of `crdt()` (see `DraftOperations`). */
export type CrdtDraft = readonly [CrdtOperation[], StatePatch];

/** The rows of `crdt()` as they travel (see `wire.ts`). */
export type CrdtRow = readonly [op: 3 | 7 | 8 | 9 | 10, ...items: Json[]];

/** A stored document with nodes, letters or batches. */
export type LongJson = Exclude<JsonDoc, { length: 2 }>;

/**
 * What a stored document of `crdt()` has besides its nodes and letters, as rows
 * of numbers (see `stored.ts`), the parts at the end that are empty left out:
 *
 * - `covered`: up to where the batches of each session were applied, two
 *   numbers: the index of the session in `sessions`, from the one after the
 *   session before, and the clock after the last one.
 * - `links`: a row for each run whose place does not say what it hangs from.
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
 * - `refs`: the sequences of the links that go to another one if they are cut.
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
  refs?: SeqRef[],
  ghosts?: [type: string, state: Record<string, Json>][],
  pending?: Operations[],
  held?: Json[],
];

/** The parts of `JsonNodeLinks` that say the sequences. */
export type StoredSeqs = {
  marks: string;
  links: string;
  lives: string;
  hidden: string;
  runs: string;
  keys: string[];
  hiddenTexts: string[];
  refs: SeqRef[];
  ghosts: [type: string, state: Record<string, Json>][];
};
