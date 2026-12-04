import type {
  DraftOperations,
  InsertOperation,
  LettersMoveOperation,
  MoveOperation,
  Operations,
  OrderedOperation,
  StatePatch,
  TextOperation,
} from "./operations.js";
import type { Json } from "./types.js";
import { MAX_CLOCK, clockAt, numberToBase64 } from "./idGenerator.js";
import { patchOf } from "./operations.js";
import { ownId, ownKey } from "./utils.js";

// `Operations`, a batch as it travels and is stored, is `[head, ...rows]`,
// plain JSON read on its own. For example, a bold letter typed in the middle
// of a text node of a large document:
//
//   ["P9EkhUALr.vCp",[9,"2l",-157540,-3],"@1,t|j",7,-237,0,[2],3,"format",1]
//    head             two new nodes       "j" in   the rest of  node 1 is
//                     after node -3 of    node 1   the text t   bold
//                     node -157540, after (text t) of node -3
//                     the letter before            from -237
//                     -237                         goes to node 2
//
// - `head` is the id of the first node or letter that the batch inserts, or
//   else of the first node of the form `session.clock` (see `clockAt`) that
//   it names, or "" if none. Any node of another session is its whole id, a
//   string, and a node of the head's session is a number. `0` is none: the
//   root as a parent, or no sibling. Like Yjs, which writes a client once
//   for its structs and each clock from the first (`writeStructs`), a session
//   is written once.
// - A number is first the distance `d` of a node's clock from the head's:
//   `d + 1` from 0 on and `d` below (`1` is the head's node, `-1` the one
//   before). A batch that inserts after the node its author inserted before
//   writes the same rows each time, which the gzip of a stream removes.
// - A node at least `FAR` clocks below the head starts the steps: from then
//   on, a negative number is a step from the node of the negative number
//   before, `-1 - zigzag(step)` (`-1` the same node, `-2` one back, `-3` one
//   ahead, see `zigzag`), as lib0's `IntDiffOptRleEncoder` and Automerge's
//   delta columns write ids. In a large document a batch names nodes far
//   from the head but close to each other (a paragraph, its text node and
//   its letters): the first takes 7 characters, the next ones 2 to 4. Once
//   the batch steps, a positive number up to the count of ids the batch
//   inserted so far (see below) is still one of them, and a larger one is a
//   node near them, on either side: `count + 1 + zigzag(...)` from the id
//   after them on, and from the head's down. In a small document every
//   distance is short, and the steps would only add the zigzag's bit.
// - The state patch and the starts of runs of letters (`N>`, below) write
//   their nodes as distances, and do not step.
// - `[0, nodes, parent, prev, next]`, `[1, start, end]` and `[2, start, end,
//   parent, prev, next]` insert, delete and move nodes, as `OrderedOperation`.
//   Letters have rows of their own (below): a custom node id can be the id
//   of a letter, so a row says which it names. `nodes` has `[node, type]`
//   for each node, or `[node, "<count><type>"]` for `count` nodes of a type,
//   each made right after the one before (like a run of Yjs structs, or of
//   ids in a stored document): a run is its count and its type in one
//   string, `"2l"`. A count never starts with `0`, so a type that starts
//   with a digit is written after a `0`, a node each: `"02l"` is one node
//   of type `2l`. One node is inserted as `[0, node, type, parent,
//   prev, next]`, without the list. An insert that follows a letter
//   (`insertNodesAfter`) has it after `next`, and is in brackets:
//   `[0, nodes, parent, prev, next, letter]`, also as `[4, …]` (below).
// - Moves of one node each, each one after the node of the one before in the
//   same parent (Enter or Backspace moves the text nodes after the cursor to
//   another paragraph), are one row: `[2, [node, ...], parent, prev, next]`
//   moves the first node between `prev` and `next`, and each other node
//   right after the one before.
// - The batch counts the ids it inserts, from the head on, as a stored
//   document counts its letters: nodes and letters take the clocks of one
//   counter (see `NodeIds`), in the order of the rows. Nodes whose ids are
//   the next ones of the count are inserted without them, as
//   `[4, types, parent, prev, next]`: `types` has a type for each node, or
//   a run, `"2l"` for two nodes of type `l`, and one type or run is that
//   string, without the list. Any other node (one an undo puts
//   back, one of a custom generator, or one after a gap) is written, and
//   does not move the count.
// - An insert that follows a letter right before the first letter of the
//   next row that moves letters (`6`, `7` or `8`, below) leaves it out, with
//   `9` in place of `4`: `[9, types, parent, prev, next]`. When an editor
//   splits a text node, it inserts the new nodes after the last letter that
//   the text keeps, and then moves the letters after it to them.
// - The state patch, if any, is the last row: `[3, node, key, value, ...]`,
//   a triple per key a node changed, the value as JSON. `[node, count], key,
//   values` sets `key` on `count` nodes one right after the other, a value
//   each, so an insert of many nodes writes each key once. A number node,
//   alone or first of a run, is its difference from the number node before
//   it in the row (from 0), as Automerge's delta columns and lib0's
//   `IntDiffOptRleEncoder` write ids. A first node that is the head's (`1`)
//   is left out: `[3, "f", 1]`.
// - An insert of letters (`TextOperation`, see `text.ts`) is a string row:
//   `"prev,next|text"`, the letters after the first `|` as they are. `prev`
//   and `next` are letters as the nodes above (a number, or a whole id, which
//   has a `.`), and `next` is `0` for the end of the text. `"prev|text"`
//   leaves out a `next` that is the letter made right after `prev`; when that
//   letter is the row's own first one (typing at the end of a text, which
//   `next` cannot be), it is `0`, the end.
// - An insert at the start of a text names its text, so that a deleted first
//   letter does not take it with it, and the letter that was first, `next`,
//   which it goes before wherever it is now (see `TextOperation`):
//   `"next@node,key|text"` for the text of `key` of `node` (`0` for the
//   root). `next` is left out if there is none (an empty text), and is `+`
//   if it is the letter made right after `node`, the first one its text got
//   when it was made. `"next@node|text"` leaves out a key that is the last
//   one the batch named.
// - A whole id as `prev` or `next` whose session is the one of the whole
//   `prev` or `next` before it in the batch is `.clock`: a batch that types
//   between another session's letters writes that session once, as Loro's
//   peer table does.
//   The letters of a row take the next clocks of the count; a row whose
//   letters start elsewhere (an undo, which puts letters back with their
//   ids, or batches joined by `mergeOperations` that skip one) says where
//   first, `"N>prev,next|text"`, and the count goes on after them.
// - Letters put back by an undo come from runs of many sessions. Runs that go
//   one after the other, each between the run before and the same `next`,
//   are one row: `"N:4,M:2,K>prev,next|text"` says where each run starts
//   and how many letters it has (the last one has the rest). A start left
//   out is the letter after the run before, as for a row.
// - Deleting letters is `[5, first, last]`, and moving them `[6, first, last,
//   prev, next]`, with the letters as above: the letters keep their ids, so
//   the row does not write them. `[6, first, last, [node, key]]` moves them
//   to the start of the text of `key` of `node` (`0` for the root), and
//   `[node]` leaves out a key that is the last one the batch named. `7` in
//   place of `6` moves letters that are the last ones of their text (Enter,
//   a split at the end of a word): the move also takes the letters after
//   `last` in that text, which another replica may type at the same time.
//   `8` moves a whole text (Backspace at the start of a paragraph): also the
//   letters before `first` in it. Both name that text right after the tag,
//   `"node,key"` as in `"@node,key|text"`: `[7, "node,key", first, last,
//   prev, next]`, and its key is then the last one that the batch named:
//   Enter writes `[7, "node,key", first, last, [node]]`. They leave it out, `[7, first, last, prev, next]`, when
//   the node is the `prev` of the last insert of nodes before them in the
//   batch, and the key the last one that the batch names by the end of the
//   row (their own target's, if they name one): a split of a text node
//   inserts the new nodes right after it, then moves its last letters to
//   them. A named text always has a `,`, and a `first` written there never
//   has one. A `7` or `8` with `last` `0` moves only the letters of the
//   text that has `first`, to its end (`moveTo`'s `oneText`): the `0` is
//   shorter than a letter, and needs no tag of its own (a `7` or `8` of one
//   letter names it as `last` too). A move whose letters another replica
//   moved to other texts at the same time moves in parts, and such a delete
//   deletes in parts (see `partsOf` and `rangeOf` in `text.ts`).
// - A row that is not a string is written flat, its items one after another
//   in the batch, without its brackets, when that is not longer: the last
//   row of the batch (the state patch always) without its trailing zeros,
//   and a row before another when it has no trailing zeros (each zero would
//   take two characters, `0,`, as many as the brackets). A reader knows
//   from the tag (and from whether an item is a list) how many items a row
//   has. Any other row is in brackets, without its trailing zeros; a reader
//   also reads a row in brackets that could be flat. A delete
//   of the head's node alone, last, leaves the node out (`[head, 1]`), and a
//   batch that only deletes the head's letter is `[head]`.

