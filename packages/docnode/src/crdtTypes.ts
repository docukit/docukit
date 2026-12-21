import type {
  DeleteNodes,
  InsertNodes,
  MoveNodes,
  NodeRef,
  Operations,
  StatePatch,
  TextRef,
  TextRefRow,
} from "./operations.js";
import type { Json } from "./types.js";

// The rows of letters of `crdt()` (see `crdtText.ts`), as a document records
// them. They have numbers of their own (7, 8 and 9), not the 4, 5 and 6 of
// `ordered()`: both kinds of rows are in the same lists of the document, and
// the number tells them apart. They travel as rows 4, 5 and 6 (see
// `crdtWire.ts`). The rows of nodes are the same in both modes.

/**
 * An insert of `text`, whose letters take the clocks from `start` on: right
 * after the letter `prev`, or right before `next` (without `prev`), or at the
 * start of the text `parent`. A new letter typed after `prev` names the one
 * after it too, `next`, which only a replica with a server would read.
 * Letters with a `life` over 0 were deleted, and come back where their marks
 * are: they need none of the three.
 */
export type CrdtInsertLetters = [
  operation: 7,
  start: string,
  text: string,
  ...place:
    | [parent: 0, prev: string | 0, next: string | 0]
    | [parent: TextRef, prev: string | 0, next: 0]
    | [parent: TextRef, prev: 0, next: string | 0],
  life: number,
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
 * "Links" in `crdtText.ts`): after the letter `parent`, or before it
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
 * The lives that the values of a batch were set in (see `crdtNodes.ts`), of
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

/**
 * A link of a move of letters as it travels (see `crdtWire.ts`): its text,
 * letter, parent, flags, slot and real move, without the zeros at the end.
 */
export type LinkRow = readonly (TextRefRow | NodeRef)[];

/** The rows of `crdt()` that `ordered()` does not have (see `crdtWire.ts`). */
export type CrdtRow =
  /** Nodes that come back, and which life it is. */
  | readonly [
      op: 0,
      life: number,
      nodes: readonly (readonly [node: NodeRef, type: string])[],
    ]
  | readonly [op: 1, start: NodeRef, end?: NodeRef, life?: number]
  /** The lives of the values of the state patch: `node, life, …`. */
  | readonly [op: 3, ...lives: NodeRef[]]
  | readonly [op: 5, start: NodeRef, end?: NodeRef, life?: number]
  | readonly [op: 6, links: readonly LinkRow[], stamp?: NodeRef]
  /** A move with one link, and its stamp not left out only if it is "". */
  | readonly [op: 6, ...link: LinkRow]
  /** Moves of nodes, each right after the one before it. */
  | readonly [
      op: 2,
      nodes: readonly NodeRef[],
      parent?: NodeRef,
      prev?: NodeRef,
      next?: NodeRef,
    ];

/**
 * What the letters of the texts hang from (see "Links" in `crdtText.ts`),
 * where the order of the letters does not say it: a row for each run, and
 * the texts of the links that go to another one if they are cut.
 */
export type StoredLinks = [
  rows: string,
  texts?: TextRef[],
  lives?: string,
  hidden?: StoredHidden,
];

/**
 * The texts of deleted nodes that are kept (see `hiddenIn` in
 * `crdtHidden.ts`), in the order of their node ids, then keys: columns of
 * numbers (see `writeColumns`) with the node's id (the index of its session
 * in `sessions` plus 1, and its clock from the row before of the same
 * session) and its key (2 times its index in `keys`, plus 1 if its text is
 * not empty: the next one of `texts`).
 */
export type StoredHidden = [columns: string, keys: string[], texts?: string[]];

/**
 * What the tree of a stored document does not say (see `crdtNodes.ts`), as
 * columns of numbers (see `writeColumns`), the parts at the end that are
 * empty left out:
 *
 * - `covered`: the clocks of the batches applied, by session: the index of
 *   the session in `sessions` plus 1, how many ranges, and each range as
 *   its start from the end of the one before and its length.
 * - `links`: the links of its nodes that are not the default one (right
 *   after the node before, since its insert), of its deleted nodes and of
 *   its ghosts, in the order of their ids. A row is the node's id (session
 *   plus 1, and clock from the row before of the same session), a code (see
 *   `crdtNodes.ts`), its anchor and its box (session plus 1, and clock from
 *   the node's if it is of the same session) and, if it moved, its stamp
 *   (tick from the node's clock, session plus 1, place in its edit).
 * - `ghosts`: the type and values of each ghost, in the order of its rows.
 * - `stamps` and `keys`: the stamps of values set after their node's insert:
 *   the node's id (the root as session 0), the index of the key in `keys`,
 *   the tick of the stamp from the node's clock, its session plus 1, and 0.
 *   And the lives of the nodes that came back (see `crdtNodes.ts`): the same,
 *   with the life at the end, and the stamp of what gave it (session 0 if the
 *   node is deleted).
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
