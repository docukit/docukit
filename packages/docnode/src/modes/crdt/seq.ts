import type { Doc, DocNode } from "../../main.js";
import type { Json } from "../../types.js";
import type { SeqRef } from "./types.js";
import type { Splice } from "../../text/methods.js";
import { addChange, itemsOf, notA, seqOf, touch } from "./items.js";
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
// ## Links: items that move without a log
//
// Each item hangs from another one: the one it was put after, or, typed at
// the start of a text, the one it was typed before. The first item of an
// empty sequence hangs from its start. Reading that tree gives the sequence:
// what goes before an item, the item, what goes after it, and among the ones
// at the same place, the newest first (RGA, as Automerge).
//
// A move hangs a piece from somewhere else. It names only its tops, the items
// that hang from one out of the piece: the rest comes along, also what others
// put there at the same time. What hangs from the piece but does not move
// stays, with a link to the item before the hole (a repair).
//
//   "hola mundo", Enter before "m":   m hangs from the start of the new text
//   "!" typed after "o" meanwhile:    it hangs from "o", so it goes with it
//
// For each item the newest link wins, a move's or a repair's. All the links
// of one edit have its clock, so it wins or loses as a whole against another
// one made at the same time. So what a sequence is depends on which operations
// came, and not on their order: nothing is undone and done again, and a move
// that lost is not kept.
//
// Two moves can make a circle: A hangs from B, and B from A. Or, as nodes have
// children, A is in B, and B in A. It is cut at its newest link, whose piece
// goes to the start of the sequence of its move, or to the start of the root
// if the circle goes through boxes. The next move made here writes the cut
// down as a repair: the piece would jump if the circle went away.

/** What the text of a run has for each node. */
export const NODE = "n";

/** The item `c` of session `s`. */
export type Name = { readonly s: number; readonly c: number };

