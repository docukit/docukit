import type { Doc, DocNode } from "../../main.js";
import type { JsonNodeLinks } from "./types.js";
import type { Json } from "../../types.js";
import {
  MAX_STORED_NODES,
  readColumn,
  readColumns,
  writeColumn,
  writeColumns,
} from "../../columns.js";
import { MAX_CLOCK } from "../../idGenerator.js";
import { sizeOf, textOf } from "../../text/runs.js";
import { invalidStored, nextIn } from "../../utils.js";
import {
  Items,
  byName,
  idAt,
  idsOf,
  itemsOf,
  isHidden,
  mapIn,
  nameIn,
  nameOf,
  readValues,
  runsOf,
  stateOf,
} from "./items.js";
import {
  NODE,
  Run,
  Seq,
  endPlaceOf,
  firstRun,
  hangAgain,
  isNewer,
  isNextOf,
  isRestOf,
  isBefore,
  isSame,
  noteApart,
  parentOf,
  placeOf,
  tailOf,
  usualLeft,
  type Name,
  type Place,
  type Stamp,
} from "./seq.js";
import { isInverse, tickOf } from "./wire.js";

// What `crdt()` adds to a stored document (see `JsonNodeLinks`): rows of
// numbers, written by columns (see `writeColumns`). An id or a stamp is two of
// them: the index of its session in `sessions` plus 1, and its clock from
// another one, which its row says. Two zeros are none.
//
// All the sequences are written the same, one after the other, each as its
// runs (a session, a clock and a length, negative for a mark), and a row in
// `links` for each run whose place does not say what it hangs from: by default
// the last older one before it (see `parentIn`). They go in this order:
//
// 1. The texts of the tree, with their runs in the `letters` column.
// 2. The sequences of the nodes that are out of the tree, in one of their own.
// 3. The children of the nodes of the tree. Their ids are in the document
//    already, so only their marks are written.
//
// "Which run" is always a number that counts them all.

/** The rows of `links`: see `linkRow`. */
const LINK_COLUMNS = 7;
/** What the flags of a row of `links` say. It has places that a move made. */
const MOVED = 1;
/** It hangs from where it seems to. */
const INFERRED = 2;
const BEFORE = 4;
/** Its items left. Not for the first place of an item: a newer one says it. */
const LEFT = 8;
/** It stays next to the place that its item left. */
const STAYS = 16;
const LOW = 32;
/** The next one of `names` is the place that it was put after. */
const HAS_LEFT = 64;
const VOID = 128;
/** The next one of `names` is where it stays. */
const HAS_STAY = 256;
const STUCK = 512;

export const invalidLinks = () => invalidStored("its links are not valid");

/** `value`, which a valid stored document has. */
export function must<T>(value: T | undefined): T {
  if (value === undefined) throw invalidLinks();
  return value;
}

/** Adds `name` to the numbers `rows`, its clock from the clock `from`. */
const nameWriter =
  (sessionIndex: (session: number) => number) =>
  (rows: number[], name: Name | undefined, from: number) => {
    if (name && name.s >= 0) rows.push(sessionIndex(name.s) + 1, name.c - from);
    else rows.push(0, 0);
  };

/**
 * The name in the columns `at` and `at + 1` of the row `row`, if any (see
 * `nameWriter`). New ids and stamps come after it (see `CrdtIds`).
 */
function readName(
  doc: Doc,
  sessions: number[],
  columns: number[][],
  row: number,
  at: number,
  from: number,
) {
  const index = columns[at]![row]!;
  if (index === 0) return undefined;
  const c = columns[at + 1]![row]! + from;
  const name = { s: must(sessions[index - 1]), c };
  doc["_crdt"]!.ids.saw(c + 1);
  return name;
}

/** What the places of a move go on with: the next place, and the next item. */
type Chain = Omit<Place, "isVoid"> & { item: Name };

/** Whether the same edit made both places: they are as far from its tick. */
const isSameEdit = (a: Omit<Place, "isVoid">, b: Omit<Place, "isVoid">) =>
  a.s === b.s && a.c - a.seq === b.c - b.seq;

const noChain: Chain = {
  s: -1,
  c: 0,
  seq: 0,
  isLow: false,
  item: { s: -1, c: 0 },
};

/** What goes on after `run`, whose first place is `place`. */
const chainAfter = (run: Run, { s, c, seq, isLow }: Place): Chain => ({
  s,
  c: c + sizeOf(run),
  seq: seq + sizeOf(run),
  isLow,
  item: { s: run.s, c: run.c + sizeOf(run) },
});

/** The rows of `width` numbers in `numbers`, by columns, or "" without rows. */
const writeRows = (numbers: readonly number[], width: number) =>
  numbers.length > 0 ? writeColumns(numbers, width) : "";

/**
 * The rows of `width` numbers that `writeRows` wrote as `text`, by columns: an
 * array for each row would take a fifth of the load of an edited text.
 */
