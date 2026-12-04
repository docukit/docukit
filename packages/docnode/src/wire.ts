import type {
  DraftOperations,
  InsertOperation,
  NodeRef,
  Operations,
  OperationsRow,
  OrderedOperation,
  OrderedRow,
  PatchRow,
  StatePatch,
  TextOperation,
} from "./operations.js";
import type { Json } from "./types.js";
import { MAX_CLOCK, clockAt, numberToBase64 } from "./idGenerator.js";
import { patchOf } from "./operations.js";
import { ownId, ownKey } from "./utils.js";

// `Operations`, a batch as it travels and is stored, is `[head, ...rows]`,
// plain JSON read on its own:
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
// - `[0, nodes, parent, prev, next]`, `[1, start, end]` and `[2, start, end,
//   parent, prev, next]` insert, delete and move nodes, as `OrderedOperation`,
//   without their trailing zeros. Letters have rows of their own (below): a
//   custom node id can be the id of a letter, so a row says which it names.
//   `nodes` has `[node, type]` for each node, or `[node, type, count]` for
//   `count` nodes of a type, each made right after the one before (like a
//   run of Yjs structs, or of ids in a stored document). One node is
//   inserted as `[0, node, type, parent, prev, next]`, without the list.
//   An insert that follows a letter (`insertNodesAfter`) has it after
//   `next`: `[0, nodes, parent, prev, next, letter]`.
// - The batch counts the ids it inserts, from the head on, as a stored
//   document counts its letters: nodes and letters take the clocks of one
//   counter (see `NodeIds`), in the order of the rows. Nodes whose ids are
//   the next ones of the count are inserted without them, as
//   `[4, types, parent, prev, next]`: `types` has a type for each node, or
//   `[type, count]` for `count` nodes of a type, and one node is its type,
//   without the list. Any other node (one an undo puts back, one of a custom
//   generator, or one after a gap) is written, and does not move the count.
// - The state patch, if any, is the last row: `[3, node, key, value, ...]`,
//   a triple per key a node changed, the value as JSON. `[node, count], key,
//   values` sets `key` on `count` nodes one right after the other, a value
//   each, so an insert of many nodes writes each key once. A number node,
//   alone or first of a run, is its difference from the number node before
//   it in the row (from 0), as Automerge's delta columns and lib0's
//   `IntDiffOptRleEncoder` write ids.
// - A batch of one row that is not a state patch is written without the
//   row's brackets: `[head, 1, 1]` deletes the head's node.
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
//   when it was made.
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
//   prev, next]`, without their trailing zeros, with the letters as above:
//   the letters keep their ids, so the row does not write them. `[6, first,
//   last, [node, key]]` moves them to the start of the text of `key` of
//   `node` (`0` for the root). `7` in place of `6` moves letters that are the
//   last ones of their text (Enter, a split at the end of a word): the move
//   also takes the letters after `last` in that text, which another replica
//   may type at the same time. `8` moves a whole text (Backspace at the
//   start of a paragraph): also the letters before `first` in it. Both name
//   that text right after the tag, `"node,key"` as in `"@node,key|text"`:
//   `[7, "node,key", first, last, prev, next]`. A `7` or `8` with `last`
//   `0` moves only the letters of the text that has `first`, to its end
//   (`moveTo`'s `oneText`): the `0` is shorter than a letter, and needs no
//   tag of its own (a `7` or `8` of one letter names it as `last` too). A
//   move whose letters another replica moved to other texts at the same
//   time moves in parts, and such a delete is dropped (see `partsOf` in
//   `text.ts`).

/** The tag of the state patch row. */
const PATCH = 3;

