import type { Operations, StatePatch } from "../../operations.js";
import type {
  CrdtDraft,
  CrdtInsertLetters,
  CrdtOperation,
  CrdtRow,
  ItemLink,
  LongJson,
  SeqRef,
} from "./types.js";
import type { Json } from "../../types.js";
import { clockAt, numberToBase64 } from "../../idGenerator.js";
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
  isList,
  isRow,
  keyIn,
  nextId,
  nodeOf,
  nodesOf,
  patchRowOf,
  readNodes,
  readPatch,
  readTypes,
  refIn,
  refOf,
  textIn,
  textRefOf,
  trimmed,
  typesOf,
} from "../../wire.js";

// How the operations of `crdt()` travel: the format of `../../wire.ts`, with
// rows of its own (see `types.ts`). For example, a bold letter typed in the
// middle of a text node:
//
//   ["P9EkhUALr.5",[7,["2l","2l"],-6],"@1,t|j",[9,-3,0,[2],6],[3,"format",1]]
//    head           two new nodes      "j" in   3 letters from   node 1 is
//                   after node -6      the text -3 go to the     bold
//                                      t of     start of the
//                                      node 1   text t of node 2
//
// | Nº     | Operation      | What it carries       |
// | ------ | -------------- | --------------------- |
// |  3     | set state      | node, key, value, …   |
// |  7     | insert nodes   | nodes, prev or parent |
// | string | insert letters | prev or text, letters |
// |  8     | delete         | start, end, life      |
// |  9     | move           | links, stamp          |
// | 10     | load           | a stored document     |
//
// No other number is an operation: the ones of `ordered()` (0 to 6), which
// `crdt()` had with other rows before its release, throw and are not misread.
//
// The nodes of an insert and the state patch are as in `../../wire.ts`. A
// delete and a move are the same for nodes and letters: they name items.
//
// - New nodes go after `prev`: `[7, nodes, prev]`, or at the start of `parent`:
//   `[7, nodes, 0, parent]`.
// - An insert of letters is a string row, as in `../../wire.ts`, but it names
//   only the letter that its letters hang from: `"prev|text"` after it,
//   `"next@|text"` before it, or `"@node,key|text"` in an empty text.
// - What comes back (an undo) says which life it is, not where: it is where it
//   was. Nodes are `[7, life, nodes]`, with `nodes` as `[node, type]` (their
//   values are in the state patch), and letters `"N+life>|text"`.
// - A delete names its first and last item, and the life that they end, if it
//   is not 0. So does the state patch, for its nodes that were there before the
//   batch: a row before it, `[3, node, life, ...]`.
// - A move has a link for each piece that it moves (see `ItemLink`): `[item,
//   parent, to, flags, slot, real]`: the first of its items, the item they hang
//   from (`0` for the start), where it goes, a node for its children or
//   `[node, key]` for a text (`0` for the root, `[node]` for the key the batch
//   named last), and where among the ones there. `flags` is `before + 2 ×
//   length`, where `length` is `0` for one item, `1` for the ones up to the
//   item of the link before it in the row (see `gapOf`), or else how many. A
//   repair (it has `real`) or a `low` that is not the usual one writes
//   `-1 - (before + 2 × low + 4 × repair + 8 × own + 16 × length)`, a negative
//   number. A repair mostly takes the slot of the first item that moves, the
//   one that it hung from: it writes its own `slot` only if `own`. The last
//   link leaves out its brackets: `[9, [item, parent], item, parent, to]`.
// - A move names the session of an item only if it is not the one that it named
//   last: `[9, "Zk7qXv2Lp.4", ".3"]` hangs the item 4 of one from its item 3.
// - A move takes an id too, its stamp: the next one of the count, unless the
//   row starts with it: `[9, stamp, [item, parent], ...]`, where one link alone
//   has its brackets. An undo that is stored has `""` there: it takes its stamp
//   when it is applied. Its links take the ids after it, one each: all of them
//   are of the same edit (see "Links" in `seq.ts`).
// - The clocks of a session are one after the other, but for the ones that its
//   replica left out: a new id is newer than all that it has (see `CrdtIds`).
//   A head after some says how many, for the batch to wait for the one before
//   it of its session: `"P9EkhUALr.5,2"` comes after the one that ends at clock
//   2, and `"P9EkhUALr.5,"` is the first one. A batch that only deletes has no
//   tick, and says nothing.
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

/**
 * The head of a batch of tick `id`, of clock `c`, when the batch before it of
 * its session ended before the clock `from` (see the format above).
 */
