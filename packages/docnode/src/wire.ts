import type {
  DraftOperations,
  InsertLetters,
  InsertNodes,
  NodeRef,
  Operations,
  OperationsRow,
  OrderedOperation,
  OrderedRow,
  PatchRow,
  StatePatch,
  TextRef,
  TextRefRow,
} from "./operations.js";
import type { Json } from "./types.js";
import { MAX_CLOCK, clockAt, numberToBase64 } from "./idGenerator.js";
import { patchOf } from "./operations.js";
import { ownId, ownKey } from "./utils.js";

// `Operations`, a batch as it travels and is stored, is `[head, ...rows]`,
// plain JSON read on its own. For example, a bold letter typed in the middle
// of a text node:
//
//   ["P9EkhUALr.vCp",[0,"2l",-9,-7],"@1,t|j",[6,-4,0,[2]],[3,"format",1]]
//    head             two new nodes  "j" in   the rest of  node 1 is
//                     after node -7  node 1   the text t   bold
//                     of node -9     (text t) of node -7,
//                                             from -4 on,
//                                             goes to node 2
//
// A row is an operation: its number, then what it carries (see
// `OrderedOperation`). The names are the same for nodes and for letters: the
// parent of a letter is its text, `[node, key]`.
//
// | Nº | Operation      | What it carries                           |
// | -- | -------------- | ----------------------------------------- |
// |  0 | insert nodes   | nodes, parent, prev, next                 |
// |  1 | delete nodes   | start, end                                |
// |  2 | move nodes     | start, end, parent, prev, next            |
// |  3 | set state      | node, key, value, …                       |
// |  4 | insert letters | letters, parent, prev, next               |
// |  5 | delete letters | start, end                                |
// |  6 | move letters   | oldParent, start, end, parent, prev, next |
//
// A row can have shorter forms, which leave out what a reader can work out,
// and keep its number. Only an insert of letters leaves out its number, which
// would take two characters (`4,`) for each key typed: it is the only row that
// is a string. Any row can leave out its trailing zeros. The rest of this
// comment is how each part is written.
//
// - `head` is the id of the first node or letter that the batch inserts, or
//   else of the first node of the form `session.clock` (see `clockAt`) that
//   it names, or "" if none. A node of its session is written as a number:
//   its clock's distance `d` from the head's, `d + 1` from 0 on and `d` below
//   (`1` is the head's node, `-1` the one before). Any other node is its whole
//   id, a string. `0` is none: the root as a parent, or no sibling. Like Yjs,
//   which writes a client once for its structs and each clock from the first
//   (`writeStructs`), a session is written once; the distance makes a batch
//   that inserts after the node its author inserted before write the same
//   rows each time, which the gzip of a stream of batches removes.
// - `0`: `nodes` has `[node, type]` for each node, or `[node,
//   "<count><type>"]` for `count` nodes of a type, each made right after the
//   one before (like a run of Yjs structs, or of ids in a stored document): a
//   run is its count and its type in one string, `"2l"`. A count never starts
//   with `0`, so a type that starts with a digit is written after a `0`, a
//   node each: `"02l"` is one node of type `2l`.
// - The batch counts the ids it inserts, from the head on, as a stored
//   document counts its letters: nodes and letters take the clocks of one
//   counter (see `NodeIds`), in the order of the rows. Nodes whose ids are
//   the next ones of the count are inserted without them, as `[0, types,
//   parent, prev, next]`: `types` has a type for each node, or a run, `"2l"`
//   for two nodes of type `l` (strings, when `nodes` has lists), and one type
//   or run is that string, without the list. Any other node (one an undo puts
//   back, one of a custom generator, or one after a gap) is written, and
//   does not move the count.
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
// - An insert of letters (see `text.ts`) is a string row:
//   `"prev,next|text"`, the letters after the first `|` as they are. `prev`
//   and `next` are letters as the nodes above (a number, or a whole id, which
//   has a `.`), and `next` is `0` for the end of the text. `"prev|text"`
//   leaves out a `next` that is the letter made right after `prev`; when that
//   letter is the row's own first one (typing at the end of a text, which
//   `next` cannot be), it is `0`, the end.
//   The letters of a row take the next clocks of the count; a row whose
//   letters start elsewhere (an undo, which puts letters back with their
//   ids, or batches joined by `mergeOperations` that skip one) says where
//   first, `"N>prev,next|text"`, and the count goes on after them.
// - At the start of a text, where there is no `prev`, it names its parent, so
//   that a deleted first letter does not take it with it, and the letter that
//   was first, `next`, which it goes before wherever it is now:
//   `"next@node,key|text"` for the text of `key` of `node` (`0` for the
//   root). `next` is left out if there is none (an empty text), and
//   `"next@node|text"` leaves out a key that is the last one the batch named.
// - Deletes (`5`) and moves (`6`) of letters name them as above: the letters
//   keep their ids, so the row does not write them.
// - A move names the text that its letters are in and the one they go to,
//   each as `[node, key]` (`0` for the root), where `[node]` leaves out a key
//   that is the last one the batch named. It leaves out the first text,
//   `[6, start, end, parent, prev, next]`, when its node is the `prev` of
//   the last insert of nodes before it in the batch, and its key the one of
//   the second: a split of a text node inserts the new nodes right after it,
//   then moves its last letters to them.
// - A delete or a move whose letters are not in one text any more does
//   nothing: THE RANGE RULE (see `onApplyOperations`).
// - A batch of one row that is not a state patch is written without the
//   row's brackets: `[head, 2, 1, 0, 0, -1]` moves the head's node. A delete
//   of the head's node alone is `[head, 1]`, and of the head's letter alone
//   `[head]`.

