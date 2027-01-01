import type { Doc, DocNode } from "../../main.js";
import type { Json } from "../../types.js";
import type { SeqRef } from "./types.js";
import type { Splice } from "../../text/methods.js";
import {
  addChange,
  idAt,
  itemsOf,
  nameIn,
  notA,
  placeIn,
  runsOf,
  seqOf,
  touch,
} from "./items.js";
import { TextTree, isLeaf, type Branch, type Leaf } from "../../text/tree.js";
import { sizeOf, startOf } from "../../text/runs.js";

// THE ONE DATA MODEL OF `crdt()`
//
// A document is a set of sequences (`Seq`): the text of each `text()` key of
// a node, and the children of a node (and of the root). A child is an item of
// its sequence as a letter is of its own: a box is a text whose letters are
// nodes. All this file does, it does for both, without asking which.
//
// - An item is `session.clock`, taken from one count for nodes and letters.
// - A sequence keeps its items as runs (`Run`): items of one session with
//   consecutive clocks, in a B-tree (`TextTree`). The text of a run of nodes
//   is `NODE` once for each: what a node is (its type and its values) is its
//   `DocNode`, found by its id (see `tree.ts`).
// - A deleted item keeps its place, as a mark. A delete names the life that it
//   ends, and an undo gives the next one.
//
// ## Places: items that move
//
// An item is not its place. An insert makes the item and its first place, with
// the same id. A move makes one more place for it, with an id of its own, and
// the newest one is where the item is. The places that it left stay for ever:
// they hold nothing, but others are next to them.
//
// Each place hangs from another one: the one it was put after, or before. The
// first one of an empty sequence hangs from its start. That never changes, so
// reading that tree gives the sequence: what goes before a place, the place,
// what goes after it. So who did not move stays where it was, whatever its
// neighbours do at the same time.
//
//   A B C, A goes after C and, at the same time, B goes after C:
//   (A) (B) C A B      the places that they left are still there, empty
//
// What was put after an item goes with it, if that moves at the same time: so
// the text of a split, a join or a format stays in order. A move names what its
// author saw there and does not take (`stays`), so what it does not name is what
// it did not see:
//
//   "hola mundo", Enter before "m":   new places for "mundo", in the new text
//   "!" typed after "o" meanwhile:    it goes with the "o"
//
// The items of a move are put there one by one: if somebody else takes one of
// them at the same time, the ones after it stay.
//
// So what a sequence is depends on which operations came, and not on their
// order: nothing is undone and done again.
//
// Moves made at the same time can make a circle. If something in it goes with
// an item, the newest one does not (`isStuck`): it is where it was put. If not,
// as A goes in B and B in A, the newest place does not count (`isVoid`): its item
// is in the one before. The next move made here writes both down: they would
// jump if the circle went away.
//
// ## The ones next to the same place
//
// - What is inserted goes after the one before it, or before the next place if
//   one hangs there already (Fugue). So the ones next to the same place were
//   put there at the same time, any order is right, and what two people write
//   there does not mix.
// - Nodes: the oldest first. Two people who press Enter in the same text then
//   have its parts in order.
// - Letters: the newest first (RGA). A move of letters only says the one before
//   them.
// - What came with an item goes before the next one of its move (see `rankOf`).

/** What the text of a run has for each node. */
export const NODE = "n";

/** The item `c` of session `s`. */
export type Name = { readonly s: number; readonly c: number };

/** The first place of a run that a move made, each other one the next one. */
export type Place = Name & {
  /** Its index in its edit: its clock minus it is the tick of that. */
  seq: number;
  /** The turn of its edit (see `Stamp`). */
  p: number;
  /** After all the others next to the same one, those newer than it too. */
  isLow: boolean;
  /** It does not count, as it closes a circle. */
  isVoid: boolean;
};

/**
 * What few runs have, those next to something that moved, or that something
 * goes before: with a field for each of these in every run, a load would take
 * a third more memory. It never changes: the run gets another one.
 */
type Rare = {
  /** Its places, if a move made them: else they have the ids of its items. */
  at: Place | undefined;
  /** Whether its items left: they are in newer places. */
  isLeft: boolean;
  /** Where a move said that it stays: a place of the item it goes with. */
  stay: Name | undefined;
  /** It does not go with that item, as it would close a circle. */
  isStuck: boolean;
  /** The place it hangs from now, if it is not the one it was put next to. */
  via: Name | undefined;
  /** Whether it came with that item to where it is: it goes after it there. */
  isCarried: boolean;
  /** The runs that hang from its first place and go before it, in order. */
  befores: Run[] | undefined;
  /** The run whose `befores` has it, while it goes before one. */
  target: Run | undefined;
};

const USUAL: Rare = {
  at: undefined,
  isLeft: false,
  stay: undefined,
  isStuck: false,
  via: undefined,
  isCarried: false,
  befores: undefined,
  target: undefined,
};

/**
 * Items of one session with consecutive clocks, the first at `c`. The ones
 * that are deleted stay in their place as a mark, as Yjs's `GC` and
 * `ContentDeleted` structs: a run with no text that says how many they are
 * (`gone`). It counts no items in the tree, so an index never falls on it.
 */
export class Run {
  /** The index of its session in the document's `NodeIds`. */
  s: number;
  c: number;
  text: string;
  /** How many items a mark stands for, or 0 for items that are there. */
  gone = 0;
  /**
   * How many times its items came back after a delete. A delete names the
   * life it ends, and an undo of it gives the next one, so that they do the
   * same in any order, also if they come again later.
   */
  life: number;
  owner: Seq;
  /** Its leaf in the owner's tree, while it is there. */
  leaf: Leaf<Run> | undefined = undefined;
  /**
   * The place that its first one hangs from: `ps` is -1 for the start of the
   * sequence. Each other one hangs from the one before.
   */
  ps = -1;
  pc = -1;
  /** Whether it goes before that place, not after it. */
  before = false;
  /**
   * The place of the item that it goes with, if that leaves: the one that it
   * was put after. Mostly the one it hangs from. `ls` is -1 without it.
   */
  ls = -1;
  lc = -1;
  /** What few runs have: see `Rare`. */
  _rare = USUAL;