/** The tag of the state patch row. */
const PATCH = 3;

/** The tag of a row that inserts nodes whose ids continue the count. */
const COUNTED = 4;

/**
 * The tag of a counted row whose insert follows the letter right before the
 * first letter of the next move of letters (see the format above).
 */
const FOLLOWING = 9;

/** Whether `tag` is the tag of a counted row, in its brackets or not. */
const isCountedTag = (tag: Json | undefined) =>
  tag === COUNTED ||
  tag === FOLLOWING ||
  (isList(tag) && (tag[0] === COUNTED || tag[0] === FOLLOWING));

/** The clock of `id` if it is `session.clock` (see `clockAt`), else -1. */
const clockOf = (id: string) => clockAt(id, id.lastIndexOf("."));

/** Whether `next` is the node made right after `id`: same session, next clock. */
function follows(id: string, next: string) {
  const dot = id.lastIndexOf(".");
  const clock = clockAt(id, dot);
  return (
    clock >= 0 &&
    next.lastIndexOf(".") === dot &&
    clockAt(next, dot) === clock + 1 &&
    next.startsWith(id.slice(0, dot))
  );
}

/** Whether `next` is of the session of `id`. */
function sameSession(id: string, next: string) {
  const dot = id.lastIndexOf(".");
  return next.lastIndexOf(".") === dot && next.startsWith(id.slice(0, dot));
}

/**
 * The first node or letter that a draft inserts, where the count starts (see
 * the format above), or else the first node id of the form `session.clock`
 * that it names.
 */
function headOf(draft: DraftOperations) {
  for (const op of draft[0]) {
    if (op[0] === 4) return op[1];
    if (op[0] === 0 && clockOf(op[1][0]![0]) >= 0) return op[1][0]![0];
  }
  for (const op of draft[0]) {
    const first = op[0] === 0 ? op[1][0]![0] : op[1];
    if (clockOf(first) >= 0) return first;
  }
  for (const id of draft[1].keys()) if (clockOf(id) >= 0) return id;
  return "";
}

// The functions below take the head's parts as arguments and read rows by
// index: a closure per batch, a rest copy or a destructuring (which runs an
// iterator) would be garbage of every transaction.

/**
 * What a batch has written so far, which the next row reads (see the format
 * above), one for each batch: the head's session with its dot (`prefix`,
 * the dot at `dot`), its clock (`base`, -1 if the batch has no head), the
 * clock of the node of the last step (`last`, -1 until the steps start), the
 * session of the last whole letter id of a letter row (`session`, see
 * `anchorOf`), the last key of a text it named (`key`), how many nodes a
 * reader has inserted (`inserted`, see `countNodes`), the clock after the
 * last id of the count it inserted (`top`, see `raise`), and the inserts a
 * reader read that wait for the letter they follow (`waiting`, see
 * `FOLLOWING`), and the `prev` of the last insert of nodes (`after`, the
 * text that a `7` or `8` may leave out).
 */
type Batch = {
  prefix: string;
  dot: number;
  base: number;
  last: number;
  session: string;
  key: string | undefined;
  inserted: number;
  top: number;
  waiting: InsertOperation[];
  after: string | 0 | undefined;
};

/** The parts of the head of a batch, before its first node (see `Batch`). */
function batchOf(head: string): Batch {
  const dot = head.lastIndexOf(".");
  const base = clockAt(head, dot);
  return {
    prefix: head.slice(0, dot + 1),
    dot,
    base,
    last: -1,
    session: "",
    key: undefined,
    inserted: 0,
    top: base,
    waiting: [],
    after: undefined,
  };
}

/** How many characters `number` takes in JSON. */
function widthOf(number: number) {
  let width = number < 0 ? 2 : 1;
  for (let rest = Math.abs(number); rest >= 10; rest = Math.floor(rest / 10))
    width++;
  return width;
}

/**
 * `id` as a batch writes it (see the format above). Only a `chained` node
 * may be a step from the node of the step before.
 */
function refOf(id: string | 0, batch: Batch, chained = true) {
  const { base } = batch;
  if (id === 0 || base < 0 || !id.startsWith(batch.prefix)) return id;
  // -1 for a clock with a dot or one that would not be written back the same.
  const clock = clockAt(id, batch.dot);
  if (clock < 0) return id;
  const { last, top } = batch;
  if (!chained || last < 0) {
    if (clock >= base) return clock - base + 1;
    // A node far below the head starts the steps.
    if (chained && base - clock >= FAR) batch.last = clock;
    return clock - base;
  }
  // A node that the batch inserted is its place in the count, from 1.
  if (clock >= base && clock < top) return clock - base + 1;
  const near =
    top - base + 1 + zigzag(clock >= top ? clock - top : clock - base);
  const step = -1 - zigzag(clock - last);
  if (widthOf(near) < widthOf(step)) return near;
  batch.last = clock;
  return step;
}

