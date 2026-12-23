import type { Operations, StatePatch } from "../../operations.js";
import type {
  CrdtDraft,
  CrdtInsertLetters,
  CrdtOperation,
  CrdtRow,
  LetterLink,
} from "./types.js";
import type { Json } from "../../types.js";
import { clockAt } from "../../idGenerator.js";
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

// How the operations of `crdt()` travel: the format of `../../wire.ts`, with other
// rows of letters (see `types.ts`). For example, a bold letter typed in
// the middle of a text node:
//
//   ["P9EkhUALr.vCp",[0,"2l",-9,-7],"@1,t|j",[6,[2],-4,0,8],[3,"format",1]]
//    head             two new nodes  "j" in   the rest of     node 1 is
//                     after node -7  node 1   the text t of   bold
//                     of node -9     (text t) node -7, its 5
//                                             letters from -4,
//                                             goes to node 2
//
// | Nº | Operation      | What it carries                |
// | -- | -------------- | ------------------------------ |
// |  0 | insert nodes   | nodes, parent, prev, next      |
// |  1 | delete nodes   | start, end, life               |
// |  3 | set state      | node, key, value, …            |
// |  4 | move nodes     | nodes, parent, prev, next      |
// |  5 | delete letters | start, end, life               |
// |  6 | move letters   | links, stamp                   |
//
// The rows of nodes and the state patch are as in `../../wire.ts`, but for nodes
// that came back (see "Nodes" in `nodes.ts`). The others:
//
// - Nodes that come back (an undo) say which life it is, not where: they are
//   where they were. `[0, life, nodes]`, with `nodes` as `[node, type]`: their
//   values are in the state patch, and their letters in rows of their own.
// - Deletes of nodes (`1`) name the life that they end, if it is not 0. So
//   does the state patch, for its nodes that were there before the batch: a
//   row before it, `[3, node, life, ...]`.
// - An insert of letters is a string row, as in `../../wire.ts`, but it names
//   only the letter that its letters hang from: `"prev|text"` after it,
//   `"next@|text"` before it, or `"@node,key|text"` in an empty text.
// - Letters that come back (an undo) say which life it is: `"N+life>|text"`
//   where their marks are, `"N+life>@node,key|text"` at the start of a text.
// - Deletes (`5`) name their letters, and the life that they end.
// - Moves of nodes, each right after the one before it (the first where the
//   row says), are one row: `[4, [node, node, ...], parent, prev, next]`. One
//   node goes without its list: `[4, node, parent, prev, next]`.
// - A move of letters has a link for each piece of letters it moves (see
//   `LetterLink`): `[text, letter, parent, flags, slot, real]`, the text they
//   go to as `[node, key]` (`0` for the root, `[node]` for the key the batch
//   named last), the first of its letters, the letter they hang from (`0` for
//   the start of the text), and where among the ones there. `flags` is
//   `before + 2 × length`, `length` the letters from `letter` on, of its
//   session with clocks one after the other. A repair (it has `real`) or a
//   `low` that is not the usual one writes `-1 - (before + 2 × low + 4 ×
//   repair + 8 × length)`, a negative number. A move of one link leaves out
//   its brackets: `[6, text, letter, parent, flags, slot, real]`.
// - A link whose letters reach the letter of the link before it in the row
//   leaves out its length (`0`, see `gapOf`).
// - A move of letters takes an id too, its stamp: the next one of the count,
//   unless the row has it at its end. An undo that is stored has `""` there:
//   it takes its stamp when it is applied. Its links take the ids after it,
//   one each: all of them are of the same edit (see "Links" in
//   `text.ts`).
// - A batch of one row that is not a state patch is written without the
//   row's brackets. A delete of the head's node alone is `[head, 1]`, and of
//   the head's letter alone `[head]`.
// - The inverse of a transaction (`ChangeEvent.inverseOperations`) is no
//   batch: only the undo manager undoes, with a new edit of this replica.
//   Its head starts with `~` (`INVERSE`), which no session has, and
//   `applyOperations` refuses it. Without it, the inverse of a delete would
//   be the same as the insert it undoes, which a replica skips as applied.

/** What the head of an inverse starts with (see the format above). */
export const INVERSE = "~";

/** `operations` of an inverse, with its mark (see the format above). */
export function markInverse([head, ...rows]: Operations): Operations {
  return [`${INVERSE}${head}`, ...rows];
}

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
    return "letter" in part ? part.letter : part[0];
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
  if (typeof place === "object")
    // A key is left out when it is the last one that the batch named.
    row += `@${textRefOf(place, batch).join()}`;
  else if (place !== 0) row += `${refOf(place, batch)}${isBefore ? "@" : ""}`;
  // Else they come back where their marks are.
  batch.next = idAfter(start, text.length);
  return `${row}|${text}`;
}

