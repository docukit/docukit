import type { Operations, StatePatch } from "../../operations.js";
import type {
  CrdtBack,
  CrdtDraft,
  CrdtInsertLetters,
  CrdtMove,
  CrdtOperation,
  CrdtRow,
  LongJson,
} from "./types.js";
import type { Json } from "../../types.js";
import {
  type Batch,
  PATCH,
  batchOf,
  clockOf,
  idAfter,
  idOf,
  invalid,
  isCounted,
  isFlat,
  isRow,
  keyIn,
  nextId,
  nodesOf,
  patchRowOf,
  readNodes,
  readPatch,
  readTypes,
  refIn,
  refOf,
  textRefOf,
  trimmed,
  typesOf,
} from "../../wire.js";
import { isList } from "../../utils.js";

// How the operations of `crdt()` travel: the format of `../../wire.ts`, with
// rows of its own (see `types.ts`). For example, a bold letter typed in the
// middle of a text node:
//
//   ["P9EkhUALr.5",[7,["2l"],-6],"@1,t|j",[9,[-3,3],[2,0]],[3,"format",1]]
//    head           two new nodes  "j" in   3 letters from   node 1 is
//                   after node -6  the text -3 go to the     bold
//                                  t of     start of the
//                                  node 1   text t of node 2
//
// | Nº     | Operation      | What it carries       |
// | ------ | -------------- | --------------------- |
// |  3     | set state      | node, key, value, …   |
// |  7     | insert nodes   | nodes, prev or parent |
// | string | insert letters | prev or text, letters |
// |  8     | delete         | start, end, life      |
// |  9     | move           | items, place, stays   |
// | 10     | load           | a stored document     |
//
// No other number is an operation: the ones of `ordered()` (0 to 6), which
// `crdt()` had with other rows before its release, throw and are not misread.
//
// The nodes of an insert and the state patch are as in `../../wire.ts`. A
// delete and a move are the same for nodes and letters: they name items.
//
// - New nodes go after `prev`: `[7, nodes, prev]`, or at the start of `parent`:
//   `[7, nodes, 0, parent]`. If one is there already, they go before it, and
//   after the one that it was put after: `[7, nodes, [next]]`, or
//   `[7, nodes, [next, prev]]` if that is another one.
// - An insert of letters is a string row, as in `../../wire.ts`, but it names
//   only the letter that its letters hang from: `"prev|text"` after it, or
//   `"@node,key|text"` in an empty text. If letters are there already, they go
//   before the first one, and after the one that it was put after:
//   `"next^text"`, or `"next@prev|text"` if that is another one.
// - What comes back (an undo) says which life it is, not where: it is where it
//   was. Nodes are `[7, life, nodes]`, with `nodes` as `[node, type]` (their
//   values are in the state patch), and letters `"N+life>|text"`.
// - A delete names its first and last item, and the life that they end, if it
//   is not 0. So does the state patch, for its nodes that were there before the
//   batch: a row before it, `[3, node, life, ...]`.
// - A move names its items, the place they go after, and what was next to them
//   and stays: `[9, items, place, stays]`. "A goes after C, and B stays" is
//   `[9, A, C, B]`. The ids of their new places are the next ones of the count.
//   - `items` is one of them, or a list with how many go from each one:
//     `[A, 3, F, 1]`, without a last `1`.
//   - `place` is a list for the start of a sequence: `[node]` for the children
//     of a node, `[node, key]` for its text, and `[node, 0]` for the text of the
//     key that the batch named last.
//   - `stays` is one that stays next to the first place of the last item, as
//     mostly, or a list with where each one stays, `0` for that: `[B, 0, D, E]`.
//   - Instead of `9`, `-1` is a move to before `place` as an insert with
//     `next`, `-3` one that has both `place` and `next`, and `-2` one to the end,
//     after what others put there at the same time.
//   - If the ids of its new places are not the next ones, the first one goes at
//     the end, with `0` for no `stays`: `[9, A, C, 0, ".7"]`.
//   - An id leaves out its session if it is the one that the row named last:
//     `[9, "Zk7qXv2Lp.4", ".3"]` puts the item 4 of one after its item 3.
// - What undoes a move is `[11, items, places]`: the places that they left, as
//   the first one of each entry of `items`, `0` for what only went with the
//   one before it. It is only in inverses.
// - The clocks of a session go on from its last one, or from the ones next to
//   where the edit starts, if they are higher (see `CrdtDoc.goAbove`), or from
//   the ones that its replica took and did not send, of an edit that it aborted.
//   A head after some that nobody has says how many, for the batch to wait for the one before
//   it of its session: `"P9EkhUALr.5,2"` comes after the one that ends at clock
//   2, and `"P9EkhUALr.5,"` is the first one. A batch that only deletes has no
//   tick, and says nothing.
// - An edit that moves, sets values or brings nodes back has a turn, higher than
//   all that its replica saw (see `Stamp` in `seq.ts`): its tick, or what goes at
//   the end of its head if it is another one: `"P9EkhUALr.5:7"`.
// - A batch of one row that is not a state patch is written without the row's
//   brackets. A delete of the head's item alone is `[head]`.
// - The inverse of a transaction (`ChangeEvent.inverseOperations`) is no
//   batch: only the undo manager undoes, with a new edit of this replica.
//   Its head starts with `~` (`INVERSE`), which no session has, and
//   `applyOperations` refuses it. Without it, the inverse of a delete would
//   be the same as the insert it undoes, which a replica skips as applied.
// - The event of a load is `["=", 10, json]`, with the document that it loaded:
//   it is no batch either. Any replica merges it into what it has (see
//   `merge.ts`).

