import type { Doc } from "../../main.js";
import type { DocOperation } from "../../operations.js";
import type {
  CrdtDelete,
  CrdtInsertLetters,
  CrdtMove,
  ItemLink,
} from "./types.js";
import { follows, idAfter } from "../../wire.js";
import type { Splice } from "../../text/methods.js";
import { seek, sizeOf, startOf } from "../../text/runs.js";
import {
  addChange,
  addUpdated,
  byName,
  check,
  checkNew,
  idAt,
  isAllNew,
  isInNew,
  isNew,
  itemsOf,
  type Items,
} from "./items.js";
import {
  Run,
  connect,
  endOf,
  find,
  firstOfPiece,
  firstRun,
  headOrTail,
  isAfter,
  isBefore,
  isNewer,
  isRestOf,
  isSame,
  keep,
  lastOfPiece,
  linkedTo,
  originFor,
  parentOf,
  partOf,
  pieceOf,
  place,
  rankOf,
  refOf,
  removeRun,
  runAfter,
  runBefore,
  setLink,
  split,
  stampOf,
  topAfter,
  type Link,
  type Name,
  type Origin,
  type Seq,
} from "./seq.js";
import { dropNodes } from "./tree.js";

// What an edit does to the items of a sequence, nodes and letters: insert,
// delete, bring back and move. Each one is applied the same if this replica
// makes it (`Doc["_crdt"].isRemote` is false), and then it records its row and
// what undoes it.

// ### Insert

/** The insert of the letters of `run` (see `CrdtInsertLetters`). */
export const insertOf = (
  doc: Doc,
  run: Run,
  life: number,
  at: CrdtInsertLetters[4],
): CrdtInsertLetters => [7, idAt(doc, run), run.text, life, at, false];

/** Inserts the letters `text`, from the id `name` on, at `index`. */
export function insertLetters(
  origin: Origin,
  index: number,
  text: string,
  name: Name,
) {
  const { seq, ps, pc, before } = origin;
  const { doc } = seq.node;
  // The rows of a batch of others are not kept.
  const at =
    ps < 0 || doc["_crdt"]!.isRemote ? refOf(seq) : idAt(doc, { s: ps, c: pc });
  recordInsert(seq, index, [7, idAt(doc, name), text, 0, at, !!before]);
  place(origin, index, text, name);
}

/** Adds an insert of letters to `rows`. */
function pushInsert(rows: DocOperation[], operation: CrdtInsertLetters) {
  const [, start, text, life, at] = operation;
  const last = rows.at(-1);
  if (at !== 0 || last?.[0] !== 7 || last[4] !== 0 || last[3] !== life)
    rows.push(operation);
  // Letters that come back next to the ones before: one insert for them all.
  else if (idAfter(last[1], last[2].length) === start)
    rows[rows.length - 1] = [7, last[1], last[2] + text, life, 0, false];
  else if (idAfter(start, text.length) === last[1])
    rows[rows.length - 1] = [7, start, text + last[2], life, 0, false];
  else rows.push(operation);
}

/** Records an insert of letters, its inverse and the change, before it is made. */
function recordInsert(seq: Seq, index: number, operation: CrdtInsertLetters) {
  const { doc } = seq.node;
  const [, start, text, life] = operation;
  if (!doc["_crdt"]!.isRemote) pushInsert(doc["_operations"][0], operation);
  // The delete of a new node deletes its letters too.
  if (life > 0 || !isAllNew(seq)) {
    const end = text.length > 1 ? idAfter(start, text.length - 1) : 0;
    pushDelete(doc["_inverseOperations"][0], [8, start, end, life]);
  }
  addChange(seq, [index, "", text]);
}

/** Applies an insert of letters. */
export function insertRow(doc: Doc, operation: CrdtInsertLetters) {
  const [, start, text, life] = operation;
  const { ids, isRemote } = doc["_crdt"]!;
  const s = ids.split(start);
  const c = ids.splitClock;
  if (isRemote && life === 0) checkNew(doc, start, { s, c });
  // Letters that are here already are left as they are, like nodes: a row
  // with some of them here puts back only the others (`insertMissing`).
  const items = itemsOf(doc);
  const here = items.from(s, c);
  if (here && here.c < c + text.length) {
    check(doc, start, false, text.length, true);
    return insertMissing(doc, operation, items, here, { s, c });
  }
  takeId(doc, { s, c: c + text.length - 1 });
  insertAt(doc, operation, text, { s, c });
}