/** Whether a link goes to the end, if its flags do not say it. */
const isLowByDefault = (parent: string | 0, before: boolean) =>
  parent !== 0 && !before;

/** An operation as a row of a batch (see the format above). */
function rowOf(
  op: Exclude<CrdtOperation, CrdtInsertLetters>,
  batch: Batch,
): CrdtRow {
  const refs = (...ids: (string | 0)[]) => ids.map((id) => refOf(id, batch));
  switch (op[0]) {
    case 0: {
      const list = op[1];
      if (op[5]) return [0, op[5], nodesOf(list, batch)];
      const isTypes = isCounted(list, nextId(batch));
      const nodes = isTypes ? typesOf(list) : nodesOf(list, batch);
      if (isTypes) batch.counted = list.at(-1)![0];
      return [0, nodes, ...refs(op[2], op[3], op[4])];
    }
    case 2:
      return [4, ...refs(op[1], op[3], op[4], op[5])];
    case 3:
      return [3, ...op[1].flatMap(([id, life]) => [refOf(id, batch), life])];
    case 9: {
      const links = op[1].map((link, i): Json[] => {
        const { letter, before, low, real } = link;
        // A length that reaches the letter of the link before is left out.
        const length =
          gapOf(letter, op[1][i - 1]?.letter) === link.length ? 0 : link.length;
        const flags =
          (before ? 1 : 0) +
          (low === isLowByDefault(link.parent, before) ? 0 : 2) +
          (real === undefined ? 0 : 4);
        return trimmed([
          textRefOf(link.text, batch),
          ...refs(letter, link.parent),
          flags > 1 ? -1 - flags - length * 8 : flags + length * 2,
          ...refs(link.slot, real ?? 0),
        ]);
      });
      const stamp = op[2];
      // The stamp, if it is not the next id of the count.
      const written =
        stamp === nextId(batch) ? 0 : stamp && refOf(stamp, batch);
      if (stamp !== "") batch.next = idAfter(stamp, links.length);
      return links.length === 1 && written === 0
        ? [6, ...links[0]!]
        : [6, links, written];
    }
    default:
      return [op[0] === 1 ? 1 : 5, ...refs(op[1], op[2]), op[3] ?? 0];
  }
}

/**
 * A draft as it travels (see the format above). A batch that is sent has the
 * id of the edit's tick as its `head`, which it took even if it took no
 * other (see `nodes.ts`).
 */
export function encodeCrdtOperations(
  draft: CrdtDraft,
  head = headOf(draft),
): Operations {
  const batch = batchOf(head);
  const patch = patchRowOf(draft[1], batch);
  const rows: (string | CrdtRow)[] = [];
  const [ordered] = draft;
  for (let i = 0; i < ordered.length; i++) {
    let op = ordered[i]!;
    if (op[0] === 7) {
      rows.push(letterRowOf(op, batch));
      continue;
    }
    const [tag, first, ...rest] = rowOf(op, batch);
    // Moves of nodes one after the other (see the format above).
    const chain = [first!];
    for (let next = ordered[i + 1]; next; next = ordered[++i + 1]) {
      if (op[0] !== 2 || next[0] !== 2 || next[3] !== op[3]) break;
      if (next[4] !== op[1] || next[5] !== 0) break;
      chain.push(refOf(next[1], batch));
      op = next;
    }
    const row: [CrdtRow[0], ...Json[]] = [
      tag,
      chain.length > 1 ? chain : first!,
      ...rest,
    ];
    rows.push(trimmed(row));
  }
  const [row] = rows;
  if (patch) return [head, ...rows, patch];
  // One row without its brackets (see the format).
  if (rows.length > 1 || typeof row !== "object") return [head, ...rows];
  // A delete of the head's node or letter alone.
  const isOwn = row.length === 2 && row[1] === 1;
  if (isOwn && row[0] === 5) return [head];
  if (isOwn && row[0] === 1) return [head, 1];
  return [head, ...row];
}

/**
 * The operations of the row `row` (the `index`th of the batch): moves of
 * nodes one after the other are one row.
 */