  constructor(s: number, c: number, text: string, owner: Seq, life = 0) {
    this.life = life;
    this.s = s;
    this.c = c;
    this.text = text;
    this.owner = owner;
  }

  get at() {
    return this._rare.at;
  }
  set at(at) {
    this._rare = { ...this._rare, at };
  }
  get isLeft() {
    return this._rare.isLeft;
  }
  set isLeft(isLeft) {
    this._rare = { ...this._rare, isLeft };
  }
  get stay() {
    return this._rare.stay;
  }
  set stay(stay) {
    this._rare = { ...this._rare, stay };
  }
  get isStuck() {
    return this._rare.isStuck;
  }
  set isStuck(isStuck) {
    this._rare = { ...this._rare, isStuck };
  }
  get via() {
    return this._rare.via;
  }
  set via(via) {
    this._rare = { ...this._rare, via };
  }
  get isCarried() {
    return this._rare.isCarried;
  }
  set isCarried(isCarried) {
    this._rare = { ...this._rare, isCarried };
  }
  get befores() {
    return this._rare.befores;
  }
  set befores(befores) {
    this._rare = { ...this._rare, befores };
  }
  get target() {
    return this._rare.target;
  }
  set target(target) {
    this._rare = { ...this._rare, target };
  }
}

/** A sequence: the text of a node's key, or its children without a key. */
export class Seq {
  /** Of the children of a node, only its id counts. */
  node: DocNode;
  readonly key: string | undefined;
  readonly tree: TextTree<Run>;
  /**
   * The saved cursor: the run `at` and the items before it. Each edit moves
   * it or clears it.
   */
  at: Run | undefined = undefined;
  before = 0;
  /** The text, until it changes. */
  cached: string | undefined;
  /** It only holds a piece while its place is found (see `connect`). */
  isAside = false;

  /** A sequence of `runs`, whose items are `text`. */
  constructor(
    node: DocNode,
    key: string | undefined,
    runs: readonly Run[] = [],
    text = "",
  ) {
    this.node = node;
    this.key = key;
    this.tree = new TextTree(runs, text.length);
    this.cached = text;
  }

  get length() {
    return this.tree.length;
  }
}

// ### The runs of a sequence

/** Records `undo`, which undoes a change of `seq`, for an abort. */
export function record(seq: Seq, undo: () => void) {
  seq.node.doc["_crdt"]!.record(() => {
    undo();
    seq.at = seq.cached = undefined;
  });
}

/** An abort puts `run` back as it is now: before each change of it. */
export function keep(run: Run) {
  const { c, text, gone, life, owner, ps, pc, before, ls, lc } = run;
  // Not all of the run: its leaf and its owner are the ones of where it is.
  const { _rare } = run;
  record(owner, () => {
    owner.tree.resize(run, text.length - run.text.length);
    const old = { c, text, gone, life, ps, pc, before, ls, lc, _rare };
    Object.assign(run, old);
  });
}

/** Puts `run` right after `left` in `seq`, or first without it. */
export function insertRun(seq: Seq, left: Run | undefined, run: Run) {
  const { owner } = run;
  run.owner = seq;
  seq.tree.insert(left, run);
  record(seq, () => {
    seq.tree.remove(run);
    run.owner = owner;
  });
}

/** Puts `runs` after `left` (see `insertRun`): returns their items. */
function insertRuns(seq: Seq, left: Run | undefined, runs: Run[]) {
  let text = "";
  for (const run of runs) {
    insertRun(seq, left, run);
    text += run.text;
    left = run;
  }
  return text;
}

/** Takes `run` out of its sequence. */
export function removeRun(run: Run) {
  const { owner } = run;
  const left = runBefore(owner.tree, run);
  owner.tree.remove(run);
  record(owner, () => owner.tree.insert(left, run));
}

/** The first run under `node`, or the last if `step` is -1. */
function endRun(node: Branch<Run>, step: 1 | -1): Run | undefined {
  if (isLeaf(node)) return node.items.at(step === 1 ? 0 : -1);
  // A leaf can be empty.
  const { children } = node;
  let found: Run | undefined;
  for (let i = step === 1 ? 0 : children.length - 1; children[i] && !found; )
    found = endRun(children[(i += step) - step]!, step);
  return found;
}

/** The run right after `run` in `tree`, or right before if `step` is -1. */
function nextRun(tree: TextTree<Run>, run: Run, step: 1 | -1) {
  tree["_rootOf"]();
  const { items } = run.leaf!;
  let found = items[items.indexOf(run) + step];
  let node: Branch<Run> = run.leaf!;
  for (let up = node.parent; up && !found; node = up, up = up.parent)
    for (
      let i = up.children.indexOf(node) + step;
      up.children[i] && !found;
      i += step
    )
      found = endRun(up.children[i]!, step);
  return found;
}

export const runAfter = (tree: TextTree<Run>, run: Run) =>
  nextRun(tree, run, 1);
export const runBefore = (tree: TextTree<Run>, run: Run) =>
  nextRun(tree, run, -1);

/** The first (or the last) run of `tree`, which can be a mark. */
export const firstRun = (tree: TextTree<Run>) => endRun(tree["_rootOf"](), 1);
export const lastRun = (tree: TextTree<Run>) => endRun(tree["_rootOf"](), -1);

/** The first place of `run`. */
export const placeOf = (run: Run): Name => run.at ?? run;

/** Whether `run` is the rest of `prev`: they can be one run. */
export function isRestOf(run: Run, prev: Run) {
  const size = sizeOf(prev);
  const [at, before] = [run.at, prev.at];
  if (
    prev.s !== run.s ||
    prev.c + size !== run.c ||
    prev.life !== run.life ||
    prev.isLeft !== run.isLeft ||
    run.before ||
    run.stay ||
    run.isStuck ||
    run.via
  )
    return false;
  if (!at || !before)
    return at === before && run.ps === run.s && run.pc === run.c - 1;
  return (
    at.s === before.s &&
    at.c === before.c + size &&
    at.seq === before.seq + size &&
    at.p === before.p &&
    at.isLow === before.isLow &&
    at.isVoid === before.isVoid &&
    run.ps === at.s &&
    run.pc === at.c - 1
  );
}