const readRows = (text: unknown, width: number) =>
  text === undefined || text === ""
    ? new Array<number[]>(width).fill([])
    : must(readColumns(text, width, MAX_STORED_NODES));

/** The place that a run seems to hang from (see `parentIn`). */
type Inferred = {
  place: Name;
  /** Whether the run goes with the item of that place, if that left it. */
  follows: boolean;
};

/**
 * The place that `run`, the next one of its sequence, hangs from mostly: the
 * last one older than it of `open`, which loses the newer ones, as they are
 * done. Or the first one of an item that a move brought here after `run` was
 * put next to it: `run` came with that. And what a move made hangs from the
 * one that the same move made before (see `Chain`).
 */
function parentIn(
  doc: Doc,
  open: Run[],
  run: Run,
  next: Chain,
): Inferred | undefined {
  if (run.at && isSame(run.at, next) && isSameEdit(run.at, next))
    return { place: { s: next.s, c: next.c - 1 }, follows: false };
  let last = open.at(-1);
  while (last) {
    const own = placeOf(run);
    const place = endPlaceOf(last);
    if (isNewer(doc, own, place)) return { place, follows: false };
    const item = tailOf(last);
    if (last.at && isNewer(doc, own, item))
      return { place: item, follows: true };
    open.pop();
    last = open.at(-1);
  }
  return undefined;
}

/**
 * Whether `run`, the next one of its sequence, hangs from where it seems to, in
 * a document where nothing moved, as mostly: `parentIn` without a name for each
 * run, for the speed of a save. With `isRead`, it does from now on.
 */
function isUsual(doc: Doc, open: Run[], run: Run, isRead = false) {
  let last = open.at(-1);
  while (last && !isNewer(doc, run, tailOf(last))) {
    open.pop();
    last = open.at(-1);
  }
  const s = last ? last.s : -1;
  const c = last ? last.c + sizeOf(last) - 1 : -1;
  if (isRead) {
    run.ps = run.ls = s;
    run.pc = run.lc = c;
  }
  return !run.before && run.ps === s && (s < 0 || run.pc === c);
}

/**
 * The ones of `runs`, all of a sequence, that were put before another one if no
 * two were put there at the same time, with that one: the next one older than
 * it, if that is newer than the last one older than it, and so after that (see
 * `nextTo` in `seq.ts`). Or what is between two items that moved here together:
 * it came with them, and was put before the second one (see `cameWith`).
 */
function beforesIn(doc: Doc, runs: readonly Run[], isRead = false) {
  // By the index of each run: a map takes half of the save of an edited text.
  const found = new Array<Run | undefined>(runs.length).fill(undefined);
  /** The runs until now with none older after them, from the oldest one. */
  const open: number[] = [];
  /** The last run that a move made. */
  let moved = -1;
  for (let at = 0; at < runs.length; at++) {
    const run = runs[at]!;
    const prev = isRead ? undefined : runs[at - 1];
    // As it is written, whatever pieces it is in here. Not while it is read, as
    // what it hangs from is a guess until then.
    const isRest = prev && !prev.gone === !run.gone && isRestOf(run, prev);
    if (run.at) {
      const last = moved < at - 1 ? runs[moved] : undefined;
      if (last && isAfterInBoth(run, last)) {
        // There is one at least: the one before `run` is always open.
        let first = at;
        while (open.at(-1)! > moved) first = open.pop()!;
        found[first] = run;
      }
      moved = at;
    }
    if (isRest) continue;
    const own = placeOf(run);
    let top = open.at(-1);
    while (top !== undefined && isNewer(doc, placeOf(runs[top]!), own)) {
      open.pop();
      const last = open.at(-1);
      if (last === undefined || isNewer(doc, own, placeOf(runs[last]!)))
        found[top] = run;
      top = last;
    }
    open.push(at);
  }
  return found;
}

/** Whether `run` was put after `inferred`, or at the start without it. */
const hangsFrom = (run: Run, inferred: Inferred | undefined) =>
  inferred
    ? !run.before && isSame({ s: run.ps, c: run.pc }, inferred.place)
    : run.ps < 0;

/**
 * Whether `run` is right after `last` where it is, and was where it was put.
 * A move made both.
 */
const isAfterInBoth = (run: Run, last: Run) => {
  const { at, s, c } = run;
  const size = sizeOf(last);
  return (
    isSame({ s, c }, { s: last.s, c: last.c + size }) &&
    isSame(at!, { s: last.at!.s, c: last.at!.c + size })
  );
};

/**
 * Whether `run`, put before the item of `next` (see `beforesIn`), was there
 * before the move that brought that one: it came with the item before it.
 */
const cameWith = (doc: Doc, run: Run, next: Run) =>
  next.at !== undefined && isNewer(doc, next.at, run);

/** Whether `run` was put before `next`, and goes with what it mostly does. */
function isRightBefore(doc: Doc, run: Run, next: Run) {
  const isOld = cameWith(doc, run, next);
  const left = isOld ? { s: next.s, c: next.c - 1 } : usualLeft(next, 0);
  return (
    run.before &&
    isSame({ s: run.ps, c: run.pc }, isOld ? next : placeOf(next)) &&
    isSame({ s: run.ls, c: run.lc }, left)
  );
}