/** The tag of a row that inserts nodes whose ids continue the count. */
const COUNTED = 4;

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
 * `id` as a batch with a head of `prefix` and `base` writes it (`dot` is where
 * the head's clock starts, and `base` is -1 if the batch has no head).
 */
function refOf(
  id: string | 0,
  prefix: string,
  dot: number,
  base: number,
): NodeRef {
  if (id === 0 || base < 0 || !id.startsWith(prefix)) return id;
  // -1 for a clock with a dot or one that would not be written back the same.
  const clock = clockAt(id, dot);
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
const startOf = (
  first: string,
  expected: string,
  prefix: string,
  dot: number,
  base: number,
) => (first === expected ? "" : String(refOf(first, prefix, dot, base)));

/**
 * The session (with its dot) of the last whole letter id that the letter
 * rows of a batch wrote as `prev` or `next`: a whole id of the same session
 * is written as `.clock` (see the format above). One for each batch.
 */
type LastSession = { session: string };

/**
 * `id` as the `prev` or `next` of a letter row (see `LastSession`). A letter's
 * id is always `session.clock`.
 */
function anchorOf(
  id: string,
  prefix: string,
  dot: number,
  base: number,
  seen: LastSession,
) {
  const ref = refOf(id, prefix, dot, base);
  if (typeof ref === "number") return String(ref);
  const at = ref.lastIndexOf(".");
  const session = ref.slice(0, at + 1);
  if (session === seen.session) return ref.slice(at);
  seen.session = session;
  return ref;
}

/**
 * The text of `key` of `node` (`0` for the root) as a row names it:
 * `node,key` (see the format above).
 */
function textRefOf(
  node: string | 0,
  key: string,
  prefix: string,
  dot: number,
  base: number,
) {
  const ref = node === 0 ? 0 : refOf(node, prefix, dot, base);
  // An id of a custom generator can have no `.`, or the characters that
  // split a row (`,`, `|`, `>` and `"`), also when it looks like
  // `session.clock`: it goes as a JSON string.
  const quoted =
    typeof ref === "string" && (clockOf(ref) < 0 || /[,|>"]/.test(ref));
  return `${quoted ? JSON.stringify(ref) : ref},${key}`;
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
  prefix: string,
  dot: number,
  base: number,
  seen: LastSession,
) {
  let row = starts === "" ? "" : `${starts}>`;
  if (op[2] === 0) {
    const [, , , next, , node, key] = op;
    if (next !== 0)
      row +=
        node !== 0 && follows(node, next)
          ? "+"
          : anchorOf(next, prefix, dot, base, seen);
    row += `@${textRefOf(node, key, prefix, dot, base)}`;
  } else {
    const [, , prev, next] = op;
    row += anchorOf(prev, prefix, dot, base, seen);
    // `next` is left out when it is the letter made right after `prev`, and
    // also when it is `0` (the end of the text) and the letter made right
    // after `prev` is the row's own first one: typing at the end.
    if (next === 0 ? !follows(prev, op[1]) : !follows(prev, next))
      row += `,${next === 0 ? 0 : anchorOf(next, prefix, dot, base, seen)}`;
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

/** An insert of nodes whose ids continue the count, as a row (see above). */
function countedRowOf(
  op: InsertOperation,
  prefix: string,
  dot: number,
  base: number,
): OrderedRow {
  const list = op[1];
  const parent = refOf(op[2], prefix, dot, base);
  const prev = refOf(op[3], prefix, dot, base);
  const next = refOf(op[4], prefix, dot, base);
  const after = refOf(op[5] ?? 0, prefix, dot, base);
  // One node is its type, without the list.
  if (list.length === 1) {
    const row: [
      typeof COUNTED,
      string,
      NodeRef?,
      NodeRef?,
      NodeRef?,
      NodeRef?,
    ] = [COUNTED, list[0]![1], parent, prev, next, after];
    return trimmed(row);
  }
  const types: (string | [string, number])[] = [];
  for (let at = 0; at < list.length; ) {
    const type = list[at]![1];
    let count = 1;
    while (at + count < list.length && list[at + count]![1] === type) count++;
    types.push(count > 1 ? [type, count] : type);
    at += count;
  }
  const row: [
    typeof COUNTED,
    typeof types,
    NodeRef?,
    NodeRef?,
    NodeRef?,
    NodeRef?,
  ] = [COUNTED, types, parent, prev, next, after];
  return trimmed(row);
}

/** An ordered operation as a row of a batch (see the format above). */
function rowOf(
  op: Exclude<OrderedOperation, TextOperation>,
  prefix: string,
  dot: number,
  base: number,
): OrderedRow {
  if (op[0] === 1 || op[0] === 5) {
    const row: [1 | 5, NodeRef, NodeRef?] = [
      op[0],
      refOf(op[1], prefix, dot, base),
      refOf(op[2], prefix, dot, base),
    ];
    return trimmed(row);
  }
  if (op[0] === 6) {
    const first = refOf(op[1], prefix, dot, base);
    const last = refOf(op[2], prefix, dot, base);
    // Letters to the start of a text: its node and key, after the range.
    if (op[6] !== undefined)
      return [6, first, last, [refOf(op[5]!, prefix, dot, base), op[6]]];
    const row: [6, NodeRef, NodeRef?, NodeRef?, NodeRef?] = [
      6,
      first,
      last,
      refOf(op[3], prefix, dot, base),
      refOf(op[4], prefix, dot, base),
    ];
    return trimmed(row);
  }
  if (op[0] === 7 || op[0] === 8) {
    const source = textRefOf(op[7], op[8], prefix, dot, base);
    const first = refOf(op[1], prefix, dot, base);
    const last = refOf(op[2], prefix, dot, base);
    if (op[6] !== undefined)
      return [
        op[0],
        source,
        first,
        last,
        [refOf(op[5], prefix, dot, base), op[6]],
      ];
    const row: [7 | 8, string, NodeRef, NodeRef?, NodeRef?, NodeRef?] = [
      op[0],
      source,
      first,
      last,
      refOf(op[3], prefix, dot, base),
      refOf(op[4], prefix, dot, base),
    ];
    return trimmed(row);
  }
  if (op[0] === 2) {
    const row: [2, NodeRef, NodeRef?, NodeRef?, NodeRef?, NodeRef?] = [
      2,
      refOf(op[1], prefix, dot, base),
      refOf(op[2], prefix, dot, base),
      refOf(op[3], prefix, dot, base),
      refOf(op[4], prefix, dot, base),
      refOf(op[5], prefix, dot, base),
    ];
    return trimmed(row);
  }
  const list = op[1];
  const parent = refOf(op[2], prefix, dot, base);
  const prev = refOf(op[3], prefix, dot, base);
  const next = refOf(op[4], prefix, dot, base);
  const after = refOf(op[5] ?? 0, prefix, dot, base);
  if (list.length === 1) {
    const row: [0, NodeRef, string, NodeRef?, NodeRef?, NodeRef?, NodeRef?] = [
      0,
      refOf(list[0]![0], prefix, dot, base),
      list[0]![1],
      parent,
      prev,
      next,
      after,
    ];
    return trimmed(row);
  }
  const nodes: ([NodeRef, string] | [NodeRef, string, number])[] = [];
  for (let at = 0; at < list.length; ) {
    const id = list[at]![0];
    const type = list[at]![1];
    let count = 1;
    while (
      at + count < list.length &&
      list[at + count]![1] === type &&
      follows(list[at + count - 1]![0], list[at + count]![0])
    )
      count++;
    const ref = refOf(id, prefix, dot, base);
    nodes.push(count > 1 ? [ref, type, count] : [ref, type]);
    at += count;
  }
  const row: [0, typeof nodes, NodeRef?, NodeRef?, NodeRef?, NodeRef?] = [
    0,
    nodes,
    parent,
    prev,
    next,
    after,
  ];
  return trimmed(row);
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
function patchRowOf(
  patch: StatePatch,
  prefix: string,
  dot: number,
  base: number,
): PatchRow | undefined {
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
    const node = refOf(ids[at]!, prefix, dot, base);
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
  const dot = head.lastIndexOf(".");
  const base = clockAt(head, dot);
  const prefix = head.slice(0, dot + 1);
  const ordered = draft[0];
  const patch = patchRowOf(draft[1], prefix, dot, base);
  const only = ordered.length === 1 && !patch ? ordered[0]! : undefined;
  // One row without its brackets (see the format).
  if (only && only[0] !== 4)
    return [
      head,
      ...(only[0] === 0 && isCounted(only[1], head)
        ? countedRowOf(only, prefix, dot, base)
        : rowOf(only, prefix, dot, base)),
    ];
  const rows: [string, ...OperationsRow[]] = [head];
  const seen = { session: "" };
  // The next id of the count (see the format above).
  let expected = head;
  // The last node of a counted row, until an insert reads the next id: most
  // batches have no insert after it, and need not write that id.
  let counted: string | undefined;
  for (let i = 0; i < ordered.length; i++) {
    const op = ordered[i]!;
    if (counted !== undefined && (op[0] === 0 || op[0] === 4)) {
      expected = idAfter(counted, 1);
      counted = undefined;
    }
    if (op[0] === 0 && isCounted(op[1], expected)) {
      rows.push(countedRowOf(op, prefix, dot, base));
      counted = op[1][op[1].length - 1]![0];
      continue;
    }
    if (!isLetters(op)) {
      rows.push(rowOf(op, prefix, dot, base));
      continue;
    }
    // The inserts after it that go in its row (see the format above).
    let starts = startOf(op[1], expected, prefix, dot, base);
    let text = op[4];
    let last = op;
    let run = ordered[i + 1];
    while (continues(op, last, run)) {
      const after = idAfter(last[1], last[4].length);
      starts += `:${last[4].length},${startOf(run[1], after, prefix, dot, base)}`;
      text += run[4];
      last = run;
      run = ordered[++i + 1];
    }
    rows.push(letterRowOf(op, starts, text, prefix, dot, base, seen));
    expected = idAfter(last[1], last[4].length);
  }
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

/** Whether a row of a batch inserts nodes whose ids continue the count. */
const isCountedRow = (row: string | OperationsRow | undefined) =>
  isRow(row) && row[0] === COUNTED;

/** Whether a batch is one row without its brackets (see the format above). */
const isFlat = (
  operations: Operations,
): operations is readonly [head: string, ...row: OrderedRow] =>
  typeof operations[1] === "number";

/** A batch that does not follow the format above. */
const invalid = (why: string) => new Error(`Invalid operations: ${why}.`);

/** `inserted` plus `more` nodes, if a batch may insert them. */
function counted(inserted: number, more: number) {
  inserted += more;
  if (inserted > MAX_BATCH_NODES)
    throw invalid(`it inserts more than ${MAX_BATCH_NODES} nodes`);
  return inserted;
}

/** The whole id of `ref`, in a batch with a head of `prefix` and `base`. */
function nodeOf(ref: Json | undefined, prefix: string, base: number): string {
  if (typeof ref === "string") return ownId(ref);
  if (typeof ref === "number" && base >= 0 && Number.isInteger(ref)) {
    const clock = ref > 0 ? base + ref - 1 : base + ref;
    if (ref !== 0 && clock >= 0 && clock <= MAX_CLOCK)
      return prefix + numberToBase64(clock);
  }
  throw invalid(`${JSON.stringify(ref)} is not a node of the head's session`);
}

/**
 * The whole id of a node or letter of a string row: a whole id has a `.`,
 * anything else is a number (see `nodeOf`).
 */
function refIn(ref: string, prefix: string, base: number, index: number) {
  if (ref.includes(".")) return ownId(ref);
  if (!/^-?\d+$/.test(ref))
    throw invalid(`its row ${index} names '${ref}', which is not a node`);
  return nodeOf(Number(ref), prefix, base);
}

/** A `prev` or `next` of a letter row (see `LastSession`). */
function anchorIn(
  ref: string,
  prefix: string,
  base: number,
  index: number,
  seen: LastSession,
) {
  if (ref.startsWith(".")) {
    if (seen.session === "")
      throw invalid(`its row ${index} names '${ref}' before a session`);
    return ownId(seen.session + ref.slice(1));
  }
  const id = refIn(ref, prefix, base, index);
  // A whole id: the session of the `.clock` after it.
  if (ref.includes(".")) seen.session = id.slice(0, id.lastIndexOf(".") + 1);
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

/** The node named by the JSON string `text` (see `textRefOf`). */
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

/** The node and key of a text that a row names as `node,key` (see `textRefOf`). */
function textIn(
  ref: Json | undefined,
  prefix: string,
  base: number,
  index: number,
): [node: string | 0, key: string] {
  if (typeof ref !== "string")
    throw invalid(`its row ${index} does not name a text`);
  const comma = ref.startsWith('"')
    ? closingQuote(ref, 1) + 1
    : ref.indexOf(",");
  if (ref[comma] !== ",") throw invalid(`its row ${index} does not name a key`);
  const node = ref.slice(0, comma);
  const key = ownKey(ref.slice(comma + 1));
  if (node === "0") return [0, key];
  if (node.startsWith('"')) return [quotedIn(node, index), key];
  return [refIn(node, prefix, base, index), key];
}

/**
 * Adds to `ordered` the inserts of letters of the string row `row` (the
 * `index`th of the batch), whose letters start at `expected` unless it says
 * where (see `letterRowOf`). Returns where the letters of the next one start.
 */
function readLetters(
  row: string,
  index: number,
  prefix: string,
  base: number,
  expected: string,
  ordered: OrderedOperation[],
  seen: LastSession,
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
    if (comma < 0) throw invalid(`its row ${index} does not name a key`);
    const ref = anchors.slice(named + 1, comma);
    let node: string | 0 = 0;
    if (ref === '"') node = quoted;
    else if (ref !== "0") node = refIn(ref, prefix, base, index);
    textKey = [node, ownKey(anchors.slice(comma + 1))];
    const before = anchors.slice(0, named);
    if (before === "+") {
      // The letter made right after the node.
      if (node === 0 || clockOf(node) < 0 || clockOf(node) >= MAX_CLOCK)
        throw invalid(`its row ${index} has no letter after '${node}'`);
      next = idAfter(node, 1);
    } else if (before !== "")
      next = anchorIn(before, prefix, base, index, seen);
  } else if (comma < 0) {
    // `next` left out: the letter made right after `prev`, or the end of the
    // text if that is the row's own first letter (see below).
    prev = anchorIn(anchors, prefix, base, index, seen);
    prevClock = clockOf(prev);
    if (prevClock < 0 || prevClock >= MAX_CLOCK)
      throw invalid(`its row ${index} has no letter after '${prev}'`);
  } else {
    const before = anchors.slice(0, comma);
    const after = anchors.slice(comma + 1);
    if (before === "")
      throw invalid(`its row ${index} has no letter before its letters`);
    prev = anchorIn(before, prefix, base, index, seen);
    if (after !== "0") next = anchorIn(after, prefix, base, index, seen);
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
    const first = ref === "" ? expected : refIn(ref, prefix, base, index);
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

/** Like `nodeOf`, but `0` or a left out node (none) is `0`. */
function idOf(ref: Json | undefined, prefix: string, base: number) {
  return ref === 0 || ref === undefined ? 0 : nodeOf(ref, prefix, base);
}

/**
 * The insert of `nodes` whose parent, `prev`, `next` and letter (see the
 * format above) are in `row` from `at` on.
 */
function insertOf(
  nodes: [string, string][],
  row: readonly (Json | undefined)[],
  at: number,
  prefix: string,
  base: number,
): InsertOperation {
  const op: InsertOperation = [
    0,
    nodes,
    idOf(row[at], prefix, base),
    idOf(row[at + 1], prefix, base),
    idOf(row[at + 2], prefix, base),
  ];
  const after = row[at + 3];
  if (after !== undefined) op.push(nodeOf(after, prefix, base));
  return op;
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
 * `index`th of the batch), and returns `inserted` plus the nodes it inserts.
 * The nodes of a counted row take ids from `expected`, the next of the count.
 */
function readRow(
  row: readonly (Json | undefined)[],
  at: number,
  index: number,
  prefix: string,
  base: number,
  ordered: OrderedOperation[],
  inserted: number,
  expected: string,
): number {
  const tag = row[at];
  // Where the row's last item may be: one past it is too many.
  let end: number;
  if (tag === 0) {
    const nodes: [string, string][] = [];
    const list = row[at + 1];
    // Where the parent is: after the list, or after a node and its type.
    let to = at + 2;
    if (!isList(list)) {
      const type = row[at + 2];
      if (typeof type !== "string")
        throw invalid(`its row ${index} is not an operation`);
      nodes.push([nodeOf(list, prefix, base), type]);
      inserted = counted(inserted, 1);
      to++;
    } else {
      if (list.length === 0)
        throw invalid(`its row ${index} is not an operation`);
      for (const entry of list) {
        if (!isList(entry) || entry.length > 3 || typeof entry[1] !== "string")
          throw invalid(`its row ${index} is not an operation`);
        const type = entry[1];
        const first = nodeOf(entry[0], prefix, base);
        nodes.push([first, type]);
        if (entry.length === 2) {
          inserted = counted(inserted, 1);
          continue;
        }
        // A run: the nodes after the first, in its session.
        const firstDot = first.lastIndexOf(".");
        const session = first.slice(0, firstDot + 1);
        const clock = clockAt(first, firstDot);
        const count = entry[2];
        assertRun(first, clock, count);
        inserted = counted(inserted, count);
        for (let i = 1; i < count; i++)
          nodes.push([session + numberToBase64(clock + i), type]);
      }
    }
    ordered.push(insertOf(nodes, row, to, prefix, base));
    end = to + 3;
  } else if (tag === COUNTED) {
    const dot = expected.lastIndexOf(".");
    const session = expected.slice(0, dot + 1);
    let clock = clockAt(expected, dot);
    if (clock < 0)
      throw invalid(`its row ${index} counts nodes without a head`);
    const nodes: [string, string][] = [];
    const types = row[at + 1];
    // One node is its type, without the list.
    const length = isList(types) ? types.length : 1;
    if (length === 0) throw invalid(`its row ${index} is not an operation`);
    for (let e = 0; e < length; e++) {
      const entry = isList(types) ? types[e] : types;
      let type = entry;
      let count = 1;
      if (isList(entry)) {
        type = entry[0];
        const n = entry[1];
        count = entry.length === 2 && typeof n === "number" ? n : NaN;
      }
      if (typeof type !== "string" || !Number.isInteger(count) || count < 1)
        throw invalid(`its row ${index} is not an operation`);
      if (clock + count - 1 > MAX_CLOCK)
        throw invalid(`its row ${index} counts nodes past the last clock`);
      inserted = counted(inserted, count);
      for (let i = 0; i < count; i++)
        nodes.push([session + numberToBase64(clock++), type]);
    }
    ordered.push(insertOf(nodes, row, at + 2, prefix, base));
    end = at + 5;
  } else if (tag === 1 || tag === 5) {
    ordered.push([
      tag,
      nodeOf(row[at + 1], prefix, base),
      idOf(row[at + 2], prefix, base),
    ]);
    end = at + 2;
  } else if (tag === 2) {
    ordered.push([
      2,
      nodeOf(row[at + 1], prefix, base),
      idOf(row[at + 2], prefix, base),
      idOf(row[at + 3], prefix, base),
      idOf(row[at + 4], prefix, base),
      idOf(row[at + 5], prefix, base),
    ]);
    end = at + 5;
  } else if (tag === 6 || tag === 7 || tag === 8) {
    // `7` and `8` name the text of their letters first (see the format).
    const from = tag === 6 ? at : at + 1;
    const source =
      tag === 6 ? undefined : textIn(row[at + 1], prefix, base, index);
    const first = nodeOf(row[from + 1], prefix, base);
    const last = idOf(row[from + 2], prefix, base);
    const text = row[from + 3];
    let prev = "";
    let next: string | 0 = 0;
    let node: string | 0 = 0;
    let key: string | undefined;
    if (isList(text)) {
      // Letters to the start of a text (see the format above).
      const textKey = text[1];
      if (text.length !== 2 || typeof textKey !== "string")
        throw invalid(`its row ${index} is not an operation`);
      node = idOf(text[0], prefix, base);
      key = ownKey(textKey);
      end = from + 3;
    } else {
      prev = nodeOf(text, prefix, base);
      next = idOf(row[from + 4], prefix, base);
      end = from + 4;
    }
    if (tag === 6)
      ordered.push(
        key === undefined
          ? [6, first, last, prev, next]
          : [6, first, last, 0, 0, node, key],
      );
    else {
      const [sourceNode, sourceKey] = source!;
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
  if (row.length > end + 1)
    throw invalid(`its row ${index} has items after its operation`);
  return inserted;
}

/** The state patch of a patch row (see the format above). */
function readPatch(
  row: readonly Json[],
  prefix: string,
  base: number,
): StatePatch {
  if ((row.length - 1) % 3 !== 0)
    throw invalid("its state patch is not triples of node, key and value");
  const patch: StatePatch = new Map();
  let last = 0;
  for (let at = 1; at < row.length; at += 3) {
    let ref = row[at];
    const key = row[at + 1];
    const value = row[at + 2]!;
    if (typeof key !== "string")
      throw invalid("its state patch has a key that is not a string");
    ownKey(key);
    if (!isList(ref)) {
      if (typeof ref === "number") last = ref += last;
      patchOf(patch, nodeOf(ref, prefix, base))[key] = value;
      continue;
    }
    // A run: a value for each node from the first on, in its session.
    if (ref.length !== 2)
      throw invalid("its state patch has a run that is not a node and a count");
    let start = ref[0];
    if (typeof start === "number") last = start += last;
    const first = nodeOf(start, prefix, base);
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
  const dot = head.lastIndexOf(".");
  const base = clockAt(head, dot);
  const prefix = head.slice(0, dot + 1);
  const ordered: OrderedOperation[] = [];
  if (isFlat(operations)) {
    readRow(operations, 1, 1, prefix, base, ordered, 0, head);
    return [ordered, new Map()];
  }
  let patch: StatePatch = new Map();
  const seen = { session: "" };
  let inserted = 0;
  let expected = head;
  // The last node of a counted row, until a row reads the next id (see
  // `encodeOperations`).
  let counted: string | undefined;
  for (let index = 1; index < operations.length; index++) {
    const row = operations[index];
    if (
      counted !== undefined &&
      (typeof row === "string" || isCountedRow(row))
    ) {
      expected = idAfter(counted, 1);
      counted = undefined;
    }
    if (typeof row === "string") {
      expected = readLetters(row, index, prefix, base, expected, ordered, seen);
      continue;
    }
    if (!isRow(row)) throw invalid(`its row ${index} is not an operation`);
    if (row[0] === PATCH && index === operations.length - 1) {
      patch = readPatch(row, prefix, base);
      continue;
    }
    inserted = readRow(
      row,
      0,
      index,
      prefix,
      base,
      ordered,
      inserted,
      expected,
    );
    // The count goes on after the nodes of a counted row.
    const op = ordered[ordered.length - 1]!;
    if (row[0] === COUNTED && op[0] === 0)
      counted = op[1][op[1].length - 1]![0];
  }
  return [ordered, patch];
}

/**
 * @internal For tests and `@docukit/docnode-lexical`: what a batch stands
 * for, in order and with whole ids.
 */
export const _INTERNAL_decodeOperations = decodeOperations;