/** An id that another replica made: new ids come after it. */
export function takeId(doc: Doc, name: Name) {
  const { ids } = doc["_crdt"]!;
  // One of this session past what it made: another replica has the session.
  if (name.s === ids["_index"] && name.c >= ids["_made"]) ids.renew();
  ids.saw(name.c + 1);
}

/** Puts new letters where the operation says. */
function insertAt(
  doc: Doc,
  [, , , , at, before]: CrdtInsertLetters,
  text: string,
  name: Name,
) {
  // Letters to bring back that never were here.
  if (at === 0) return;
  const origin = originFor(doc, at, before, name, false);
  const index = origin.left ? endOf(origin.left) : 0;
  insertLetters(origin, index, text, name);
}

/**
 * Applies an insert of letters from `name` on of which some are here already,
 * from `here` on: the ones that have a mark come back in its place, and the
 * ones that were never here go after the one before. Apart from `insertRow`,
 * which runs for every row, so that it stays small.
 */
function insertMissing(
  doc: Doc,
  operation: CrdtInsertLetters,
  items: Items,
  here: Run,
  { s, c }: Name,
) {
  const [, , text, life, where] = operation;
  const end = c + text.length;
  let at = c;
  let run: Run | undefined = here;
  while (at < end) {
    const from = Math.max(at, run && run.c < end ? run.c : end);
    if (from > at) {
      const left = at > c && life === 0 && idAt(doc, { s, c: at - 1 });
      insertAt(
        doc,
        left ? [7, "", "", 0, left, false] : operation,
        text.slice(at - c, from - c),
        { s, c: at },
      );
    }
    if (!run || from === end) return;
    const to = Math.min(end, run.c + sizeOf(run));
    // An undo made here restores the letters from the life that they have now.
    const isBack = where === 0 && !doc["_crdt"]!.isRemote;
    const given = isBack ? run.life + Math.min(run.gone, 1) : life;
    const old = run.text.slice(from - run.c, to - run.c);
    const next = text.slice(from - c, to - c);
    if (old !== "" && old !== next)
      replaceOld(doc, { s, c: from }, old, next, given);
    else if (given > run.life) revive(partOf(run, from, to), next, given);
    at = to;
    run = at < end ? items.from(s, at) : undefined;
  }
}

/**
 * The letters `old` from `name` on, which are shown, are the ones of `next` in
 * the life `life`. No one writes other letters for the same ids, but if they
 * come the letters of the newest life win, and the greatest ones in the same.
 */
function replaceOld(
  doc: Doc,
  { s, c }: Name,
  old: string,
  next: string,
  life: number,
) {
  for (let i = 0; i < next.length; i++) {
    const at = c + i;
    const { run } = find(doc, idAt(doc, { s, c: at }))!;
    if (life < run.life || (life === run.life && next[i]! <= old[i]!)) continue;
    deleteItems(run.owner, startOf(run.owner, run) + at - run.c, 1);
    const mark = find(doc, idAt(doc, { s, c: at }))!.run;
    revive(partOf(mark, at, at + 1), next[i]!, life);
  }
}

/**
 * Gives the items `text` of `run` their life `life`: the ones that have a mark
 * come back there.
 */
export function revive(run: Run, text: string, life: number) {
  const seq = run.owner;
  keep(run);
  run.life = life;
  if (!run.gone) return;
  if (seq.key !== undefined) {
    const start = idAt(seq.node.doc, run);
    recordInsert(seq, startOf(seq, run), [7, start, text, life, 0, false]);
  }
  run.text = text;
  run.gone = 0;
  seq.tree.resize(run, text.length);
  seq.at = seq.cached = undefined;
}

// ### Delete

/**
 * Deletes `length` items from `index`: a mark stays in their place (see
 * `Run`), one for items that follow in clock. Returns them as runs, in order,
 * the ones that follow in clock joined.
 */
