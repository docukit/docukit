import type {
  DraftOperations,
  InsertNodesAfterLetter,
  LettersInsert,
  LettersMove,
  MoveNodes,
  NodesInsert,
  Operations,
  OrderedOperation,
  StatePatch,
} from "./operations.js";
import type { Json } from "./types.js";
import { MAX_CLOCK, clockAt, numberToBase64 } from "./idGenerator.js";
import { patchOf } from "./operations.js";
import { ownId, ownKey } from "./utils.js";

// `Operations`, a batch as it travels and is stored, is `[head, ...rows]`,
// plain JSON read on its own. For example, a bold letter typed in the middle
// of a text node of a large document:
//
//   ["P9EkhUALr.vCp",[7,"2l",-157540,-3],"@1,t|j",15,-237,[2],3,"format",1]
//    head             two new nodes       "j" in   the rest of  node 1 is
//                     after node -3 of    node 1   the text t   bold
//                     node -157540, after (text t) of node -3
//                     the letter before            from -237
//                     -237                         goes to node 2
//
// A row is an operation: its number, then what it carries (see
// `OrderedOperation`). Two rows have the same number only if they carry the
// same information: a reader reads them as the same operation in memory. A
// row can have shorter forms, which keep its number and are told apart by
// their content only:
//
// | Nº | Operation                                              | What its row carries                   | What a shorter form leaves out         |
// | -- | ------------------------------------------------------ | -------------------------------------- | -------------------------------------- |
// |  0 | insert nodes                                           | nodes, parent, prev, next              | the ids of `nodes`                     |
// |  1 | delete nodes                                           | start, end                             | a `start` that is the head             |
// |  2 | move nodes                                             | start, end, parent, prev, next         | the number of each move after another  |
// |  3 | set state                                              | node, key, value, …                    | the nodes after another with its keys  |
// |  4 | insert letters next to a letter                        | first, prev, next, text                | the number, `first`, `next`            |
// |  5 | insert letters at the start of a text                  | first, next, node, key, text           | the number, `first`, `next`, `key`     |
// |  6 | delete letters                                         | first, last                            | a `first` that is the head, the number |
// |  7 | insert nodes after a letter                            | nodes, parent, prev, next, letter      | the ids of `nodes`, `letter`           |
// |  8 | move a range of letters next to a letter               | first, last, prev, next                |                                        |
// |  9 | … to the start of a text                               | first, last, [node, key]               | `key`                                  |
// | 10 | move letters to the end of their text next to a letter | "source,key", first, last, prev, next  | `"source,key"`                         |
// | 11 | … to the start of a text                               | "source,key", first, last, [node, key] | `"source,key"`, `key`                  |
// | 12 | move a whole text next to a letter                     | "source,key", first, last, prev, next  | `"source,key"`                         |
// | 13 | … to the start of a text                               | "source,key", first, last, [node, key] | `"source,key"`, `key`                  |
// | 14 | move letters of one text next to a letter              | "source,key", first, prev, next        | `"source,key"`                         |
// | 15 | … to the start of a text                               | "source,key", first, [node, key]       | `"source,key"`, `key`                  |
//
// An insert of letters (`4`, `5`) is always in a shorter form, a string
// without its number (`"prev,next|text"`): the `@` of `5` tells it from `4`,
// and the number would take two characters (`4,`) for each key typed. Any
// row can also leave out its trailing zeros and its brackets. The rest of
// this comment is how each part is written.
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
// - `0`: `nodes` has `[node, type]` for each node, or `[node,
//   "<count><type>"]` for `count` nodes of a type, each made right after the
//   one before (like a run of Yjs structs, or of ids in a stored document): a
//   run is its count and its type in one string, `"2l"`. A count never starts
//   with `0`, so a type that starts with a digit is written after a `0`, a
//   node each: `"02l"` is one node of type `2l`.
// - Moves of one node each, each one after the node of the one before in the
//   same parent (Enter or Backspace moves the text nodes after the cursor to
//   another paragraph), are one row: `[2, [node, ...], parent, prev, next]`
//   moves the first node between `prev` and `next`, and each other node
//   right after the one before.
// - The batch counts the ids it inserts, from the head on, as a stored
//   document counts its letters: nodes and letters take the clocks of one
//   counter (see `NodeIds`), in the order of the rows. Nodes whose ids are
//   the next ones of the count are inserted without them, as `[0, types,
//   parent, prev, next]`: `types` has a type for each node, or a run, `"2l"`
//   for two nodes of type `l` (strings, when `nodes` has lists), and one type
//   or run is that string, without the list. Any other node (one an undo puts
//   back, one of a custom generator, or one after a gap) is written, and
//   does not move the count.
// - `7`, an insert that follows a letter (`insertNodesAfter`), is as `0` with
//   the letter after `next`, and is then in brackets. It leaves the letter
//   out if it is the one right before the first letter of the next row that
//   moves letters (`8` to `15`): `[7, nodes, parent, prev, next]`. When an
//   editor splits a text node, it inserts the new nodes after the last letter
//   that the text keeps, and then moves the letters after it to them.
// - Letters have rows of their own, apart from those of nodes: a custom node
//   id can be the id of a letter, so a row says which it names.
// - The state patch, if any, is the last row: `[3, node, key, value, ...]`,
//   a triple per key a node changed, the value as JSON. `[node, count], key,
//   values` sets `key` on `count` nodes one right after the other, a value
//   each, so an insert of many nodes writes each key once. A number node,
//   alone or first of a run, is its difference from the number node before
//   it in the row (from 0), as Automerge's delta columns and lib0's
//   `IntDiffOptRleEncoder` write ids. A first node that is the head's (`1`)
//   is left out: `[3, "f", 1]`.
// - An insert of letters (`4`, see `text.ts`) is a string row:
//   `"prev,next|text"`, the letters after the first `|` as they are. `prev`
//   and `next` are letters as the nodes above (a number, or a whole id, which
//   has a `.`), and `next` is `0` for the end of the text. `"prev|text"`
//   leaves out a `next` that is the letter made right after `prev`; when that
//   letter is the row's own first one (typing at the end of a text, which
//   `next` cannot be), it is `0`, the end.
// - An insert at the start of a text (`5`) names its text, so that a deleted
//   first letter does not take it with it, and the letter that was first,
//   `next`, which it goes before wherever it is now:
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
// - Deletes (`6`) and moves (`8` to `15`) of letters name them as above: the
//   letters keep their ids, so the row does not write them. An even number
//   moves them next to a letter, `prev, next`, and the odd one after it to
//   the start of a text, `[node, key]` (`0` for the root), where `[node]`
//   leaves out a key that is the last one the batch named.
// - `10` and `11` move letters that are the last ones of their text (Enter, a
//   split at the end of a word): the move also takes the letters after `last`
//   in that text, which another replica may type at the same time. `12` and
//   `13` move a whole text (Backspace at the start of a paragraph): also the
//   letters before `first` in it. `14` and `15` move only the letters of the
//   text that has `first`, to its end (`moveTo`'s `oneText`): they have no
//   `last`.
// - `10` to `15` name the text of their letters right after the number,
//   `"node,key"` as in `"@node,key|text"`, and its key is then the last one
//   that the batch named: Enter writes `[11, "node,key", first, last,
//   [node]]`. They leave it out, `[10, first, last, prev, next]`, when the
//   node is the `prev` of the last insert of nodes before them in the batch,
//   and the key the last one that the batch names by the end of the row
//   (their own target's, if they name one): a split of a text node inserts
//   the new nodes right after it, then moves its last letters to them. A
//   named text always has a `,`, and a `first` written there never has one.
// - A move whose letters another replica moved to other texts at the same
//   time moves in parts, and such a delete deletes in parts (see `partsOf`
//   and `rangeOf` in `text.ts`).
// - A row that is not a string is written flat, its items one after another
//   in the batch, without its brackets, when that is not longer: the last
//   row of the batch (the state patch always) without its trailing zeros,
//   and a row before another when it has no trailing zeros (each zero would
//   take two characters, `0,`, as many as the brackets). A reader knows
//   from the number (and from the kind of its first item) how many items a
//   row has. Any other row is in brackets, without its trailing zeros; a
//   reader also reads a row in brackets that could be flat. A delete of the
//   head's node alone, last, leaves the node out (`[head, 1]`), and a batch
//   that only deletes the head's letter is `[head]`.