function readRow(
  row: string | readonly (Json | undefined)[],
  index: number,
  batch: Batch,
): CrdtOperation[] {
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
    // New letters say where they go, and the ones that come back are never
    // after a letter: they are where their marks are.
    if (letter ? node || (n > 0 && at < 0) : at < 0 ? n === 0 : !node)
      throw bad();
    return [[7, first, text, n, place, letter !== "" && at >= 0]];
  }
  // A boolean: `Array.isArray` would make the items `any`.
  const isArray: boolean = Array.isArray(row);
  if (!isArray) throw bad();
  const idIn = (ref: Json | undefined) => idOf(ref, batch);
  /** Throws if the row has more than `length` items. */
  const upTo = (length: number) => {
    if (row.length > length) throw bad();
  };
  const [tag, second, a, b, c] = row;
  switch (tag) {
    case 0: {
      const isBack = typeof second === "number";
      const list = isBack ? a : second;
      if (isList(list) ? list.length === 0 : isBack) throw bad();
      upTo(isBack ? 3 : 5);
      const isIds = isList(list) && typeof list[0] !== "string";
      const nodes = isIds
        ? readNodes(list, index, batch)
        : readTypes(list, index, batch);
      if (isBack) return [[0, nodes, 0, 0, 0, count(second, 1)]];
      // The links of `crdt()` name nodes by session and clock (see
      // `nodes.ts`): a node of another id cannot be in its documents.
      for (const [id] of nodes) own(id);
      if (!isIds) batch.counted = nodes.at(-1)![0];
      return [[0, nodes, idIn(a), idIn(b), idIn(c)]];
    }
    case 1:
    case 5: {
      upTo(4);
      const start = nodeOf(second ?? 1, batch);
      const end = idIn(a);
      return tag === 1
        ? [[1, start, end, count(b)]]
        : [[8, start, end, count(b)]];
    }
    case 4: {
      upTo(5);
      const parent = idIn(a);
      let prev: string | 0 = idIn(b);
      let next: string | 0 = idIn(c);
      return (isList(second) ? second : [second]).map((ref) => {
        const id = nodeOf(ref, batch);
        const op: CrdtOperation = [2, id, 0, parent, prev, next];
        prev = id;
        next = 0;
        return op;
      });
    }
    case 3: {
      // The lives of the values of the state patch.
      const lives: [string, number][] = [];
      for (let i = 1; i < row.length; i += 2)
        lives.push([own(nodeOf(row[i], batch)), count(row[i + 1], 1)]);
      return [[3, lives]];
    }
    case 6: {
      if (!isList(second)) throw bad();
      // One link is written without its brackets: its text has no list in it.
      const isOne = !isList(second[0]);
      upTo(isOne ? 7 : 3);
      const links: LetterLink[] = [];
      const read = (link: readonly (Json | undefined)[]) => {
        const text = textIn(link[0], batch, index);
        const written = count(link[3], -Infinity);
        // As the rare form writes them (see the format above).
        const flags =
          written < 0 ? -1 - written : written * 4 - (written % 2) * 3;
        const letter = nodeOf(link[1], batch);
        const parent = idIn(link[2]);
        const before = (flags & 1) > 0;
        links.push({
          text,
          letter,
          length: Math.floor(flags / 8) || gapOf(letter, links.at(-1)?.letter),
          parent,
          before,
          low: (flags & 2) > 0 !== isLowByDefault(parent, before),
          slot: idIn(link[4]),
          real: (flags & 4) > 0 ? idIn(link[5]) : undefined,
        });
      };
      if (isOne) read(row.slice(1));
      else
        for (const link of second) {
          if (!isList(link)) throw bad();
          read(link);
        }
      if (!isOne && a === "") return [[9, links, ""]];
      const stamp = own((!isOne && idIn(a)) || nextId(batch));
      batch.next = idAfter(stamp, links.length);
      batch.counted = undefined;
      return [[9, links, stamp]];
    }
  }
  throw bad();
}

/**
 * The letters from `letter` to the one right before `next`, if both are of a
 * session and `next` comes after it there; else 0. A link of a move whose
 * letters go right up to the letter of the link before it (the bold letters
 * of a split of a text node, before the rest of it) leaves out its length,
 * `0`.
 */
function gapOf(letter: string, next = "") {
  const dot = letter.lastIndexOf(".");
  return next.startsWith(letter.slice(0, dot + 1))
    ? Math.max(0, clockAt(next, dot) - clockAt(letter, dot))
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
  if (typeof mark !== "string")
    throw new Error(
      "These operations are in the previous format: convert them with `upgradeOperations` from `@docukit/compat/docnode`.",
    );
  // An inverse reads as a batch (see the format above).
  const head = isInverse(operations) ? mark.slice(INVERSE.length) : mark;
  const batch = batchOf(head);
  // One row without its brackets, or left out: the head alone deletes its
  // letter (see the format above).
  if (isFlat(operations))
    return [readRow(operations.slice(1), 1, batch), new Map()];
  if (operations.length === 1 && head !== "")
    return [readRow([5, 1], 1, batch), new Map()];
  const ordered: CrdtOperation[] = [];
  let patch: StatePatch = new Map();
  for (let i = 1; i < operations.length; i++) {
    const row = operations[i]!;
    if (i === operations.length - 1 && isRow(row) && row[0] === PATCH)
      patch = readPatch(row, batch);
    else for (const op of readRow(row, i, batch)) ordered.push(op);
  }
  return [ordered, patch];
}
