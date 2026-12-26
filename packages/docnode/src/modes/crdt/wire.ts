import type { Operations, StatePatch } from "../../operations.js";
import type {
  CrdtDraft,
  CrdtInsertLetters,
  CrdtMove,
  CrdtOperation,
  CrdtRow,
  ItemLink,
  LongJson,
  SeqRef,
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
//   ["P9EkhUALr.5",[7,["2l","2l"],-6],"@1,t|j",[9,-3,0,[2],4],[3,"format",1]]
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
// - A move has a link for each piece that it moves (see `ItemLink`), and its
//   ids, one for each link, are the next ones of the count. The row has the last
//   link first, as each mostly says something about the one before it: `item,
//   parent, place`, the first of its items, the item they hang from (`0` for the
//   start), and where they go. It leaves out what is as usual:
//   - The links one after the other that are the same but for their items are
//     one group, with a list of items: `[a, b], parent, place`. It is `[[a, b]]`
//     if it is not the first group, or it would read as a place.
//   - `place` is `node, key, code, slot, real`, without its last zeros: the
//     children of a node, or its text if there is a key. It is a list, but for
//     a move of one link alone: `[9, item, parent, node]`. The node is `""` for
//     the same place as the link before it in the row, or the root for the first
//     one. So it is without a place.
//   - A place without a key has the one of the link before it: none for the
//     first one. With `[node]` it has the key that the batch named last, and
//     with the key `null` it has none.
//   - An id leaves out its session if it is the one that the row named last:
//     `[9, "Zk7qXv2Lp.4", ".3"]` hangs the item 4 of one from its item 3.
//   - The first group of a chain hangs from the last item of the row and goes
//     where that one does: it has only its items, and the group after it needs
//     no double list. "A goes after B, which stays" is `[-7, A, B, parent]`.
// - What is usual depends on what the move is, which its tag says (see `IS_BACK`
//   and `IS_REDO`): `-(kind + 7)` for a chain, `-(kind + 3)` for several links,
//   and `-kind` for one, with `9` for `0`. With 20 less, its ids are not the
//   next ones: the row starts with the first of them, or with `""` in an undo
//   that is stored, which takes them when it is applied.
//   - What really moves is applied last, and what is a repair (it has `real`)
//     before it. So the first group really moves, and the ones that hang from
//     the same and go to the same place as the link before them, but in a chain.
//     If the repairs are last, only the last group really moves.
//   - What really moves is the newest there, a slot of `0`, and a repair takes
//     the slot of the first item that really moves, the one that it hung from.
//     In an undo each one has the slot that it had, its own.
//   - What really moves goes `low` if it is letters after another one, but not
//     in an undo.
// - `code` is `before + 2 × (length - 1)`, or `-1 - flags - 16 × (length - 1)`,
//   with `flags` as `before + 2 × low + 4 × repair + 8 × newest`, if it has one
//   of the last three: `low` and `repair` say that it is not as usual, and
//   `newest` that its slot is `0` and that is not usual. Another slot is written.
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

/** The id of the tick of `head`. */
export function tickOf(head: string) {
  const comma = head.indexOf(",");
  return comma < 0 ? head : head.slice(0, comma);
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

/**
 * What a move is, in its tag (see the format above): one that puts back what
 * another one took, whose real links go before the repairs, and one that makes
 * a move again. Both: a new move whose first link is real and its last is not.
 */
const IS_BACK = 1;
const IS_REDO = 2;

/** The first item of `links` that really moves: repairs take its slot. */
const topOf = (links: readonly ItemLink[]) =>
  links.find(({ real }) => real === undefined)?.item ?? 0;

/**
 * The slot of `link`, the `i`th of `count` of a move whose first id is `stamp`,
 * if its row does not say it (see the format above).
 */
function usualSlot(
  kind: number,
  { item, real }: ItemLink,
  i: number,
  count: number,
  stamp: string,
  top: string | 0,
) {
  if (kind === IS_BACK) return item;
  if (real !== undefined) return top;
  // Its id in the move that it makes again, before the ones of the undo.
  return kind === IS_REDO ? idAfter(stamp, i - 2 * count) : 0;
}

/** Whether a link goes to the end if its row does not say it: letters do. */
const isUsuallyLow = (kind: number, { to, parent, before, real }: ItemLink) =>
  kind !== IS_BACK &&
  real === undefined &&
  to[1] !== undefined &&
  parent !== 0 &&
  !before;

/** Whether two sequences are the same one. */
export const isSameRef = (a: SeqRef, b: SeqRef) =>
  a[0] === b[0] && a[1] === b[1];

/** A move as a row of a batch (see the format above). */
function moveRowOf(
  [, links, stamp]: CrdtMove,
  batch: Batch,
): [number, ...Json[]] {
  const count = links.length;
  const first = links[0]!;
  const last = links[count - 1]!;
  const top = topOf(links);
  const kind =
    first.real === undefined && first.slot === first.item
      ? IS_BACK
      : first.real === undefined && last.real !== undefined
        ? IS_BACK + IS_REDO
        : clockOf(stamp) >= 2 * count &&
            last.slot === idAfter(stamp, -1 - count)
          ? IS_REDO
          : 0;
  let session = "";
  /** `id` as the row writes it, without the session that it named last. */
  const ref = (id: string | 0 = 0) => {
    const whole = refOf(id, batch);
    if (typeof whole !== "string") return whole;
    const dot = whole.lastIndexOf(".");
    if (whole.slice(0, dot) === session) return whole.slice(dot);
    session = whole.slice(0, dot);
    return whole;
  };
  const row: Json[] = [];
  const isStamped = stamp !== nextId(batch);
  if (isStamped) row.push(ref(stamp));
  if (stamp) batch.next = idAfter(stamp, count);

  const slots = links.map((link, i) =>
    link.slot === usualSlot(kind, link, i, count, stamp, top)
      ? undefined
      : link.slot,
  );
  /** What the links of a group have the same (see the format above). */
  const same = (i: number) =>
    JSON.stringify([{ ...links[i]!, item: 0 }, slots[i]]);
  let isChain = false;
  let isOpen = true;
  let to: SeqRef = [0];
  for (let i = count - 1; i >= 0; ) {
    const link = links[i]!;
    const { to: at, item, length, parent, before, low, real } = link;
    const slot = slots[i];
    const isFirst = i === count - 1;
    const items = [ref(item)];
    // Their parents first, which are quick to compare.
    while (--i >= 0 && links[i]!.parent === parent && same(i) === same(i + 1))
      items.push(ref(links[i]!.item));
    row.push(items.length === 1 ? items[0]! : isOpen ? items : [items]);
    const isRepair = real !== undefined;
    const isSame = isSameRef(at, to);
    const flags =
      (before ? 1 : 0) +
      (low === isUsuallyLow(kind, link) ? 0 : 2) +
      (isRepair ===
      (kind & IS_BACK
        ? i < 0
        : isFirst || (isSame && !isChain && parent === last.parent))
        ? 4
        : 0) +
      (slot === 0 ? 8 : 0);
    const size = length - 1;
    const code = flags > 1 ? -1 - flags - size * 16 : flags + size * 2;
    const [node, key] = at;
    const isPlain = !code && !slot && !real;
    // It hangs from the last item of the row, and says no more: a chain.
    isOpen =
      isFirst && isPlain && first.item === parent && isSameRef(first.to, at);
    if (isOpen) {
      isChain = true;
      continue;
    }
    row.push(ref(parent));
    if (isSame && isPlain) continue;
    const where: Json[] =
      isSame && node !== 0
        ? [""]
        : key === to[1]
          ? [ref(node)]
          : key === batch.key
            ? [[ref(node)]]
            : [ref(node), key ?? null];
    to = at;
    const place = [...where, code, ref(slot), ref(real)];
    while (place.at(-1) === 0) place.pop();
    if (count > 1) row.push(place);
    else row.push(...place);
  }
  // As the last link applied, which another row can go on from.
  batch.key = last.to[1] ?? batch.key;
  const tag = kind + (count === 1 ? 0 : isChain ? 7 : 3) + (isStamped ? 20 : 0);
  return [-tag || 9, ...row];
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
      return [7, nodes, ...refs(op[3], op[3] ? 0 : op[2])];
    }
    case 8:
      // The inverse of what is typed: without `refs`, for its speed.
      return [8, refOf(op[1], batch), refOf(op[2], batch), op[3]];
    case 9:
      return moveRowOf(op, batch);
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
  // A move (see the format above): 9, or less than 0. All that the row says is
  // read, also where it has no use, for it to throw.
  let shape = tag === 9 ? 0 : -count(tag, -30);
  const isStamped = shape > 19;
  shape %= 20;
  if (tag === 0 || shape < 0 || shape > 10) throw bad();
  const kind = shape < 3 ? shape : (shape - 3) % 4;
  let session = "";
  /** The id of `ref`, as the row writes it. */
  const read = (ref: Json | undefined) => {
    if (typeof ref !== "string") return idIn(ref);
    if (ref.startsWith(".")) return own(session + ref);
    session = ref.slice(0, ref.lastIndexOf("."));
    return own(ref);
  };
  /** What a list of one item has, or what is not a list. */
  const only = (part: Json | undefined) => {
    if (!isList(part)) return part;
    if (part.length !== 1) throw bad();
    return part[0];
  };
  let from = isStamped ? 2 : 1;
  const stamp =
    isStamped && second === ""
      ? ""
      : own(isStamped ? read(second) : nextId(batch));
  const links: ItemLink[] = [];
  let to: SeqRef = [0];
  let isOpen = true;
  do {
    const isFirst = links.length === 0;
    const next = row[from++];
    // Several items, but for the first ones of the row, are in one more list.
    const items = isOpen ? next : only(next);
    const ids = (isList(items) ? items : [items]).map((ref) => own(read(ref)));
    isOpen = isFirst && shape > 6;
    const parent = isOpen ? "" : read(row[from++]);
    let place: readonly (Json | undefined)[] = [""];
    const more = row[from];
    if (shape < 3) {
      if (from < row.length) place = row.slice(from);
      from = row.length;
    } else if (
      !isOpen &&
      isList(more) &&
      !(isList(more[0]) && more[0].length > 1)
    ) {
      place = more;
      from++;
    }
    const was = to;
    const [node, key] = place;
    // Its key, or `null` for a node after a text.
    const isNamed = typeof key === "string" || key === null;
    // One that says no other goes where the link before it does.
    if (node !== "" || isNamed) {
      const own = isNamed ? key : isList(node) ? batch.key : to[1];
      const at = read(only(node));
      to = typeof own === "string" ? [at, own] : [at];
    }
    const [rare, slot, last, extra] = place.slice(isNamed ? 2 : 1);
    if (extra !== undefined || !ids[0]) throw bad();
    let flags = count(rare, -Infinity);
    // As the rare form writes them (see the format above).
    flags = flags < 0 ? -1 - flags : flags * 8 - (flags % 2) * 7;
    const before = (flags & 1) > 0;
    const isReal =
      isFirst || (parent === links[0]!.parent && isSameRef(to, was));
    const isRepair =
      (kind & IS_BACK ? from < row.length : !isReal) !== (flags & 4) > 0;
    const isNewest = (flags & 8) > 0;
    const where = read(slot);
    const real = read(last);
    if ((isNewest && where) || (!isRepair && real)) throw bad();
    for (const item of ids)
      links.push({
        to,
        item,
        length: Math.floor(flags / 16) + 1,
        parent,
        before,
        // As it is, or the other way round (see below).
        low: (flags & 2) > 0,
        // "" for the usual one (see below).
        slot: isNewest ? 0 : where || "",
        real: isRepair ? real : undefined,
      });
  } while (from < row.length);
  links.reverse();
  const size = links.length;
  const end = links[0]!;
  if (
    end.parent === "" ||
    size < 2 !== shape < 3 ||
    (kind === IS_REDO && !(clockOf(stamp) >= 2 * size))
  )
    throw bad();
  const top = topOf(links);
  links.forEach((link, i) => {
    // The ones of a chain hang from the last item of the row.
    if (link.parent === "") {
      link.to = end.to;
      link.parent = end.item;
    }
    link.low = link.low !== isUsuallyLow(kind, link);
    if (link.slot === "")
      link.slot = usualSlot(kind, link, i, size, stamp, top);
  });
  if (stamp) batch.next = idAfter(stamp, size);
  // As the last link applied, which another row can go on from.
  batch.key = links[size - 1]!.to[1] ?? batch.key;
  batch.counted = undefined;
  return [9, links, stamp];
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
    return [
      // The lives of the state patch are no batch without it.
      [readRow(operations[1] === PATCH ? "" : operations.slice(1), 1, batch)],
      new Map(),
    ];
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
  // A life of what the batch gives no value would only make it wait.
  for (const op of ordered)
    if (op[0] === 3 && op[1].some(([id]) => !patch.has(id)))
      throw invalid("they have the life of a value that they do not set");
  return [ordered, patch];
}