/** The number of the state patch row. */
const PATCH = 3;

/** Whether an operation inserts nodes. */
const isNodesInsert = (op: OrderedOperation): op is NodesInsert =>
  op[0] === 0 || op[0] === 7;

/** Whether an operation inserts letters. */
const isLettersInsert = (op: OrderedOperation): op is LettersInsert =>
  op[0] === 4 || op[0] === 5;

/** Whether an operation moves letters. */
const isLettersMove = (op: OrderedOperation): op is LettersMove => op[0] >= 8;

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
    if (isLettersInsert(op)) return op[1];
    if (isNodesInsert(op) && clockOf(op[1][0]![0]) >= 0) return op[1][0]![0];
  }
  for (const op of draft[0]) {
    const first = isNodesInsert(op) ? op[1][0]![0] : op[1];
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
 * last id of the count it inserted (`top`, see `raise`), the next id of the
 * count (`next` and `counted`, see `nextId`), the inserts a reader read that
 * wait for the letter they leave out (`waiting`), and the `prev` of the last
 * insert of nodes (`after`, the text that a move of letters may leave out).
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
  next: string;
  counted: string | undefined;
  waiting: InsertNodesAfterLetter[];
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
    next: head,
    counted: undefined,
    waiting: [],
    after: undefined,
  };
}