/**
 * Cuts `run` in two: the second part, which it returns, starts at item
 * `offset`. The cursor stays right: no item moves.
 */
export function split(run: Run, offset: number) {
  const { owner, s } = run;
  const c = run.c + offset;
  const right = new Run(s, c, run.text.slice(offset), owner, run.life);
  const { text, gone, at } = run;
  if (run.isLeft) right.isLeft = true;
  if (at) right.at = { ...at, c: at.c + offset, seq: at.seq + offset };
  const place = placeOf(right);
  right.ps = right.ls = place.s;
  right.pc = right.lc = place.c - 1;
  if (gone) {
    right.gone = gone - offset;
    run.gone = offset;
  } else {
    run.text = text.slice(0, offset);
    owner.tree.resize(run, -right.text.length);
  }
  owner.tree.insert(run, right);
  const crdt = owner.node.doc["_crdt"]!;
  crdt.onAbort(() => {
    owner.tree.remove(right);
    owner.tree.resize(run, text.length - run.text.length);
    run.text = text;
    run.gone = gone;
    owner.at = owner.cached = undefined;
  });
  crdt.items?.add(right);
  return right;
}

/** The run that starts at an item (`isHead`), or the one that ends at it. */
export function headOrTail(
  { run, offset }: { run: Run; offset: number },
  isHead: boolean,
) {
  if (isHead) return offset > 0 ? split(run, offset) : run;
  if (offset + 1 < sizeOf(run)) split(run, offset + 1);
  return run;
}

/** The items from clock `from` to `to` of a run, as a run of their own. */
export function partOf(run: Run, from: number, to: number) {
  if (from > run.c) run = split(run, from - run.c);
  if (to < run.c + sizeOf(run)) split(run, to - run.c);
  return run;
}

/** The last item of `run`. */
export const tailOf = (run: Run): Name => ({
  s: run.s,
  c: run.c + sizeOf(run) - 1,
});

/** The last place of `run`, or the first one if `isHead`. */
export function endPlaceOf(run: Run, isHead = false): Name {
  const { s, c } = placeOf(run);
  return { s, c: isHead ? c : c + sizeOf(run) - 1 };
}

/**
 * The new places after `left`, of an insert or of a move, go on from the ones
 * next to them (see `CrdtDoc.goAbove`).
 */
export function goAboveNext(seq: Seq, left: Run | undefined) {
  const next = left ? runAfter(seq.tree, left) : firstRun(seq.tree);
  const { c } = left ? endPlaceOf(left) : { c: -1 };
  seq.node.doc["_crdt"]!.goAbove(Math.max(c, next ? placeOf(next).c : -1));
}

/** The items before the end of `run`: none without it. */
export const endOf = (run: Run | undefined) =>
  run ? startOf(run.owner, run) + run.text.length : 0;

/** The sequence changed in a way that its cursor does not follow. */
export function changed(seq: Seq, splice: Splice, runs: readonly Run[]) {
  seq.at = seq.cached = undefined;
  if (seq.key === undefined) for (const run of runs) touch(run);
  else if (splice[1] !== splice[2]) addChange(seq, splice);
}

// ### The order of the items at the same place

/**
 * Which of two edits is newer: its turn `c`, its session, and `q`, the place of
 * a change in its edit. The turn of an edit is higher than all that its replica
 * saw (Lamport's clock), so what somebody changes after seeing another change
 * wins. An insert has none: 0. The one of a value has it in `held` if the
 * type of its node does not have its key (see `setValueStamp` in `tree.ts`).
 */
export type Stamp = {
  s: number;
  c: number;
  q: number;
  held?: Json | undefined;
};

export const isSame = (a: Name, b: Name) => a.s === b.s && a.c === b.c;

/**
 * Whether item `a` goes after `b` in the order of the ids: its session, and then
 * its clock. Of one session, it is the later one.
 */
export const isLater = (doc: Doc, a: Name, b: Name) =>
  a.s === b.s
    ? a.c > b.c
    : doc["_crdt"]!.ids.session(a.s) > doc["_crdt"]!.ids.session(b.s);

/** Whether stamp `a` is newer than `b`. */
export function isNewer(
  doc: Doc,
  a: Name & { q?: number },
  b: Name & { q?: number },
) {
  if (a.c !== b.c) return a.c > b.c;
  if (a.s === b.s) return (a.q ?? 0) > (b.q ?? 0);
  const ids = doc["_crdt"]!.ids;
  return ids.session(a.s) > ids.session(b.s);
}

/**
 * Whether the place of `a` is newer than the one of `b`, of the same item: by
 * the ticks of their edits, so that an edit wins or loses as a whole. Any move
 * is newer than the insert.
 */
export const isNewerPlace = (doc: Doc, a: Run, b: Run) =>
  a.at && b.at ? isNewer(doc, tickOf(a), tickOf(b)) : a.at !== undefined;

/** The tick of the edit that made the place of `run`, or its insert. */
const tickOf = ({ at, s, c }: Run): Stamp =>
  at ? { s: at.s, c: at.p, q: at.c } : { s, c: 0, q: c };

/** What says where a run goes among the ones next to the same place. */
type Rank = Pick<Run, "at" | "s" | "c" | "ps" | "pc" | "before" | "isCarried">;

/**
 * The first thing that says it: a move to the end goes after all the others.
 * What came with an item goes before the next one of its move, which was right
 * after it.
 */
function rankOf({ at, ps, pc, before, isCarried }: Rank) {
  if (at?.isLow) return 3;
  if (isNextOf({ at, ps, pc, before })) return 2;
  return isCarried ? 1 : 0;
}

/** Whether a move put `run` after the one that it moved before it. */
export const isNextOf = ({
  at,
  ps,
  pc,
  before,
}: Pick<Run, "at" | "ps" | "pc" | "before">) =>
  at !== undefined && !before && at.s === ps && at.c === pc + 1;

/**
 * The turn of the edit that put something there. One that inserts nodes and then
 * moves something, as an Enter, has the one of its move: the text goes to the
 * newest one of two paragraphs that it could go to, and so that has to be the
 * last one.
 */