/** The number of the state patch row. */
const PATCH = 3;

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
    let first: string | 0;
    if (op[0] === 0) first = op[1][0]![0];
    else first = op[0] === 6 ? op[1][0] : op[1];
    if (first !== 0 && clockOf(first) >= 0) return first;
  }
  for (const id of draft[1].keys()) if (clockOf(id) >= 0) return id;
  return "";
}

// The functions below take the batch as an argument and read rows by
// index: a closure per batch, a rest copy or a destructuring (which runs an
// iterator) would be garbage of every transaction.

/**
 * What a batch has written so far, which the next row reads (see the format
 * above), one for each batch: the head's session with its dot (`prefix`, the
 * dot at `dot`), its clock (`base`, -1 if the batch has no head), the next id
 * of the count (`next` and `counted`, see `nextId`), the last key of a text it
 * named (`key`), the `prev` of the last insert of nodes (`after`, the text
 * that a move of letters may leave out), and how many nodes a reader has
 * inserted (`inserted`, see `countNodes`).
 */
type Batch = {
  prefix: string;
  dot: number;
  base: number;
  next: string;
  counted: string | undefined;
  key: string | undefined;
  after: string | 0 | undefined;
  inserted: number;
};

/** A batch before its first row (see `Batch`). */
function batchOf(head: string): Batch {
  const dot = head.lastIndexOf(".");
  return {
    prefix: head.slice(0, dot + 1),
    dot,
    base: clockAt(head, dot),
    next: head,
    counted: undefined,
    key: undefined,
    after: undefined,
    inserted: 0,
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

/** `id` as a batch writes it (see the format above). */
function refOf(id: string | 0, batch: Batch): NodeRef {
  const { base } = batch;
  if (id === 0 || base < 0 || !id.startsWith(batch.prefix)) return id;
  // -1 for a clock with a dot or one that would not be written back the same.
  const clock = clockAt(id, batch.dot);
  if (clock < 0) return id;
  return clock >= base ? clock - base + 1 : clock - base;
}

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

/** An insert of letters as a row (see the format above). */
function letterRowOf(op: InsertLetters, batch: Batch) {
  // Where its letters start, if not where expected.
  let row = op[1] === nextId(batch) ? "" : `${refOf(op[1], batch)}>`;
  const next = op[5];
  if (op[4] === 0) {
    const [node, key] = op[3];
    if (next !== 0) row += refOf(next, batch);
    row += `@${textNodeOf(node, batch)}`;
    // A key is left out when it is the last one that the batch named.
    if (key !== batch.key) row += `,${(batch.key = key)}`;
  } else {
    const prev = op[4];
    row += refOf(prev, batch);
    // `next` is left out when it is the letter made right after `prev`, and
    // also when it is `0` (the end of the text) and the letter made right
    // after `prev` is the row's own first one: typing at the end.
    if (next === 0 ? !follows(prev, op[1]) : !follows(prev, next))
      row += `,${refOf(next, batch)}`;
  }
  batch.next = idAfter(op[1], op[2].length);
  return `${row}|${op[2]}`;
}

/**
 * Whether the nodes of an insert are the next ones of the count, from
 * `expected` on: it can leave out their ids (see the format above).
 */
function isCounted(list: InsertNodes[1], expected: string) {
  if (list[0]![0] !== expected) return false;
  for (let at = 1; at < list.length; at++)
    if (!follows(list[at - 1]![0], list[at]![0])) return false;
  return true;
}

/** The nodes of an insert without their ids, as a row writes them. */
function typesOf(list: InsertNodes[1]) {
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
function nodesOf(list: InsertNodes[1], batch: Batch) {
  const nodes: [NodeRef, string][] = [];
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

/** An operation as a row of a batch (see the format above). */
function rowOf(
  op: Exclude<OrderedOperation, InsertLetters>,
  batch: Batch,
): OrderedRow {
  switch (op[0]) {
    case 0: {
      const list = op[1];
      const counted = isCounted(list, nextId(batch));
      const nodes = counted ? typesOf(list) : nodesOf(list, batch);
      const row: [0, typeof nodes, NodeRef?, NodeRef?, NodeRef?] = [
        0,
        nodes,
        refOf(op[2], batch),
        refOf(op[3], batch),
        refOf(op[4], batch),
      ];
      batch.after = op[3];
      if (counted) batch.counted = list[list.length - 1]![0];
      return trimmed(row);
    }
    case 1:
    case 5: {
      const row: [1 | 5, NodeRef, NodeRef?] = [
        op[0],
        refOf(op[1], batch),
        refOf(op[2], batch),
      ];
      return trimmed(row);
    }
    case 2: {
      const row: [2, NodeRef, NodeRef?, NodeRef?, NodeRef?, NodeRef?] = [
        2,
        refOf(op[1], batch),
        refOf(op[2], batch),
        refOf(op[3], batch),
        refOf(op[4], batch),
        refOf(op[5], batch),
      ];
      return trimmed(row);
    }
    case 6: {
      // The text that its letters are in is left out (see the format above).
      if (op[1][0] === batch.after && op[1][1] === op[4][1]) {
        const row: [6, NodeRef, NodeRef, TextRefRow, NodeRef?, NodeRef?] = [
          6,
          refOf(op[2], batch),
          refOf(op[3], batch),
          textRefOf(op[4], batch),
          refOf(op[5], batch),
          refOf(op[6], batch),
        ];
        return trimmed(row);
      }
      const row: [
        6,
        TextRefRow,
        NodeRef,
        NodeRef,
        TextRefRow,
        NodeRef?,
        NodeRef?,
      ] = [
        6,
        textRefOf(op[1], batch),
        refOf(op[2], batch),
        refOf(op[3], batch),
        textRefOf(op[4], batch),
        refOf(op[5], batch),
        refOf(op[6], batch),
      ];
      return trimmed(row);
    }
  }
}

/**
 * A text that a move names: a key that is the last one that the batch named
 * is left out.
 */
function textRefOf(text: TextRef, batch: Batch): TextRefRow {
  const ref = refOf(text[0], batch);
  return text[1] === batch.key ? [ref] : [ref, (batch.key = text[1])];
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
function patchRowOf(patch: StatePatch, batch: Batch): PatchRow | undefined {
  const ids: string[] = [];
  const states: Record<string, Json>[] = [];
  for (const [id, state] of patch) {
    ids.push(id);
    states.push(state);
  }
  const row: [typeof PATCH, ...Json[]] = [PATCH];
  // A number node as its difference from the one before (see the format).
  let last = 0;
  for (let at = 0; at < ids.length; ) {
    const node = refOf(ids[at]!, batch);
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

/** A draft as it travels (see the format above). */
export function encodeOperations(draft: DraftOperations): Operations {
  const head = headOf(draft);
  const batch = batchOf(head);
  const ordered = draft[0];
  const patch = patchRowOf(draft[1], batch);
  const only = ordered.length === 1 && !patch ? ordered[0]! : undefined;
  // One row without its brackets (see the format).
  if (only && only[0] !== 4) {
    const isDelete = only[0] === 1 || only[0] === 5;
    if (isDelete && only[1] === head && only[2] === 0)
      return only[0] === 1 ? [head, 1] : [head];
    return [head, ...rowOf(only, batch)];
  }
  const rows: [string, ...OperationsRow[]] = [head];
  for (const op of ordered)
    rows.push(op[0] === 4 ? letterRowOf(op, batch) : rowOf(op, batch));
  if (patch) rows.push(patch);
  return rows;
}

/** The most nodes a batch may insert, so that a broken one cannot hang. */
const MAX_BATCH_NODES = 1_000_000;

/** Whether a part of a batch is a list. */
const isList = (part: Json | undefined): part is readonly Json[] =>
  Array.isArray(part);

/** Whether a row of a batch is a list, as a row is. */
const isRow = (row: string | OperationsRow | undefined): row is OperationsRow =>
  Array.isArray(row);

/** Whether a batch is one row without its brackets (see the format above). */
const isFlat = (
  operations: Operations,
): operations is Exclude<Operations, readonly [string, ...OperationsRow[]]> =>
  typeof operations[1] === "number";

/** A batch that does not follow the format above. */
const invalid = (why: string) => new Error(`Invalid operations: ${why}.`);

/** Counts `more` nodes that a batch inserts, if it may insert them. */
function countNodes(batch: Batch, more: number) {
  batch.inserted += more;
  if (batch.inserted > MAX_BATCH_NODES)
    throw invalid(`it inserts more than ${MAX_BATCH_NODES} nodes`);
}

/** The whole id of `ref` (see `refOf`). */
function nodeOf(ref: Json | undefined, batch: Batch): string {
  if (typeof ref === "string") return ownId(ref);
  const { base } = batch;
  if (typeof ref === "number" && base >= 0 && Number.isInteger(ref)) {
    const clock = ref > 0 ? base + ref - 1 : base + ref;
    if (ref !== 0 && clock >= 0 && clock <= MAX_CLOCK)
      return batch.prefix + numberToBase64(clock);
  }
  throw invalid(`${JSON.stringify(ref)} is not a node of the head's session`);
}

/**
 * The whole id of a node or letter of a string row: a whole id has a `.`,
 * anything else is a number (see `nodeOf`).
 */
function refIn(ref: string, batch: Batch, index: number) {
  if (ref.includes(".")) return ownId(ref);
  if (!/^-?\d+$/.test(ref))
    throw invalid(`its row ${index} names '${ref}', which is not a node`);
  return nodeOf(Number(ref), batch);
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

/**
 * The insert of letters of the string row `row` (the `index`th of the batch),
 * whose letters are the next ones of the count unless it says where they start
 * (see `letterRowOf`).
 */
function readLetters(row: string, index: number, batch: Batch): InsertLetters {
  // A node named by a JSON string (see `textNodeOf`) is read first, and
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
  const start = row.slice(0, bar).indexOf(">");
  const expected = nextId(batch);
  const first = start < 0 ? expected : refIn(row.slice(0, start), batch, index);
  const clock = clockOf(first);
  if (text === "" || clock < 0 || clock + text.length - 1 > MAX_CLOCK)
    throw invalid(`its row ${index} does not insert letters of a session`);
  batch.next = idAfter(first, text.length);
  const anchors = row.slice(start + 1, bar);
  const named = anchors.indexOf("@");
  const comma = anchors.indexOf(",", named);
  if (named >= 0) {
    // At the start of a text.
    const ref = anchors.slice(named + 1, comma < 0 ? undefined : comma);
    let node: string | 0 = 0;
    if (ref === '"') node = quoted;
    else if (ref !== "0") node = refIn(ref, batch, index);
    const key = comma < 0 ? undefined : anchors.slice(comma + 1);
    const before = anchors.slice(0, named);
    const next = before === "" ? 0 : refIn(before, batch, index);
    return [4, first, text, [node, keyIn(key, batch, index)], 0, next];
  }
  if (comma >= 0) {
    const prev = refIn(anchors.slice(0, comma), batch, index);
    const after = anchors.slice(comma + 1);
    const next = after === "0" ? 0 : refIn(after, batch, index);
    return [4, first, text, 0, prev, next];
  }
  // `next` left out: the letter made right after `prev`, or the end of the
  // text if that is the row's own first letter.
  const prev = refIn(anchors, batch, index);
  const prevClock = clockOf(prev);
  if (prevClock < 0 || prevClock >= MAX_CLOCK)
    throw invalid(`its row ${index} has no letter after '${prev}'`);
  const next = follows(prev, first) ? 0 : idAfter(prev, 1);
  return [4, first, text, 0, prev, next];
}

/**
 * The key of a text that a row names, or the last one that the batch named
 * if the row leaves it out (see the format above).
 */
function keyIn(named: string | undefined, batch: Batch, index: number) {
  if (named === undefined) {
    if (batch.key === undefined)
      throw invalid(`its row ${index} names a text before a key`);
    return batch.key;
  }
  return (batch.key = ownKey(named));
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
  const nodes: InsertNodes[1] = [];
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
  const nodes: InsertNodes[1] = [];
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

/** A text that a move names (see `textRefOf`). */
function textIn(ref: Json | undefined, batch: Batch, index: number): TextRef {
  if (!isList(ref) || ref.length > 2)
    throw invalid(`its row ${index} is not an operation`);
  const key = ref[1];
  if (key !== undefined && typeof key !== "string")
    throw invalid(`its row ${index} is not an operation`);
  return [idOf(ref[0], batch), keyIn(key, batch, index)];
}

/**
 * The operation of the row that starts at `row[at]` (the `index`th of the
 * batch) and takes the rest of `row`.
 */
function readRow(
  row: readonly (Json | undefined)[],
  at: number,
  index: number,
  batch: Batch,
): OrderedOperation {
  const tag = row[at];
  const second = row[at + 1];
  let op: OrderedOperation;
  // How many items the row may have.
  let length: number;
  if (tag === 0) {
    if (isList(second) && second.length === 0)
      throw invalid(`its row ${index} is not an operation`);
    const isTypes = !isList(second) || typeof second[0] === "string";
    const nodes = isTypes
      ? readTypes(second, index, batch)
      : readNodes(second, index, batch);
    const prev = idOf(row[at + 3], batch);
    op = [0, nodes, idOf(row[at + 2], batch), prev, idOf(row[at + 4], batch)];
    batch.after = prev;
    if (isTypes) batch.counted = nodes[nodes.length - 1]![0];
    length = 5;
  } else if (tag === 1 || tag === 5) {
    op = [tag, nodeOf(second, batch), idOf(row[at + 2], batch)];
    length = 3;
  } else if (tag === 2) {
    op = [
      2,
      nodeOf(second, batch),
      idOf(row[at + 2], batch),
      idOf(row[at + 3], batch),
      idOf(row[at + 4], batch),
      idOf(row[at + 5], batch),
    ];
    length = 6;
  } else if (tag === 6) {
    // The text that its letters are in, if not left out (see the format).
    const oldParent = isList(second)
      ? textIn(second, batch, index)
      : batch.after;
    if (oldParent === undefined)
      throw invalid(`its row ${index} does not name a text`);
    const from = isList(second) ? at + 2 : at + 1;
    const parent = textIn(row[from + 2], batch, index);
    op = [
      6,
      isList(oldParent) ? oldParent : [oldParent, parent[1]],
      idOf(row[from], batch),
      idOf(row[from + 1], batch),
      parent,
      idOf(row[from + 3], batch),
      idOf(row[from + 4], batch),
    ];
    length = from + 5 - at;
  } else throw invalid(`its row ${index} is not an operation`);
  if (row.length > at + length)
    throw invalid(`its row ${index} has items after its operation`);
  return op;
}

/** The state patch of a patch row (see the format above). */
function readPatch(row: readonly Json[], batch: Batch): StatePatch {
  // Without its first node, the head's (see `patchRowOf`): the tag's place
  // stands for it.
  const from = (row.length - 1) % 3 === 2 ? 0 : 1;
  if ((row.length - from) % 3 !== 0)
    throw invalid("its state patch is not triples of node, key and value");
  const patch: StatePatch = new Map();
  let last = 0;
  for (let at = from; at < row.length; at += 3) {
    let ref = at === 0 ? 1 : row[at];
    const key = row[at + 1];
    const value = row[at + 2]!;
    if (typeof key !== "string")
      throw invalid("its state patch has a key that is not a string");
    ownKey(key);
    if (!isList(ref)) {
      if (typeof ref === "number") last = ref += last;
      patchOf(patch, nodeOf(ref, batch))[key] = value;
      continue;
    }
    // A run: a value for each node from the first on, in its session.
    if (ref.length !== 2)
      throw invalid("its state patch has a run that is not a node and a count");
    let start = ref[0];
    if (typeof start === "number") last = start += last;
    const first = nodeOf(start, batch);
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
  let patch: StatePatch = new Map();
  if (isFlat(operations)) {
    // One row without its brackets, or `1` alone (see the format above).
    if (operations.length === 2 && operations[1] === 1)
      ordered.push([1, nodeOf(1, batch), 0]);
    else ordered.push(readRow(operations, 1, 1, batch));
    return [ordered, patch];
  }
  // The head alone deletes its letter (see the format above).
  if (operations.length === 1 && head !== "")
    ordered.push([5, nodeOf(1, batch), 0]);
  for (let index = 1; index < operations.length; index++) {
    const row = operations[index];
    if (typeof row === "string") ordered.push(readLetters(row, index, batch));
    else if (!isRow(row)) throw invalid(`its row ${index} is not an operation`);
    else if (row[0] === PATCH && index === operations.length - 1)
      patch = readPatch(row, batch);
    else ordered.push(readRow(row, 0, index, batch));
  }
  return [ordered, patch];
}

/**
 * @internal For tests: what a batch stands
 * for, in order and with whole ids.
 */
export const _INTERNAL_decodeOperations = decodeOperations;