/**
 * The next id of the count (see the format above). After an insert of nodes
 * without their ids, it is built here, from the last of them (`counted`):
 * most batches have no insert after it, and need not write that id.
 */
function nextId(batch: Batch) {
  if (batch.counted !== undefined) {
    batch.next = idAfter(batch.counted, 1);
    batch.counted = undefined;
  }
  return batch.next;
}

/** Counts the nodes of an insert without their ids, the last one `last`. */
function countTo(batch: Batch, last: string) {
  batch.counted = last;
  raise(batch, last, 1);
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

/**
 * Whether `op` puts letters right after those of `before`, between them and
 * the same letter as `first`, the first insert of a row (or at the end of
 * the text that `first` inserts into): it goes in the row of `first`.
 */
function continues(
  first: LettersInsert,
  before: LettersInsert,
  op: OrderedOperation | undefined,
): op is LettersInsert {
  return (
    op?.[0] === 4 &&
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
 * Where an insert of letters puts them, as the row of `op` and of the inserts
 * after it that go in its row writes it (see the format above).
 */
function placeOf(op: LettersInsert, batch: Batch) {
  let row = "";
  if (op[0] === 5) {
    const [, , node, next, , key] = op;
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
  return row;
}

/**
 * Whether the nodes of an insert are the next ones of the count, from
 * `expected` on: it can leave out their ids (see the format above).
 */
function isCounted(list: NodesInsert[1], expected: string) {
  if (list[0]![0] !== expected) return false;
  for (let at = 1; at < list.length; at++)
    if (!follows(list[at - 1]![0], list[at]![0])) return false;
  return true;
}

/**
 * An insert of nodes as a row (see the format above): without their ids if
 * they are `counted`, and without its letter if `letterless`.
 */
function insertRowOf(
  op: NodesInsert,
  counted: boolean,
  letterless: boolean,
  batch: Batch,
) {
  const row: Json[] = [
    op[0],
    // The nodes first: a reader reads the nodes of a row in its order.
    counted ? typesOf(op[1]) : nodesOf(op[1], batch),
    refOf(op[2], batch),
    refOf(op[3], batch),
    refOf(op[4], batch),
  ];
  if (op[0] === 0 || letterless) return trimmed(row);
  row.push(refOf(op[5], batch));
  return row;
}

/** The nodes of an insert without their ids, as a row writes them. */
function typesOf(list: NodesInsert[1]) {
  const types: string[] = [];
  for (let at = 0; at < list.length; ) {
    const type = list[at]![1];
    let count = 1;
    if (!startsWithDigit(type))
      while (at + count < list.length && list[at + count]![1] === type) count++;
    types.push(runOf(type, count));
    at += count;
  }
  // One type or run is its string, without the list.
  return types.length === 1 ? types[0]! : types;
}

/** The nodes of an insert with their ids, as a row writes them. */
function nodesOf(list: NodesInsert[1], batch: Batch) {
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
  return nodes;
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
 * An operation that inserts nothing, as a row of a batch (see the format
 * above).
 */
function rowOf(
  op: Exclude<OrderedOperation, NodesInsert | LettersInsert>,
  batch: Batch,
): Json[] {
  switch (op[0]) {
    case 1:
    case 6:
      return trimmed([op[0], refOf(op[1], batch), refOf(op[2], batch)]);
    case 2:
      return trimmed([
        2,
        refOf(op[1], batch),
        refOf(op[2], batch),
        refOf(op[3], batch),
        refOf(op[4], batch),
        refOf(op[5], batch),
      ]);
    case 8:
      return trimmed([
        8,
        refOf(op[1], batch),
        refOf(op[2], batch),
        refOf(op[3], batch),
        refOf(op[4], batch),
      ]);
    case 9:
      return [
        9,
        refOf(op[1], batch),
        refOf(op[2], batch),
        textRefOf(op[3], op[4], batch),
      ];
    case 10:
    case 12:
      return trimmed([
        ...sourcedTagOf(op[0], op[1], op[5], op[6], batch.key, batch),
        refOf(op[1], batch),
        refOf(op[2], batch),
        refOf(op[3], batch),
        refOf(op[4], batch),
      ]);
    case 11:
    case 13:
      return [
        ...sourcedTagOf(op[0], op[1], op[5], op[6], op[4], batch),
        refOf(op[1], batch),
        refOf(op[2], batch),
        textRefOf(op[3], op[4], batch),
      ];
    case 14:
      return trimmed([
        ...sourcedTagOf(14, op[1], op[4], op[5], batch.key, batch),
        refOf(op[1], batch),
        refOf(op[2], batch),
        refOf(op[3], batch),
      ]);
    case 15:
      return [
        ...sourcedTagOf(15, op[1], op[4], op[5], op[3], batch),
        refOf(op[1], batch),
        textRefOf(op[2], op[3], batch),
      ];
  }
}

/**
 * The text of `key` of `node`, whose start a move puts letters at: a key that
 * is the last one that the batch named is left out.
 */
function textRefOf(node: string | 0, key: string, batch: Batch) {
  const ref = refOf(node, batch);
  return key === batch.key ? [ref] : [ref, (batch.key = key)];
}

/**
 * The number of a move of letters from `first` and the text they are in, the
 * one of `key` of `node`. The text is left out if it is the `prev` of the
 * last insert of nodes, with the key that the batch names last by the end of
 * the row, `lastKey` (see the format above).
 */
function sourcedTagOf(
  tag: number,
  first: string,
  node: string | 0,
  key: string,
  lastKey: string | undefined,
  batch: Batch,
) {
  if (node === batch.after && key === lastKey && !first.includes(","))
    return [tag];
  // The key of a text it names is the last one that the batch named.
  return [tag, `${textNodeOf(node, batch)},${(batch.key = key)}`];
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
  first: MoveNodes,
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
function moveRunRowOf(first: MoveNodes, nodes: string[], batch: Batch) {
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
  while (at < ordered.length && !isLettersMove(ordered[at]!)) at++;
  return at;
}

/** A draft as it travels (see the format above). */
export function encodeOperations(draft: DraftOperations): Operations {
  const head = headOf(draft);
  const batch = batchOf(head);
  const ordered = draft[0];
  const patch = patchRowOf(draft[1], batch);
  const rows: Json[] = [];
  // The index of the next move of letters, once an insert follows a letter.
  let moves = -1;
  for (let i = 0; i < ordered.length; i++) {
    const op = ordered[i]!;
    if (isNodesInsert(op)) {
      const counted = isCounted(op[1], nextId(batch));
      let letterless = false;
      if (op[0] === 7) {
        if (moves <= i) moves = nextMoveOf(ordered, i + 1);
        const move = ordered[moves];
        letterless =
          move !== undefined && isLettersMove(move) && follows(op[5], move[1]);
      }
      rows.push(insertRowOf(op, counted, letterless, batch));
      batch.after = op[3];
      if (counted) countTo(batch, op[1][op[1].length - 1]![0]);
      else for (const [id] of op[1]) raise(batch, id, 1);
      continue;
    }
    if (!isLettersInsert(op)) {
      const moved = op[0] === 2 ? moveRunOf(op, ordered, i) : [];
      if (op[0] === 2 && moved.length > 1) {
        rows.push(moveRunRowOf(op, moved, batch));
        i += moved.length - 1;
      } else rows.push(rowOf(op, batch));
      continue;
    }
    // Where its letters start, if not where expected, and those of the
    // inserts after it that go in its row (see the format above).
    let starts = startOf(op[1], nextId(batch), batch);
    const place = placeOf(op, batch);
    let text = op[4];
    let last: LettersInsert = op;
    let run = ordered[i + 1];
    raise(batch, op[1], text.length);
    while (continues(op, last, run)) {
      const after = idAfter(last[1], last[4].length);
      starts += `:${last[4].length},${startOf(run[1], after, batch)}`;
      raise(batch, run[1], run[4].length);
      text += run[4];
      last = run;
      run = ordered[++i + 1];
    }
    rows.push(`${starts === "" ? "" : `${starts}>`}${place}|${text}`);
    batch.next = idAfter(last[1], last[4].length);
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
  if (tag === 1 || tag === 6) return 3;
  if (tag === 0 || tag === 7) return 5;
  if (tag === 2) return isList(row[1]) ? 5 : 6;
  // A move of letters ends in the list of a text, or in `prev` and `next`.
  const last = row[row.length - 1];
  if (isList(last)) return row.length;
  const named = tag !== 8 && namesText(row[1]) ? 1 : 0;
  return named + (tag === 14 ? 4 : 5);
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
      (row[0] === 1 || row[0] === 6) &&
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
 * Whether the item after the number of a move of letters names the text of
 * its letters: a `first` written there never has a `,` (see the format above).
 */
const namesText = (part: Json | undefined): part is string =>
  typeof part === "string" && part.includes(",");

/** Whether the nodes of an insert are written without their ids. */
const isTypes = (nodes: Json | undefined) =>
  !isList(nodes) || typeof nodes[0] === "string";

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
 * `index`th of the batch), whose letters are the next ones of the count
 * unless it says where they start (see `placeOf`).
 */
function readLetters(
  row: string,
  index: number,
  batch: Batch,
  ordered: OrderedOperation[],
) {
  let expected = nextId(batch);
  // A node named by a JSON string (see `placeOf`) is read first, and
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
    // `next` is read before the node, as `placeOf` writes them.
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
      ordered.push([5, first, textKey[0], next, letters, textKey[1]]);
    else ordered.push([4, first, prev, next, letters]);
    raise(batch, first, length);
    // The next run goes right after this one.
    prev = idAfter(first, length - 1);
    expected = idAfter(first, length);
    at += length;
  }
  batch.next = expected;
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

/** The nodes of an insert that writes their ids (see `nodesOf`). */
function readNodes(list: readonly Json[], index: number, batch: Batch) {
  const nodes: NodesInsert[1] = [];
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
  return nodes;
}

/** The nodes of an insert that leaves out their ids (see `typesOf`). */
function readTypes(types: Json | undefined, index: number, batch: Batch) {
  const expected = nextId(batch);
  const dot = expected.lastIndexOf(".");
  const session = expected.slice(0, dot + 1);
  let clock = clockAt(expected, dot);
  if (clock < 0) throw invalid(`its row ${index} counts nodes without a head`);
  const nodes: NodesInsert[1] = [];
  // One type or run is its string, without the list.
  const length = isList(types) ? types.length : 1;
  for (let e = 0; e < length; e++) {
    const [type, count] = runIn(isList(types) ? types[e] : types, index);
    if (clock + count - 1 > MAX_CLOCK)
      throw invalid(`its row ${index} counts nodes past the last clock`);
    countNodes(batch, count);
    for (let i = 0; i < count; i++)
      nodes.push([session + numberToBase64(clock++), type]);
  }
  return nodes;
}

/**
 * Adds to `ordered` the insert of nodes of the row that starts at `row[at]`
 * (the `index`th of the batch), and returns where the next row starts.
 */
function readInsert(
  tag: 0 | 7,
  row: readonly Json[],
  at: number,
  index: number,
  batch: Batch,
  ordered: OrderedOperation[],
  bracketed: boolean,
) {
  const list = row[at + 1];
  const counted = isTypes(list);
  if (isList(list) && list.length === 0)
    throw invalid(`its row ${index} is not an operation`);
  const nodes =
    isList(list) && !counted
      ? readNodes(list, index, batch)
      : readTypes(list, index, batch);
  const parent = idOf(row[at + 2], batch);
  const prev = idOf(row[at + 3], batch);
  const next = idOf(row[at + 4], batch);
  let end = at + 5;
  if (tag === 0) ordered.push([0, nodes, parent, prev, next]);
  else if (bracketed && row.length > end)
    ordered.push([7, nodes, parent, prev, next, nodeOf(row[end++], batch)]);
  else {
    // Its letter comes with the next move of letters.
    const op: InsertNodesAfterLetter = [7, nodes, parent, prev, next, ""];
    batch.waiting.push(op);
    ordered.push(op);
  }
  batch.after = prev;
  if (counted) countTo(batch, nodes[nodes.length - 1]![0]);
  else for (const [id] of nodes) raise(batch, id, 1);
  return end;
}

/**
 * Adds to `ordered` the move of letters of the row that starts at `row[at]`
 * (the `index`th of the batch), and returns where the next row starts.
 */
function readLettersMove(
  tag: LettersMove[0],
  row: readonly Json[],
  at: number,
  index: number,
  batch: Batch,
  ordered: OrderedOperation[],
) {
  let end = at + 1;
  // The text of the letters, unless it is left out (see the format above).
  let source: [node: string | 0, key: string] | undefined;
  const named = row[end];
  if (tag >= 10 && namesText(named)) {
    source = textIn(named, batch, index);
    // Its key is the last one that the batch named (see `sourcedTagOf`).
    batch.key = source[1];
    end++;
  }
  const first = nodeOf(row[end++], batch);
  if (batch.waiting.length > 0) {
    // The letter right before `first`, which the inserts before left out.
    if (clockOf(first) < 1)
      throw invalid(`its row ${index} moves no letter after another`);
    const letter = idAfter(first, -1);
    for (const op of batch.waiting) op[5] = letter;
    batch.waiting.length = 0;
  }
  // A range of letters (`8`, `9`) can be its first letter alone, and the
  // letters of one text (`14`, `15`) have no last one.
  const rangeEnd = tag < 10 ? idOf(row[end++], batch) : 0;
  const last = tag >= 10 && tag < 14 ? nodeOf(row[end++], batch) : "";
  let prev = "";
  let next: string | 0 = 0;
  let node: string | 0 = 0;
  let key = "";
  if (tag % 2 === 1) {
    // To the start of a text (see the format above).
    const text = row[end++];
    if (
      !isList(text) ||
      text.length > 2 ||
      (text.length === 2 && typeof text[1] !== "string")
    )
      throw invalid(`its row ${index} is not an operation`);
    node = idOf(text[0], batch);
    key = keyIn(text[1], batch, index);
  } else {
    prev = nodeOf(row[end++], batch);
    next = idOf(row[end++], batch);
  }
  if (tag === 8) ordered.push([8, first, rangeEnd, prev, next]);
  else if (tag === 9) ordered.push([9, first, rangeEnd, node, key]);
  else {
    // The text left out: the `prev` of the last insert of nodes, with the
    // key the batch named last, by the end of the row.
    const [from, fromKey] = source ?? [batch.after, batch.key];
    if (from === undefined || fromKey === undefined)
      throw invalid(`its row ${index} does not name a text`);
    if (tag === 14) ordered.push([14, first, prev, next, from, fromKey]);
    else if (tag === 15) ordered.push([15, first, node, key, from, fromKey]);
    else
      ordered.push(
        tag === 10 || tag === 12
          ? [tag, first, last, prev, next, from, fromKey]
          : [tag, first, last, node, key, from, fromKey],
      );
  }
  return end;
}

/**
 * Adds to `ordered` the operation of the row that starts at `row[at]` (the
 * `index`th of the batch), and returns where the next row starts.
 */
function readRow(
  row: readonly Json[],
  at: number,
  index: number,
  batch: Batch,
  ordered: OrderedOperation[],
  bracketed: boolean,
): number {
  const tag = row[at];
  const second = row[at + 1];
  switch (tag) {
    case 0:
    case 7:
      return readInsert(tag, row, at, index, batch, ordered, bracketed);
    case 1:
    case 6: {
      // The head's node is left out when it is alone.
      const first = row.length === at + 1 ? 1 : second;
      ordered.push([tag, nodeOf(first, batch), idOf(row[at + 2], batch)]);
      return at + 3;
    }
    case 2: {
      if (!isList(second)) {
        ordered.push([
          2,
          nodeOf(second, batch),
          idOf(row[at + 2], batch),
          idOf(row[at + 3], batch),
          idOf(row[at + 4], batch),
          idOf(row[at + 5], batch),
        ]);
        return at + 6;
      }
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
      return at + 5;
    }
    case 8:
    case 9:
    case 10:
    case 11:
    case 12:
    case 13:
    case 14:
    case 15:
      return readLettersMove(tag, row, at, index, batch, ordered);
    default:
      throw invalid(`its row ${index} is not an operation`);
  }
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
  if (operations.length === 1 && head !== "") ordered.push([6, head, 0]);
  let patch: StatePatch = new Map();
  for (let at = 1, index = 1; at < operations.length; index++) {
    const tag = operations[at];
    if (typeof tag === "string") {
      readLetters(tag, index, batch, ordered);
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
      if (readRow(tag, 0, index, batch, ordered, true) < tag.length)
        throw invalid(`its row ${index} has items after its operation`);
      at++;
    } else at = readRow(operations, at, index, batch, ordered, false);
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