function turnAt(doc: Doc, { at, s, c }: Rank, isNode: boolean) {
  if (at) return at.p;
  if (!isNode) return 0;
  const { edit, lastMove, theirs } = doc["_crdt"]!;
  if (s === edit.s && c >= edit.c) return c < lastMove ? edit.p : 0;
  // The nodes of a state that is merged come before its moves.
  for (const items of [itemsOf(doc), theirs]) {
    const next = items?.placeAfter(s, c);
    if (next && next.c - next.seq <= c) return next.p;
  }
  return 0;
}

/** Whether `a` goes before `b`, both next to the same place of a sequence. */
function goesFirst(doc: Doc, a: Rank, b: Rank, isNode: boolean) {
  const order = rankOf(a) - rankOf(b);
  if (order !== 0) return order < 0;
  const [x, y] = [turnAt(doc, a, isNode), turnAt(doc, b, isNode)];
  if (x !== y) return x > y !== isNode;
  return isLater(doc, a.at ?? a, b.at ?? b) !== isNode;
}

// ### What hangs from what

/** The place that `run` hangs from, if not the start of a sequence. */
export const linkOf = ({ via, ps, pc }: Run): Name | undefined =>
  via ?? (ps < 0 ? undefined : { s: ps, c: pc });

/**
 * Whether `run` goes with the one that it was put before: letters at the start
 * of a text do, as there is none before them.
 */
export const goesWithNext = ({ before, ps, pc, ls, lc }: Run) =>
  before && ps === ls && pc === lc;

/** Whether `run` is before the place that it hangs from now. */
export const isBefore = (run: Run) =>
  // What was put before the one after its item comes after that.
  run.before && (!run.isCarried || goesWithNext(run));

/** The run with the place that `run` hangs from, if any. */
export function parentOf(doc: Doc, run: Run) {
  if (run.target) return run.target;
  const link = linkOf(run);
  return link && itemsOf(doc).placeAt(link.s, link.c)?.run;
}

/**
 * Whether `run` hangs from the last place of `parent`, and goes after it (from
 * the start of its sequence without it).
 */
export function isAfter(run: Run, parent: Run | undefined) {
  if (!parent) return run.ps < 0;
  if (isBefore(run)) return false;
  const [s, c] = run.via ? [run.via.s, run.via.c] : [run.ps, run.pc];
  const place = placeOf(parent);
  return s === place.s && c === place.c + sizeOf(parent) - 1;
}

/** The first run of the piece of `run`: what hangs from it, in order. */
export function firstOfPiece(run: Run) {
  while (run.befores?.length) run = run.befores[0]!;
  return run;
}

/** The runs of the piece of `run`, in the order of the sequence. */
export function pieceOf(doc: Doc, run: Run) {
  const { tree } = run.owner;
  const runs: Run[] = [];
  for (let at = firstOfPiece(run); at !== run; at = runAfter(tree, at)!)
    runs.push(at);
  runs.push(run);
  // What is known to be of the piece: the runs passed, and the ones that a
  // run passed goes before, so that a chain of them is climbed only once.
  const piece = new Set([run]);
  for (let last = run; ; ) {
    const next = runAfter(tree, last);
    // Mostly, a chain: right after the last item of the one before.
    if (!next) return runs;
    if (!isAfter(next, last)) {
      const path: Run[] = [];
      for (let at = next; !piece.has(at); ) {
        path.push(at);
        const parent = parentOf(doc, at);
        if (!parent || (!isBefore(at) && !piece.has(parent))) return runs;
        at = parent;
      }
      for (const at of path) piece.add(at);
    }
    piece.add(next);
    runs.push(next);
    last = next;
  }
}

/** The last run of the piece of `run`. */
export const lastOfPiece = (doc: Doc, run: Run) => pieceOf(doc, run).at(-1)!;

/**
 * The run right after `left` (the first of `tree` without it), or the one that
 * it goes before.
 */
export function topAfter(doc: Doc, tree: TextTree<Run>, left: Run | undefined) {
  let next = left ? runAfter(tree, left) : firstRun(tree);
  while (next && isBefore(next)) next = parentOf(doc, next)!;
  return next;
}

/**
 * The run that places of `rank` go after if they hang from `parent` (from the
 * start of `seq` without it), or first if undefined.
 */
export function leftFor(
  doc: Doc,
  { tree, key }: Seq,
  parent: Run | undefined,
  before: boolean,
  rank: Rank,
) {
  const isNode = key === undefined;
  if (parent && before) {
    const next = parent.befores?.find((run) =>
      goesFirst(doc, rank, run, isNode),
    );
    return runBefore(tree, next ? firstOfPiece(next) : parent);
  }
  for (let left = parent; ; ) {
    const next = topAfter(doc, tree, left);
    if (!next || !isAfter(next, parent) || goesFirst(doc, rank, next, isNode))
      return left;
    left = lastOfPiece(doc, next);
  }
}

/** `run`, which was just put there, goes before the first item of `parent`. */
function addBefore(doc: Doc, parent: Run, run: Run) {
  const befores = [...(parent.befores ?? [])];
  const isNode = parent.owner.key === undefined;
  const at = befores.findIndex((other) => goesFirst(doc, run, other, isNode));
  befores.splice(at < 0 ? befores.length : at, 0, run);
  keep(parent);
  parent.befores = befores;
  run.target = parent;
  noteApart(doc, run);
}

/**
 * Keeps `run` in `CrdtDoc.apart` if it was put before another one, and is not
 * there now, or was not put after the same place.
 */
export function noteApart(doc: Doc, run: Run) {
  const { target, ls, lc, owner, before } = run;
  if (!before || goesWithNext(run)) return;
  if (target && isSame({ s: target.ls, c: target.lc }, { s: ls, c: lc }))
    return;
  const { apart } = doc["_crdt"]!;
  if (apart.has(run)) return;
  apart.add(run);
  record(owner, () => apart.delete(run));
}

// ### New items

