import type { Undone } from "../../undoOwn.js";
import type { Doc, DocNode } from "../../main.js";
import type { DocOperation } from "../../operations.js";
import type {
  CrdtBack,
  CrdtDelete,
  CrdtInsertLetters,
  CrdtMove,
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
  isHidden,
  isInNew,
  isNew,
  itemsOf,
  nameIn,
  placeIn,
  type Items,
} from "./items.js";
import {
  Run,
  endOf,
  firstRun,
  followersOf,
  goAboveNext,
  goesWith,
  goesWithNext,
  isNextOf,
  headOrTail,
  isRestOf,
  leftAt,
  leftOf,
  isSame,
  keep,
  makePlaces,
  movedLeft,
  nextTo,
  originFor,
  parentOf,
  partOf,
  place,
  pieceOf,
  placeOf,
  refOf,
  removeRun,
  runAfter,
  runBefore,
  split,
  stay as stayAt,
  topAfter,
  usualLeft,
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
): CrdtInsertLetters => [7, idAt(doc, run), run.text, life, at, 0];

/** Inserts the letters `text`, from the id `name` on, at `index`. */
export function insertLetters(
  origin: Origin,
  index: number,
  text: string,
  name: Name,
) {
  const { seq, target, ps, pc, ls, lc } = origin;
  const { doc } = seq.node;
  let left: CrdtInsertLetters[4] = refOf(seq);
  let next: string | 0 = 0;
  // The rows of a batch of others are not kept.
  if (ps >= 0 && !doc["_crdt"]!.isRemote) {
    const at = idAt(doc, { s: ps, c: pc });
    if (target) {
      const own = { s: ls, c: lc };
      left = isSame(own, usualLeft(target, 0)) ? 0 : idAt(doc, own);
      next = at;
    } else left = at;
  }
  recordInsert(seq, index, [7, idAt(doc, name), text, 0, left, next]);
  place(origin, index, text, name);
}

/** Adds an insert of letters to `rows`. */
function pushInsert(rows: DocOperation[], operation: CrdtInsertLetters) {
  const [, start, text, life] = operation;
  const last = rows.at(-1);
  // New letters have the life 0, and say where they go.
  if (life === 0 || last?.[0] !== 7 || last[3] !== life) rows.push(operation);
  // Letters that come back next to the ones before: one insert for them all.
  else if (idAfter(last[1], last[2].length) === start)
    rows[rows.length - 1] = [7, last[1], last[2] + text, life, 0, 0];
  else if (idAfter(start, text.length) === last[1])
    rows[rows.length - 1] = [7, start, text + last[2], life, 0, 0];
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
  const { isRemote } = doc["_crdt"]!;
  const { s, c } = nameIn(doc, start);
  if (isRemote && life === 0) checkNew(doc, start, { s, c });
  // Letters that are here already are left as they are, like nodes: a row
  // with some of them here puts back only the others (`insertMissing`).
  const items = itemsOf(doc);
  const here = items.from(s, c);
  if (here && here.c < c + text.length) {
    // An insert is one of these letters or of new ones, not of a node.
    check(doc, start, false, text.length, true);
    return insertMissing(doc, operation, items, here, { s, c });
  }
  // Not through `insertMissing`, for the speed of what others type.
  takeId(doc, { s, c: c + text.length - 1 });
  insertAt(doc, operation, text, { s, c });
}

/** An id that another replica made: new ids come after it. */
export function takeId(doc: Doc, name: Name) {
  const { ids } = doc["_crdt"]!;
  // One of this session past what it made: another replica has the session.
  if (name.s === ids["_index"] && name.c >= ids["_made"]) ids.renew();
}