/** The place that `run`, put before the next one, goes with mostly. */
function leftOfNext(doc: Doc, { ps, pc, target, via }: Run): Name {
  // Letters that go with one that moved are before its new place.
  if (target && !via) return usualLeft(target, 0);
  const { run, offset } = must(itemsOf(doc).placeAt(ps, pc));
  return usualLeft(run, offset);
}

/** The values of a ghost, by key: every replica must store the same. */
function sortedValues(ghost: DocNode) {
  const values = ghost["_stateJson"](false);
  const sorted: typeof values = {};
  for (const key of Object.keys(values).sort()) sorted[key] = values[key]!;
  return sorted;
}

/** The runs of some sequences, as they are written (see `writeIdColumns`). */
type Column = { runs: number[]; nextClocks: number[]; session: number };

/** Writes the sequences of a document (see `TextEngine.lettersWriter`). */
export function seqWriter(sessionIndex: (session: number) => number) {
  const letters: Column = { runs: [], nextClocks: [], session: 0 };
  /** The runs of the sequences that are out of the tree. */
  const others: Column = { runs: [], nextClocks: [], session: 0 };
  /** How many runs are written: the number of the next one. */
  let at = 0;
  const links: number[] = [];
  let lastLink = 0;
  let chain = noChain;
  const names: number[] = [];
  const lives: number[] = [];
  let lastLife = 0;
  const marks: number[] = [];
  const hidden: number[] = [];
  const keys: string[] = [];
  const hiddenTexts: string[] = [];
  const ghosts: [string, Record<string, Json>][] = [];
  /** The rows of runs that go before an item, until a run older comes. */
  let befores: { row: number; run: Run }[] = [];

  const lifeRow = (life: number) => {
    lives.push(at - lastLife, life);
    lastLife = at;
  };
  const writeName = nameWriter(sessionIndex);
  const linkRow = (
    doc: Doc,
    run: Run,
    open: Run[],
    next?: Run,
    hasRow = false,
  ) => {
    const { isMoved } = doc["_crdt"]!;
    // The ones that go before the first place of the next run older than them,
    // as they mostly do (the newer ones after them hang from them), do not say
    // it (`0, 0`), and the reader finds it so. The others wait.
    if (befores.length > 0)
      befores = befores.filter((other) => {
        const own = placeOf(run);
        if (isNewer(doc, own, placeOf(other.run))) return true;
        if (isSame({ s: other.run.ps, c: other.run.pc }, own))
          links[other.row + 5] = links[other.row + 6] = 0;
        return false;
      });
    if (!isMoved && !hasRow)
      if (next ? isRightBefore(doc, run, next) : isUsual(doc, open, run))
        return;
    const inferred = parentIn(doc, open, run, chain);
    const { at: place, before, isLeft, isStuck, stay, ps: s, pc: c } = run;
    const left = { s: run.ls, c: run.lc };
    const isInferred = hangsFrom(run, inferred);
    const stays = stay !== undefined && isSame(stay, left);
    const hasStay = stay !== undefined && !stays;
    // The next item of the last ones that moved, in their next place.
    const isNext = isSame(run, chain.item);
    if (
      !hasRow &&
      isNext &&
      place &&
      isInferred &&
      isSame(place, chain) &&
      isSameEdit(place, chain) &&
      place.isLow === chain.isLow &&
      !(isLeft || place.isVoid || isStuck || stay)
    ) {
      chain = chainAfter(run, place);
      return;
    }
    if (!hasRow && !isNext && !place && !isStuck && !hasStay) {
      const isThere = next ? isRightBefore(doc, run, next) : isInferred;
      // One that was put after a place that was left, and has no row, stays.
      if (isThere) {
        const isAfterLeft =
          isMoved &&
          left.s >= 0 &&
          itemsOf(doc).placeAt(left.s, left.c)!.run.isLeft;
        const follows = next ? cameWith(doc, run, next) : inferred?.follows;
        if (stays === (isAfterLeft && !follows)) return;
      }
    }
    if (before) befores.push({ row: links.length, run });
    // Mostly the place that the next one was put after.
    const hasLeft = before && !isSame(left, leftOfNext(doc, run));
    // The next place of a move is mostly the one after the last one.
    links.push(
      at - lastLink,
      (place ? MOVED + (isLeft ? LEFT : 0) : 0) +
        (place?.isLow ? LOW : 0) +
        (place?.isVoid ? VOID : 0) +
        (isInferred && inferred ? INFERRED : 0) +
        (before ? BEFORE : 0) +
        (stays ? STAYS : 0) +
        (hasLeft ? HAS_LEFT : 0) +
        (hasStay ? HAS_STAY : 0) +
        (isStuck ? STUCK : 0),
    );
    links.push(!place || isSameEdit(place, chain) ? 0 : place.seq + 1);
    writeName(links, place, chain.c);
    if (place) chain = chainAfter(run, place);
    writeName(links, isInferred ? undefined : { s, c }, run.c);
    if (hasLeft) writeName(names, left, run.c);
    if (hasStay) writeName(names, stay, run.c);
    lastLink = at;
  };

  /** Writes a sequence with its runs, in `column`. Returns how many. */
  const writeSeq = (seq: Seq, column: Column) => {
    const { doc } = seq.node;
    const { runs, nextClocks } = column;
    const start = at;
    let s = -1;
    let session = 0;
    /** The clock after the last run, and its length as it is written. */
    let end = 0;
    let length = 0;
    let last: Run | undefined;
    const open: Run[] = [];
    const all = [...seq.tree.runs()];
    const nexts = beforesIn(doc, all);
    // One loop, not a call per run: a save runs it for every run.
    for (let i = 0; i < all.length; i++) {
      const run = all[i]!;
      const more = run.gone === 0 ? run.text.length : -run.gone;
      // Runs that follow in clock are written as one.
      if (last && more < 0 === length < 0 && isRestOf(run, last)) {
        length += more;
        runs[runs.length - 1] = length;
        open[open.length - 1] = run;
        if (run.at) chain = chainAfter(run, run.at);
      } else {
        linkRow(doc, run, open, nexts[i]);
        if (run.life > 0) lifeRow(run.life);
        open.push(run);
        let next = end;
        if (run.s !== s) {
          if (s >= 0) nextClocks[session] = end;
          s = run.s;
          session = sessionIndex(s);
          next = nextClocks[session] ?? 0;
        }
        length = more;
        runs.push(session - column.session, run.c - next, length);
        column.session = session;
        at++;
      }
      last = run;
      end = run.c + Math.abs(more);
    }
    // What is written has a run at least (see `keeps`).
    nextClocks[session] = end;
    befores = [];
    // The run that ends a text has length 0 (the rest of the string), or its
    // length as positive if it is a mark (after all the letters).
    if (seq.key !== undefined) runs[runs.length - 1] = length < 0 ? -length : 0;
    return at - start;
  };

  /**
   * Writes the children of the nodes of the tree: each child has a number, and
   * so do each mark and the end of each box.
   */
  const writeTree = (doc: Doc) => {
    const { seqs } = doc["_crdt"]!;
    const nextClocks: number[] = [];
    let lastMark = at;
    let lastSession = 0;
    let node: DocNode | undefined = doc.root;
    for (; node; node = nextIn(doc.root, node)) {
      const seq = seqs.get(node.id);
      let last: Run | undefined;
      const open: Run[] = [];
      const all = seq ? [...seq.tree.runs()] : [];
      const nexts = beforesIn(doc, all);
      for (const [i, run] of all.entries()) {
        const { s, c, gone, life, text } = run;
        const isRest = last && !last.gone === !gone && isRestOf(run, last);
        if (isRest) {
          open.pop();
          if (run.at) chain = chainAfter(run, run.at);
        } else {
          // One that seems to be the rest of the one before says that it is not.
          const isNext =
            !gone && last?.s === s && last.c + last.text.length === c;
          linkRow(doc, run, open, nexts[i], isNext);
        }
        open.push(run);
        last = run;
        if (!gone) {
          if (life === 0) at += text.length;
          // A life for each: the next one of its session can have another.
          else
            for (const _ of text) {
              lifeRow(life);
              at++;
            }
          continue;
        }
        const session = sessionIndex(s);
        if (isRest) marks.push(marks.pop()! + gone);
        else {
          if (life > 0) lifeRow(life);
          const next = nextClocks[session] ?? 0;
          marks.push(at - lastMark, session - lastSession, c - next, gone);
          lastMark = at++;
          lastSession = session;
        }
        nextClocks[session] = c + gone;
      }
      at++;
    }
  };

  return {
    runs: letters.runs,
    write: (node: DocNode, key: string) => {
      // What a load left for later says what they hang from.
      node.doc["_crdt"]!.ready();
      writeSeq(stateOf(node, key), letters);
    },
    keeps: (value: unknown) =>
      value instanceof Seq && firstRun(value.tree) !== undefined,
    /**
     * The last part of a stored document (see `JsonNodeLinks`), after the texts
     * of the tree.
     */
    links(doc: Doc) {
      const crdt = doc["_crdt"]!;
      const out = [...crdt.seqs.values()].filter(
        (seq) => isHidden(seq) && firstRun(seq.tree),
      );
      // By key, and by node in each: so that the numbers of all repeat.
      const sorted = byName(doc, out, ({ node }) => nameIn(doc, node.id)).sort(
        (a, b) =>
          // Not by `??`: a text can have the key "".
          a.key === b.key
            ? 0
            : a.key === undefined || (b.key !== undefined && a.key < b.key)
              ? -1
              : 1,
      );
      for (const seq of sorted) {
        const own = nameIn(doc, seq.node.id);
        // It counts from the last run, and its first run from it.
        const session = sessionIndex(own.s);
        writeName(hidden, own, others.nextClocks[session] ?? 0);
        others.nextClocks[session] = own.c + 1;
        const { key } = seq;
        if (key === undefined) {
          hidden.push(-writeSeq(seq, others));
          for (const run of seq.tree.runs())
            for (const id of idsOf(doc, run)) {
              const ghost = crdt.ghosts.get(id)!;
              ghosts.push([ghost.type, sortedValues(ghost)]);
            }
          continue;
        }
        let index = keys.indexOf(key);
        if (index < 0) index = keys.push(key) - 1;
        const text = textOf(seq);
        hidden.push(2 * index + (text ? 1 : 0));
        if (text) hiddenTexts.push(text);
        writeSeq(seq, others);
      }
      writeTree(doc);
      const [covered, stamps, pending, held] = writeStamps(
        doc,
        keys,
        sessionIndex,
      );
      const stored: JsonNodeLinks = [
        covered,
        writeRows(links, LINK_COLUMNS),
        writeRows(marks, 4),
        stamps,
        keys,
        writeRows(lives, 2),
        writeRows(hidden, 3),
        writeRows(others.runs, 3),
        hiddenTexts,
        writeRows(names, 2),
        ghosts,
        pending,
        held,
      ];
      // Without the parts at the end that are empty.
      while (stored.at(-1)?.length === 0) stored.pop();
      return stored;
    },
  };
}