/** Where new items go: after `left`, hanging from an item (see `Run`). */
export type Origin = Pick<
  Run,
  "ps" | "pc" | "before" | "ls" | "lc" | "via" | "isCarried"
> & {
  seq: Seq;
  left: Run | undefined;
  /** The run that it goes before, if it does. */
  target: Run | undefined;
};

/** The place that something was put next to, as an operation says it. */
export type Next = {
  /**
   * After it, or at the start of a sequence. If 0, the one that `next` was put
   * after.
   */
  left: SeqRef | string | 0;
  /** Right before it, and it goes with `left`. */
  next: string | 0;
};

/** The place that the one at `offset` of `run` was put after: -1 without it. */
const leftIn = (run: Run, offset: number): Name =>
  offset > 0
    ? { s: placeOf(run).s, c: placeOf(run).c + offset - 1 }
    : { s: run.ls, c: run.lc };

/**
 * The place that something put before the item at `offset` of `run` goes with
 * mostly: the one that that was put after. Letters go with that item if it is
 * at the start of its text.
 */
export function usualLeft(run: Run, offset: number): Name {
  const left = leftIn(run, offset);
  if (run.owner.key === undefined || offset > 0) return left;
  return left.s < 0 || goesWithNext(run) ? placeOf(run) : left;
}

/** The place that `next` says that something goes after, if any. */
export function leftAt(doc: Doc, { left, next }: Next) {
  if (typeof left === "string") return placeIn(doc, left);
  if (left || !next) return undefined;
  const { run, offset } = placeIn(doc, next)!;
  const { s, c } = leftIn(run, offset);
  return s < 0 ? undefined : itemsOf(doc).placeAt(s, c);
}

/**
 * Where a new place of `rank` goes. It throws if a place that it names is not
 * here, or if one is of a node and the other of a letter (see `checkRow`).
 */
export function originFor(
  doc: Doc,
  { left, next }: Next,
  rank: Pick<Run, "at" | "s" | "c">,
  isNode: boolean,
): Origin {
  const before = next !== 0;
  const at = before ? next : left;
  if (typeof at === "object") return originAt(doc, seqOf(doc, at), rank);
  const found = placeIn(doc, String(at));
  if (!found || (found.run.owner.key === undefined) !== isNode)
    throw notA(String(at), isNode);
  const run = new Run(rank.s, rank.c, "", found.run.owner);
  run.at = rank.at;
  run.before = before;
  const last = endPlaceOf(found.run, true);
  run.ps = last.s;
  run.pc = last.c + found.offset;
  if (typeof left !== "object")
    ({ s: run.ls, c: run.lc } = left
      ? nameIn(doc, left)
      : usualLeft(found.run, found.offset));
  // Next to an item that moved meanwhile. Not a new place of a move: it is
  // where its items are only after this.
  run.isLeft = rank.at !== undefined;
  const parent = headOrTail(found, before);
  if (doc["_crdt"]!.isMoved && (parent.isLeft || before)) hangAgain(doc, run);
  return originOf(doc, run, parent);
}

/** An origin at the start of `seq`. */
const originAt = (
  doc: Doc,
  seq: Seq,
  { s, c, at }: Pick<Run, "at" | "s" | "c">,
) => {
  const run = new Run(s, c, "", seq);
  run.at = at;
  return originOf(doc, run, undefined);
};

/** The origin that the empty `run` says: `parent` is the one it hangs from. */
function originOf(doc: Doc, run: Run, parent: Run | undefined): Origin {
  const { ps, pc, before, ls, lc, via, isCarried } = run;
  const isFirst = isBefore(run);
  if (via) parent = headOrTail(itemsOf(doc).placeAt(via.s, via.c)!, isFirst);
  const seq = parent?.owner ?? run.owner;
  const left = leftFor(doc, seq, parent, isFirst, run);
  const target = isFirst ? parent : undefined;
  return { seq, left, target, ps, pc, before, ls, lc, via, isCarried };
}

/**
 * Where something that moves, or a new node, is put to be right after the run
 * `left`, or at the start of `seq`: after it, but nodes before the next place
 * if one hangs there already.
 */
export function nextTo(doc: Doc, seq: Seq, left: Run | undefined): Next {
  const at = left ? idAt(doc, endPlaceOf(left)) : refOf(seq);
  if (seq.key !== undefined) return { left: at, next: 0 };
  const next = left ? runAfter(seq.tree, left) : firstRun(seq.tree);
  if (!next) return { left: at, next: 0 };
  const { isMoved, apart } = doc["_crdt"]!;
  const own = { s: next.ls, c: next.lc };
  const isUsual = left ? isSame(own, endPlaceOf(left)) : own.s < 0;
  // The ones that each go before the next one were put after the same place:
  // without a climb for each one that is put at the start of a list.
  const isThere =
    isMoved || apart.size > 0
      ? isAfter(topAfter(doc, seq.tree, left)!, left)
      : isUsual;
  if (!isThere) return { left: at, next: 0 };
  return { left: isUsual || !left ? 0 : at, next: idAt(doc, placeOf(next)) };
}

/**
 * Puts `text`, items of session `s` from clock `c`, where `origin` says:
 * they start at `index`. Without a `text`, a mark of `gone` items.
 */
export function place(
  { seq, left, target, ps, pc, before, ls, lc, via, isCarried }: Origin,
  index: number,
  text: string,
  { s, c }: Name,
  gone = 0,
) {
  const { doc } = seq.node;
  let run = left;
  if (
    run?.life === 0 &&
    !run.at &&
    gone === 0 &&
    !before &&
    ps === s &&
    pc === c - 1 &&
    run.s === s &&
    run.c + run.text.length === c
  ) {
    // Typing after the letter typed before, the most common edit: the cursor
    // stays on the run.
    const typed = run;
    const old = run.text;
    // Not `keep`, which copies all of the run: only its text changes.
    record(seq, () => {
      seq.tree.resize(typed, old.length - typed.text.length);
      typed.text = old;
    });
    run.text += text;
    seq.tree.resize(run, text.length);
    index -= old.length;
  } else {
    run = new Run(s, c, text, seq);
    run.ps = ps;
    run.pc = pc;
    run.before = before;
    run.ls = ls;
    run.lc = lc;
    if (via || isCarried) Object.assign(run, { via, isCarried });
    run.gone = gone;
    insertRun(seq, left, run);
    doc["_crdt"]!.items?.add(run);
    if (target) addBefore(doc, target, run);
    else noteApart(doc, run);
  }
  seq.at = run;
  seq.before = index;
  seq.cached = undefined;
}