export function keepMarks(seq: Seq, index: number, length: number) {
  const { tree } = seq;
  const { items } = seq.node.doc["_crdt"]!;
  let run = seek(seq, index);
  const offset = index - seq.before;
  const taken: Run[] = [];
  seq.at = seq.cached = undefined;
  // The last letter of a run (Backspace) with its mark right after, the most
  // common delete: the mark grows, and no run is made.
  if (length === 1 && offset > 0 && offset === run.text.length - 1) {
    const { items: near } = run.leaf!;
    const mark = near[near.indexOf(run) + 1];
    if (mark?.gone && isRestOf(mark, run)) {
      const text = run.text.slice(offset);
      taken.push(new Run(run.s, run.c + offset, text, seq, run.life));
      keep(run);
      keep(mark);
      run.text = run.text.slice(0, offset);
      tree.resize(run, -1);
      mark.c--;
      mark.pc--;
      mark.gone++;
      return taken;
    }
  }
  if (offset > 0) run = split(run, offset);
  for (let left = length; left > 0; ) {
    if (run.text.length > left) split(run, left);
    const { s, c, text, life } = run;
    left -= text.length;
    const last = taken.at(-1);
    if (last?.s === s && last.c + last.text.length === c && last.life === life)
      last.text += text;
    else taken.push(new Run(s, c, text, seq, life));
    keep(run);
    tree.resize(run, -text.length);
    run.text = "";
    run.gone = text.length;
    // With the marks next to it, when they follow in clock.
    const { items: near } = run.leaf!;
    const at = near.indexOf(run);
    const next = near[at + 1];
    if (next?.gone && isRestOf(next, run)) {
      removeRun(next);
      items?.remove(next);
      run.gone += next.gone;
    }
    const prev = near[at - 1];
    if (prev?.gone && isRestOf(run, prev)) {
      removeRun(run);
      items?.remove(run);
      keep(prev);
      prev.gone += run.gone;
    }
    if (left > 0) run = tree.find(index);
  }
  return taken;
}

/**
 * Deletes `length` items from `index`, and records the delete, the change and
 * its inverse: inserts that put the letters back with their ids.
 */
export function deleteItems(seq: Seq, index: number, length: number) {
  const { doc } = seq.node;
  const crdt = doc["_crdt"]!;
  const taken = keepMarks(seq, index, length);
  pushDeletes(doc, taken, doc["_operations"][0]);
  if (seq.key === undefined) return dropNodes(doc, taken);
  // From the last one: the undo reverses them.
  for (const insert of restoresOf(doc, taken).reverse())
    doc["_inverseOperations"][0].push(insert);
  const text = taken.map((run) => run.text).join("");
  const splice: Splice = [index, text, ""];
  if (crdt.isRemote) crdt.deletes.add(splice);
  addChange(seq, splice);
}

/**
 * The inserts that put the deleted letters `runs` back where their marks are.
 * Not the ones that the edit made in a node that it made.
 */
export const restoresOf = (doc: Doc, runs: readonly Run[]) =>
  runs
    .filter((run) => !isNew(doc, run) || !isInNew(run.owner))
    .map((run) => insertOf(doc, run, run.life + 1, 0));

/**
 * Adds `row` to `rows`: joined with the last one, if that is of the same
 * life and its items are right before or after.
 */
function pushDelete(rows: DocOperation[], row: CrdtDelete) {
  const last = rows.at(-1);
  const [, start, end, life] = row;
  if (last?.[0] !== 8 || last[3] !== life) rows.push(row);
  else if (follows(last[2] || last[1], start))
    rows[rows.length - 1] = [8, last[1], end || start, life];
  else if (follows(end || start, last[1]))
    rows[rows.length - 1] = [8, start, last[2] || last[1], life];
  else rows.push(row);
}

/**
 * Adds to `rows` the deletes of `runs`, which are marks now: one for the ones
 * of a session in the same life with nothing between them that it would delete
 * too, all of this edit or all of the ones before it, which others can have.
 */
export function pushDeletes(
  doc: Doc,
  runs: readonly Run[],
  rows: DocOperation[],
) {
  const joins = (a: Run, b: Run) => {
    const { s, life } = a;
    const end = a.c + a.text.length;
    if (b.s !== s || b.life !== life) return undefined;
    if (b.c === end) return b.c;
    if (isNew(doc, { s, c: end - 1 }) !== isNew(doc, b)) return undefined;
    const items = itemsOf(doc);
    for (
      let run = items.from(s, end);
      run && run.c < b.c;
      run = items.from(s, run.c + sizeOf(run))
    )
      if (!run.gone || run.life < life) return undefined;
    return b.c;
  };
  const sorted =
    runs.length > 1
      ? byName(doc, runs, (run) => run).sort((a, b) => a.life - b.life)
      : runs;
  for (let i = 0; i < sorted.length; ) {
    const first = sorted[i]!;
    let last = first;
    for (i++; sorted[i] && joins(last, sorted[i]!) !== undefined; i++)
      last = sorted[i]!;
    const c = last.c + last.text.length - 1;
    const end = c > first.c ? idAt(doc, { s: first.s, c }) : 0;
    pushDelete(rows, [8, idAt(doc, first), end, first.life]);
  }
}