/** A move of an item: the newest one wins, whatever the order they come in. */
export type Link = {
  /**
   * Its place among the items that hang from the same one: newest first.
   * Without it, as typed: an item that its move named after the ones before
   * it (see `movePart`).
   */
  slot: Name | undefined;
  /** Or after all the others, those newer than it too: at the end. */
  low: boolean;
  /** The last real move of the item, if any. */
  real: Name | undefined;
  /** The last repair after it: its item stayed when the one before left. */
  pin: Name | undefined;
  /**
   * The index of its row in its edit: its stamp (`pin`, or else `real`) minus
   * it is the clock of the edit, which all its rows share.
   */
  seq: number;
  /** The sequence that it goes to the start of if it is cut. */
  to: SeqRef;
  /** Cut, to break a circle: at the start of `to` (1) or of the root (2). */
  cut: 0 | 1 | 2;
  /**
   * How many items from the first of its run its move named: the ones after
   * them that hang one after the other go with them, but are not moved by it
   * (see `lastMoveOf`).
   */
  length: number;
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
   * The item that its first one hangs from: `ps` is -1 for the start of the
   * sequence. Each other item hangs from the one before.
   */
  ps = -1;
  pc = -1;
  /** Whether it goes before that item, not after it. */
  before = false;
  /** Set if its first item was moved. */
  link: Link | undefined = undefined;
  /** The runs that hang from its first item and go before it, in order. */
  befores: Run[] | undefined = undefined;
  /** The run whose `befores` has it, while it goes before one. */
  target: Run | undefined = undefined;

  constructor(s: number, c: number, text: string, owner: Seq, life = 0) {
    this.life = life;
    this.s = s;
    this.c = c;
    this.text = text;
    this.owner = owner;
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
  const { c, text, gone, life, owner } = run;
  const { ps, pc, before, link, befores, target } = run;
  record(owner, () => {
    owner.tree.resize(run, text.length - run.text.length);
    Object.assign(run, { c, text, gone, life, ps, pc, before, befores });
    run.target = target;
    setLink(run, link);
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

/** Gives the first item of `run` the link `link`, or none. */
export function setLink(run: Run, link: Link | undefined) {
  const { cuts } = run.owner.node.doc["_crdt"]!;
  run.link = link;
  if (link?.cut) cuts.add(run);
  else cuts.delete(run);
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

/** Whether `run` is the rest of `prev`: they can be one run. */
export const isRestOf = (run: Run, prev: Run) =>
  prev.s === run.s &&
  prev.c + sizeOf(prev) === run.c &&
  prev.life === run.life &&
  run.ps === run.s &&
  run.pc === run.c - 1 &&
  !run.before &&
  !run.link;

/**
 * Cuts `run` in two: the second part, which it returns, starts at item
 * `offset`. The cursor stays right: no item moves.
 */
export function split(run: Run, offset: number) {
  const { owner, s } = run;
  const c = run.c + offset;
  const right = new Run(s, c, run.text.slice(offset), owner, run.life);
  right.ps = s;
  right.pc = c - 1;
  const { text, gone } = run;
  if (gone) {
    right.gone = gone - offset;
    run.gone = offset;
  } else {
    run.text = text.slice(0, offset);
    owner.tree.resize(run, -right.text.length);
  }
  owner.tree.insert(run, right);
  const crdt = owner.node.doc["_crdt"]!;
  crdt.recordQuietly(() => {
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
 * Which of two edits is newer: the clock of its tick, its session, and `q`,
 * the place of a change in its edit. The one of a value has it in `held` if the
 * type of its node does not have its key (see `setValueStamp` in `tree.ts`).
 */
export type Stamp = {
  s: number;
  c: number;
  q: number;
  held?: Json | undefined;
};

/** What says where an item goes among the ones at the same place. */
type Rank = { slot: Name; stamp: Stamp; low: boolean };

export const isSame = (a: Name, b: Name) => a.s === b.s && a.c === b.c;

/**
 * Whether item or stamp `a` is newer than `b`: by clock, then session, then
 * its place in its edit.
 */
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

/** The stamp of a link: of its repair if it has one, as that came later. */
export function stampOf({
  real,
  pin,
  seq,
}: Pick<Link, "real" | "pin" | "seq">): Stamp {
  const { s, c } = (pin ?? real)!;
  return { s, c: c - seq, q: seq };
}

/** The rank of `run`: its link's, or else its item's, as typed. */
export function rankOf({ link, s, c }: Run): Rank {
  return link?.slot
    ? { slot: link.slot, stamp: stampOf(link), low: link.low }
    : typedRank({ s, c });
}

/** The rank of items typed with the id of `item`. */
const typedRank = ({ s, c }: Name): Rank => ({
  slot: { s, c },
  stamp: { s, c, q: 0 },
  low: false,
});

/** Whether `a` goes before `b`, both hanging from the same item. */
function goesFirst(doc: Doc, a: Rank, b: Rank) {
  if (a.low !== b.low) return b.low;
  if (!isSame(a.slot, b.slot)) return isNewer(doc, a.slot, b.slot);
  return isNewer(doc, a.stamp, b.stamp);
}

// ### What hangs from what

/** The run with the item that `run` hangs from, also if its link is cut. */
export const linkedTo = (doc: Doc, { ps, pc }: Run) =>
  ps < 0 ? undefined : itemsOf(doc).find(ps, pc);

/** The run with the item that `run` hangs from, or the start of a sequence. */
export const parentOf = (doc: Doc, run: Run) =>
  run.link?.cut ? undefined : linkedTo(doc, run);

/**
 * Whether `run` hangs from the last item of `parent`, and goes after it (from
 * the start of its sequence without it).
 */
export const isAfter = (run: Run, parent: Run | undefined) =>
  parent
    ? !run.before &&
      !run.link?.cut &&
      run.ps === parent.s &&
      run.pc === parent.c + sizeOf(parent) - 1
    : run.ps < 0 || !!run.link?.cut;

/** Whether `run` goes before the item that it hangs from. */
export const isBefore = (run: Run) => run.before && !run.link?.cut;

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
 * The run that items of `rank` go after if they hang from `parent` (from the
 * start of `seq` without it), or first if undefined.
 */
function leftFor(
  doc: Doc,
  { tree }: Seq,
  parent: Run | undefined,
  before: boolean,
  rank: Rank,
) {
  if (parent && before) {
    const next = parent.befores?.find((run) =>
      goesFirst(doc, rank, rankOf(run)),
    );
    return runBefore(tree, next ? firstOfPiece(next) : parent);
  }
  for (let left = parent; ; ) {
    const next = topAfter(doc, tree, left);
    if (!next || !isAfter(next, parent) || goesFirst(doc, rank, rankOf(next)))
      return left;
    left = lastOfPiece(doc, next);
  }
}

/** `run` goes before the first item of `parent`. */
function addBefore(doc: Doc, parent: Run, run: Run) {
  const befores = [...(parent.befores ?? [])];
  const rank = rankOf(run);
  const at = befores.findIndex((other) => goesFirst(doc, rank, rankOf(other)));
  befores.splice(at < 0 ? befores.length : at, 0, run);
  keep(parent);
  parent.befores = befores;
  keep(run);
  run.target = parent;
}

// ### New items

/** Where new items go: after `left`, hanging from an item. */
export type Origin = {
  seq: Seq;
  left: Run | undefined;
  ps: number;
  pc: number;
  /** The run whose first item it hangs from, if it goes before it. */
  before: Run | undefined;
};

/**
 * Where the new item `name` goes: after the item `place` names, or before it,
 * or at the start of a sequence. It throws if that item is not here, or if
 * one of the two is a node and the other a letter (see `checkRow`).
 */
export function originFor(
  doc: Doc,
  place: SeqRef | string,
  isBefore: boolean,
  name: Name,
  isNode: boolean,
): Origin {
  let run: Run | undefined;
  if (typeof place === "string") {
    const item = find(doc, place);
    if (!item || (item.run.owner.key === undefined) !== isNode)
      throw notA(place, isNode);
    run = headOrTail(item, isBefore);
  }
  const seq = typeof place === "string" ? run!.owner : seqOf(doc, place);
  return {
    seq,
    left: leftFor(doc, seq, run, isBefore, typedRank(name)),
    ps: run ? run.s : -1,
    pc: run ? (isBefore ? run.c : run.c + sizeOf(run) - 1) : -1,
    before: isBefore ? run : undefined,
  };
}

/**
 * Puts `text`, items of session `s` from clock `c`, where `origin` says:
 * they start at `index`. Its `left` is cut after the item they hang from, if
 * that is in it. Without a `text`, a mark of `gone` items.
 */
export function place(
  { seq, left, ps, pc, before }: Origin,
  index: number,
  text: string,
  { s, c }: Name,
  gone = 0,
) {
  const { doc } = seq.node;
  const offset =
    left && !before && left.s === ps && pc >= left.c ? pc - left.c + 1 : 0;
  let run = left;
  if (
    run?.life === 0 &&
    gone === 0 &&
    ps === s &&
    pc === c - 1 &&
    offset > 0 &&
    offset === run.text.length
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
    index -= offset;
  } else {
    if (left && offset > 0 && offset < sizeOf(left)) split(left, offset);
    run = new Run(s, c, text, seq);
    run.ps = ps;
    run.pc = pc;
    run.before = before !== undefined;
    run.gone = gone;
    insertRun(seq, left, run);
    doc["_crdt"]!.items?.add(run);
    if (before) addBefore(doc, before, run);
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

// ### Links that change

/** Takes the piece of `run` out of its sequence. */
function pull(doc: Doc, run: Run, runs = pieceOf(doc, run)) {
  if (isBefore(run)) {
    const parent = parentOf(doc, run)!;
    keep(parent);
    parent.befores = parent.befores!.filter((other) => other !== run);
  }
  keep(run);
  run.target = undefined;
  takeRuns(runs);
  return runs;
}

/** Takes `runs`, one after the other, out of their sequence. */
function takeRuns(runs: Run[]) {
  const seq = runs[0]!.owner;
  const index = startOf(seq, runs[0]!);
  let text = "";
  // From the last one: the one before it, which `removeRun` looks for, is
  // then right there, and not past the leaves that this empties.
  for (let i = runs.length - 1; i >= 0; i--) {
    removeRun(runs[i]!);
    text = runs[i]!.text + text;
  }
  changed(seq, [index, text, ""], runs);
}

/** Puts `runs` after `left`, or first in `seq` without it. */
function putRuns(seq: Seq, left: Run | undefined, runs: Run[]) {
  const index = endOf(left);
  changed(seq, [index, "", insertRuns(seq, left, runs)], runs);
}

/** The most runs that a piece can pass to its new place (see `pass`). */
const MAX_PASSED = 16;

/**
 * Whether `runs`, the piece of `run`, go to a place a few runs before them, or
 * stay where they are, when `run` hangs after `parent`: then those runs move,
 * and not a long piece. The nodes of a document mostly hang each one from the
 * one before: a move of one gives the next one its place, and all the ones
 * after it are its piece.
 */
function pass(doc: Doc, run: Run, runs: Run[], parent: Run, link: Link) {
  const { owner } = run;
  if (runs.length <= MAX_PASSED || run.before || parent.owner !== owner)
    return false;
  // As in `leftFor`: right after `parent`.
  let next = topAfter(doc, owner.tree, parent);
  if (next === run) next = topAfter(doc, owner.tree, runs.at(-1));
  const isFirst =
    !next ||
    !isAfter(next, parent) ||
    goesFirst(doc, rankOf({ ...run, link }), rankOf(next));
  if (!isFirst) return false;
  const passed: Run[] = [];
  let at = runBefore(owner.tree, runs[0]!);
  for (; at && at !== parent; at = runBefore(owner.tree, at)) {
    if (passed.length === MAX_PASSED) return false;
    passed.unshift(at);
  }
  if (!at) return false;
  if (passed.length === 0) return true;
  takeRuns(passed);
  putRuns(owner, runs.at(-1), passed);
  return true;
}

/** Puts `runs`, the piece of `run`, where its link says. */
function put(doc: Doc, run: Run, runs: Run[]) {
  // Cut there: while the link was cut, marks could be joined over it.
  const to = parentOf(doc, run);
  const parent =
    to && headOrTail({ run: to, offset: run.pc - to.c }, run.before);
  const seq =
    parent?.owner ?? seqOf(doc, run.link!.cut === 2 ? [0] : run.link!.to);
  const left = leftFor(doc, seq, parent, run.before, rankOf(run));
  if (parent && run.before) addBefore(doc, parent, run);
  putRuns(seq, left, runs);
}

/** Keeps `runs`, the piece of `run`, until its place is known. */
function setAside({ owner }: Run, runs: Run[]) {
  const seq = new Seq(owner.node, owner.key);
  seq.isAside = true;
  insertRuns(seq, undefined, runs);
}

/** The item of the box that has the children `[node]`, if it is not the root. */
const boxRun = (doc: Doc, [node]: SeqRef) =>
  node === 0 ? undefined : find(doc, node)?.run;

/**
 * The links to cut: the newest of each circle that goes through `starts`, of
 * the ones with a slot. An item hangs from an older one, but by a link with a
 * slot: one without hangs from the item before it, as typed (see `Link`), and
 * a circle has one with a slot at least. First the circles of what hangs from
 * what (1), then the ones that go through boxes too (2).
 */
function cutsOf(doc: Doc, starts: ReadonlySet<Run>) {
  const cuts = new Map<Run, 1 | 2>();
  for (const level of [1, 2] as const) {
    const next = (run: Run) => {
      const { owner, link } = run;
      if (level === 1) return linkedTo(doc, run);
      if (owner.key !== undefined) return undefined;
      return (
        (cuts.has(run) ? undefined : linkedTo(doc, run)) ??
        boxRun(doc, link?.to ?? refOf(owner))
      );
    };
    const found: Run[] = [];
    const done = new Set<Run>();
    for (const start of starts) {
      const path: Run[] = [];
      let at: Run | undefined = start;
      for (; at && !done.has(at); at = next(at)) {
        done.add(at);
        path.push(at);
      }
      // A walk that gets to where another one was makes no new circle.
      const from = at ? path.indexOf(at) : -1;
      if (from < 0) continue;
      const moved = path.slice(from).filter((run) => run.link?.slot);
      found.push(
        moved.reduce((a, b) =>
          isNewer(doc, stampOf(b.link!), stampOf(a.link!)) ? b : a,
        ),
      );
    }
    for (const run of found) cuts.set(run, level);
  }
  return cuts;
}

/** Whether a piece `runs` of children has the box of `seq` in it. */
function isInside(doc: Doc, seq: Seq, from: Seq, runs: Run[]) {
  const of = new Set(runs);
  while (seq !== from && seq.key === undefined) {
    const box = boxRun(doc, refOf(seq));
    if (!box) return false;
    if (of.has(box)) return true;
    seq = box.owner;
  }
  return false;
}

/**
 * Hangs the piece of `run` from where `link` says. Only its piece moves,
 * unless there is a circle: then the cuts are found again.
 */
export function connect(
  doc: Doc,
  run: Run,
  link: Link,
  parent: Name | undefined,
  before: boolean,
  isRest: boolean,
) {
  const { cuts } = doc["_crdt"]!;
  const to = parent && itemsOf(doc).find(parent.s, parent.c);
  const from = run.owner;
  const runs = pieceOf(doc, run);
  const cut =
    cuts.size > 0 ||
    (to !== undefined && runs.includes(to)) ||
    isInside(doc, to ? to.owner : seqOf(doc, link.to), from, runs);
  const isPassed =
    to !== undefined && !cut && !before && pass(doc, run, runs, to, link);
  if (isPassed) keep(run);
  else pull(doc, run, runs);
  run.ps = parent ? parent.s : -1;
  run.pc = parent ? parent.c : -1;
  run.before = before;
  // Items that go on after the ones before them keep no link (see
  // `movePart`): a circle is not cut there (see `cutsOf`). They have it while
  // they are set aside: it is cut, so what they go after does not take them
  // with it.
  setLink(run, isRest && !cut ? undefined : { ...link, cut: cut ? 1 : 0 });
  if (isPassed) return;
  if (!cut) return put(doc, run, runs);
  setAside(run, runs);
  // Puts it back with the cuts found again: the pieces cut before and now are
  // set aside too, and go back after them.
  const pieces = new Set([run]);
  const aside = (other: Run) => {
    if (pieces.has(other)) return;
    pieces.add(other);
    setAside(other, pull(doc, other));
    setLink(other, { ...other.link!, cut: 1 });
  };
  [...cuts].forEach(aside);
  // A new circle goes through a link that changed.
  const now = cutsOf(doc, pieces);
  for (const other of now.keys()) aside(other);
  for (const piece of pieces) {
    const own = pull(doc, piece);
    const isPlain = isRest && piece === run;
    setLink(
      piece,
      isPlain ? undefined : { ...piece.link!, cut: now.get(piece) ?? 0 },
    );
    put(doc, piece, own);
  }
}

/**
 * The sequence `seq` as an operation names it. The root is known by its id: a
 * document that is being loaded does not have its new root yet.
 */
export function refOf({ node, key }: Seq): SeqRef {
  const id = node.id === node.doc.root.id ? 0 : node.id;
  return key === undefined ? [id] : [id, key];
}