/**
 * Counts `id` and the `count - 1` ids after it as inserted by the batch, if
 * they are of its head's session and not below the head (see `Batch`).
 */
function raise(batch: Batch, id: string, count: number) {
  if (!id.startsWith(batch.prefix)) return;
  const clock = clockAt(id, batch.dot);
  if (clock >= batch.base && clock + count > batch.top)
    batch.top = clock + count;
}

/** Counts the nodes or letters that `op` inserts (see `raise`). */
function raiseOf(batch: Batch, op: OrderedOperation) {
  if (op[0] === 4) raise(batch, op[1], op[4].length);
  else if (op[0] === 0) for (const [id] of op[1]) raise(batch, id, 1);
}

/** How far below the head a node starts the steps (see the format above). */
const FAR = 10000;

/** `difference` as a number from 0 on: 0, -1, 1, -2, 2… are 0, 1, 2, 3, 4… */
const zigzag = (difference: number) =>
  difference >= 0 ? 2 * difference : -2 * difference - 1;

/** The difference that `zigzag` writes as `number`. */
const unzigzag = (number: number) =>
  number % 2 === 0 ? number / 2 : -(number + 1) / 2;

/** `row` without its trailing zeros: the part after its tag is never 0. */
function trimmed<Row extends unknown[]>(row: Row): Row {
  while (row.length > 2 && row[row.length - 1] === 0) row.pop();
  return row;
}

/** The id `count` clocks after `id`, in its session. */
function idAfter(id: string, count: number) {
  const dot = id.lastIndexOf(".");
  return id.slice(0, dot + 1) + numberToBase64(clockAt(id, dot) + count);
}

/** Whether an ordered operation inserts letters. */
const isLetters = (op: OrderedOperation | undefined): op is TextOperation =>
  op?.[0] === 4;

/**
 * Whether `op` puts letters right after those of `before`, between them and
 * the same letter as `first`, the first insert of a row (or at the end of
 * the text that `first` inserts into): it goes in the row of `first`.
 */
function continues(
  first: TextOperation,
  before: TextOperation,
  op: OrderedOperation | undefined,
): op is TextOperation {
  return (
    isLetters(op) &&
    op[3] === first[3] &&
    op[2] === idAfter(before[1], before[4].length - 1)
  );
}

/** Where letters that start at `first` start, in a row that expects `expected`. */
const startOf = (first: string, expected: string, batch: Batch) =>
  first === expected ? "" : String(refOf(first, batch, false));

/**
 * `id` as the `prev` or `next` of a letter row. A whole id of the session of
 * the last whole `prev` or `next` of the batch (`session` of `Batch`) is
 * written as `.clock` (see the format above). A letter's id is always
 * `session.clock`.
 */
function anchorOf(id: string, batch: Batch) {
  const ref = refOf(id, batch);
  if (typeof ref === "number") return String(ref);
  const at = ref.lastIndexOf(".");
  const session = ref.slice(0, at + 1);
  if (session === batch.session) return ref.slice(at);
  batch.session = session;
  return ref;
}

/**
 * The node of a text (`0` for the root) as a string row names it (see the
 * format above).
 */
