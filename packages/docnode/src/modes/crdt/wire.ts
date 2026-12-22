import type {
  NodeRef,
  Operations,
  OperationsRow,
  OrderedRow,
  StatePatch,
  TextRef,
  TextRefRow,
} from "../../operations.js";
import type {
  CrdtDraft,
  CrdtInsertLetters,
  CrdtOperation,
  CrdtRow,
  LetterLink,
  LinkRow,
} from "./types.js";
import type { Json } from "../../types.js";
import { MAX_CLOCK, clockAt } from "../../idGenerator.js";
import {
  type Batch,
  PATCH,
  batchOf,
  clockOf,
  follows,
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
  textNodeOf,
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
// |  2 | move nodes     | start, end, parent, prev, next |
// |  3 | set state      | node, key, value, …            |
// |  4 | insert letters | letters, parent, prev, next    |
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
// - An insert of letters is a string row, as in `../../wire.ts`. New letters after
//   `prev` write it, and the letter after them, `next` (`0` the end):
//   `"prev^next|text"` leaves it out if it is the letter made right after
//   `prev`, or if the row's own first letter is (typing). Before a letter,
//   not at the start of a text: `"next@|text"`. At the start of a text:
//   `"next@node,key|text"`, as in `../../wire.ts`.
// - Letters that come back (an undo) say which life it is: `"N+life>|text"`
//   where their marks are, `"N+life>next@node,key|text"` at the start of a
//   text.
// - Deletes (`5`) name their letters, and the life that they end.
// - Moves of nodes, each right after the one before it (the first where the
//   row says), are one row: `[2, [node, node, ...], parent, prev, next]`.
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
// - In a batch that is sent, a link whose letters reach the letter of the
//   link before it in the row leaves out its length (`0`, see `gapOf`).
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
 * Whether `op` moves nothing: what an undo keeps of a move whose letters all
 * moved again since. It is only for an abort (see `keptBy` in
 * `hidden.ts`), and is not written.
 */
const isEmptyMove = (op: CrdtOperation) => op[0] === 9 && op[1].length === 0;

/**
 * The first node or letter that a draft inserts, where the count starts (see
 * `../../wire.ts`), or else the first one that it names. A draft of a transaction
 * has its own head (see `commit` in `index.ts`): this is for the inverses that
 * the undo keeps, which have no stamps.
 */
function headOf(draft: CrdtDraft) {
  // Every node of `crdt()` has an id of a session (see `readRow`).
  let named = "";
  for (const op of draft[0]) {
    if (op[0] === 7) return op[1];
    if (op[0] === 0) return op[1][0]![0];
    // A move can be empty (see `isEmptyMove`). The lives of values are only in
    // batches of transactions, which have their head.
    const [first] = op[1];
    if (typeof op[1] === "string") named ||= op[1];
    else if (typeof first === "object" && "letter" in first)
      named ||= first.letter;
  }
  if (named) return named;
  // The root can have an id of its own.
  for (const id of draft[1].keys()) if (clockOf(id) >= 0) return id;
  return "";
}

/** An insert of letters as a row (see the format above). */
function letterRowOf(op: CrdtInsertLetters, batch: Batch) {
  // Where its letters start, if not where expected.
  let row = op[1] === nextId(batch) ? "" : `${refOf(op[1], batch)}>`;
  const next = op[5];
  // Letters that come back, and which life it is: `"N+life>|text"`.
  if (op[6] > 0) row = `${refOf(op[1], batch)}+${op[6]}>`;
  const parent = op[3];
  if (parent !== 0) {
    // At the start of a text: before `next`, or in an empty text.
    if (next !== 0) row += refOf(next, batch);
    const [node, key] = parent;
    row += `@${textNodeOf(node, batch)}`;
    // A key is left out when it is the last one that the batch named.
    if (key !== batch.key) row += `,${(batch.key = key)}`;
  } else if (op[4] !== 0) {
    // New letters after `prev`, and the letter after them, `next` (`0` the
    // end): `"prev^next|text"` leaves it out if it is the letter made right
    // after `prev`, or if the row's own first letter is (typing: its insert
    // has no `next`). Letters that come back are never after a letter: they
    // are in a new text (see `insertsOf` in `text.ts`).
    row += refOf(op[4], batch);
    if (next === 0 ? !follows(op[4], op[1]) : !follows(op[4], next))
      row += `^${next === 0 ? 0 : refOf(next, batch)}`;
  } else if (next !== 0) row += `${refOf(next, batch)}@`;
  // Else they come back where their marks are.
  batch.next = idAfter(op[1], op[2].length);
  return `${row}|${op[2]}`;
}

/** Whether a link goes to the end, if its flags do not say it. */
const isLowByDefault = (parent: string | 0, before: boolean) =>
  parent !== 0 && !before;

/**
 * An operation as a row of a batch (see the format above). With `gaps`, a
 * link that reaches the letter of the link before it leaves out its length.
 */
function rowOf(
  op: Exclude<CrdtOperation, CrdtInsertLetters>,
  batch: Batch,
  gaps: boolean,
): OrderedRow | CrdtRow {
  switch (op[0]) {
    case 0: {
      const list = op[1];
      if (op[5]) return [0, op[5], nodesOf(list, batch)];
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
    case 1: {
      const row: [1, NodeRef, NodeRef?, number?] = [
        1,
        refOf(op[1], batch),
        refOf(op[2], batch),
        op[3] ?? 0,
      ];
      return trimmed(row);
    }
    case 3:
      return [3, ...op[1].flatMap(([id, life]) => [refOf(id, batch), life])];
    case 8: {
      const row: [5, NodeRef, NodeRef?, number?] = [
        5,
        refOf(op[1], batch),
        refOf(op[2], batch),
        op[3],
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
    case 9: {
      const links = op[1].map((link, i): LinkRow => {
        const { before, low, real } = link;
        const isLow = low !== isLowByDefault(link.parent, before);
        // A length that reaches the letter of the link before is left out
        // (see `gapOf`).
        const previous = op[1][i - 1];
        const length =
          gaps &&
          previous &&
          gapOf(link.letter, previous.letter) === link.length
            ? 0
            : link.length;
        const flags =
          real === undefined && !isLow
            ? (before ? 1 : 0) + length * 2
            : -1 -
              ((before ? 1 : 0) +
                (isLow ? 2 : 0) +
                (real === undefined ? 0 : 4) +
                length * 8);
        const row: (TextRefRow | NodeRef)[] = [
          textRefOf(link.text, batch),
          refOf(link.letter, batch),
          refOf(link.parent, batch),
          flags,
          refOf(link.slot, batch),
          real === undefined ? 0 : refOf(real, batch),
        ];
        return trimmed(row);
      });
      // The stamp, if it is not the next id of the count.
      const stamp =
        op[2] === "" ? "" : op[2] === nextId(batch) ? 0 : refOf(op[2], batch);
      if (op[2] !== "") batch.next = idAfter(op[2], op[1].length);
      if (links.length === 1 && stamp === 0) return [6, ...links[0]!];
      const row: [6, LinkRow[], NodeRef?] = [6, links, stamp];
      return trimmed(row);
    }
  }
}

/**
 * A draft as it travels (see the format above). A batch that is sent has the
 * id of the edit's tick as its `head`, which it took even if it took no
 * other (see `nodes.ts`), and leaves out the lengths that `gapOf` gives.
 */
export function encodeCrdtOperations(
  draft: CrdtDraft,
  head = headOf(draft),
  gaps = false,
): Operations {
  const batch = batchOf(head);
  const ordered = draft[0].filter((op) => !isEmptyMove(op));
  const patch = patchRowOf(draft[1], batch);
  const only = ordered.length === 1 && !patch ? ordered[0]! : undefined;
  // One row without its brackets (see the format).
  if (only && only[0] !== 7) {
    const isDelete = (only[0] === 1 || only[0] === 8) && !only[3];
    if (isDelete && only[1] === head && only[2] === 0)
      return only[0] === 1 ? [head, 1] : [head];
    return [head, ...rowOf(only, batch, gaps)];
  }
  const rows: [string, ...OperationsRow[]] = [head];
  for (let i = 0; i < ordered.length; i++) {
    const op = ordered[i]!;
    if (op[0] === 7) rows.push(letterRowOf(op, batch));
    else if (op[0] !== 2 || op[2] !== 0) rows.push(rowOf(op, batch, gaps));
    else {
      // Moves of nodes one after the other (see the format above).
      const chain = [op[1]];
      for (let next = ordered[i + 1]; next; next = ordered[i + 1]) {
        if (next[0] !== 2 || next[2] !== 0 || next[3] !== op[3]) break;
        if (next[4] !== chain[chain.length - 1] || next[5] !== 0) break;
        chain.push(next[1]);
        i++;
      }
      if (chain.length === 1) rows.push(rowOf(op, batch, gaps));
      else {
        const row: [2, NodeRef[], NodeRef?, NodeRef?, NodeRef?] = [
          2,
          chain.map((id) => refOf(id, batch)),
          refOf(op[3], batch),
          refOf(op[4], batch),
          refOf(op[5], batch),
        ];
        rows.push(trimmed(row));
      }
    }
  }
  if (patch) rows.push(patch);
  return rows;
}

/**
 * The insert of letters of the string row `row` (the `index`th of the batch),
 * whose letters are the next ones of the count unless it says where they start
 * (see `letterRowOf`).
 */
function readLetters(
  row: string,
  index: number,
  batch: Batch,
): CrdtInsertLetters {
  // Its nodes are of a session (see `readRow`): none is quoted.
  const bar = row.indexOf("|");
  if (bar < 0) throw invalid(`its row ${index} is not an operation`);
  const text = row.slice(bar + 1);
  const start = row.slice(0, bar).indexOf(">");
  const expected = nextId(batch);
  const plus = row.slice(0, Math.max(start, 0)).indexOf("+");
  const life = plus < 0 ? 0 : Number(row.slice(plus + 1, start));
  if (!Number.isSafeInteger(life) || life < 0)
    throw invalid(`its row ${index} is not an operation`);
  const first =
    start < 0
      ? expected
      : refIn(row.slice(0, plus < 0 ? start : plus), batch, index);
  const clock = clockOf(first);
  if (text === "" || clock < 0 || clock + text.length - 1 > MAX_CLOCK)
    throw invalid(`its row ${index} does not insert letters of a session`);
  batch.next = idAfter(first, text.length);
  const anchors = row.slice(start + 1, bar);
  const named = anchors.indexOf("@");
  if (anchors === "" && life > 0) return [7, first, text, 0, 0, 0, life];
  /** A letter that the row hangs its letters from. */
  const letterIn = (ref: string) => {
    const id = refIn(ref, batch, index);
    if (clockOf(id) < 0)
      throw invalid(`its row ${index} names a letter that is not valid`);
    return id;
  };
  const hat = anchors.indexOf("^");
  if (named < 0) {
    // Letters that come back are where their marks are, or at the start of
    // a text (see the format above).
    if (life > 0) throw invalid(`its row ${index} is not an operation`);
    // New letters after `prev` (see the format above).
    const prev = letterIn(hat < 0 ? anchors : anchors.slice(0, hat));
    const after = hat < 0 ? undefined : anchors.slice(hat + 1);
    const next =
      after === undefined
        ? follows(prev, first)
          ? 0
          : idAfter(prev, 1)
        : after === "0"
          ? 0
          : letterIn(after);
    return [7, first, text, 0, prev, next, 0];
  }
  // A text key can have a "^" (see `Doc`): what is before "@" cannot.
  if (hat >= 0 && hat < named)
    throw invalid(`its row ${index} is not an operation`);
  const next = named > 0 ? letterIn(anchors.slice(0, named)) : 0;
  // Before `next`, not at the start of a text.
  if (next !== 0 && named === anchors.length - 1)
    return [7, first, text, 0, 0, next, life];
  // At the start of a text: before `next`, or in an empty text.
  const comma = anchors.indexOf(",", named);
  const ref = anchors.slice(named + 1, comma < 0 ? undefined : comma);
  const node = ref === "0" ? 0 : refIn(ref, batch, index);
  const key = comma < 0 ? undefined : anchors.slice(comma + 1);
  const parent: TextRef = [node, keyIn(key, batch, index)];
  return [7, first, text, parent, 0, next, life];
}

/**
 * Reads the row that starts at `row[at]` (the `index`th of the batch) and
 * takes the rest of `row`: its operations go to `ordered`.
 */
function readRow(
  row: readonly (Json | undefined)[],
  at: number,
  index: number,
  batch: Batch,
  ordered: CrdtOperation[],
) {
  const tag = row[at];
  const second = row[at + 1];
  let op: CrdtOperation;
  // How many items the row may have.
  let length: number;
  /** The life at `i`, `0` if it is left out. */
  const lifeAt = (i: number) => {
    const life = row[i] ?? 0;
    if (typeof life !== "number" || !Number.isSafeInteger(life) || life < 0)
      throw invalid(`its row ${index} is not an operation`);
    return life;
  };
  if (tag === 0 && typeof second === "number") {
    // Nodes that come back.
    const list = row[at + 2];
    const life = lifeAt(at + 1);
    if (life === 0 || !isList(list) || list.length === 0)
      throw invalid(`its row ${index} is not an operation`);
    op = [0, readNodes(list, index, batch), 0, 0, 0, life];
    length = 3;
  } else if (tag === 3) {
    // The lives of the values of the state patch.
    const lives: [string, number][] = [];
    for (let i = at + 1; i < row.length; i += 2) {
      const id = nodeOf(row[i], batch);
      const life = lifeAt(i + 1);
      if (clockOf(id) < 0 || life === 0)
        throw invalid(`its row ${index} is not an operation`);
      lives.push([id, life]);
    }
    op = [3, lives];
    length = row.length - at;
  } else if (tag === 0) {
    if (isList(second) && second.length === 0)
      throw invalid(`its row ${index} is not an operation`);
    const isTypes = !isList(second) || typeof second[0] === "string";
    const nodes = isTypes
      ? readTypes(second, index, batch)
      : readNodes(second, index, batch);
    // The links of `crdt()` name nodes by session and clock (see
    // `nodes.ts`): a node of another id cannot be in its documents.
    for (const [id] of nodes)
      if (clockOf(id) < 0)
        throw invalid(`its row ${index} inserts '${id}', not a session.clock`);
    const prev = idOf(row[at + 3], batch);
    op = [0, nodes, idOf(row[at + 2], batch), prev, idOf(row[at + 4], batch)];
    batch.after = prev;
    if (isTypes) batch.counted = nodes[nodes.length - 1]![0];
    length = 5;
  } else if (tag === 1) {
    op = [1, nodeOf(second, batch), idOf(row[at + 2], batch), lifeAt(at + 3)];
    length = 4;
  } else if (tag === 5) {
    const start = nodeOf(second, batch);
    const end = idOf(row[at + 2], batch);
    op = [8, start, end, lifeAt(at + 3)];
    length = 4;
  } else if (tag === 2 && isList(second)) {
    // Moves of nodes one after the other (see the format above).
    if (second.length < 2)
      throw invalid(`its row ${index} is not an operation`);
    const parent = idOf(row[at + 2], batch);
    let prev: string | 0 = idOf(row[at + 3], batch);
    let next: string | 0 = idOf(row[at + 4], batch);
    for (let i = 0; i < second.length - 1; i++) {
      const id = nodeOf(second[i], batch);
      ordered.push([2, id, 0, parent, prev, next]);
      prev = id;
      next = 0;
    }
    op = [2, nodeOf(second[second.length - 1], batch), 0, parent, prev, next];
    length = 5;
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
    const links: LetterLink[] = [];
    // One link is written without its brackets: its text has no list in it.
    const isOne = isList(second) && !isList(second[0]);
    const rows: (readonly (Json | undefined)[])[] = [];
    if (isOne) rows.push(row.slice(at + 1));
    else if (isList(second))
      for (const link of second) {
        if (!isList(link))
          throw invalid(`its row ${index} is not an operation`);
        rows.push(link);
      }
    for (const link of rows) {
      const text = textIn(link[0], batch, index);
      const written = link[3] ?? 0;
      if (typeof written !== "number" || !Number.isSafeInteger(written))
        throw invalid(`its row ${index} is not an operation`);
      // As the rare form writes them (see the format above).
      const flags =
        written < 0 ? -1 - written : written * 4 - (written % 2) * 3;
      const letter = nodeOf(link[1], batch);
      const parent = idOf(link[2], batch);
      const before = (flags & 1) > 0;
      links.push({
        text,
        letter,
        length: Math.floor(flags / 8),
        parent,
        before,
        low: (flags & 2) > 0 !== isLowByDefault(parent, before),
        slot: idOf(link[4], batch),
        real: (flags & 4) > 0 ? idOf(link[5], batch) : undefined,
      });
    }
    if (links.length === 0)
      throw invalid(`its row ${index} is not an operation`);
    let stamp = "";
    const named = isOne ? 0 : row[at + 2];
    if (named !== "") {
      stamp = idOf(named, batch) || nextId(batch);
      if (clockOf(stamp) < 0) throw invalid(`its row ${index} has no stamp`);
      batch.next = idAfter(stamp, links.length);
      batch.counted = undefined;
    }
    op = [9, links, stamp];
    length = isOne ? 7 : 3;
  } else throw invalid(`its row ${index} is not an operation`);
  if (row.length > at + length)
    throw invalid(`its row ${index} has items after its operation`);
  ordered.push(op);
}

/**
 * The letters from `letter` to the one right before `next`, if both are of a
 * session and `next` comes after it there; else 0. A link of a move whose
 * letters go right up to the letter of the link before it (the bold letters
 * of a split of a text node, before the rest of it) leaves out its length,
 * `0`, in a batch that is sent (see `encodeCrdtOperations`).
 */
export function gapOf(letter: string, next: string) {
  const dot = letter.lastIndexOf(".");
  const clock = clockAt(letter, dot);
  const nextClock = clockAt(next, dot);
  const isSameSession =
    next.lastIndexOf(".") === dot && next.startsWith(letter.slice(0, dot));
  return clock >= 0 && nextClock > clock && isSameSession
    ? nextClock - clock
    : 0;
}

/**
 * The draft that a batch (see the format above) stands for. It throws on a
 * batch that does not follow the format, before anything is applied.
 *
 * @internal Exported for tests as `_INTERNAL_decodeCrdtOperations`.
 */
export function decodeCrdtOperations(operations: Operations): CrdtDraft {
  const mark = operations[0];
  if (typeof mark !== "string")
    throw new Error(
      "These operations are in the previous format: convert them with `upgradeOperations` from `@docukit/compat/docnode`.",
    );
  // An inverse reads as a batch (see the format above).
  const head = isInverse(operations) ? mark.slice(INVERSE.length) : mark;
  const batch = batchOf(head);
  const ordered: CrdtOperation[] = [];
  let patch: StatePatch = new Map();
  if (isFlat(operations)) {
    // One row without its brackets, or `1` alone (see the format above).
    if (operations.length === 2 && operations[1] === 1)
      ordered.push([1, nodeOf(1, batch), 0]);
    else readRow(operations, 1, 1, batch, ordered);
    return [ordered, patch];
  }
  // The head alone deletes its letter (see the format above).
  if (operations.length === 1 && head !== "")
    ordered.push([8, nodeOf(1, batch), 0, 0]);
  for (let index = 1; index < operations.length; index++) {
    const row = operations[index];
    if (typeof row === "string") ordered.push(readLetters(row, index, batch));
    else if (!isRow(row)) throw invalid(`its row ${index} is not an operation`);
    else if (row[0] === PATCH && index === operations.length - 1)
      patch = readPatch(row, batch);
    else readRow(row, 0, index, batch, ordered);
  }
  return [ordered, patch];
}