/** The item of `id`, if it is here: its run and its offset there. */
export function find(doc: Doc, id: string) {
  const { ids } = doc["_crdt"]!;
  // Ids come checked (see `crdtTexts.letter` and the wire format).
  const session = ids.split(id);
  const clock = ids.splitClock;
  const run = itemsOf(doc).find(session, clock);
  return run && { run, offset: clock - run.c };
}

// ### Places that change

/**
 * Whether `run` goes with the item that it was put after. Not the next one of a
 * move: somebody put it there too, whatever happens with the one before it.
 */
export const goesWith = (run: Run) =>
  run.ls >= 0 && !run.isLeft && !run.stay && !run.isStuck && !isNextOf(run);

/**
 * The place that `run` is after, if it was put after one: where that item is
 * now, or where a move said that it stays. In a circle, where it was put, as the
 * next move will say (see `moveTo`): what goes before it reads this.
 */
export function leftOf(doc: Doc, run: Run): Name | undefined {
  const { ls, lc, stay, isStuck } = run;
  if (ls < 0) return undefined;
  const name = (isStuck ? undefined : stay) ?? { s: ls, c: lc };
  if (!goesWith(run)) return name;
  const items = itemsOf(doc);
  const { run: left, offset } = items.placeAt(name.s, name.c)!;
  if (!left.isLeft) return name;
  // Its item is in a newer place.
  const c = left.c + offset;
  const live = items.find(left.s, c)!;
  const place = placeOf(live);
  return { s: place.s, c: place.c + c - live.c };
}

/** Where `run` was put, if it has to go with an item from there: where it is. */
export function movedLeft(doc: Doc, run: Run) {
  const left = goesWith(run) ? leftOf(doc, run) : undefined;
  return left && (left.s !== run.ls || left.c !== run.lc) ? left : undefined;
}

/** Where a run has to hang now (see `Run`). */
type Link = Name & { isCarried: boolean };

/** Whether `run` is not after the place that it was put after. */
const isAway = (run: Run, left: Name | undefined) =>
  left !== undefined && !run.isStuck && !isSame(left, { s: run.ls, c: run.lc });

/** Where `run` has to hang now, if not at the start of a sequence. */
function edgeOf(doc: Doc, run: Run): Link | undefined {
  const { ps, pc, ls, lc } = run;
  if (ps < 0) return undefined;
  const next = { s: ps, c: pc };
  const own = { s: ls, c: lc };
  const now = leftOf(doc, run);
  const isCarried = isAway(run, now);
  const left = isCarried ? now! : own;
  if (ls < 0 || isSame(next, own))
    return { ...(ls < 0 ? next : left), isCarried };
  // Before the next one only if that is where the left one is.
  const { run: parent, offset } = itemsOf(doc).placeAt(ps, pc)!;
  const isThere =
    offset === 0 && isSame({ s: parent.ls, c: parent.lc }, own)
      ? isSame(leftOf(doc, parent)!, left)
      : !isCarried;
  return isThere ? { ...next, isCarried: false } : { ...left, isCarried: true };
}

/**
 * The runs that hang from `runs`, which are the ones of `from`. All that hang
 * from one are at its ends: the ones that go after an item in the middle of it go
 * after the items after that too. Each run after them is passed once, as what is
 * after one of them is mostly after others too: a document can have thousands of
 * deleted runs there.
 */
function kidsOf(doc: Doc, runs: readonly Run[], from: ReadonlySet<Run>) {
  const kids = new Set(runs.flatMap((run) => run.befores ?? []));
  const passed = new Set<Run>();
  /** Notes `run`, which hangs from something that hangs from one of `from`. */
  const pass = (run: Run) => {
    passed.add(run);
    const parent = parentOf(doc, run);
    if (parent && from.has(parent)) kids.add(run);
  };
  for (const run of runs) {
    if (passed.has(run)) continue;
    pass(run);
    const { tree } = run.owner;
    for (let next = runAfter(tree, run); next; next = runAfter(tree, next)) {
      const path: Run[] = [];
      let at: Run | undefined = next;
      while (at && !passed.has(at)) {
        path.push(at);
        const parent = parentOf(doc, at);
        at =
          parent && (isBefore(at) || passed.has(parent)) ? parent : undefined;
      }
      // It is after all that hangs from `run`.
      if (!at) break;
      path.forEach(pass);
    }
  }
  return kids;
}

/** What goes with the items of `runs`, with the place of its one. */
export function followersOf(doc: Doc, runs: readonly Run[]) {
  const items = itemsOf(doc);
  const from = new Set(runs);
  const found = new Map<Run, Name>();
  // What was put before the next one hangs from that, which mostly goes with
  // the same one.
  const near = new Set(doc["_crdt"]!.apart);
  for (const kid of kidsOf(doc, runs, from)) near.add(kid);
  for (const run of near) {
    for (const before of run.befores ?? []) near.add(before);
    if (!goesWith(run)) continue;
    const left = leftOf(doc, run)!;
    if (from.has(items.placeAt(left.s, left.c)!.run)) found.set(run, left);
  }
  return found;
}

/** Takes the piece of `run` out of its sequence. */
function pull(doc: Doc, run: Run, runs = pieceOf(doc, run)) {
  if (run.target) {
    const parent = run.target;
    keep(parent);
    parent.befores = parent.befores!.filter((other) => other !== run);
  }
  keep(run);
  run.target = undefined;
  const seq = run.owner;
  const index = startOf(seq, runs[0]!);
  let text = "";
  // From the last one: the one before it, which `removeRun` looks for, is
  // then right there, and not past the leaves that this empties.
  for (const each of [...runs].reverse()) {
    removeRun(each);
    text = each.text + text;
  }
  changed(seq, [index, text, ""], runs);
  return runs;
}