/**
 * Applies a delete: the items of its ids that are there, wherever they are
 * now, in the life that it ends.
 */
export function deleteRow(doc: Doc, [, start, end, life]: CrdtDelete) {
  const { batches, ids, isRemote } = doc["_crdt"]!;
  const s = ids.split(start);
  let at = ids.splitClock;
  const last = end === 0 ? at : ids.split(end) === s ? ids.splitClock : -1;
  for (const items = itemsOf(doc); at <= last; ) {
    const run = items.from(s, at);
    if (!run || run.c > last) return;
    const from = Math.max(at, run.c);
    at = Math.min(last + 1, run.c + sizeOf(run));
    // An undo made here ends the life that they have now.
    const ended = isRemote ? life : run.life;
    // Deleted in that life already, or in a later one.
    if (ended < run.life || (ended === run.life && run.gone)) continue;
    const part = ended === run.life ? run : partOf(run, from, at);
    keep(part);
    part.life = ended;
    if (part.gone) {
      // The values of the life that ended wait no more.
      if (part.owner.key === undefined)
        for (let c = from; c < at; c++) batches.wake(idAt(doc, { s, c }));
      continue;
    }
    const index = startOf(part.owner, part) + from - part.c;
    deleteItems(part.owner, index, at - from);
  }
}

// ### Move

/**
 * The run that hangs from one of `runs`, if `next` is the first of its piece:
 * `next` itself, or the one that it goes before.
 */
function rootIn(doc: Doc, next: Run, runs: ReadonlySet<Run>) {
  for (let run = next; ; ) {
    const parent = parentOf(doc, run);
    if (!parent) return undefined;
    if (runs.has(parent)) return run;
    if (!isBefore(run)) return undefined;
    run = parent;
  }
}

/**
 * The runs with the `length` items from `index` of `source`, and no others:
 * the marks after them too if they go to its end (and the ones before them if
 * they are all), unless `isExact`.
 */
export function takeRange(
  source: Seq,
  index: number,
  length: number,
  isExact = false,
) {
  const { tree } = source;
  const toEnd = !isExact && index + length === source.length;
  const start = seek(source, index);
  const head =
    index > source.before ? split(start, index - source.before) : start;
  const first = index === 0 && toEnd ? firstRun(tree)! : head;
  let last: Run | undefined;
  if (!toEnd) {
    last = seek(source, index + length - 1);
    const size = index + length - source.before;
    if (size < sizeOf(last)) split(last, size);
  }
  const taken = new Set<Run>();
  for (let run: Run | undefined = first; run; run = runAfter(tree, run)) {
    taken.add(run);
    if (run === last) break;
  }
  return taken;
}

/**
 * The move of the runs `taken`, in a row in their sequence, to `seq`: after
 * the item `target`, or to its start without it. `isLast`: it goes to the end,
 * after what others put there at the same time.
 */