/** The id of the tick of `head`. */
export function tickOf(head: string) {
  return wholeOf(head).split(",")[0]!;
}

/** `head` without its turn. */
export function wholeOf(head: string) {
  const at = head.indexOf(":");
  return at < 0 ? head : head.slice(0, at);
}

/** What the head of an inverse starts with (see the format above). */
export const INVERSE = "~";

/** `operations` of an inverse, with its mark (see the format above). */
export function markInverse([head, ...rows]: Operations): Operations {
  return [`${INVERSE}${head}`, ...rows];
}

/** The operations of a load (see the format above). */
export const encodeLoad = (
  json: readonly unknown[],
  operation = 10,
): Operations => [
  "=",
  operation,
  // As `Json`: TypeScript does not take its optional items for that.
  ...[json].filter(isJsonList),
];

const isJsonList = (list: readonly unknown[]): list is readonly Json[] =>
  Array.isArray(list);

/** The document that `operations` load, if they are of a load. */
export const loadIn = ([head, op, json, more]: Operations) =>
  head === "=" && op === 10 && more === undefined && isLong(json)
    ? json
    : undefined;

const isLong = (json: unknown): json is LongJson =>
  Array.isArray(json) && json.length > 2;

/** Whether `operations` are an inverse (see the format above). */
export const isInverse = (operations: Operations) =>
  typeof operations[0] === "string" && operations[0].startsWith(INVERSE);

/**
 * The first node or letter that a draft names. A draft of a transaction has
 * its own head (see `commit` in `index.ts`): this is for the inverses that
 * the undo keeps, which have no stamps.
 */
function headOf([ordered, patch]: CrdtDraft) {
  // Every node of `crdt()` has an id of a session (see `readRow`).
  for (const [, first] of ordered) {
    if (typeof first === "string") return first;
    return first[0]![0];
  }
  // The root can have an id of its own.
  for (const id of patch.keys()) if (clockOf(id) >= 0) return id;
  return "";
}

/** An insert of letters as a row (see the format above). */
function letterRowOf(op: CrdtInsertLetters, batch: Batch) {
  const [, start, text, life, left, next] = op;
  // Where its letters start, if not where expected, and which life it is.
  let row =
    start === nextId(batch) && life === 0
      ? ""
      : `${refOf(start, batch)}${life > 0 ? `+${life}` : ""}>`;
  if (typeof left === "object") {
    // A key is left out when it is the last one that the batch named.
    const [node, key = ""] = left;
    row += `@${textRefOf([node, key], batch).join()}`;
  } else {
    if (next) row += `${refOf(next, batch)}${left ? "@" : ""}`;
    if (left) row += refOf(left, batch);
  }
  // Else they come back where their marks are.
  batch.next = idAfter(start, text.length);
  return `${row}${next && !left ? "^" : "|"}${text}`;
}

/** Writes the ids of a row, without the session that it named last. */
function refWriter(batch: Batch) {
  let session = "";
  return (id: string | 0) => {
    const whole = refOf(id, batch);
    if (typeof whole !== "string") return whole;
    const dot = whole.lastIndexOf(".");
    if (whole.slice(0, dot) === session) return whole.slice(dot);
    session = whole.slice(0, dot);
    return whole;
  };
}