function textNodeOf(node: string | 0, batch: Batch) {
  const ref = node === 0 ? 0 : refOf(node, batch);
  // An id of a custom generator can have no `.`, or the characters that
  // split a row (`,`, `|`, `>` and `"`), also when it looks like
  // `session.clock`: it goes as a JSON string.
  const quoted =
    typeof ref === "string" && (clockOf(ref) < 0 || /[,|>"]/.test(ref));
  return quoted ? JSON.stringify(ref) : String(ref);
}

/**
 * The row of the inserts of letters whose first one is `op` (see the format
 * above): `starts` says where their letters start, if not where expected,
 * and `text` has their letters.
 */
function letterRowOf(
  op: TextOperation,
  starts: string,
  text: string,
  batch: Batch,
) {
  let row = starts === "" ? "" : `${starts}>`;
  if (op[2] === 0) {
    const [, , , next, , node, key] = op;
    if (next !== 0)
      row += node !== 0 && follows(node, next) ? "+" : anchorOf(next, batch);
    row += `@${textNodeOf(node, batch)}`;
    // A key is left out when it is the last one that the batch named.
    if (key !== batch.key) row += `,${(batch.key = key)}`;
  } else {
    const [, , prev, next] = op;
    row += anchorOf(prev, batch);
    // `next` is left out when it is the letter made right after `prev`, and
    // also when it is `0` (the end of the text) and the letter made right
    // after `prev` is the row's own first one: typing at the end.
    if (next === 0 ? !follows(prev, op[1]) : !follows(prev, next))
      row += `,${next === 0 ? 0 : anchorOf(next, batch)}`;
  }
  return `${row}|${text}`;
}

/**
 * Whether the nodes of an insert are the next ones of the count, from
 * `expected` on: it can leave out their ids (see the format above).
 */
function isCounted(list: InsertOperation[1], expected: string) {
  if (list[0]![0] !== expected) return false;
  for (let at = 1; at < list.length; at++)
    if (!follows(list[at - 1]![0], list[at]![0])) return false;
  return true;
}

/**
 * An insert of nodes whose ids continue the count, as a row (see above):
 * `following` if its letter is right before the first letter of the next
 * move of letters (see `FOLLOWING`).
 */
function countedRowOf(op: InsertOperation, following: boolean, batch: Batch) {
  const tag = following ? FOLLOWING : COUNTED;
  const list = op[1];
  const parent = refOf(op[2], batch);
  const prev = refOf(op[3], batch);
  const next = refOf(op[4], batch);
  // One node is its type, without the list.
  if (list.length === 1) {
    const row = [tag, runOf(list[0]![1], 1), parent, prev, next];
    return following ? trimmed(row) : withLetter(row, op, batch);
  }
  const types: string[] = [];
  for (let at = 0; at < list.length; ) {
    const type = list[at]![1];
    let count = 1;
    if (!startsWithDigit(type))
      while (at + count < list.length && list[at + count]![1] === type) count++;
    types.push(runOf(type, count));
    at += count;
  }
  // One run is its string, without the list.
  const row = [tag, types.length === 1 ? types[0]! : types, parent, prev, next];
  return following ? trimmed(row) : withLetter(row, op, batch);
}

/**
 * `count` nodes of `type` as a row writes them: the type, or for a run its
 * count and its type in one string (see the format above). A type that
 * starts with a digit is never a run, and goes after a `0`.
 */
const runOf = (type: string, count: number) =>
  count > 1 ? `${count}${type}` : startsWithDigit(type) ? `0${type}` : type;

/** Whether `type` starts with a digit: a row writes it after a `0`. */
function startsWithDigit(type: string) {
  const code = type.charCodeAt(0);
  return code >= 48 && code <= 57;
}

/**
 * An insert row without its trailing zeros, or, if it follows a letter (see
 * the format above), with them and the letter.
 */
function withLetter(row: Json[], op: InsertOperation, batch: Batch) {
  if (op[5] === undefined) return trimmed(row);
  row.push(refOf(op[5], batch));
  return row;
}

/** An ordered operation as a row of a batch (see the format above). */
function rowOf(op: Exclude<OrderedOperation, TextOperation>, batch: Batch) {
  if (op[0] === 0) return insertRowOf(op, batch);
  if (op[0] === 1 || op[0] === 5)
    return trimmed([op[0], refOf(op[1], batch), refOf(op[2], batch)]);
  if (op[0] === 2)
    return trimmed([
      2,
      refOf(op[1], batch),
      refOf(op[2], batch),
      refOf(op[3], batch),
      refOf(op[4], batch),
      refOf(op[5], batch),
    ]);
  // `7` and `8` name the text of their letters first, unless it is the one
  // that they can leave out (see the format above).
  // The key of a text it names is the last one that the batch named.
  const tag: Json[] =
    op[0] === 6 || isImplicitSource(op, batch)
      ? [op[0]]
      : [op[0], `${textNodeOf(op[7], batch)},${(batch.key = op[8])}`];
  const first = refOf(op[1], batch);
  const last = refOf(op[2], batch);
  // Letters to the start of a text: its node and key, after the range.
  if (op[6] !== undefined) {
    const node = refOf(op[5]!, batch);
    // A key is left out when it is the last one that the batch named.
    if (op[6] === batch.key) return [...tag, first, last, [node]];
    return [...tag, first, last, [node, (batch.key = op[6])]];
  }
  return trimmed([
    ...tag,
    first,
    last,
    refOf(op[3], batch),
    refOf(op[4], batch),
  ]);
}

/**
 * Whether a `7` or `8` can leave out the text of its letters: the `prev` of
 * the last insert of nodes, with the key that the batch names last by the
 * end of the row (see the format above).
 */
function isImplicitSource(op: SourcedMove, batch: Batch) {
  return (
    op[7] === batch.after &&
    op[8] === (op[6] ?? batch.key) &&
    !op[1].includes(",")
  );
}

/** A move of letters that names their text (see `LettersMoveOperation`). */
type SourcedMove = Extract<LettersMoveOperation, { 0: 7 | 8 }>;

/** An insert of nodes whose ids are written, as a row (see above). */
function insertRowOf(op: InsertOperation, batch: Batch) {
  // The nodes first: a reader reads the nodes of a row in its order.
  const list = op[1];
  if (list.length === 1)
    return withLetter(
      [
        0,
        refOf(list[0]![0], batch),
        list[0]![1],
        refOf(op[2], batch),
        refOf(op[3], batch),
        refOf(op[4], batch),
      ],
      op,
      batch,
    );
  const nodes: (string | number)[][] = [];
  for (let at = 0; at < list.length; ) {
    const id = list[at]![0];
    const type = list[at]![1];
    let count = 1;
    if (!startsWithDigit(type))
      while (
        at + count < list.length &&
        list[at + count]![1] === type &&
        follows(list[at + count - 1]![0], list[at + count]![0])
      )
        count++;
    nodes.push([refOf(id, batch), runOf(type, count)]);
    at += count;
  }
  return withLetter(
    [0, nodes, refOf(op[2], batch), refOf(op[3], batch), refOf(op[4], batch)],
    op,
    batch,
  );
}

/** Whether `state` has `keys`, in that order, and no other. */
function hasKeys(state: Record<string, Json>, keys: readonly string[]) {
  let index = 0;
  for (const key in state) if (keys[index++] !== key) return false;
  return index === keys.length;
}

/**
 * How many patch entries from `at` on are nodes one right after the other
 * with the same keys, which the patch can write as a run.
 */
function runLength(
  ids: readonly string[],
  states: readonly Record<string, Json>[],
  at: number,
) {
  let keys: string[] | undefined;
  let length = 1;
  while (
    at + length < ids.length &&
    follows(ids[at + length - 1]!, ids[at + length]!) &&
    hasKeys(states[at + length]!, (keys ??= Object.keys(states[at]!)))
  )
    length++;
  return length;
}

/** The state patch row of a draft (see the format above), if it has one. */
function patchRowOf(patch: StatePatch, batch: Batch) {
  const ids: string[] = [];
  const states: Record<string, Json>[] = [];
  for (const [id, state] of patch) {
    ids.push(id);
    states.push(state);
  }
  const row: Json[] = [PATCH];
  // A number node as its difference from the one before (see the format).
  let last = 0;
  for (let at = 0; at < ids.length; ) {
    const node = refOf(ids[at]!, batch, false);
    const state = states[at]!;
    const length = runLength(ids, states, at);
    for (const key in state) {
      const written = typeof node === "number" ? node - last : node;
      if (typeof node === "number") last = node;
      // A run: a list of values, one per node from the first on.
      if (length === 1) row.push(written, key, state[key]!);
      else row.push([written, length], key, valuesOf(states, at, length, key));
    }
    at += length;
  }
  // The head's node, first, is left out.
  if (row[1] === 1) row.splice(1, 1);
  return row.length > 1 ? row : undefined;
}

/** The value of `key` in each of `length` states from `at` on. */
function valuesOf(
  states: readonly Record<string, Json>[],
  at: number,
  length: number,
  key: string,
) {
  const values: Json[] = [];
  for (let i = at; i < at + length; i++) values.push(states[i]![key]!);
  return values;
}

/**
 * The nodes of the moves from `first`, at `ordered[at]`, on that are a run:
 * each moves one node, and each one after the first puts its node right
 * after the node of the one before, in the same parent (see the format
 * above).
 */
function moveRunOf(
  first: MoveOperation,
  ordered: readonly OrderedOperation[],
  at: number,
) {
  const nodes = [first[1]];
  if (first[2] !== 0) return nodes;
  for (
    let op = ordered[at + 1];
    op?.[0] === 2 &&
    op[2] === 0 &&
    op[3] === first[3] &&
    op[4] === nodes[nodes.length - 1] &&
    op[5] === 0;
    op = ordered[at + nodes.length]
  )
    nodes.push(op[1]);
  return nodes;
}

/** A run of moves from `first`, of `nodes`, as a row (see above). */
function moveRunRowOf(first: MoveOperation, nodes: string[], batch: Batch) {
  return trimmed([
    2,
    nodes.map((node) => refOf(node, batch)),
    refOf(first[3], batch),
    refOf(first[4], batch),
    refOf(first[5], batch),
  ]);
}

/** The index of the first move of letters from `ordered[at]` on, if any. */
function nextMoveOf(ordered: readonly OrderedOperation[], at: number) {
  while (at < ordered.length && !isLettersMove(ordered[at])) at++;
  return at;
}

/** Whether an ordered operation moves letters. */
const isLettersMove = (
  op: OrderedOperation | undefined,
): op is LettersMoveOperation =>
  op?.[0] === 6 || op?.[0] === 7 || op?.[0] === 8;

/** A draft as it travels (see the format above). */
export function encodeOperations(draft: DraftOperations): Operations {
  const head = headOf(draft);
  const batch = batchOf(head);
  const ordered = draft[0];
  const patch = patchRowOf(draft[1], batch);
  const rows: Json[] = [];
  // The next id of the count (see the format above).
  let expected = head;
  // The last node of a counted row, until an insert reads the next id: most
  // batches have no insert after it, and need not write that id.
  let counted: string | undefined;
  // The index of the next move of letters, once an insert follows a letter.
  let moves = -1;
  for (let i = 0; i < ordered.length; i++) {
    const op = ordered[i]!;
    if (counted !== undefined && (op[0] === 0 || op[0] === 4)) {
      expected = idAfter(counted, 1);
      counted = undefined;
    }
    if (op[0] === 0 && isCounted(op[1], expected)) {
      let following = false;
      if (op[5] !== undefined) {
        if (moves <= i) moves = nextMoveOf(ordered, i + 1);
        const move = ordered[moves];
        following = isLettersMove(move) && follows(op[5], move[1]);
      }
      rows.push(countedRowOf(op, following, batch));
      batch.after = op[3];
      counted = op[1][op[1].length - 1]![0];
      raise(batch, counted, 1);
      continue;
    }
    const moved = op[0] === 2 ? moveRunOf(op, ordered, i) : [];
    if (op[0] === 2 && moved.length > 1) {
      rows.push(moveRunRowOf(op, moved, batch));
      i += moved.length - 1;
      continue;
    }
    if (!isLetters(op)) {
      rows.push(rowOf(op, batch));
      if (op[0] === 0) batch.after = op[3];
      raiseOf(batch, op);
      continue;
    }
    // The inserts after it that go in its row (see the format above).
    const from = i;
    let starts = startOf(op[1], expected, batch);
    let text = op[4];
    let last = op;
    let run = ordered[i + 1];
    while (continues(op, last, run)) {
      const after = idAfter(last[1], last[4].length);
      starts += `:${last[4].length},${startOf(run[1], after, batch)}`;
      text += run[4];
      last = run;
      run = ordered[++i + 1];
    }
    rows.push(letterRowOf(op, starts, text, batch));
    for (let k = from; k <= i; k++) raiseOf(batch, ordered[k]!);
    expected = idAfter(last[1], last[4].length);
  }
  if (patch) rows.push(patch);
  return flattened(head, rows);
}

/**
 * How many items a row that is not the state patch has with its trailing
 * zeros (see the format above).
 */
function lengthOf(row: readonly Json[]) {
  const tag = row[0];
  if (tag === 1 || tag === 5) return 3;
  if (tag === 0 || tag === 2) return isList(row[1]) ? 5 : 6;
  if (tag === COUNTED || tag === FOLLOWING) return 5;
  // `7` and `8` name their text first, if they do not leave it out.
  const from = tag !== 6 && namesText(row[1]) ? 1 : 0;
  return from + (isList(row[from + 3]) ? 4 : 5);
}

/**
 * A batch of `rows` after `head` (see the format above): the last row, and
 * each row that has no trailing zeros, without their brackets.
 */
function flattened(head: string, rows: readonly Json[]): Operations {
  const items: [string, ...Json[]] = [head];
  const lastIndex = rows.length - 1;
  for (let index = 0; index <= lastIndex; index++) {
    const row = rows[index]!;
    if (!isList(row)) {
      items.push(row);
      continue;
    }
    // Flat, a row before another would write its zeros, each of two
    // characters (`0,`), as many as the brackets take or more.
    // A row longer than its tag says (an insert that follows a letter) too.
    if (row[0] !== PATCH && lengthOf(row) < row.length) items.push(row);
    else if (index < lastIndex && lengthOf(row) > row.length) items.push(row);
    else if (
      index === lastIndex &&
      (row[0] === 1 || row[0] === 5) &&
      row.length === 2 &&
      row[1] === 1
    ) {
      // A delete of the head's node alone, last, leaves the node out, and
      // a batch that only deletes the head's letter is the head alone.
      if (row[0] === 1 || index > 0) items.push(row[0]);
    } else items.push(...row);
  }
  return items;
}

/** The most nodes a batch may insert, so that a broken one cannot hang. */
const MAX_BATCH_NODES = 1_000_000;

/**
 * Whether the item after the tag of a `7` or `8` names the text of its
 * letters: a `first` written there never has a `,` (see the format above).
 */
const namesText = (part: Json | undefined): part is string =>
  typeof part === "string" && part.includes(",");

/** Whether a part of a batch is a list. */
const isList = (part: Json | undefined): part is readonly Json[] =>
  Array.isArray(part);

/** A batch that does not follow the format above. */
const invalid = (why: string) => new Error(`Invalid operations: ${why}.`);

/** Counts `more` nodes that a batch inserts, if it may insert them. */
function countNodes(batch: Batch, more: number) {
  batch.inserted += more;
  if (batch.inserted > MAX_BATCH_NODES)
    throw invalid(`it inserts more than ${MAX_BATCH_NODES} nodes`);
}

/**
 * The whole id of `ref` (see `refOf`). Only a `chained` node may be a step
 * from the node of the step before.
 */
function nodeOf(ref: Json | undefined, batch: Batch, chained = true): string {
  if (typeof ref === "string") return ownId(ref);
  const { base, last } = batch;
  if (typeof ref === "number" && base >= 0 && Number.isInteger(ref)) {
    const stepping = chained && last >= 0;
    // From the head, or, once the batch steps, a zigzag (see `refOf`).
    let clock = base + ref - (ref > 0 ? 1 : 0);
    const near = ref - (batch.top - base) - 1;
    if (stepping && ref < 0) clock = last + unzigzag(-1 - ref);
    else if (stepping && near >= 0)
      clock = near % 2 === 0 ? batch.top + near / 2 : base - (near + 1) / 2;
    if (ref !== 0 && clock >= 0 && clock <= MAX_CLOCK) {
      // A node far below the head starts the steps.
      if (ref < 0 && (stepping || (chained && ref <= -FAR))) batch.last = clock;
      return batch.prefix + numberToBase64(clock);
    }
  }
  throw invalid(`${JSON.stringify(ref)} is not a node of the head's session`);
}

/**
 * The whole id of a node or letter of a string row: a whole id has a `.`,
 * anything else is a number (see `nodeOf`).
 */
function refIn(ref: string, batch: Batch, index: number, chained = true) {
  if (ref.includes(".")) return ownId(ref);
  if (!/^-?\d+$/.test(ref))
    throw invalid(`its row ${index} names '${ref}', which is not a node`);
  return nodeOf(Number(ref), batch, chained);
}

/** A `prev` or `next` of a letter row (see `anchorOf`). */
function anchorIn(ref: string, batch: Batch, index: number) {
  if (ref.startsWith(".")) {
    if (batch.session === "")
      throw invalid(`its row ${index} names '${ref}' before a session`);
    return ownId(batch.session + ref.slice(1));
  }
  const id = refIn(ref, batch, index);
  // A whole id: the session of the `.clock` after it.
  if (ref.includes(".")) batch.session = id.slice(0, id.lastIndexOf(".") + 1);
  return id;
}

/**
 * The index of the `"` that closes the JSON string of `row` whose text
 * starts at `from`, or the length of `row` if it does not close.
 */
function closingQuote(row: string, from: number) {
  let at = from;
  while (at < row.length && row[at] !== '"') at += row[at] === "\\" ? 2 : 1;
  return at;
}

/** The node named by the JSON string `text` (see `textNodeOf`). */
function quotedIn(text: string, index: number) {
  let id: unknown;
  try {
    id = JSON.parse(text);
  } catch {
    throw invalid(`its row ${index} names a node that is not valid`);
  }
  // A JSON string, since it starts with `"`.
  return ownId(String(id));
}

/** The node and key of a text that a row names as `node,key` (see above). */
function textIn(
  ref: string,
  batch: Batch,
  index: number,
): [node: string | 0, key: string] {
  const comma = ref.startsWith('"')
    ? closingQuote(ref, 1) + 1
    : ref.indexOf(",");
  if (ref[comma] !== ",") throw invalid(`its row ${index} does not name a key`);
  const node = ref.slice(0, comma);
  const key = ownKey(ref.slice(comma + 1));
  if (node === "0") return [0, key];
  if (node.startsWith('"')) return [quotedIn(node, index), key];
  return [refIn(node, batch, index), key];
}

/**
 * Adds to `ordered` the inserts of letters of the string row `row` (the
 * `index`th of the batch), whose letters start at `expected` unless it says
 * where (see `letterRowOf`). Returns where the letters of the next one start.
 */
function readLetters(
  row: string,
  index: number,
  batch: Batch,
  expected: string,
  ordered: OrderedOperation[],
) {
  // A node named by a JSON string (see `letterRowOf`) is read first, and
  // left as `"` in the row: it can have the characters that split a row.
  // Neither `@` nor `|` is in what comes before it.
  let quoted = "";
  const sign = row.search(/[@|]/);
  if (row.startsWith('@"', sign)) {
    const end = closingQuote(row, sign + 2);
    quoted = quotedIn(row.slice(sign + 1, end + 1), index);
    row = `${row.slice(0, sign + 1)}"${row.slice(end + 1)}`;
  }
  const bar = row.indexOf("|");
  if (bar < 0) throw invalid(`its row ${index} is not an operation`);
  const text = row.slice(bar + 1);
  let anchors = row.slice(0, bar);
  const start = anchors.indexOf(">");
  // Where each run starts, with the length of each but the last.
  const starts = start < 0 ? [""] : anchors.slice(0, start).split(",");
  anchors = anchors.slice(start + 1);
  // The first run of a row at the start of a text has no `prev`.
  let prev = "";
  let next: string | 0 = 0;
  // The node and key of the text of a row at its start.
  let textKey: [node: string | 0, key: string] | undefined;
  // The clock of `prev` when the row leaves out `next` (see the loop), else -1.
  let prevClock = -1;
  const named = anchors.indexOf("@");
  const comma = anchors.indexOf(",", named);
  if (named >= 0) {
    // `next` is read before the node, as `letterRowOf` writes them.
    const before = anchors.slice(0, named);
    if (before !== "" && before !== "+") next = anchorIn(before, batch, index);
    const ref = anchors.slice(named + 1, comma < 0 ? anchors.length : comma);
    let node: string | 0 = 0;
    if (ref === '"') node = quoted;
    else if (ref !== "0") node = refIn(ref, batch, index);
    const key = comma < 0 ? undefined : anchors.slice(comma + 1);
    textKey = [node, keyIn(key, batch, index)];
    if (before === "+") {
      // The letter made right after the node.
      if (node === 0 || clockOf(node) < 0 || clockOf(node) >= MAX_CLOCK)
        throw invalid(`its row ${index} has no letter after '${node}'`);
      next = idAfter(node, 1);
    }
  } else if (comma < 0) {
    // `next` left out: the letter made right after `prev`, or the end of the
    // text if that is the row's own first letter (see below).
    prev = anchorIn(anchors, batch, index);
    prevClock = clockOf(prev);
    if (prevClock < 0 || prevClock >= MAX_CLOCK)
      throw invalid(`its row ${index} has no letter after '${prev}'`);
  } else {
    const before = anchors.slice(0, comma);
    const after = anchors.slice(comma + 1);
    if (before === "")
      throw invalid(`its row ${index} has no letter before its letters`);
    prev = anchorIn(before, batch, index);
    if (after !== "0") next = anchorIn(after, batch, index);
  }
  let at = 0;
  for (let i = 0; i < starts.length; i++) {
    let ref = starts[i]!;
    let length = text.length - at;
    if (i < starts.length - 1) {
      const colon = ref.indexOf(":");
      const count = ref.slice(colon + 1);
      if (colon < 0 || !/^\d+$/.test(count) || Number(count) >= length)
        throw invalid(`its row ${index} has a run without its length`);
      length = Number(count);
      ref = ref.slice(0, colon);
    }
    const first = ref === "" ? expected : refIn(ref, batch, index, false);
    const clock = clockOf(first);
    if (length < 1 || clock < 0 || clock + length - 1 > MAX_CLOCK)
      throw invalid(`its row ${index} does not insert letters of a session`);
    const letters = text.slice(at, at + length);
    // A letter is never its own neighbour: a left out `next` that would be
    // the row's first letter is the end of the text, and stays `0`. The
    // clocks are compared first, so typing at the end builds no id.
    if (
      i === 0 &&
      prevClock >= 0 &&
      !(clock === prevClock + 1 && sameSession(prev, first))
    )
      next = idAfter(prev, 1);
    if (i === 0 && textKey)
      ordered.push([4, first, 0, next, letters, textKey[0], textKey[1]]);
    else ordered.push([4, first, prev, next, letters]);
    // The next run goes right after this one.
    prev = idAfter(first, length - 1);
    expected = idAfter(first, length);
    at += length;
  }
  return expected;
}

/**
 * The key of a text that a row names, or the last one that the batch named
 * if the row leaves it out (see the format above).
 */
function keyIn(named: Json | undefined, batch: Batch, index: number) {
  if (named === undefined) {
    if (batch.key === undefined)
      throw invalid(`its row ${index} names a text before a key`);
    return batch.key;
  }
  return (batch.key = ownKey(named as string));
}

/** Like `nodeOf`, but `0` or a left out node (none) is `0`. */
function idOf(ref: Json | undefined, batch: Batch) {
  return ref === 0 || ref === undefined ? 0 : nodeOf(ref, batch);
}

/**
 * The insert of `nodes` whose parent, `prev` and `next` are in `row` from
 * `at` on, and, in a row in brackets, the letter it follows after `end`, if
 * the row has it (see the format above).
 */
function insertOf(
  nodes: [string, string][],
  row: readonly Json[],
  at: number,
  end: number,
  bracketed: boolean,
  batch: Batch,
): InsertOperation {
  const op: InsertOperation = [
    0,
    nodes,
    idOf(row[at], batch),
    idOf(row[at + 1], batch),
    idOf(row[at + 2], batch),
  ];
  if (bracketed && row.length > end + 1) op.push(nodeOf(row[end + 1], batch));
  return op;
}

/**
 * The type of a type or a run of a row (see `runOf`), and how many nodes
 * are of it.
 */
function runIn(entry: Json | undefined, index: number): [string, number] {
  if (typeof entry !== "string")
    throw invalid(`its row ${index} is not an operation`);
  const digits = /^\d*/.exec(entry)![0];
  if (digits === "") return [entry, 1];
  // A type that starts with a digit, after a `0`.
  if (digits.length > 1 && digits.startsWith("0")) return [entry.slice(1), 1];
  if (digits.length === entry.length)
    throw invalid(`its row ${index} has a run of nodes without a type`);
  const count = Number(digits);
  if (count < 2) throw invalid(`its row ${index} has a run of ${count} nodes`);
  return [entry.slice(digits.length), count];
}

/**
 * Throws unless `count` nodes from `first`, at `clock`, are a run: nodes of
 * a session one right after the other.
 */
function assertRun(
  first: string,
  clock: number,
  count: Json | undefined,
): asserts count is number {
  if (
    typeof count !== "number" ||
    !Number.isInteger(count) ||
    count < 2 ||
    clock < 0 ||
    clock + count - 1 > MAX_CLOCK
  )
    throw invalid(`a run of ${JSON.stringify(count)} nodes from '${first}'`);
}

/**
 * Adds to `ordered` the operation of the row that starts at `row[at]` (the
 * `index`th of the batch), and returns where the next row starts. The nodes
 * of a counted row take ids from `expected`, the next of the count.
 */
function readRow(
  row: readonly Json[],
  at: number,
  index: number,
  batch: Batch,
  ordered: OrderedOperation[],
  expected: string,
  bracketed: boolean,
): number {
  const tag = row[at];
  const second = row[at + 1];
  // Where the row's last item is: the ones after it are the next row's.
  let end: number;
  if (tag === 0) {
    const nodes: [string, string][] = [];
    const list = second;
    // Where the parent is: after the list, or after a node and its type.
    let to = at + 2;
    if (!isList(list)) {
      const type = row[at + 2];
      if (typeof type !== "string")
        throw invalid(`its row ${index} is not an operation`);
      nodes.push([nodeOf(list, batch), type]);
      countNodes(batch, 1);
      to++;
    } else {
      if (list.length === 0)
        throw invalid(`its row ${index} is not an operation`);
      for (const entry of list) {
        if (!isList(entry) || entry.length !== 2)
          throw invalid(`its row ${index} is not an operation`);
        const [type, count] = runIn(entry[1], index);
        const first = nodeOf(entry[0], batch);
        nodes.push([first, type]);
        if (count === 1) {
          countNodes(batch, 1);
          continue;
        }
        // A run: the nodes after the first, in its session.
        const firstDot = first.lastIndexOf(".");
        const session = first.slice(0, firstDot + 1);
        const clock = clockAt(first, firstDot);
        assertRun(first, clock, count);
        countNodes(batch, count);
        for (let i = 1; i < count; i++)
          nodes.push([session + numberToBase64(clock + i), type]);
      }
    }
    end = to + 2;
    const op = insertOf(nodes, row, to, end, bracketed, batch);
    ordered.push(op);
    batch.after = op[3];
    // The letter it follows is one more item.
    if (op.length === 6) end++;
  } else if (tag === COUNTED || tag === FOLLOWING) {
    const dot = expected.lastIndexOf(".");
    const session = expected.slice(0, dot + 1);
    let clock = clockAt(expected, dot);
    if (clock < 0)
      throw invalid(`its row ${index} counts nodes without a head`);
    const nodes: [string, string][] = [];
    const types = second;
    // One node is its type, without the list.
    const length = isList(types) ? types.length : 1;
    if (length === 0) throw invalid(`its row ${index} is not an operation`);
    for (let e = 0; e < length; e++) {
      const [type, count] = runIn(isList(types) ? types[e] : types, index);
      if (clock + count - 1 > MAX_CLOCK)
        throw invalid(`its row ${index} counts nodes past the last clock`);
      countNodes(batch, count);
      for (let i = 0; i < count; i++)
        nodes.push([session + numberToBase64(clock++), type]);
    }
    end = at + 4;
    const following = tag === FOLLOWING;
    const op = insertOf(
      nodes,
      row,
      at + 2,
      end,
      bracketed && !following,
      batch,
    );
    ordered.push(op);
    batch.after = op[3];
    // Its letter comes with the next move of letters.
    if (following) batch.waiting.push(op);
    // The letter it follows is one more item.
    if (op.length === 6) end++;
  } else if (tag === 1 || tag === 5) {
    // The head's node is left out when it is alone.
    const first = row.length === at + 1 ? 1 : second;
    ordered.push([tag, nodeOf(first, batch), idOf(row[at + 2], batch)]);
    end = at + 2;
  } else if (tag === 2 && isList(second)) {
    // A run of moves (see the format above).
    if (second.length < 2)
      throw invalid(`its row ${index} is not an operation`);
    const nodes = second.map((ref) => nodeOf(ref, batch));
    const parent = idOf(row[at + 2], batch);
    let prev: string | 0 = idOf(row[at + 3], batch);
    let next: string | 0 = idOf(row[at + 4], batch);
    for (const node of nodes) {
      ordered.push([2, node, 0, parent, prev, next]);
      prev = node;
      next = 0;
    }
    end = at + 4;
  } else if (tag === 2) {
    ordered.push([
      2,
      nodeOf(second, batch),
      idOf(row[at + 2], batch),
      idOf(row[at + 3], batch),
      idOf(row[at + 4], batch),
      idOf(row[at + 5], batch),
    ]);
    end = at + 5;
  } else if (tag === 6 || tag === 7 || tag === 8) {
    // `7` and `8` name the text of their letters first, unless they leave it
    // out (see the format above).
    const named = tag !== 6 && namesText(second);
    const source = named ? textIn(second, batch, index) : undefined;
    // Its key is the last one that the batch named (see `rowOf`).
    if (source) batch.key = source[1];
    const from = named ? at + 1 : at;
    const first = nodeOf(row[from + 1], batch);
    if (batch.waiting.length > 0) {
      // The letter right before `first` (see `FOLLOWING`).
      const clock = clockOf(first);
      if (clock < 1)
        throw invalid(`its row ${index} moves no letter after another`);
      const letter = idAfter(first, -1);
      for (const op of batch.waiting) op.push(letter);
      batch.waiting.length = 0;
    }
    const last = idOf(row[from + 2], batch);
    const text = row[from + 3];
    let prev = "";
    let next: string | 0 = 0;
    let node: string | 0 = 0;
    let key: string | undefined;
    if (isList(text)) {
      // Letters to the start of a text (see the format above).
      const named = text[1];
      if (text.length > 2 || (text.length === 2 && typeof named !== "string"))
        throw invalid(`its row ${index} is not an operation`);
      node = idOf(text[0], batch);
      key = keyIn(named, batch, index);
      end = from + 3;
    } else {
      prev = nodeOf(text, batch);
      next = idOf(row[from + 4], batch);
      end = from + 4;
    }
    if (tag === 6)
      ordered.push(
        key === undefined
          ? [6, first, last, prev, next]
          : [6, first, last, 0, 0, node, key],
      );
    else {
      // The text left out: the `prev` of the last insert of nodes, with the
      // key the batch named last, by the end of the row.
      const [sourceNode, sourceKey] = source ?? [batch.after, batch.key];
      if (sourceNode === undefined || sourceKey === undefined)
        throw invalid(`its row ${index} does not name a text`);
      ordered.push(
        key === undefined
          ? [
              tag,
              first,
              last,
              prev,
              next,
              undefined,
              undefined,
              sourceNode,
              sourceKey,
            ]
          : [tag, first, last, 0, 0, node, key, sourceNode, sourceKey],
      );
    }
  } else throw invalid(`its row ${index} is not an operation`);
  return end + 1;
}

/** The state patch of a patch row (see the format above). */
function readPatch(
  row: readonly Json[],
  from: number,
  batch: Batch,
): StatePatch {
  // Without its first node, the head's node (see `patchRowOf`).
  const headFirst = (row.length - from - 1) % 3 === 2;
  if (!headFirst && (row.length - from - 1) % 3 !== 0)
    throw invalid("its state patch is not triples of node, key and value");
  const patch: StatePatch = new Map();
  let last = 0;
  for (let at = headFirst ? from : from + 1; at < row.length; at += 3) {
    // The tag's place stands for the head's node.
    let ref = at === from ? 1 : row[at];
    const key = row[at + 1];
    const value = row[at + 2]!;
    if (typeof key !== "string")
      throw invalid("its state patch has a key that is not a string");
    ownKey(key);
    if (!isList(ref)) {
      if (typeof ref === "number") last = ref += last;
      patchOf(patch, nodeOf(ref, batch, false))[key] = value;
      continue;
    }
    // A run: a value for each node from the first on, in its session.
    if (ref.length !== 2)
      throw invalid("its state patch has a run that is not a node and a count");
    let start = ref[0];
    if (typeof start === "number") last = start += last;
    const first = nodeOf(start, batch, false);
    const firstDot = first.lastIndexOf(".");
    const session = first.slice(0, firstDot + 1);
    const clock = clockAt(first, firstDot);
    const count = ref[1];
    assertRun(first, clock, count);
    if (!isList(value) || value.length !== count)
      throw invalid(
        `a run of ${count} nodes from '${first}' does not have a value for each`,
      );
    for (let i = 0; i < count; i++)
      patchOf(patch, session + numberToBase64(clock + i))[key] = value[i]!;
  }
  return patch;
}

/**
 * The draft that a batch (see the format above) stands for. It throws on a
 * batch that does not follow the format, before anything is applied: each
 * check is a comparison in a loop the decoding already makes.
 */
export function decodeOperations(operations: Operations): DraftOperations {
  const head = operations[0];
  if (typeof head !== "string")
    throw new Error(
      "These operations are in the previous format: convert them with `upgradeOperations` from `@docukit/docnode/compat`.",
    );
  const batch = batchOf(head);
  const ordered: OrderedOperation[] = [];
  // The head alone deletes its letter (see the format above).
  if (operations.length === 1 && head !== "") ordered.push([5, head, 0]);
  let patch: StatePatch = new Map();
  let expected = head;
  // The last node of a counted row, until a row reads the next id (see
  // `encodeOperations`).
  let counted: string | undefined;
  for (let at = 1, index = 1; at < operations.length; index++) {
    const tag = operations[at];
    if (
      counted !== undefined &&
      (typeof tag === "string" || isCountedTag(tag))
    ) {
      expected = idAfter(counted, 1);
      counted = undefined;
    }
    const from = ordered.length;
    if (typeof tag === "string") {
      expected = readLetters(tag, index, batch, expected, ordered);
      for (let k = from; k < ordered.length; k++) raiseOf(batch, ordered[k]!);
      at++;
      continue;
    }
    // The state patch is the last row: the rest of the batch, or in its
    // brackets, as any row can be (see the format above).
    if (tag === PATCH || (isList(tag) && tag[0] === PATCH)) {
      if (tag === PATCH) patch = readPatch(operations, at, batch);
      else if (at === operations.length - 1 && isList(tag))
        patch = readPatch(tag, 0, batch);
      else throw invalid("its state patch is not the last row");
      break;
    }
    if (isList(tag)) {
      // A row in its brackets (see the format above).
      if (readRow(tag, 0, index, batch, ordered, expected, true) < tag.length)
        throw invalid(`its row ${index} has items after its operation`);
      at++;
    } else at = readRow(operations, at, index, batch, ordered, expected, false);
    // The count goes on after the nodes of a counted row.
    const op = ordered[ordered.length - 1]!;
    if (isCountedTag(tag) && op[0] === 0) {
      counted = op[1][op[1].length - 1]![0];
      raise(batch, counted, 1);
    } else
      for (let k = from; k < ordered.length; k++) raiseOf(batch, ordered[k]!);
  }
  if (batch.waiting.length > 0)
    throw invalid("an insert follows a letter before no move of letters");
  return [ordered, patch];
}

/**
 * @internal For tests and `@docukit/docnode-lexical`: what a batch stands
 * for, in order and with whole ids.
 */
export const _INTERNAL_decodeOperations = decodeOperations;