export function linksOf(
  doc: Doc,
  taken: ReadonlySet<Run>,
  seq: Seq,
  target: string | 0,
  isLast: boolean,
): CrdtMove {
  const runs = [...taken];
  const [first] = runs;
  const source = first!.owner;
  const { tree } = source;
  const tops: Run[] = [];
  // What hangs from them and stays, before them and after them.
  const befores = new Set<Run>();
  const starts = new Set<Run>();
  for (const run of taken) {
    const parent = parentOf(doc, run);
    if (!parent || !taken.has(parent)) tops.push(run);
    for (const other of run.befores ?? [])
      if (!taken.has(other)) {
        befores.add(other);
        starts.add(firstOfPiece(other));
      }
  }
  const stay: Run[] = [];
  let hole = runBefore(tree, first!);
  while (hole && starts.size > 0) {
    if (befores.has(hole)) stay.unshift(hole);
    starts.delete(hole);
    hole = runBefore(tree, hole);
  }
  for (let next = runAfter(tree, runs.at(-1)!); next; ) {
    const run = rootIn(doc, next, taken);
    if (!run) break;
    stay.push(run);
    next = runAfter(tree, lastOfPiece(doc, run));
  }
  const old = hole ? idAt(doc, { s: hole.s, c: hole.c + sizeOf(hole) - 1 }) : 0;
  // They take the place among the others of the last top, if it is there.
  const top = tops.at(-1)!;
  const rank = rankOf(top);
  let inherits = stay.length > 0 && isAfter(top, hole);
  if (inherits)
    for (let left = hole; ; ) {
      const next = topAfter(doc, tree, left);
      if (!next || !isAfter(next, hole)) break;
      const { slot } = rankOf(next);
      if (next !== top && isSame(slot, rank.slot)) inherits = false;
      if (isNewer(doc, rank.slot, slot)) break;
      left = lastOfPiece(doc, next);
    }
  let low = false;
  if (isLast && target !== 0) {
    low = true;
    // The items after the target are not moved ones: a move to the same
    // place moves nothing.
    const parent = headOrTail(find(doc, target)!, false);
    const next = topAfter(doc, seq.tree, parent);
    if (next && isAfter(next, parent)) low = rankOf(next).low;
  }
  const links: ItemLink[] = [];
  for (const run of stay.reverse()) {
    const real = run.link?.real;
    links.push({
      to: refOf(source),
      item: idAt(doc, run),
      // Only the item that hung from one that moves: what hangs from it
      // stays with it.
      length: 1,
      parent: old,
      before: false,
      low: inherits && rank.low,
      slot: inherits ? idAt(doc, rank.slot) : 0,
      real: real ? idAt(doc, real) : 0,
    });
  }
  for (const run of tops.reverse())
    links.push({
      to: refOf(seq),
      item: idAt(doc, run),
      length: sizeOf(run),
      parent: target,
      before: false,
      low,
      slot: 0,
      real: undefined,
    });
  return [9, links, ""];
}

/**
 * The link of `run` as it is, for a move that puts back or keeps its first
 * `length` items.
 */
function linkOf(
  doc: Doc,
  run: Run,
  isRepair: boolean,
  length: number,
): ItemLink {
  const { link, ps, pc } = run;
  return {
    // Where it is, also cut.
    to: refOf(run.owner),
    item: idAt(doc, run),
    length,
    parent: link?.cut || ps < 0 ? 0 : idAt(doc, { s: ps, c: pc }),
    before: isBefore(run),
    low: link?.low ?? false,
    slot: idAt(doc, link?.slot ?? run),
    real: isRepair ? (link?.real ? idAt(doc, link.real) : 0) : undefined,
  };
}

/** What says how new a link is (see `stampOf`). */
type LinkStamp = Pick<Link, "real" | "pin" | "seq">;

const nameIn = (doc: Doc, id: string): Name => {
  const { ids } = doc["_crdt"]!;
  return { s: ids.split(id), c: ids.splitClock };
};

/** Applies a move (see `CrdtMove`). */
export function applyMove(doc: Doc, operation: CrdtMove) {
  const crdt = doc["_crdt"]!;
  const { ids } = crdt;
  const isOwn = operation[2] === "";
  const rows = [...operation[1]];
  if (isOwn) {
    // What is cut now stays so, also when the circle goes away, and where it is
    // among the others of its slot.
    const moved = new Set(rows.map(({ item }) => item));
    const isKept = ({ item }: ItemLink) => !moved.has(item);
    let kept: ItemLink[] = [];
    for (const run of crdt.cuts)
      if (!moved.has(idAt(doc, run)))
        kept = withTie(kept, tieOf(doc, run).filter(isKept));
    rows.push(...kept);
  }
  const first = isOwn
    ? { s: ids["_index"], c: ids.take(rows.length) }
    : nameIn(doc, operation[2]);
  if (!isOwn) takeId(doc, { s: first.s, c: first.c + rows.length - 1 });
  const applied: ItemLink[] = [];
  let inverse: ItemLink[] = [];
  const ties = isOwn ? tiesOf(doc, rows) : [];

  rows.forEach((row, i) => {
    const isRepair = row.real !== undefined;
    // The tick of its edit, as values have it: an edit wins or loses as a
    // whole. `seq` is its clock in the edit.
    const own = { s: first.s, c: first.c + i };
    const seq = own.c - crdt.edit.c;
    const real = !isRepair
      ? own
      : isOwn
        ? headOrTail(find(doc, row.item)!, true).link?.real
        : row.real
          ? nameIn(doc, row.real)
          : undefined;
    applied.push(isRepair ? { ...row, real: real ? idAt(doc, real) : 0 } : row);
    const move = { real, pin: isRepair ? own : undefined, seq };
    for (const back of applyLink(doc, row, move)) inverse.push(back);
  });
  doc["_operations"][0].push([9, applied, idAt(doc, first)]);
  if (inverse.length === 0) return;
  // The last one first: what stayed goes back after what moved is there.
  inverse.reverse();
  for (const tie of ties) inverse = withTie(inverse, tie);
  doc["_inverseOperations"][0].push([9, inverse, ""]);
}