/** `run` hangs from the place `link` from now on. */
function setLink(run: Run, link: Link | undefined) {
  const isCarried = !!link?.isCarried;
  if (run.isCarried !== isCarried) run.isCarried = isCarried;
  run.via =
    link && (link.s !== run.ps || link.c !== run.pc)
      ? { s: link.s, c: link.c }
      : undefined;
}

/** Puts `runs`, the piece of `run`, where that hangs. */
function put(doc: Doc, run: Run, runs: Run[]) {
  const { s, c } = linkOf(run)!;
  const isFirst = isBefore(run);
  const parent = headOrTail(itemsOf(doc).placeAt(s, c)!, isFirst);
  const seq = parent.owner;
  const left = leftFor(doc, seq, parent, isFirst, run);
  if (isFirst) addBefore(doc, parent, run);
  else noteApart(doc, run);
  const index = endOf(left);
  changed(seq, [index, "", insertRuns(seq, left, runs)], runs);
}

/**
 * Hangs each one of `runs` from where it has to, with its piece. Returns whether
 * it can: not if there is a circle.
 */
function relink(doc: Doc, runs: Iterable<Run>) {
  for (const run of runs) {
    const link = edgeOf(doc, run);
    const now = linkOf(run);
    if (link && now && isSame(link, now)) {
      setLink(run, link);
      continue;
    }
    if (!link) continue;
    const piece = pieceOf(doc, run);
    if (piece.includes(itemsOf(doc).placeAt(link.s, link.c)!.run)) return false;
    pull(doc, run, piece);
    setLink(run, link);
    put(doc, run, piece);
    if (isInItself(doc, run.owner)) return false;
  }
  return true;
}

/** Where `run`, which was just read, hangs now (see `Run.via`). */
export const hangAgain = (doc: Doc, run: Run) => setLink(run, edgeOf(doc, run));

/** Hangs `runs`, which changed, and what was put before them. */
export function hang(doc: Doc, runs: Iterable<Run>) {
  const { apart, voids, stuck } = doc["_crdt"]!;
  const all = new Set(runs);
  const before = (run: Run) => ({ s: run.ps, c: run.pc });
  for (const run of all) {
    for (const other of run.befores ?? []) all.add(other);
    if (run.ls < 0) continue;
    // What was put before it, where it goes: they can be together again.
    for (const other of apart)
      if (isSame(before(other), placeOf(run))) all.add(other);
  }
  // Also the circles, if there are: one can be gone, or another one there.
  if (voids.size > 0 || stuck.size > 0 || !relink(doc, all)) settle(doc);
}

/** The run of the node of `seq`, if `seq` is its children and it is no root. */
function boxOf(doc: Doc, seq: Seq) {
  if (seq.key !== undefined || seq.node.id === doc.root.id) return undefined;
  return find(doc, seq.node.id)?.run;
}

/** Whether the node of `seq` is in itself. */
function isInItself(doc: Doc, seq: Seq) {
  const seen = new Set<string>();
  for (let at: Seq | undefined = seq; at; at = boxOf(doc, at)?.owner) {
    if (seen.has(at.node.id)) return true;
    seen.add(at.node.id);
  }
  return false;
}

/** The items of `from` go to the places of `to`, which are of the same ones. */
function transfer(doc: Doc, from: Run, to: Run) {
  const items = itemsOf(doc);
  const { text, gone, life } = from;
  keep(from);
  keep(to);
  items.remove(from);
  items.remove(to);
  const index = startOf(from.owner, from);
  from.owner.tree.resize(from, -text.length);
  from.gone = sizeOf(from);
  from.text = "";
  from.life = 0;
  from.isLeft = true;
  to.owner.tree.resize(to, text.length);
  to.text = text;
  to.gone = gone;
  to.life = life;
  to.isLeft = false;
  items.add(from);
  items.add(to);
  changed(from.owner, [index, text, ""], [to]);
  changed(to.owner, [startOf(to.owner, to), "", text], [to]);
}

/**
 * New places for `items`, one after the other: the first one where `to` says,
 * with the id `first`, its index in its edit `seq`.
 */
export type Places = {
  items: readonly (readonly [Name, number])[];
  to: Next;
  /** Whether it stays there, next to a place that one of them left. */
  isBack: boolean;
  isLow: boolean;
  first: Name;
  seq: number;
  p: number;
};

/**
 * Makes `places`, and takes their items to them where they are the newest ones.
 * `stays` are the runs that a move said that stay. Returns where the items were,
 * in the order of their new places.
 */
export function makePlaces(
  doc: Doc,
  { items, to, isBack, isLow, first, seq, p }: Places,
  stays: readonly Run[],
) {
  const crdt = doc["_crdt"]!;
  const { voids, stuck } = crdt;
  crdt.isMoved = true;
  crdt.ids.saw(p);
  const all = itemsOf(doc);
  const made: Run[] = [];
  const old: Run[] = [];
  /** Where the items of each one were, as `old` can be cut after this. */
  const taken: { owner: Seq; item: Name; place: Name; size: number }[] = [];
  let count = 0;
  for (const [{ s, c }, length] of items)
    for (let k = 0; k < length; ) {
      const from = partOf(all.find(s, c + k)!, c + k, c + length);
      const size = sizeOf(from);
      const run = new Run(s, c + k, "", from.owner);
      run.gone = size;
      run.isLeft = true;
      const at = { s: first.s, c: first.c + count, seq: seq + count, p };
      run.at = { ...at, isLow, isVoid: false };
      const left = made.at(-1);
      let target: Run | undefined;
      if (left) {
        run.ps = run.ls = at.s;
        run.pc = run.lc = at.c - 1;
        run.owner = left.owner;
        insertRun(left.owner, left, run);
      } else {
        const isNode = from.owner.key === undefined;
        const {
          seq,
          left,
          target: next,
          ...link
        } = originFor(doc, to, run, isNode);
        target = next;
        Object.assign(run, link, { owner: seq });
        if (isBack) run.stay = { s: run.ls, c: run.lc };
        insertRun(seq, left, run);
      }
      all.add(run);
      if (target) addBefore(doc, target, run);
      else noteApart(doc, run);
      made.push(run);
      old.push(from);
      const { owner } = from;
      taken.push({ owner, item: { s, c: c + k }, place: placeOf(from), size });
      k += size;
      count += size;
    }
  if (voids.size > 0 || stuck.size > 0) settle(doc);
  else {
    const changes = new Set(stays);
    // What goes with the items goes now, and so do they with others.
    for (const run of followersOf(doc, old).keys()) changes.add(run);
    made.forEach((run, i) => {
      const from = old[i]!;
      if (!isNewerPlace(doc, run, from)) return;
      transfer(doc, from, run);
      changes.add(from).add(run);
    });
    hang(doc, changes);
    if (isInItself(doc, made[0]!.owner)) settle(doc);
  }
  return taken;
}