const listOf = (value: unknown): unknown[] =>
  Array.isArray(value) ? value : [];

/**
 * Reads what `seqWriter` wrote (see `TextEngine.lettersReader`), with the last
 * part of the document, `last`.
 */
export function seqReader(
  column: unknown,
  sessions: number[],
  last?: JsonNodeLinks,
) {
  // Not a list before the format changed (see `CrdtDoc.read`).
  const stored: Partial<JsonNodeLinks> = Array.isArray(last) ? last : [];
  const [, linkRows, marks, , keys, lifeRows, hiddenRows, runRows] = stored;
  const [, , , , , , , , more, nameRows, ghosts] = stored;
  const links = readRows(linkRows, LINK_COLUMNS);
  const lives = readRows(lifeRows, 2);
  // The next row of each, and the run it is of, if any.
  let row = 0;
  let rowRun = links[0]![0] ?? NaN;
  let lifeRow = 0;
  let lifeRun = lives[0]![0] ?? NaN;
  let chain = noChain;
  const names = readRows(nameRows, 2);
  let nameRow = 0;
  /** The number of the next run. */
  let at = 0;
  const befores: Run[] = [];
  /** The runs that a move made, and all the ones that have a row. */
  const placed: Run[] = [];
  const rowed = new Set<Run>();
  /** The ones without a row that go with the item that they were put after. */
  const following = new Set<Run>();
  /** Runs put before one, after the place that that was put after. */
  const lefts: Run[] = [];
  /** The runs that hang from the place after their item. */
  const staying: Run[] = [];
  const setLeft = (run: Run) => {
    run.ls = run.ps;
    run.lc = run.pc;
  };
  /** Runs that go before the first next run older than them. */
  let beforeNext: Run[] = [];
  /** The runs that the next one can hang from (see `parentIn`). */
  const open: Run[] = [];
  /** The runs of each text (or sequence out of the tree) with more than one. */
  const edited: Run[][] = [];
  /** Finds the ones of `runs` that go before others: also without a row. */
  const readBefores = (doc: Doc, runs: readonly Run[]) => {
    const nexts = beforesIn(doc, runs, true);
    for (const [i, run] of runs.entries()) {
      const next = nexts[i];
      if (next && !rowed.has(run)) {
        run.before = true;
        if (cameWith(doc, run, next)) {
          run.ps = run.ls = next.s;
          run.pc = next.c;
          run.lc = next.c - 1;
          following.add(run);
        } else {
          ({ s: run.ps, c: run.pc } = placeOf(next));
          run.target = next;
          lefts.push(run);
          following.delete(run);
        }
      }
      if (run.before) befores.push(run);
    }
  };

  /** What the run `at` hangs from: its row, or else what its place says. */
  const hang = (doc: Doc, run: Run) => {
    if (at === lifeRun) {
      run.life = lives[1]![lifeRow++]!;
      lifeRun = at + (lives[0]![lifeRow] ?? NaN);
    }
    if (at !== rowRun && placed.length === 0) isUsual(doc, open, run, true);
    else if (at !== rowRun) {
      if (isSame(run, chain.item)) {
        const { s, c, seq, isLow } = chain;
        run.at = { s, c, seq, isLow, isVoid: false };
        placed.push(run);
        rowed.add(run);
      }
      const inferred = parentIn(doc, open, run, chain);
      if (run.at) chain = chainAfter(run, run.at);
      if (inferred) {
        ({ s: run.ps, c: run.pc } = inferred.place);
        if (inferred.follows) following.add(run);
      }
    } else {
      const flags = links[1]![row]!;
      const has = (flag: number) => Math.floor(flags / flag) % 2 === 1;
      if (has(MOVED)) {
        const name = must(readName(doc, sessions, links, row, 3, chain.c));
        const own = links[2]![row]!;
        const seq = own > 0 ? own - 1 : chain.seq + name.c - chain.c;
        run.at = { ...name, seq, isLow: has(LOW), isVoid: has(VOID) };
        if (has(LEFT)) run.isLeft = true;
        placed.push(run);
        doc["_crdt"]!.isMoved = true;
      }
      rowed.add(run);
      run.before = has(BEFORE);
      if (has(STUCK)) run.isStuck = true;
      const inferred = parentIn(doc, open, run, chain);
      if (run.at) chain = chainAfter(run, run.at);
      const parent = has(INFERRED)
        ? must(inferred).place
        : readName(doc, sessions, links, row, 5, run.c);
      if (parent) {
        run.ps = parent.s;
        run.pc = parent.c;
      }
      const name = () => readName(doc, sessions, names, nameRow++, 0, run.c);
      if (run.before) {
        if (has(HAS_LEFT)) {
          const left = must(name());
          run.ls = left.s;
          run.lc = left.c;
        } else lefts.push(run);
      }
      if (has(HAS_STAY)) run.stay = must(name());
      // Its place is known when all of them are.
      if (has(STAYS)) staying.push(run);
      rowRun = at + (links[0]![++row] ?? NaN);
    }
    if (beforeNext.length > 0)
      beforeNext = beforeNext.filter((before) => {
        const own = placeOf(run);
        if (isNewer(doc, own, placeOf(before))) return true;
        before.ps = own.s;
        before.pc = own.c;
        return false;
      });
    if (run.before && run.ps < 0) beforeNext.push(run);
    if (!run.before) setLeft(run);
  };

  // The runs, by column and not by row, for a faster load: the step of its
  // session, of its clock, and its length.
  let [steps, skips, lengths] = readRows(column, 3);
  let nextClocks = sessions.map(() => 0);
  let session = 0;
  /** The number of the first run of the column. */
  let from = 0;
  /** Reads a sequence with its runs: `count`, or as many as `text` needs. */
  const read = (
    node: DocNode,
    key: string | undefined,
    text: string,
    count = -1,
  ) => {
    // Most texts have one run: `push` would make room for 17, a fifth of what
    // a load allocates, and an `open` for each text as much.
    const runs = new Array<Run>(1);
    const seq = new Seq(node, key, runs, text);
    if (open.length > 0) open.length = 0;
    let index = 0;
    for (let start = 0, isLast = false; !isLast; at++) {
      session += must(steps![at - from]);
      const length = lengths![at - from]!;
      const s = must(sessions[session]);
      const c = nextClocks[session]! + skips![at - from]!;
      const left = text.length - start;
      // A mark: a negative length, or a positive one after all the letters,
      // in the mark that ends its text.
      const isText = count < 0;
      const isEnd = isText && length > 0 && left === 0;
      const isMark = length < 0 || isEnd;
      isLast = isText ? length === 0 || isEnd : index + 1 === count;
      const size = Math.abs(length) || left;
      const end = c + size;
      if (
        size === 0 ||
        (isText && !isMark && size > left) ||
        c < 0 ||
        end - 1 > MAX_CLOCK
      )
        throw invalidLinks();
      nextClocks[session] = end;
      const items = isMark
        ? ""
        : isText
          ? text.slice(start, (start += size))
          : NODE.repeat(size);
      const run = new Run(s, c, items, seq);
      if (isMark) run.gone = size;
      hang(node.doc, run);
      if (!isLast) open.push(run);
      runs[index++] = run;
      // New items come after all of these (see `CrdtIds.saw`).
      node.doc["_crdt"]!.ids.saw(end);
    }
    if (beforeNext.length > 0) throw invalidLinks();
    if (runs.length > 1) edited.push(runs);
    return seq;
  };
  /** Finds what the rows do not say of the runs of `doc`, if one moved. */
  const placeAll = (doc: Doc) => {
    const { voids, stuck } = doc["_crdt"]!;
    const all = [...runsOf(doc)];
    for (const run of placed) if (run.at!.isVoid) voids.add(run);
    const items = itemsOf(doc);
    const isLeftAt = (s: number, c: number) =>
      s >= 0 && must(items.placeAt(s, c)).run.isLeft;
    const moved: Run[] = [];
    for (const run of all) {
      if (run.isStuck) stuck.add(run);
      const isAfterLeft = isLeftAt(run.ls, run.lc);
      if (isAfterLeft || run.before) moved.push(run);
      if (
        isAfterLeft &&
        !rowed.has(run) &&
        !isNextOf(run) &&
        !following.has(run)
      )
        run.stay = { s: run.ls, c: run.lc };
    }
    for (const run of moved) hangAgain(doc, run);
  };
  const finish = (doc: Doc) => {
    const crdt = doc["_crdt"]!;
    if (at !== steps!.length) throw invalidLinks();
    [steps, skips, lengths] = readRows(runRows, 3);
    nextClocks = sessions.map(() => 0);
    session = 0;
    from = at;

    let textAt = 0;
    let ghostAt = 0;
    const hidden = readRows(hiddenRows, 3);
    for (const [i, session] of hidden[0]!.entries()) {
      const last = nextClocks[session - 1]!;
      const own = must(readName(doc, sessions, hidden, i, 0, last));
      nextClocks[session - 1] = own.c + 1;
      const id = idAt(doc, own);
      const code = hidden[2]![i]!;
      const node = doc["_storedNode"](id, doc.root.type, -1, 0);
      let seq: Seq;
      if (code < 0) seq = read(node, undefined, "", -code);
      else {
        const key = listOf(keys)[code >> 1];
        const text = code & 1 ? listOf(more)[textAt++] : "";
        if (typeof key !== "string" || typeof text !== "string")
          throw invalidLinks();
        seq = read(node, key, text);
      }
      crdt.seqs.set(nameOf([id, seq.key]), seq);
      if (code < 0)
        for (const run of seq.tree.runs())
          for (const id of idsOf(doc, run)) {
            const [type, state] = must(ghosts?.[ghostAt++]);
            const ghost = doc["_insertedNode"](id, type);
            readValues(ghost, state);
            crdt.ghosts.set(id, ghost);
          }
    }
    if (at - from !== steps!.length) throw invalidLinks();
    // The children of the nodes of the tree.
    const readTree = () => {
      for (const runs of edited) readBefores(doc, runs);
      const [skips, steps, clocks, sizes] = readRows(marks, 4);
      const nextClocks = sessions.map(() => 0);
      let mark = 0;
      let markAt = at + (skips![0] ?? NaN);
      let session = 0;
      let box: DocNode | undefined = doc.root;
      for (; box; box = nextIn(doc.root, box)) {
        if (open.length > 0) open.length = 0;
        const runs: Run[] = [];
        // Only its id counts (see `Seq`).
        const seq = new Seq(box, undefined, runs);
        let node = box.first;
        let last: Run | undefined;
        for (; node || at === markAt; at++) {
          if (at === markAt) {
            session += steps![mark]!;
            const s = must(sessions[session]);
            const c = nextClocks[session]! + clocks![mark]!;
            last = new Run(s, c, "", seq);
            last.gone = sizes![mark]!;
            nextClocks[session] = c + last.gone;
            crdt.ids.saw(c + last.gone);
            markAt = at + (skips![++mark] ?? NaN);
          } else {
            const s = must(node)["_session"];
            const c = must(node)["_clock"];
            node = node!.next;
            const life = at === lifeRun ? lives[1]![lifeRow]! : 0;
            // As the writer: the rest of the ones before.
            if (
              last &&
              !last.gone &&
              at !== rowRun &&
              last.s === s &&
              last.c + last.text.length === c &&
              last.life === life
            ) {
              last.text += NODE;
              if (last.at) chain = chainAfter(last, last.at);
              if (life > 0) lifeRun = at + (lives[0]![++lifeRow] ?? NaN);
              continue;
            }
            last = new Run(s, c, NODE, seq);
          }
          hang(doc, last);
          open.push(last);
          runs.push(last);
        }
        // The end of the box.
        at++;
        if (!last) continue;
        readBefores(doc, runs);
        // Now that it has its runs.
        seq.tree["_rootOf"]();
        crdt.seqs.set(box.id, seq);
      }
      if (mark !== skips!.length || !Number.isNaN(rowRun)) throw invalidLinks();
      if (nameRow !== names[0]!.length) throw invalidLinks();
      // The first places that their items left.
      if (placed.length > 0) {
        const live = new Items(placed.filter((run) => !run.isLeft));
        for (const run of runsOf(doc))
          if (!run.at && run.gone && live.find(run.s, run.c)) run.isLeft = true;
      }
      // From the oldest one: the next one of each is older.
      for (const run of lefts.sort((a, b) =>
        isNewer(doc, placeOf(a), placeOf(b)) ? 1 : -1,
      )) {
        const left = leftOfNext(doc, run);
        run.ls = left.s;
        run.lc = left.c;
      }
      for (const run of staying) run.stay = { s: run.ls, c: run.lc };
      if (placed.length > 0) placeAll(doc);
      // They are in the order of the texts.
      for (const run of befores) {
        const parent = isBefore(run) ? must(parentOf(doc, run)) : undefined;
        if (parent) (parent.befores ??= []).push(run);
        if (run.target !== parent) run.target = parent;
        noteApart(doc, run);
      }
    };
    // Mostly they say nothing that the tree does not: then only when they are
    // needed, as a load that is only read never needs them.
    const isPlain =
      !marks &&
      placed.length === 0 &&
      !nameRows &&
      Number.isNaN(rowRun) &&
      Number.isNaN(lifeRun);
    if (isPlain) crdt.later = readTree;
    else readTree();
    return !!column;
  };
  return {
    read,
    finish,
    empty: true,
    // Not yet: the texts of the nodes that are out come after these.
    end: () => undefined,
  };
}