/**
 * Applies the link `row`, of the move `move`, to the items that it names where
 * it is the newest one: returns what puts them back. `isRest`: its first item
 * is not the first one that its move named, but goes on after that (see
 * `movePart`).
 */
export function applyLink(
  doc: Doc,
  row: ItemLink,
  move: LinkStamp,
  isRest = false,
) {
  const inverse: ItemLink[] = [];
  // The item after the ones that it names, if the last move that named it
  // named these too (see `keepMove`).
  const next = idAfter(row.item, row.length);
  const last = lastMoveOfItem(doc, next);
  // Whether the move took the items right before the next part.
  let isTaken = false;
  // Its items can be in several runs here (see `checkRow`): each one after
  // the one before it, as they were.
  for (let k = 0; k < row.length; ) {
    const id = idAfter(row.item, k);
    const run = headOrTail(find(doc, id)!, true);
    // The items of the run that the last move of its first one did not name
    // are a part of their own: the move can win on them and not on it (see
    // `lastMoveOf`).
    const before = lastMoveOf(doc, run, 0);
    if (before && before.end < run.c + sizeOf(run))
      split(run, before.end - run.c);
    const isPart = k > 0 || isRest;
    const part =
      k > 0
        ? {
            ...row,
            item: id,
            length: row.length - k,
            parent: idAfter(row.item, k - 1),
            before: false,
            low: false,
            slot: id,
          }
        : row;
    k += sizeOf(run);
    // Still right after the item before it: it goes with it already, if the
    // move took that one. Else the move can still win on it.
    const isTyped = !run.link && run.pc === run.c - 1 && !run.before;
    if (isPart && isTyped && isTaken) continue;
    const back = movePart(doc, run, part, move, isPart, isTaken);
    isTaken = back !== false;
    if (typeof back === "object") inverse.push(back);
  }
  if (last && !lastMoveOfItem(doc, next)) keepMove(doc, next, last);
  return inverse;
}

/**
 * The run right before the piece of `run` that hangs from the same place, if
 * any.
 */
function siblingBefore(doc: Doc, run: Run) {
  const parent = parentOf(doc, run);
  if (parent && run.before) {
    const befores = parent.befores!;
    return befores[befores.indexOf(run) - 1];
  }
  let at = runBefore(run.owner.tree, firstOfPiece(run));
  while (at && at !== parent && (isBefore(at) || !isAfter(at, parent)))
    at = parentOf(doc, at);
  return at === parent ? undefined : at;
}

/**
 * `run` after the ones of its slot that go before it at its place, as their
 * stamps say (an item that stays takes the slot of the one that leaves, see
 * `linksOf`): in order, as the links that keep them there.
 */
function tieOf(doc: Doc, run: Run) {
  const { slot, low } = rankOf(run);
  const tie = [linkOf(doc, run, true, 1)];
  for (
    let at = siblingBefore(doc, run);
    at && rankOf(at).low === low && isSame(rankOf(at).slot, slot);
    at = siblingBefore(doc, at)
  )
    tie.unshift(linkOf(doc, at, true, 1));
  return tie;
}

/** The ties of the runs that `rows` move (see `tieOf`). */
function tiesOf(doc: Doc, rows: readonly ItemLink[]) {
  const ties: ItemLink[][] = [];
  for (const { item, length } of rows)
    for (let k = 0; k < length; ) {
      const { run, offset } = find(doc, idAfter(item, k))!;
      k += sizeOf(run) - offset;
      // One without a slot has its own id: nothing else has that one, but
      // what took its place, which goes before it.
      if (offset > 0) continue;
      const tie = tieOf(doc, run);
      if (tie.length > 1) ties.push(tie);
    }
  return ties;
}