/** The items of a move, as its row has them (see the format above). */
function itemsRowOf(items: CrdtMove[1], ref: (id: string) => Json) {
  const list = items.flatMap(([id, length]) => [ref(id), length]);
  if (list.at(-1) === 1) list.pop();
  return list.length === 1 ? list[0]! : list;
}

/** The place where most stay: the first one of the last item that moves. */
const usualPlace = (items: CrdtMove[1]) => {
  const [id, length] = items.at(-1)!;
  return idAfter(id, length - 1);
};

/** How many items a move has. */
export const lengthOf = (items: CrdtMove[1]) =>
  items.reduce((sum, [, length]) => sum + length, 0);

/** A move as a row of a batch (see the format above). */
function moveRowOf(
  [, items, place, next, isLow, stays, stamp]: CrdtMove,
  batch: Batch,
): [number, ...Json[]] {
  const ref = refWriter(batch);
  const isStamped = stamp !== nextId(batch);
  const kind = next ? (place ? 3 : 1) : isLow ? 2 : 0;
  batch.next = idAfter(stamp, lengthOf(items));
  const row: [number, ...Json[]] = [-kind || 9, itemsRowOf(items, ref)];
  if (typeof place === "string") row.push(ref(place));
  else if (place) {
    const [node, key] = place;
    const at: Json[] = [ref(node)];
    if (key !== undefined) at.push(key === batch.key ? 0 : key);
    batch.key = key ?? batch.key;
    row.push(at);
  }
  if (next) row.push(ref(next));
  const usual = usualPlace(items);
  const list = stays.flatMap(([id, at]) => [
    ref(id),
    at === usual ? 0 : ref(at),
  ]);
  if (list.length === 2 && list[1] === 0) row.push(list[0]!);
  else if (list.length > 0) row.push(list);
  else if (isStamped) row.push(0);
  if (isStamped) row.push(ref(stamp));
  return row;
}

/** What undoes a move as a row of an inverse (see the format above). */
function backRowOf(
  [, items, places]: CrdtBack,
  batch: Batch,
): [number, ...Json[]] {
  const ref = refWriter(batch);
  return [11, itemsRowOf(items, ref), places.map((id) => id && ref(id))];
}

/** Another operation as a row of a batch (see the format above). */
function rowOf(
  op: Exclude<CrdtOperation, CrdtInsertLetters>,
  batch: Batch,
): [CrdtRow[0], ...Json[]] {
  const refs = (...ids: (string | 0)[]) => ids.map((id) => refOf(id, batch));
  switch (op[0]) {
    case 0: {
      const list = op[1];
      if (op[5]) return [7, op[5], nodesOf(list, batch)];
      const isTypes = isCounted(list, nextId(batch));
      const nodes = isTypes ? typesOf(list) : nodesOf(list, batch);
      if (isTypes) batch.counted = list.at(-1)![0];
      if (op[4]) return [7, nodes, op[3] ? refs(op[4], op[3]) : refs(op[4])];
      return [7, nodes, ...refs(op[3], op[3] ? 0 : op[2])];
    }
    case 8:
      // The inverse of what is typed: without `refs`, for its speed.
      return [8, refOf(op[1], batch), refOf(op[2], batch), op[3]];
    case 9:
      return moveRowOf(op, batch);
    case 11:
      return backRowOf(op, batch);
    default:
      return [3, ...op[1].flatMap(([id, life]) => [refOf(id, batch), life])];
  }
}

/**
 * A draft as it travels (see the format above). A batch that is sent has the
 * id of the edit's tick as its `head`, which it took even if it took no
 * other (see `batch.ts`).
 */
export function encodeCrdtOperations(
  draft: CrdtDraft,
  head = headOf(draft),
): Operations {
  const batch = batchOf(tickOf(head));
  const patch = patchRowOf(draft[1], batch);
  const rows = draft[0].map((op) =>
    op[0] === 7 ? letterRowOf(op, batch) : trimmed(rowOf(op, batch)),
  );
  const [row] = rows;
  if (patch) return [head, ...rows, patch];
  // One row without its brackets (see the format).
  if (rows.length > 1 || typeof row !== "object") return [head, ...rows];
  // A delete of the head's item alone.
  if (row.length === 2 && row[0] === 8 && row[1] === 1) return [head];
  return [head, ...row];
}