// ### Batches and stamps

/** The numbers of a row of stamps (see `JsonNodeLinks`). */
const STAMP_WIDTH = 5;

/**
 * What the batches applied cover, the stamps of the values, whose keys go in
 * `keys`, the batches that wait, and the values that wait (see
 * `JsonNodeLinks`).
 */
function writeStamps(
  doc: Doc,
  keys: string[],
  sessionIndex: (session: number) => number,
) {
  const { batches, births, ids, stamps } = doc["_crdt"]!;
  const root = doc.root.id;
  const write = nameWriter(sessionIndex);
  const rows: number[] = [];
  const held: Json[] = [];
  let last = 0;
  // Each stamp from the one before: many values set at once have the same.
  let lastStamp = 0;
  // The root first, without an id: its own need not be session.clock.
  const named = [...new Set([...stamps.keys(), ...births.keys()])]
    .filter((id) => id !== root)
    .map((id) => ({ id, ...nameIn(doc, id) }));
  for (const own of [
    { id: root, s: -1, c: 0 },
    ...byName(doc, named, (name) => name),
  ]) {
    const row = (index: number, stamp: Stamp) => {
      write(rows, own, last);
      last = own.c;
      rows.push(index);
      write(rows, stamp, lastStamp);
      lastStamp = stamp.c;
    };
    // What brought it back first, then the values set after it.
    const birth = births.get(own.id);
    if (birth) row(-1, birth);
    for (const [key, stamp] of [...(stamps.get(own.id) ?? [])].sort(
      ([a], [b]) => (a < b ? -1 : 1),
    )) {
      let index = keys.indexOf(key);
      if (index < 0) index = keys.push(key) - 1;
      if (stamp.held === undefined) row(index, stamp);
      else {
        row(-2 - index, stamp);
        held.push(stamp.held);
      }
    }
  }
  const covered: number[] = [];
  // The ones that no node or letter has get their index by name.
  const sessions = [...batches.clocks]
    .sort(([a], [b]) => (ids.session(a) < ids.session(b) ? -1 : 1))
    .map(([s, end]) => ({ at: sessionIndex(s), end }))
    .sort((a, b) => a.at - b.at);
  let next = 0;
  for (const { at, end } of sessions) {
    covered.push(at - next, end);
    next = at + 1;
  }
  // In the order that they were made in, as far as their clocks say.
  const pending = [...batches.pending.values()]
    .map(({ key, batch }) => ({ key, batch, ...nameIn(doc, tickOf(batch[0])) }))
    .sort((a, b) =>
      isNewer(doc, a, b) || (!isNewer(doc, b, a) && a.key > b.key) ? 1 : -1,
    )
    .map(({ batch }) => batch);
  return [
    writeColumn(covered),
    writeRows(rows, STAMP_WIDTH),
    pending,
    held,
  ] as const;
}