export const joinHead = (id: string, c: number, from: number | undefined) =>
  c === (from ?? 0)
    ? id
    : `${id},${from === undefined ? "" : numberToBase64(c - from)}`;

/** The id of the tick of `head`. */
export function tickOf(head: string) {
  const comma = head.indexOf(",");
  return comma < 0 ? head : head.slice(0, comma);
}

/**
 * How many clocks are between the tick of `head` and the batch before it of its
 * session: up to its start without one, and less than 0 if it does not say it
 * well.
 */
export function gapIn(head: string) {
  const comma = head.indexOf(",");
  if (comma < 0) return 0;
  const gap = head.slice(comma + 1);
  return gap === "" ? clockOf(tickOf(head)) : clockAt(`-.${gap}`, 1);
}

/** What the head of an inverse starts with (see the format above). */
export const INVERSE = "~";

/** `operations` of an inverse, with its mark (see the format above). */
export function markInverse([head, ...rows]: Operations): Operations {
  return [`${INVERSE}${head}`, ...rows];
}

/** The operations of a load (see the format above). */
export const encodeLoad = (json: readonly unknown[]): Operations => [
  "=",
  10,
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
    const part = first[0]!;
    return "item" in part ? part.item : part[0];
  }
  // The root can have an id of its own.
  for (const id of patch.keys()) if (clockOf(id) >= 0) return id;
  return "";
}

/** An insert of letters as a row (see the format above). */
function letterRowOf(op: CrdtInsertLetters, batch: Batch) {
  const [, start, text, life, place, isBefore] = op;
  // Where its letters start, if not where expected, and which life it is.
  let row =
    start === nextId(batch) && life === 0
      ? ""
      : `${refOf(start, batch)}${life > 0 ? `+${life}` : ""}>`;
  if (typeof place === "object") {
    // A key is left out when it is the last one that the batch named.
    const [node, key = ""] = place;
    row += `@${textRefOf([node, key], batch).join()}`;
  } else if (place !== 0) row += `${refOf(place, batch)}${isBefore ? "@" : ""}`;
  // Else they come back where their marks are.
  batch.next = idAfter(start, text.length);
  return `${row}|${text}`;
}

/** A sequence as a row names it (see the format above). */
const seqRefOf = ([node, key]: SeqRef, batch: Batch) =>
  key === undefined ? refOf(node, batch) : textRefOf([node, key], batch);