/** The operation of the row `row` (the `index`th of the batch). */
function readRow(
  row: string | readonly (Json | undefined)[],
  index: number,
  batch: Batch,
): CrdtOperation {
  const bad = () => invalid(`its row ${index} is not an operation`);
  /** A node or a letter that a row names, of a session. */
  const own = (id: string | 0 = "") => {
    if (id === 0 || clockOf(id) < 0)
      throw invalid(
        `its row ${index} names '${id === 0 ? "" : id}', not a session.clock`,
      );
    return id;
  };
  /** The whole number `value`, `min` at least. */
  const count = (value: Json | undefined = 0, min = 0) => {
    if (
      typeof value !== "number" ||
      !Number.isSafeInteger(value) ||
      value < min
    )
      throw bad();
    return value;
  };
  if (typeof row === "string") {
    // Split by hand, not by a regular expression, which takes twice as long:
    // most batches are one of these rows. A key has no ">" nor "," (see `Doc`).
    const caret = row.indexOf("^");
    let bar = row.indexOf("|");
    // Not one of the text, nor of a key.
    const isBefore =
      caret > 0 && (bar < 0 || caret < bar) && row.lastIndexOf("@", caret) < 0;
    if (isBefore) bar = caret;
    const text = row.slice(bar + 1);
    const mark = row.lastIndexOf(">", bar);
    if (bar < 0 || text === "" || mark === 0) throw bad();
    const [start, life = 0] = mark < 0 ? [] : row.slice(0, mark).split("+");
    const first = own(start ? refIn(start, batch, index) : nextId(batch));
    batch.next = idAfter(first, text.length);
    batch.counted = undefined;
    if (clockOf(batch.next) < 0) throw bad();
    const n = count(Number(life));
    const where = row.slice(mark + 1, bar);
    const at = where.indexOf("@");
    const letter = at < 0 ? where : where.slice(0, at);
    const [node, key] = at < 0 ? [] : where.slice(at + 1).split(",");
    let left: CrdtInsertLetters[4] = 0;
    let next: string | 0 = 0;
    if (letter) {
      const id = own(refIn(letter, batch, index));
      if (isBefore) next = id;
      else if (at < 0) left = id;
      else {
        if (!node || key !== undefined) throw bad();
        next = id;
        left = own(refIn(node, batch, index));
      }
    } else if (node)
      left = [
        node === "0" ? 0 : refIn(node, batch, index),
        keyIn(key, batch, index),
      ];
    // New letters say where they go, and the ones that come back do not: they
    // are where their marks are.
    if (letter || node ? n > 0 : n === 0 || at >= 0 || isBefore) throw bad();
    return [7, first, text, n, left, next];
  }
  // A boolean: `Array.isArray` would make the items `any`.
  const isArray: boolean = Array.isArray(row);
  if (!isArray) throw bad();
  const idIn = (ref: Json | undefined) => idOf(ref, batch);
  /** Throws if the row has more than `length` items. */
  const upTo = (length: number) => {
    if (row.length > length) throw bad();
  };
  const [tag, second, a, b] = row;
  switch (tag) {
    case 7: {
      const isBack = typeof second === "number";
      const list = isBack ? a : second;
      if (isList(list) ? list.length === 0 : isBack) throw bad();
      upTo(isBack ? 3 : b === undefined ? 3 : 4);
      const isIds = isList(list) && typeof list[0] !== "string";
      const nodes = isIds
        ? readNodes(list, index, batch)
        : readTypes(list, index, batch);
      if (isBack) return [0, nodes, 0, 0, 0, count(second, 1)];
      // The links of `crdt()` name nodes by session and clock (see
      // `seq.ts`): a node of another id cannot be in its documents.
      for (const [id] of nodes) own(id);
      if (!isIds) batch.counted = nodes.at(-1)![0];
      if (!isList(a)) return [0, nodes, idIn(b), idIn(a), 0];
      if (a.length > 2 || b !== undefined) throw bad();
      const prev = a.length > 1 && own(idIn(a[1]));
      return [0, nodes, 0, prev || 0, own(idIn(a[0]))];
    }
    case 8:
      upTo(4);
      return [8, own(idIn(second)), idIn(a), count(b)];
    case 3: {
      // The lives of the values of the state patch.
      const lives: [string, number][] = [];
      for (let i = 1; i < row.length; i += 2)
        lives.push([own(idIn(row[i])), count(row[i + 1], 1)]);
      if (!lives[0]) throw bad();
      return [3, lives];
    }
  }
  let session = "";
  /** The id of `ref`, as the row writes it. */
  const read = (ref: Json | undefined) => {
    if (typeof ref !== "string") return own(idIn(ref));
    if (ref.startsWith(".")) return own(session + ref);
    session = ref.slice(0, ref.lastIndexOf("."));
    return own(ref);
  };
  const readItems = (list: Json | undefined) => {
    if (!isList(list)) return [[read(list), 1] as [string, number]];
    const items: [string, number][] = [];
    for (let i = 0; i < list.length; i += 2)
      items.push([read(list[i]), count(list[i + 1] ?? 1, 1)]);
    if (items.length === 0) throw bad();
    return items;
  };
  if (tag === 11) {
    upTo(3);
    const items = readItems(second);
    if (!isList(a) || a.length !== items.length) throw bad();
    return [11, items, a.map((id) => (id === 0 ? 0 : read(id)))];
  }
  // A move (see the format above): 9, or less than 0.
  const kind = tag === 9 ? 0 : -count(tag, -3);
  if (tag === 0 || kind < 0) throw bad();
  const rest = row.slice(1);
  const items = readItems(rest.shift());
  let place: CrdtMove[2] = 0;
  if (kind !== 1) {
    const where = rest.shift();
    if (isList(where)) {
      const [node, key, more] = where;
      if (more !== undefined || kind > 0) throw bad();
      const at = node === 0 ? 0 : read(node);
      if (key === undefined) place = [at];
      else if (key !== 0 && typeof key !== "string") throw bad();
      else place = [at, keyIn(key || undefined, batch, index)];
    } else place = read(where);
  }
  const next = kind & 1 ? read(rest.shift()) : 0;
  const staying = rest.shift();
  const isStamped = rest.length > 0;
  const usual = usualPlace(items);
  const stays: CrdtMove[5] = [];
  if (isList(staying))
    for (let i = 0; i < staying.length; i += 2) {
      const at = staying[i + 1];
      stays.push([read(staying[i]), at === 0 ? usual : read(at)]);
    }
  else if (staying !== undefined && !(staying === 0 && isStamped))
    stays.push([read(staying), usual]);
  const stamp = isStamped ? read(rest.shift()) : nextId(batch);
  if (rest.length > 0) throw bad();
  batch.next = idAfter(own(stamp), lengthOf(items));
  if (clockOf(batch.next) < 0) throw bad();
  batch.counted = undefined;
  return [9, items, place, next, kind === 2, stays, stamp];
}