/**
 * The links `inverse`, which put back what a move took, with the ones of `tie`
 * in their order: the newest stamp goes first (see `goesFirst`), and the last
 * link has it. The ones that did not move are linked again.
 */
function withTie(inverse: ItemLink[], tie: readonly ItemLink[]) {
  const isTied = ({ item }: ItemLink) => tie.some((link) => link.item === item);
  const moved = new Map(inverse.map((link) => [link.item, link]));
  return [
    ...inverse.filter((link) => !isTied(link)),
    ...tie.map((link) => moved.get(link.item) ?? link).reverse(),
  ];
}

/**
 * Hangs `run` where `row` says, if the move wins: what puts it back, if it was
 * there before the edit, else `true`; `false` if the move loses. `isPart`: it
 * is not the first part of its row; `isAfterTaken`: the move took the part
 * right before it.
 */
function movePart(
  doc: Doc,
  run: Run,
  row: ItemLink,
  move: LinkStamp,
  isPart: boolean,
  isAfterTaken: boolean,
): ItemLink | boolean {
  // The newest link wins: the same one again changes nothing.
  const current = lastMoveOf(doc, run, 0)?.link;
  if (current && !isNewer(doc, stampOf(move), stampOf(current))) return false;
  const from = run.owner;
  if (row.parent !== 0) headOrTail(find(doc, row.parent)!, row.before);
  const wasInNew = isInNew(from);
  const size = Math.min(sizeOf(run), row.length);
  const back = linkOf(doc, run, move.pin !== undefined, size);
  const link: Link = {
    // Its own place: by its own clock (not the tick of its edit), so it goes
    // before what was put there earlier in its edit. A part that is not the
    // first of its row is as typed, as where the move took the part before it
    // (see below): it ranks so in any order.
    slot: isPart
      ? undefined
      : row.slot !== 0
        ? nameIn(doc, row.slot)
        : (move.pin ?? move.real),
    low: row.low,
    ...move,
    to: row.to,
    cut: 0,
    length: row.length,
  };
  const parent = row.parent === 0 ? undefined : nameIn(doc, row.parent);
  // Items that go on right after the ones before them, as typed, keep no link
  // if the move took those: the link of those, which names them too (see
  // `lastMoveOf`), is theirs. So they are as where no other link was.
  connect(doc, run, link, parent, row.before, isPart && isAfterTaken);
  const to = run.owner;
  addUpdated(from);
  addUpdated(to);
  if (!isNew(doc, run)) {
    if (isInNew(to)) doc["_crdt"]!.mixed.add(to);
    return back;
  }
  // New items that leave a new node are as inserted where they go.
  if (wasInNew && !isInNew(to))
    pushDeletes(
      doc,
      pieceOf(doc, run).filter((each) => each.text && isNew(doc, each)),
      doc["_inverseOperations"][0],
    );
  return wasInNew || back;
}

/**
 * The link of the last move of the item at `offset` of `run`: its own, or the
 * one of the items it still follows as typed (a move took them together, and
 * `run` was cut from them later); and the clock after the last item that its
 * move named.
 */
function lastMoveOf(doc: Doc, run: Run, offset: number) {
  let at: Run | undefined = run;
  while (at && !at.link && !at.before && at.ps === at.s && at.pc === at.c - 1)
    at = linkedTo(doc, at);
  if (!at?.link) return undefined;
  // Only if its move named the item (see `Link`): else the order the moves
  // come in would decide.
  const { link } = at;
  const end = at.c + link.length;
  return run.c + offset < end ? { link, end } : undefined;
}

/** The last move of the item `id` (see `lastMoveOf`), if it is here. */
function lastMoveOfItem(doc: Doc, id: string) {
  const item = find(doc, id);
  return item && lastMoveOf(doc, item.run, item.offset);
}

/**
 * The item `id` keeps `move`, the last move that named it, as a link of its
 * own: another move took only the items before it, which named it too (see
 * `lastMoveOf`). Else a move older than that one would win on it where it
 * comes later. It ranks as typed, as it did.
 */
function keepMove(
  doc: Doc,
  id: string,
  { link, end }: { link: Link; end: number },
) {
  const run = headOrTail(find(doc, id)!, true);
  const length = end - run.c;
  keep(run);
  setLink(run, { ...link, slot: undefined, low: false, cut: 0, length });
}