/** Whether a link goes to the end, if its flags do not say it: letters do. */
const isLowByDefault = ([, key]: SeqRef, parent: string | 0, before: boolean) =>
  key !== undefined && parent !== 0 && !before;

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
      return [7, nodes, ...refs(op[3], op[3] ? 0 : op[2])];
    }
    case 8:
      // The inverse of what is typed: without `refs`, for its speed.
      return [8, refOf(op[1], batch), refOf(op[2], batch), op[3]];
    case 9: {
      const top = op[1].find(({ real }) => real === undefined)?.item;
      let session = "";
      /** `ref` without its session, if it is the last one (see above). */
      const short = (ref: Json): Json => {
        if (isList(ref)) return [short(ref[0]!), ...ref.slice(1)];
        if (typeof ref !== "string") return ref;
        const dot = ref.lastIndexOf(".");
        const last = session;
        session = ref.slice(0, dot);
        return session === last ? ref.slice(dot) : ref;
      };
      const stamp = op[2];
      const row: Json[] =
        stamp === nextId(batch) ? [] : [short(refOf(stamp, batch))];
      const links = op[1].map((link, i): Json[] => {
        const { to, item, before, low, real } = link;
        const isOwn = real === undefined || link.slot !== top;
        const size =
          link.length === 1
            ? 0
            : gapOf(item, op[1][i - 1]?.item) === link.length
              ? 1
              : link.length;
        const flags =
          (before ? 1 : 0) +
          (low === isLowByDefault(to, link.parent, before) ? 0 : 2) +
          (real === undefined ? 0 : isOwn ? 12 : 4);
        const names = [
          ...refs(item, link.parent),
          seqRefOf(to, batch),
          flags > 1 ? -1 - flags - size * 16 : flags + size * 2,
          ...refs(isOwn ? link.slot : 0, real ?? 0),
        ];
        return trimmed(names.map(short));
      });
      if (stamp !== "") batch.next = idAfter(stamp, links.length);
      const last = links.pop()!;
      // One link after a stamp would read as one without it.
      if (row.length > 0 && links.length === 0) return [9, ...row, last];
      return [9, ...row, ...links, ...last];
    }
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
  const own = (id: string) => {
    if (clockOf(id) < 0)
      throw invalid(`its row ${index} names '${id}', not a session.clock`);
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
    const bar = row.indexOf("|");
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
    let place: CrdtInsertLetters[4] = 0;
    if (letter) place = own(refIn(letter, batch, index));
    else if (node)
      place = [
        node === "0" ? 0 : refIn(node, batch, index),
        keyIn(key, batch, index),
      ];
    // New letters say where they go, and the ones that come back do not: they
    // are where their marks are.
    if (letter ? node || n > 0 : at < 0 ? n === 0 : !node || n > 0) throw bad();
    return [7, first, text, n, place, letter !== "" && at >= 0];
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
      return [0, nodes, idIn(b), idIn(a), 0];
    }
    case 8:
      upTo(4);
      return [8, own(nodeOf(second, batch)), idIn(a), count(b)];
    case 3: {
      // The lives of the values of the state patch.
      const lives: [string, number][] = [];
      for (let i = 1; i < row.length; i += 2)
        lives.push([own(nodeOf(row[i], batch)), count(row[i + 1], 1)]);
      return [3, lives];
    }
    case 9: {
      let session = "";
      /** `ref` with its session (see the format above). */
      const whole = (ref: Json | undefined): Json | undefined => {
        if (isList(ref)) return [whole(ref[0]) ?? 0, ...ref.slice(1)];
        if (typeof ref !== "string") return ref;
        if (ref.startsWith(".")) return session + ref;
        session = ref.slice(0, ref.lastIndexOf("."));
        return ref;
      };
      // Its stamp, before the list of a link.
      const hasStamp = !isList(second) && isList(a);
      const written = hasStamp ? whole(second) : undefined;
      let from = hasStamp ? 2 : 1;
      const links: ItemLink[] = [];
      while (from < row.length || links.length === 0) {
        const next = row[from++];
        // The last one has no brackets.
        const short = isList(next) ? next : row.slice(from - 1);
        if (short !== next) from = row.length;
        const link = short.map(whole);
        if (link.length > 6) throw bad();
        const to: SeqRef = isList(link[2])
          ? textIn(link[2], batch, index)
          : [idIn(link[2])];
        const code = count(link[3], -Infinity);
        // As the rare form writes them (see the format above).
        const flags = code < 0 ? -1 - code : code * 8 - (code % 2) * 7;
        const size = Math.floor(flags / 16);
        const item = own(nodeOf(link[0], batch));
        const parent = idIn(link[1]);
        const before = (flags & 1) > 0;
        links.push({
          to,
          item,
          length: (size === 1 ? gapOf(item, links.at(-1)?.item) : size) || 1,
          parent,
          before,
          low: (flags & 2) > 0 !== isLowByDefault(to, parent, before),
          slot: (flags & 12) === 4 ? "" : idIn(link[4]),
          real: (flags & 4) > 0 ? idIn(link[5]) : undefined,
        });
      }
      const top = links.find(({ real }) => real === undefined);
      for (const link of links)
        if (link.slot === "") {
          if (!top) throw bad();
          link.slot = top.item;
        }
      if (written === "") return [9, links, ""];
      const stamp = own(hasStamp ? nodeOf(written, batch) : nextId(batch));
      batch.next = idAfter(stamp, links.length);
      batch.counted = undefined;
      return [9, links, stamp];
    }
  }
  throw bad();
}

/**
 * The items from `item` to the one right before `next`, if both are of a
 * session and `next` comes after it there; else 0. The items of a link can go
 * right up to the item of the link before it (the bold letters of a split of a
 * text node, before the rest of it).
 */
function gapOf(item: string, next = "") {
  const dot = item.lastIndexOf(".");
  return next.startsWith(item.slice(0, dot + 1))
    ? Math.max(0, clockAt(next, dot) - clockAt(item, dot))
    : 0;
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
  // One row without its brackets, or left out: the head alone deletes its
  // item (see the format above).
  if (isFlat(operations))
    return [[readRow(operations.slice(1), 1, batch)], new Map()];
  if (operations.length === 1 && head !== "")
    return [[readRow([8, 1], 1, batch)], new Map()];
  const ordered: CrdtOperation[] = [];
  let patch: StatePatch = new Map();
  for (let i = 1; i < operations.length; i++) {
    const row = operations[i]!;
    if (i === operations.length - 1 && isRow(row) && row[0] === PATCH)
      patch = readPatch(row, batch);
    else ordered.push(readRow(row, i, batch));
  }
  return [ordered, patch];
}