/**
 * The draft that a batch (see the format above) stands for. It throws on a
 * batch that does not follow the format, before anything is applied.
 *
 * @internal Exported for tests as `_INTERNAL_decodeCrdtOperations`.
 */
export function decodeCrdtOperations(operations: Operations): CrdtDraft {
  const [mark] = operations;
  if (typeof mark !== "string") throw invalid("they have no head");
  // An inverse reads as a batch (see the format above).
  const head = isInverse(operations) ? mark.slice(INVERSE.length) : mark;
  const batch = batchOf(tickOf(head));
  const read = (row: Parameters<typeof readRow>[0], index: number) => {
    const op = readRow(row, index, batch);
    if (op[0] === 11 && mark === head) throw invalid("they undo a move");
    return op;
  };
  // One row without its brackets, or left out: the head alone deletes its
  // item (see the format above).
  if (isFlat(operations))
    return [
      // The lives of the state patch are no batch without it.
      [read(operations[1] === PATCH ? "" : operations.slice(1), 1)],
      new Map(),
    ];
  if (operations.length === 1 && head !== "")
    return [[read([8, 1], 1)], new Map()];
  const ordered: CrdtOperation[] = [];
  let patch: StatePatch = new Map();
  for (let i = 1; i < operations.length; i++) {
    const row = operations[i]!;
    if (i === operations.length - 1 && isRow(row) && row[0] === PATCH)
      patch = readPatch(row, batch);
    else ordered.push(read(row, i));
  }
  // A life of what the batch gives no value would only make it wait.
  for (const op of ordered)
    if (op[0] === 3 && op[1].some(([id]) => !patch.has(id)))
      throw invalid("they have the life of a value that they do not set");
  return [ordered, patch];
}