/**
 * Finds again what closes a circle, and does not count then: what goes with an
 * item, or a place (see the top of this file), the newest one of each circle
 * until there is none. People have to move things into or after each other at
 * the same time for it, so it looks at the whole document.
 */
function settle(doc: Doc) {
  const crdt = doc["_crdt"]!;
  const { voids, stuck } = crdt;
  const items = itemsOf(doc);
  // One item for each run, so that the ones of the same item are as long.
  for (const run of [...items.placed()])
    for (let rest = run; sizeOf(rest) > 1; ) rest = split(rest, 1);
  const byItem = new Map<string, Run[]>();
  for (const run of [...items.placed()]) {
    const key = `${run.s}.${run.c}`;
    const own = byItem.get(key);
    if (own) own.push(run);
    else {
      const live = partOf(items.find(run.s, run.c)!, run.c, run.c + 1);
      byItem.set(key, live === run || live.at ? [run] : [live, run]);
    }
  }
  const mark = (run: Run, isVoid: boolean, isOut: boolean) => {
    const set = isVoid ? voids : stuck;
    keep(run);
    if (isVoid) run.at = { ...run.at!, isVoid: isOut };
    else run.isStuck = isOut;
    const change = (isIn: boolean) => (isIn ? set.add(run) : set.delete(run));
    change(isOut);
    crdt.onAbort(() => change(!isOut));
  };
  for (const run of [...voids]) mark(run, true, false);
  for (const run of [...stuck]) mark(run, false, false);
  for (const own of byItem.values())
    own.sort((a, b) => (isNewerPlace(doc, a, b) ? -1 : 1));
  for (;;) {
    for (const own of byItem.values()) {
      const to = own.find((run) => !run.at?.isVoid)!;
      if (to.isLeft) transfer(doc, own.find((run) => !run.isLeft)!, to);
    }
    const found = circlesOf(doc);
    if (found.length === 0) break;
    for (const circle of found) {
      const carried = circle.filter((run) => isAway(run, leftOf(doc, run)));
      const isVoid = carried.length === 0;
      const newest = (
        isVoid ? circle.filter((run) => run.at && !run.isLeft) : carried
      ).reduce((a, b) => (isNewer(doc, tickOf(b), tickOf(a)) ? b : a));
      mark(
        isVoid ? newest : headOrTail({ run: newest, offset: 0 }, true),
        isVoid,
        true,
      );
    }
  }
  // All of them out first: one can go to a piece that has to go too.
  const out = new Map<Run, Run[]>();
  for (const run of [...runsOf(doc)]) {
    const link = edgeOf(doc, run);
    const now = linkOf(run);
    if (!link || isSame(link, now!)) {
      setLink(run, link);
      continue;
    }
    out.set(run, []);
  }
  for (const run of out.keys()) {
    const link = edgeOf(doc, run);
    const { node, key } = run.owner;
    const runs = pull(doc, run);
    const aside = new Seq(node, key);
    aside.isAside = true;
    insertRuns(aside, undefined, runs);
    setLink(run, link);
  }
  for (const run of out.keys()) {
    const runs = pieceOf(doc, run);
    for (const each of [...runs].reverse()) removeRun(each);
    put(doc, run, runs);
  }
}

/** The runs of each circle: by what hangs from what, and by what is in what. */
function circlesOf(doc: Doc) {
  const items = itemsOf(doc);
  const found: Run[][] = [];
  const done = new Set<Run>();
  for (const start of [...items.placed()]) {
    const path: Run[] = [];
    let at: Run | undefined = start;
    while (at && !done.has(at)) {
      done.add(at);
      path.push(at);
      const link = edgeOf(doc, at);
      at = link ? items.placeAt(link.s, link.c)?.run : boxOf(doc, at.owner);
    }
    // A walk that gets to where another one was makes no new circle.
    const from = at ? path.indexOf(at) : -1;
    if (from >= 0) found.push(path.slice(from));
  }
  return found;
}

/**
 * `run`, which goes with the item it was put after, stays next to the place `at`
 * of that item. If moves said more than one: where it was put, or else the
 * newest one. Returns whether it changed: then it has to be hung again (see
 * `hang`).
 */
export function stay(doc: Doc, run: Run, at: Name) {
  const own = { s: run.ls, c: run.lc };
  const runAt = ({ s, c }: Name) => itemsOf(doc).placeAt(s, c)!.run;
  const itemAt = ({ s, c }: Name) => {
    const at = itemsOf(doc).placeAt(s, c);
    return at && idAt(doc, { s: at.run.s, c: at.run.c + at.offset });
  };
  // No one writes one of another item: it could name itself.
  if (itemAt(at) !== itemAt(own))
    throw notA(idAt(doc, at), run.owner.key === undefined);
  const { stay: old } = run;
  if (old && !isSame(at, own))
    if (isSame(old, own) || !isNewerPlace(doc, runAt(at), runAt(old)))
      return false;
  if (old && isSame(at, old)) return false;
  keep(run);
  run.stay = { s: at.s, c: at.c };
  return true;
}

/**
 * The sequence `seq` as an operation names it. The root is known by its id: a
 * document that is being loaded does not have its new root yet.
 */
export function refOf({ node, key }: Seq): SeqRef {
  const id = node.id === node.doc.root.id ? 0 : node.id;
  return key === undefined ? [id] : [id, key];
}