/** Reads the batches and stamps that `writeStamps` wrote. */
export function readLinks(
  doc: Doc,
  sessions: number[],
  stored: Partial<JsonNodeLinks> = [],
) {
  const { batches, births, ids, stamps } = doc["_crdt"]!;
  const [covered = "", , , stampRows, keys = []] = stored;
  const rows = readRows(stampRows, STAMP_WIDTH);
  const held = stored[12] ?? [];
  let heldAt = 0;
  let last = 0;
  let lastStamp = 0;
  for (let row = 0; row < rows[0]!.length; row++) {
    const own = readName(doc, sessions, rows, row, 0, last);
    last = own?.c ?? 0;
    const id = own ? idAt(doc, own) : doc.root.id;
    let index = rows[2]![row]!;
    const stamp: Stamp = {
      ...must(readName(doc, sessions, rows, row, 3, lastStamp)),
      q: 0,
    };
    lastStamp = stamp.c;
    if (index === -1) births.set(id, stamp);
    else {
      if (index < 0) {
        stamp.held = must(held[heldAt++]);
        index = -2 - index;
      }
      mapIn(stamps, id).set(must(keys[index]), stamp);
    }
  }
  const numbers = readColumn(covered, MAX_STORED_NODES);
  for (let i = 0, next = 0; i < numbers.length; i += 2) {
    const at = next + numbers[i]!;
    const end = must(numbers[i + 1]);
    if (end > MAX_CLOCK) throw invalidLinks();
    batches.clocks.set(must(sessions[at]), end);
    ids.saw(end);
    next = at + 1;
  }
  // All of them are read now: a load with one that is not valid throws.
  for (const batch of stored[11] ?? []) {
    if (!Array.isArray(batch) || isInverse(batch)) throw invalidLinks();
    batches.receive(batch, undefined, true);
  }
}