/** Puts new letters where the operation says. */
function insertAt(
  doc: Doc,
  [, , , , left, next]: CrdtInsertLetters,
  text: string,
  name: Name,
) {
  // Letters to bring back that never were here.
  if (!left && !next) return;
  const rank = { ...name, at: undefined };
  const origin = originFor(doc, { left, next }, rank, false);
  const index = endOf(origin.left);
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
  const [, , text, life, prev, next] = operation;
  const end = c + text.length;
  let at = c;
  let run: Run | undefined = here;
  while (at < end) {
    const from = Math.max(at, run && run.c < end ? run.c : end);
    if (from > at) {
      const left = at > c && life === 0 && idAt(doc, { s, c: at - 1 });
      insertAt(
        doc,
        left ? [7, "", "", 0, left, 0] : operation,
        text.slice(at - c, from - c),
        { s, c: at },
      );
    }
    if (!run || from === end) return;
    const to = Math.min(end, run.c + sizeOf(run));
    // An undo made here restores the letters from the life that they have now.
    const isBack = !prev && !next && !doc["_crdt"]!.isRemote;
    const given = isBack ? run.life + Math.min(run.gone, 1) : life;
    const old = run.text.slice(from - run.c, to - run.c);
    const now = text.slice(from - c, to - c);
    if (old !== "" && old !== now)
      replaceOld(doc, { s, c: from }, old, now, given);
    else if (given > run.life) revive(partOf(run, from, to), now, given);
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
    const run = itemsOf(doc).find(s, at)!;
    if (life < run.life || (life === run.life && next[i]! <= old[i]!)) continue;
    deleteItems(run.owner, startOf(run.owner, run) + at - run.c, 1);
    const mark = itemsOf(doc).find(s, at)!;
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
    recordInsert(seq, startOf(seq, run), [7, start, text, life, 0, 0]);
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
    if (mark?.gone && !mark.at && isRestOf(mark, run)) {
      const text = run.text.slice(offset);
      taken.push(new Run(run.s, run.c + offset, text, seq, run.life));
      keep(run);
      keep(mark);
      run.text = run.text.slice(0, offset);
      tree.resize(run, -1);
      mark.c--;
      mark.pc--;
      mark.lc--;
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
    if (b.s !== s || b.life !== life) return false;
    if (b.c === end) return true;
    if (isNew(doc, { s, c: end - 1 }) !== isNew(doc, b)) return false;
    for (const [run] of itemsOf(doc).within(s, end, b.c - 1))
      if (!run.gone || run.life < life) return false;
    return true;
  };
  const sorted =
    runs.length > 1
      ? byName(doc, runs, (run) => run).sort((a, b) => a.life - b.life)
      : runs;
  for (let i = 0; i < sorted.length; ) {
    const first = sorted[i]!;
    let last = first;
    for (i++; sorted[i] && joins(last, sorted[i]!); i++) last = sorted[i]!;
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
  const { batches, isRemote } = doc["_crdt"]!;
  const { s, c } = nameIn(doc, start);
  const last = nameIn(doc, end || start);
  if (last.s !== s) return;
  for (const [run, from, at] of itemsOf(doc).within(s, c, last.c)) {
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
 * The runs with the `length` items from `index` of `source`, and no others:
 * the marks after them too if they go to its end, and the ones before them if
 * they start it, unless `isExact`. So what others type at the start of a text,
 * before those marks (see `originAt`), goes with the letters that were first.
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
  const first = index === 0 && !isExact ? firstRun(tree)! : head;
  let last: Run | undefined;
  if (!toEnd) {
    last = seek(source, index + length - 1);
    const size = index + length - source.before;
    if (size < sizeOf(last)) split(last, size);
  }
  const taken: Run[] = [];
  for (let run: Run | undefined = first; run; run = runAfter(tree, run)) {
    if (!run.isLeft) taken.push(run);
    if (run === last) break;
  }
  return taken;
}

/** Adds the items of `run` to `items`, with the ones that they follow. */
function pushItems(doc: Doc, items: [string, number][], run: Run) {
  const id = idAt(doc, run);
  const last = items.at(-1);
  if (last && idAfter(...last) === id) last[1] += sizeOf(run);
  else items.push([id, sizeOf(run)]);
}

/**
 * The runs `taken`, a range of a text, without the letters that a move does not
 * have to name: the ones typed after another one of them, as they go with it. So
 * a format of a text that was typed in many times names few of them, and makes
 * few places.
 */
export function withoutTyped(doc: Doc, taken: readonly Run[]) {
  const { tree } = taken[0]!.owner;
  /** What something that does not go with it hangs from: the move names it. */
  const holders = new Set<Run>();
  const hold = (run: Run | undefined) => {
    for (let at = run && parentOf(doc, run); at && !holders.has(at); ) {
      holders.add(at);
      at = parentOf(doc, at);
    }
  };
  // The places that something left at both ends and in between, and the
  // letters next to them.
  let run = runBefore(tree, taken[0]!);
  for (; run?.isLeft; run = runBefore(tree, run)) hold(run);
  hold(run);
  const last = taken.at(-1)!;
  for (run = taken[0]!; run !== last; run = runAfter(tree, run)!)
    if (run.isLeft) hold(run);
  for (run = runAfter(tree, last); run?.isLeft; run = runAfter(tree, run))
    hold(run);
  hold(run);
  for (;;) {
    const { size } = holders;
    const named = namedIn(doc, taken, holders);
    // The places that they leave stay.
    for (const run of named) hold(run);
    if (holders.size === size) return named;
  }
}

/** The runs of `taken` that a move names (see `withoutTyped`). */
function namedIn(doc: Doc, taken: readonly Run[], holders: ReadonlySet<Run>) {
  const items = itemsOf(doc);
  const { tree } = taken[0]!.owner;
  const named: Run[] = [];
  /** The runs after the last one named, and whether one came with nothing. */
  let near = new Set<Run>();
  let isFirst = false;
  for (const [i, run] of taken.entries()) {
    const last = named.at(-1);
    const isNext = last?.s === run.s && last.c + sizeOf(last) === run.c;
    // Not after a place that something left there: an undo can put it back.
    const isNear = i > 0 && runBefore(tree, run) === taken[i - 1];
    if (
      last &&
      isNear &&
      !isNext &&
      isTyped(run) &&
      !holders.has(run) &&
      !(isFirst && run.isCarried)
    ) {
      const { s, c } = leftOf(doc, run)!;
      const { run: left, offset } = items.placeAt(s, c)!;
      if (near.has(left) || (left === last && offset === sizeOf(last) - 1)) {
        near.add(run);
        isFirst ||= !run.isCarried;
        continue;
      }
    }
    named.push(run);
    near = new Set();
    isFirst = false;
  }
  return named;
}

/** Whether the letters of `run` are where they were typed, after another one. */
const isTyped = (run: Run) => !run.at && !goesWithNext(run) && goesWith(run);

type MoveOptions = {
  /** After what others put there at the same time. */
  isLow?: boolean;
  /**
   * An undo or a redo: what came with the items goes back with them, and what is
   * between them now. What was deleted there stays, for a redo to find it where
   * it was, unless it is before something that goes.
   */
  isBack?: boolean;
  /** What others typed after them in a node that this undo deletes goes too. */
  undone?: Undone | undefined;
  /** The ones that go with them too (see `withoutTyped`). */
  all?: readonly Run[];
};

/**
 * Moves the runs `taken` to right after the run `left` of `seq`, or to its
 * start without it.
 */
export function moveTo(
  doc: Doc,
  taken: readonly Run[],
  seq: Seq,
  left: Run | undefined,
  { isLow = false, isBack = false, undone, all = taken }: MoveOptions = {},
) {
  const { voids, stuck } = doc["_crdt"]!;
  const moves: CrdtMove[] = [];
  /** Adds a move to right after `left`: its place is found before any is made. */
  const add = (
    items: [string, number][],
    to: Seq,
    left: Run | undefined,
    isLow: boolean,
    stays: [string, string][],
  ) => {
    goAboveNext(to, left);
    const { left: prev, next } = nextTo(doc, to, left);
    moves.push([9, items, prev, next, isLow, stays, ""]);
  };
  const isTaken = new Set(all);
  const stays: [string, string][] = [];
  const stay = (run: Run, at: Name) =>
    stays.push([idAt(doc, placeOf(run)), idAt(doc, at)]);
  /** Whether the item after the place `at` of its move is taken too. */
  const isInside = (at: Name) => {
    const next = itemsOf(doc).placeAt(at.s, at.c + 1)?.run;
    return next !== undefined && isNextOf(next) && isTaken.has(next);
  };
  /** Whether `run` is a letter of others in a text that the undo deletes. */
  const isInGone = ({ owner, s, c }: Run) => {
    if (!undone || owner.key === undefined || !undone.others(s, c, 1))
      return false;
    let node: DocNode | undefined = owner.node;
    while (node && !undone.gone.has(node.id)) node = node.parent;
    return node !== undefined;
  };
  /** What `runs` leave where they are: their places, and what goes with them. */
  const stayAll = (runs: readonly Run[]) => {
    for (const run of runs) {
      const at = movedLeft(doc, run);
      if (at) stay(run, at);
    }
    const going = new Set<Run | undefined>();
    for (const [run, at] of followersOf(doc, runs)) {
      if (isTaken.has(run)) continue;
      const isStaying =
        !isBack ||
        (isSame(at, { s: run.ls, c: run.lc }) &&
          (run.gone > 0
            ? !going.has(run.target)
            : !isInside(at) && !isInGone(run)));
      if (isStaying) stay(run, at);
      else going.add(run);
    }
  };
  // The circles that there are can go away with this: what goes with nothing
  // because of one stays so, and then what does not count.
  for (const run of byName(doc, stuck, placeOf))
    stay(run, { s: run.ls, c: run.lc });
  for (const run of byName(doc, voids, placeOf))
    for (let { s, c } = run, k = 0; k < sizeOf(run); k++) {
      const live = partOf(itemsOf(doc).find(s, c + k)!, c + k, c + k + 1);
      if (isTaken.has(live)) continue;
      isTaken.add(live);
      stayAll([live]);
      add([[idAt(doc, live), 1]], live.owner, live, false, stays.splice(0));
    }
  const items: [string, number][] = [];
  for (const run of taken) pushItems(doc, items, run);
  stayAll(taken);
  add(items, seq, left, isLow && left !== undefined, stays);
  for (const move of moves) applyMove(doc, move);
}

/** Applies a move (see `CrdtMove`): without a stamp, one of this replica. */
export function applyMove(doc: Doc, move: CrdtMove) {
  const crdt = doc["_crdt"]!;
  const [, items, left, next, isLow, stays, stamp] = move;
  let count = 0;
  for (const [, length] of items) count += length;
  let first: Name;
  if (stamp === "") {
    const { ids } = crdt;
    crdt.goAbove(crdt.edit.p - 1);
    const made = ids["_made"];
    const s = ids["_index"];
    // Not right after the clock of the place that it goes after: that would be
    // the next one of the same move (see `isNextOf`).
    if (!next && left === idAt(doc, { s, c: made - 1 })) {
      crdt.goAbove(made);
      if (ids["_made"] === made) ids.take(1);
    }
    first = { s, c: ids.take(count) };
  } else {
    first = nameIn(doc, stamp);
    takeId(doc, { s: first.s, c: first.c + count - 1 });
  }
  crdt.lastMove = Math.max(crdt.lastMove, first.c);
  const own = items.map(([id, length]) => [nameIn(doc, id), length] as const);
  // Next to a place that one of them left, as an undo: it stays there.
  const at = leftAt(doc, { left, next });
  const isBack = own.some(([{ s, c }, length]) => {
    const from = at?.run.s === s ? at.run.c + at.offset - c : -1;
    return from >= 0 && from < length;
  });
  const kept = stays.map(([id, place]) => {
    const run = headOrTail(placeIn(doc, id)!, true);
    stayAt(doc, run, nameIn(doc, place));
    return run;
  });
  const taken = makePlaces(
    doc,
    {
      items: own,
      to: { left, next },
      isBack,
      isLow,
      first,
      seq: first.c - crdt.edit.c,
      p: crdt.edit.p,
    },
    kept,
  );
  doc["_operations"][0].push([
    9,
    items,
    left,
    next,
    isLow,
    stays,
    idAt(doc, first),
  ]);
  const back: CrdtBack = [11, [], []];
  /** Adds `length` items from `item` on, which left the ones from `place` on. */
  const push = (item: string, length: number, place: string | 0) => {
    const [, runs, places] = back;
    const last = runs.at(-1);
    const from = places.at(-1);
    const isNext =
      last &&
      idAfter(...last) === item &&
      (from && place ? idAfter(from, last[1]) === place : from === place);
    if (isNext) last[1] += length;
    else {
      runs.push([item, length]);
      places.push(place);
    }
  };
  const all = itemsOf(doc);
  /** Whether `run` is in one of the new places. */
  const isMade = ({ at }: Run) =>
    at?.s === first.s && at.c >= first.c && at.c < first.c + count;
  const to = all.placeAt(first.s, first.c)!.run.owner;
  addUpdated(to);
  /** `run` left `owner`, where its items were in the places from `place` on. */
  const leave = (
    run: Run,
    owner: Seq,
    item: Name = run,
    size = sizeOf(run),
    place?: Name,
  ) => {
    if (!isNew(doc, item)) {
      if (isInNew(to)) crdt.mixed.add(to);
    } else if (isInNew(owner)) {
      // New items that leave a new node are as inserted where they go. An undo
      // deletes them last, after what the edit moved into them is out.
      if (isInNew(to) || !run.text) return;
      const deletes: DocOperation[] = [];
      pushDeletes(doc, [run], deletes);
      doc["_inverseOperations"][0].unshift(...deletes);
      return;
    }
    push(idAt(doc, item), size, place ? idAt(doc, place) : 0);
  };
  let from = 0;
  for (const { owner, item, place, size } of taken) {
    addUpdated(owner);
    // What came with them can have cut the run of their new places.
    for (let k = 0; k < size; ) {
      const { run } = all.placeAt(first.s, first.c + from + k)!;
      const length = sizeOf(run);
      /** What went with it. */
      const leaveAll = (piece: readonly Run[]) => {
        for (const each of piece) if (!each.isLeft) leave(each, owner);
      };
      if (!run.isLeft)
        for (const kid of run.befores ?? []) leaveAll(pieceOf(doc, kid));
      leave(run, owner, { s: item.s, c: item.c + k }, length, {
        s: place.s,
        c: place.c + k,
      });
      k += length;
      const { tree } = run.owner;
      for (let last = run; !run.isLeft; ) {
        const kid = topAfter(doc, tree, last);
        if (!kid || parentOf(doc, kid) !== run || isMade(kid)) break;
        const piece = pieceOf(doc, kid);
        leaveAll(piece);
        last = piece.at(-1)!;
      }
    }
    from += size;
  }
  if (back[1].length > 0) doc["_inverseOperations"][0].push(back);
}

/** Items that an undo of a move puts back. */
type Part = {
  runs: () => Run[];
  /** The place that they left, and how many they are. */
  at: Name | undefined;
  size: number;
};

/**
 * Applies what undoes a move (see `CrdtBack`), in an undo or a redo that inserts
 * the nodes `inserted`, and `coming` after this.
 */
export function applyBack(
  doc: Doc,
  [, items, places]: CrdtBack,
  inserted: ReadonlySet<string>,
  coming: ReadonlySet<string>,
  undone: Undone | undefined,
) {
  const all = itemsOf(doc);
  /** Whether nobody sees `seq`, not even after this undo. */
  const isLeftOut = (seq: Seq) => {
    let { node } = seq;
    while (node.parent && !doc.getNodeById(node.parent.id)) node = node.parent;
    return isHidden(seq) && !coming.has(node.id);
  };
  /** The items to put back, by the runs of the places that they left. */
  const parts = items.flatMap(([id, length], i) => {
    const { s, c } = nameIn(doc, id);
    const from = places[i]!;
    const place = from ? nameIn(doc, from) : undefined;
    const out: Part[] = [];
    for (let k = 0; k < length; ) {
      const start = c + k;
      const at = place && { s: place.s, c: place.c + k };
      let size = length - k;
      if (at) {
        const { run, offset } = all.placeAt(at.s, at.c)!;
        size = Math.min(size, sizeOf(run) - offset);
      }
      const runs = () =>
        [...all.within(s, start, start + size - 1)].map(([run, a, b]) =>
          partOf(run, a, b),
        );
      out.push({ runs, at, size });
      k += size;
    }
    return out;
  });
  for (let i = 0; i < parts.length; ) {
    let left: Run | undefined;
    const taken: Run[] = [];
    // The ones that left a row of places go back as a row, and what went with
    // one of them (without a place that it left) after it.
    for (; parts[i]; i++) {
      const { runs, at, size } = parts[i]!;
      if (at) {
        const next = left && runAfter(left.owner.tree, left);
        if (left && !(next && isSame(placeOf(next), at))) break;
        left = headOrTail(all.placeAt(at.s, at.c + size - 1)!, false);
      }
      taken.push(...runs());
    }
    const { owner } = left!;
    // What is seen does not go back to a place that others deleted: not the
    // deleted letters either, as what others typed after them goes too.
    const isLost =
      isLeftOut(owner) &&
      taken.some(
        (run) => !isHidden(run.owner) && !inserted.has(idAt(doc, run)),
      );
    if (!isLost) moveTo(doc, taken, owner, left, { isBack: true, undone });
  }
}
