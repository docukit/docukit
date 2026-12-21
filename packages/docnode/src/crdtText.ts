import type { Doc, DocNode } from "./main.js";
import type { DocOperation, TextRef } from "./operations.js";
import type {
  CrdtInsertLetters,
  CrdtMoveLetters,
  LetterLink,
  StoredLinks,
} from "./crdtTypes.js";
import type { TextEngine } from "./types.js";
import { MAX_CLOCK, clockAt, numberToBase64 } from "./idGenerator.js";
import {
  MAX_STORED_NODES,
  readColumns,
  readIdColumns,
  writeColumns,
} from "./columns.js";
import { addMovedInto, isAllNew } from "./operations.js";
import { follows } from "./wire.js";
import { gapOf } from "./crdtWire.js";
import { withTransaction } from "./utils.js";
import {
  hiddenIn,
  hide,
  keepMarks,
  keepMove,
  keptBy,
  placeOf,
  putBackDeleted,
  restorePlaces,
  show,
} from "./crdtHidden.js";
import { TextTree, isLeaf, type Branch, type Leaf } from "./textTree.js";

// The texts of `crdt()`: a string whose letters have ids, so that an edit of
// one replica lands in the same place on the others, whatever the order in
// which they get the edits. A deleted letter keeps its place as a mark, and a
// moved one a link (see "Links" below). The texts of `ordered()` are in
// `text.ts`.
//
// - A letter's id is `session.clock`, like a node's: nodes and letters take
//   the clock of the document's session (`NodeIds.take`).
// - A text keeps its letters as runs (`Run`): letters of one session with
//   consecutive clocks, so only the first id of a run is kept (as Yjs's
//   `ContentString` and Loro's `TextChunk`), in a B-tree (`TextTree`) to go
//   from an index to a run and back, and a saved cursor, since edits are
//   usually in the run of the one before.
// - The id of a letter leads to its run through `Letters`, the runs of each
//   session sorted by clock (as Yjs's `findIndexSS`). It is built the first
//   time an operation names a letter by its id: a replica that only types
//   never builds it.
// - Operations: see `crdtTypes.ts` and `crdtWire.ts`. Deleting letters is apart
//   from deleting nodes (`1`): a custom node id can be the id of a letter, so
//   each row says which one it names. An undo puts letters back with their
//   own ids.
// - Moving letters (`moveTo`, for Enter and for Backspace at the start of a
//   paragraph, see `CrdtMoveLetters`) is apart from moving nodes (`2`) for the
//   same reason: the letters keep their ids, so the edits of other replicas
//   follow them. Its undo is a move back. Like Loro's `MovableList`, a
//   letter's id does not change when it moves: the newest move wins.
// - A stored document keeps a text as its string, in `values`, and the id
//   runs of its letters in the `letters` column (see `crdtTexts.lettersWriter`).

/**
 * The change of a text in a transaction, as Quill's `Delta` (Yjs and Loro
 * give the change of a text this way too): from its start, letters kept
 * (`retain`), inserted and deleted.
 */
type TextDelta = (
  | { retain: number }
  | { insert: string }
  | { delete: number }
)[];

/** A change as the transaction keeps it, with the letters it deleted. */
export type Splice = [index: number, deleted: string, inserted: string];

/**
 * Letters of one session with consecutive clocks, the first at `c`. Letters
 * that are deleted stay in their place as a mark, as Yjs's `GC` and
 * `ContentDeleted` structs: a run with no text that says how many they are
 * (`gone`). It counts no letters in the tree, so an index never falls on it.
 */
export class Run {
  /** The index of its session in the document's `NodeIds`. */
  s: number;
  c: number;
  text: string;
  /** How many letters a mark stands for, or 0 for letters that are there. */
  gone = 0;
  /**
   * How many times its letters came back after a delete. A delete names the
   * life it ends, and an undo of it gives the next one, so that they do the
   * same in any order, also if they come again later.
   */
  life = 0;
  owner: TextState;
  /** Its leaf in the owner's tree, while it is there. */
  leaf: Leaf<Run> | undefined = undefined;
  /**
   * The letter that its first one hangs from (see "Links" below): `ps` is -1
   * for the start of the text. Each other letter hangs from the one before.
   */
  ps = -1;
  pc = -1;
  /** Whether it goes before that letter, not after it. */
  before = false;
  /** Set if its first letter was moved. */
  link: Link | undefined = undefined;
  /** The runs that hang from its first letter and go before it, in order. */
  befores: Run[] | undefined = undefined;
  /** The run whose `befores` has it, while it goes before one. */
  target: Run | undefined = undefined;
  /**
   * The letter that its first one copies, if an undo or a redo made it again
   * (see `copy` in `crdtHidden.ts`): each other letter copies the one after
   * that. It ranks as that letter (see `rankOf`). A copy of a moved letter
   * has the slot of its move, alone in its run.
   */
  copyOf: Letter | undefined = undefined;

  constructor(s: number, c: number, text: string, owner: TextState) {
    this.s = s;
    this.c = c;
    this.text = text;
    this.owner = owner;
  }
}

/** The first run under `node`, if any: a leaf can be empty. */
function firstOf<R>(node: Branch<R>): R | undefined {
  if (isLeaf(node)) return node.items[0];
  for (const child of node.children) {
    const first = firstOf(child);
    if (first) return first;
  }
  return undefined;
}

/** The last run under `node`, if any. */
function lastOf<R>(node: Branch<R>): R | undefined {
  if (isLeaf(node)) return node.items[node.items.length - 1];
  for (let i = node.children.length - 1; i >= 0; i--) {
    const last = lastOf(node.children[i]!);
    if (last) return last;
  }
  return undefined;
}

/** The run right after `run` in `tree`, in its leaf or the next that has any. */
export function runAfter(tree: TextTree<Run>, run: Run): Run | undefined {
  tree["_rootOf"]();
  const { items } = run.leaf!;
  const next = items[items.indexOf(run) + 1];
  if (next) return next;
  let node: Branch<Run> = run.leaf!;
  for (let parent = node.parent; parent; parent = parent.parent) {
    for (
      let i = parent.children.indexOf(node) + 1;
      i < parent.children.length;
      i++
    ) {
      const first = firstOf(parent.children[i]!);
      if (first) return first;
    }
    node = parent;
  }
  return undefined;
}

/** The run right before `run` in `tree`, if any. */
export function runBefore(tree: TextTree<Run>, run: Run): Run | undefined {
  tree["_rootOf"]();
  const { items } = run.leaf!;
  const at = items.indexOf(run);
  if (at > 0) return items[at - 1];
  let node: Branch<Run> = run.leaf!;
  for (let parent = node.parent; parent; parent = parent.parent) {
    for (let i = parent.children.indexOf(node) - 1; i >= 0; i--) {
      const last = lastOf(parent.children[i]!);
      if (last) return last;
    }
    node = parent;
  }
  return undefined;
}

/** The first run of `tree`, which can be a mark. */
export const firstRun = (tree: TextTree<Run>) => firstOf(tree["_rootOf"]());

/** The letter `c` of session `s`. */
export type Letter = { readonly s: number; readonly c: number };

/**
 * A move of a letter. Like the rest of what texts keep, the newest one wins,
 * so it does not matter in which order they come.
 */
export type Link = {
  /**
   * Its place among the letters that hang from the same one: newest first.
   * Without it, as typed: a letter that its move named
   * after the ones before it (see `movePart`).
   */
  slot: Letter | undefined;
  /** Or after all the others, those newer than it too: at the end. */
  low: boolean;
  /** The last real move of the letter, if any. */
  real: Letter | undefined;
  /** The last repair after it: its letter stayed when the one before left. */
  pin: Letter | undefined;
  /**
   * The index of its row in its move: its stamp (`pin`, or else `real`)
   * minus it is the clock of the move, which all its rows share.
   */
  seq: number;
  /** The text that it goes to the start of if it is cut. */
  text: TextRef;
  /** Cut: it closes a circle of letters that hang from each other. */
  cut: boolean;
  /**
   * How many letters from the first of its run its move
   * named: the ones after them that hang one after the other go with them,
   * but are not moved by it (see `lastLinkOf`).
   */
  length: number;
};

/** How many clocks a run has, also if it is a mark. */
export const sizeOf = (run: Run) => run.text.length || run.gone;

/** Whether a run is letters, not a mark. */
const isThere = (run: Run) => run.text !== "";

/** Whether `run` is the rest of `prev`: they can be one run. */
export const isRestOf = (run: Run, prev: Run) =>
  prev.s === run.s &&
  prev.c + sizeOf(prev) === run.c &&
  prev.life === run.life &&
  run.ps === run.s &&
  run.pc === run.c - 1 &&
  !run.before &&
  !run.link &&
  copiesGoOn(prev, sizeOf(prev), run.copyOf);

/**
 * Whether letters that copy `copyOf` (none if undefined) can go on right
 * after the first `size` letters of `run`: they copy the letters right after
 * the ones that those copy, or neither copies.
 */
const copiesGoOn = (run: Run, size: number, copyOf: Letter | undefined) =>
  run.copyOf
    ? copyOf?.s === run.copyOf.s && copyOf.c === run.copyOf.c + size
    : !copyOf;

/** The text of a node's key: its runs in order. */
export class TextState {
  node: DocNode;
  readonly key: string;
  readonly tree: TextTree<Run>;
  /**
   * The saved cursor: the run `at` and the letters before it. Each edit
   * moves it or clears it.
   */
  at: Run | undefined = undefined;
  before = 0;
  /** The text, until it changes. */
  cached: string | undefined;
  /**
   * Nobody sees it: its node is deleted (see `hiddenIn`), or it holds a piece
   * while its place is found.
   */
  isOut = false;

  /** A text of `runs`, whose letters are `text`. */
  constructor(node: DocNode, key: string, runs: readonly Run[], text: string) {
    this.node = node;
    this.key = key;
    this.tree = new TextTree(runs, text.length);
    this.cached = text;
  }

  get length() {
    return this.tree.length;
  }
}

/**
 * The runs of the document's texts by session, each sorted by clock, to find
 * the letter of an id (like Yjs's `findIndexSS`). It has the texts of the
 * nodes in the document only.
 */
export class Letters {
  private readonly _sessions = new Map<number, Run[]>();
  /** The run `find` found last. */
  private _last: Run | undefined;

  /** Adds a run whose letters are not here yet. */
  add(run: Run) {
    let runs = this._sessions.get(run.s);
    if (!runs) this._sessions.set(run.s, (runs = []));
    // A run of a new letter comes after the others of its session.
    if (runs.length === 0 || runs[runs.length - 1]!.c < run.c) runs.push(run);
    else runs.splice(lowerBound(runs, run.c), 0, run);
  }

  remove(run: Run) {
    const runs = this._sessions.get(run.s)!;
    runs.splice(lowerBound(runs, run.c), 1);
    if (this._last === run) this._last = undefined;
  }

  /** The run that has the letter at clock `c` of session `s`. */
  find(s: number, c: number) {
    const last = this._last;
    if (last?.s === s && c >= last.c && c < last.c + sizeOf(last)) return last;
    const runs = this._sessions.get(s);
    if (!runs) return undefined;
    let low = 0;
    let high = runs.length - 1;
    while (low < high) {
      const mid = (low + high + 1) >> 1;
      if (runs[mid]!.c <= c) low = mid;
      else high = mid - 1;
    }
    const run = runs[low];
    if (!run || c < run.c || c >= run.c + sizeOf(run)) return undefined;
    this._last = run;
    return run;
  }

  /** The first run of session `s` with a letter at clock `c` or after it. */
  from(s: number, c: number) {
    // The run `find` or this found last, if it has that letter (as `find`).
    const last = this._last;
    if (last?.s === s && c >= last.c && c < last.c + sizeOf(last)) return last;
    const runs = this._sessions.get(s);
    if (!runs) return undefined;
    let low = 0;
    let high = runs.length;
    while (low < high) {
      const mid = (low + high) >> 1;
      const run = runs[mid]!;
      if (run.c + sizeOf(run) <= c) low = mid + 1;
      else high = mid;
    }
    const run = runs[low];
    if (run) this._last = run;
    return run;
  }

  /** The letters of the texts of `doc`'s nodes. */
  static of(doc: Doc) {
    const letters = new Letters();
    const sessions = letters._sessions;
    const states: unknown[] = [...(doc["_crdt"]!.hiddenTexts?.values() ?? [])];
    for (const node of doc["_nodeMap"].values()) {
      const keys = doc["_resolvedNodeDefs"].get(node.type)!.textKeys;
      for (const key of keys ?? []) states.push(valueAt(node, key));
    }
    for (const state of states) {
      if (!(state instanceof TextState)) continue;
      for (const run of state.tree.runs()) {
        let runs = sessions.get(run.s);
        if (!runs) sessions.set(run.s, (runs = []));
        runs.push(run);
      }
    }
    for (const runs of sessions.values()) runs.sort((a, b) => a.c - b.c);
    return letters;
  }
}

/** The first index of `runs` whose clock is `c` or more. */
function lowerBound(runs: Run[], c: number) {
  let low = 0;
  let high = runs.length;
  while (low < high) {
    const mid = (low + high) >> 1;
    if (runs[mid]!.c < c) low = mid + 1;
    else high = mid;
  }
  return low;
}

/**
 * Whether the delete being applied takes the letters away with no mark: an
 * abort of letters that its transaction made. No one saw
 * them, and a mark would be a letter that only this replica has.
 */
let isDropping = false;

export const lettersOf = (doc: Doc) =>
  (doc["_crdt"]!.letters ??= Letters.of(doc));

const isHighSurrogate = (code: number) => code >= 0xd800 && code <= 0xdbff;
const isLowSurrogate = (code: number) => code >= 0xdc00 && code <= 0xdfff;

/** The string of a text. */
function textOf(state: TextState) {
  if (state.cached !== undefined) return state.cached;
  let text = "";
  for (const run of state.tree.runs()) text += run.text;
  return (state.cached = text);
}

/** The state value of the node's key. */
function valueAt(node: DocNode, key: string) {
  const state: Record<string, unknown> = node["_state"];
  return state[key];
}

/** Whether the node is in its document. */
function isAttached(node: DocNode) {
  const id = node["_id"];
  return id !== undefined && node.doc["_nodeMap"].get(id) === node;
}

/**
 * The text of the node's key, which must be in the document or being
 * inserted. A text that was never edited there is a string (the default, the
 * string of a copy, or one edited before the node was inserted): it becomes a
 * `TextState` here, its letters taking new ids of the document's session.
 * The document does not have those letters yet: `crdtTexts.attach` adds them.
 */
export function stateOf(node: DocNode, key: string) {
  const value = valueAt(node, key);
  if (value instanceof TextState) return value;
  const text = typeof value === "string" ? value : "";
  const state = new TextState(node, key, [], text);
  if (text !== "") {
    const ids = node.doc["_crdt"]!.ids;
    state.tree.insert(
      undefined,
      new Run(ids["_index"], ids.take(text.length), text, state),
    );
  }
  node["_values"]()[key] = state;
  return state;
}

/** The run with the letter at `index` of the text, which it sets as cursor. */
export function seek(state: TextState, index: number) {
  const at = state.at;
  if (at && index >= state.before && index < state.before + at.text.length)
    return at;
  const run = state.tree.find(index);
  state.at = run;
  state.before = state.tree.before;
  return run;
}

/** How many letters of the text are before `run`, which it sets as cursor. */
export function startOf(state: TextState, run: Run) {
  const before = state.tree.startOf(run);
  state.at = run;
  state.before = before;
  return before;
}

/** The id of the letter `offset` of a run. */
export const idOf = (doc: Doc, run: Run, offset: number) =>
  `${doc["_crdt"]!.ids.session(run.s)}.${numberToBase64(run.c + offset)}`;

/** The id of the letter at `index` of the text. */
function letterAt(state: TextState, index: number) {
  const run = seek(state, index);
  return idOf(state.node.doc, run, index - state.before);
}

/** The id `count` clocks after `id`. */
export function plus(id: string, count: number) {
  const dot = id.lastIndexOf(".");
  return id.slice(0, dot + 1) + numberToBase64(clockAt(id, dot) + count);
}

/** The id of a letter. */
export const letterId = (doc: Doc, { s, c }: Letter) =>
  `${doc["_crdt"]!.ids.session(s)}.${numberToBase64(c)}`;

/** The letter of `id` in a text of the document: its run and offset. */
export function find(doc: Doc, id: string) {
  const ids = doc["_crdt"]!.ids;
  // Ids of letters come checked (see `crdtTexts.letter` and the wire format).
  const session = ids.split(id);
  const clock = ids.splitClock;
  const run = lettersOf(doc).find(session, clock);
  return run && { run, offset: clock - run.c };
}

/** The index of the letter of `id` in its text, if it is in the document. */
function indexOf(doc: Doc, id: string) {
  const letter = find(doc, id);
  if (!letter || letter.run.gone) return undefined;
  const { run, offset } = letter;
  return { state: run.owner, index: startOf(run.owner, run) + offset };
}

/**
 * Cuts `run` in two: the second part, which it returns, starts at letter
 * `offset`. The cursor stays right: no letter moves.
 */
export function split(state: TextState, run: Run, offset: number) {
  const right = new Run(run.s, run.c + offset, run.text.slice(offset), state);
  right.life = run.life;
  right.ps = run.s;
  right.pc = run.c + offset - 1;
  right.copyOf = copyAt(run, offset);
  if (run.gone) {
    right.gone = run.gone - offset;
    run.gone = offset;
  } else {
    run.text = run.text.slice(0, offset);
    state.tree.resize(run, -right.text.length);
  }
  state.tree.insert(run, right);
  state.node.doc["_crdt"]!.letters?.add(right);
  return right;
}

/** The letter that the letter `offset` of `run` copies, if any. */
export const copyAt = ({ copyOf }: Run, offset: number): Letter | undefined =>
  copyOf && { s: copyOf.s, c: copyOf.c + offset };

/** Where an insert puts letters: after `left`, hanging from a letter. */
type Origin = {
  left: Run | undefined;
  ps: number;
  pc: number;
  /** The run whose first letter it hangs from, if it goes before it. */
  before: Run | undefined;
};

/** Where letters typed at `index` go: after the letter before it, or before the next one. */
function originAt(state: TextState, index: number): Origin {
  if (index > 0) {
    const run = seek(state, index - 1);
    const offset = index - state.before;
    // If somebody typed there already, before that: as in Fugue, so that what
    // two people type backwards at the same place does not mix. Not if it is
    // the rest of what was typed with that letter: as inside a run.
    const next =
      offset === run.text.length ? runAfter(state.tree, run) : undefined;
    if (
      next &&
      !next.befores?.length &&
      (isBefore(next) ||
        (!next.link && isAfter(next, run) && !isRestOf(next, run)))
    )
      return { left: run, ps: next.s, pc: next.c, before: next };
    return { left: run, ps: run.s, pc: run.c + offset - 1, before: undefined };
  }
  if (state.length === 0)
    return { left: undefined, ps: -1, pc: -1, before: undefined };
  const before = seek(state, 0);
  const left = runBefore(state.tree, firstOfPiece(before));
  return { left, ps: before.s, pc: before.c, before };
}

/**
 * Puts `text`, letters of session `s` from clock `c`, at `index`, where
 * `origin` says. Its `left` is cut after the letter they hang from, if that
 * is in it.
 */
function place(
  state: TextState,
  index: number,
  text: string,
  s: number,
  c: number,
  { left, ps, pc, before }: Origin,
  life: number,
  copyOf: Letter | undefined,
) {
  const tree = state.tree;
  const offset =
    left && !before && left.s === ps && pc >= left.c ? pc - left.c + 1 : 0;
  if (
    left?.life === life &&
    ps === s &&
    pc === c - 1 &&
    offset > 0 &&
    offset === left.text.length &&
    copiesGoOn(left, offset, copyOf)
  ) {
    // Typing after the letter typed before, the most common edit: the cursor
    // stays on the run.
    left.text += text;
    tree.resize(left, text.length);
    state.at = left;
    state.before = index - offset;
  } else {
    if (left && offset > 0 && offset < sizeOf(left)) split(state, left, offset);
    const run = new Run(s, c, text, state);
    run.life = life;
    run.ps = ps;
    run.pc = pc;
    run.before = before !== undefined;
    run.copyOf = copyOf;
    tree.insert(left, run);
    state.node.doc["_crdt"]!.letters?.add(run);
    if (before) addBefore(state.node.doc, before, run);
    state.at = run;
    state.before = index;
  }
  state.cached = undefined;
}

/**
 * Deletes `length` letters from `index`: a mark stays in their place (see
 * `Run`), one for letters that follow in clock. Returns them as runs, in
 * order, the ones that follow in clock joined.
 */
function erase(state: TextState, index: number, length: number) {
  if (isDropping) return drop(state, index);
  return keepMarks(state, index, length);
}

/**
 * Deletes the letters from `index` to the end of their run with no mark (see
 * `isDropping`): an abort deletes them run by run (see `deleteIds`), and puts
 * back the moves of its transaction first, so none has a link. The letters
 * typed right after them hang where they did (see `takesPlaceOf`), and what
 * went before them goes before those. What else hung from them stays where
 * it is, hanging from a letter that is gone. Returns them as `erase` does.
 */
function drop(state: TextState, index: number) {
  let run = seek(state, index);
  const offset = index - state.before;
  state.at = undefined;
  state.cached = undefined;
  if (offset > 0) run = split(state, run, offset);
  const { target } = run;
  const next = takesPlaceOf(run);
  // What went before it goes before the run that takes its place, or before
  // the one that it went before.
  const befores = run.befores ?? [];
  if (next) {
    // The letters typed right after it hang where it hung.
    next.ps = run.ps;
    next.pc = run.pc;
    next.before = run.before;
    next.target = target;
    for (const other of befores) {
      other.target = next;
      [other.ps, other.pc] = [next.s, next.c];
    }
    if (befores.length > 0)
      next.befores = [...befores, ...(next.befores ?? [])];
    if (target) target.befores![target.befores!.indexOf(run)] = next;
  } else if (target) {
    for (const other of befores) {
      other.target = target;
      [other.ps, other.pc] = [run.ps, run.pc];
    }
    const list = target.befores!;
    list.splice(list.indexOf(run), 1, ...befores);
  } else
    for (const other of befores) {
      other.before = false;
      other.target = undefined;
      other.ps = -1;
    }
  state.tree.remove(run);
  state.node.doc["_crdt"]!.letters?.remove(run);
  const copy = new Run(run.s, run.c, run.text, state);
  copy.life = run.life;
  [copy.ps, copy.pc, copy.before] = [run.ps, run.pc, run.before];
  return [copy];
}

/**
 * The run right after `run` that has the letters typed right after it, and
 * hangs from it as typed, if any: when `run` is dropped, it hangs where `run`
 * did, so that it stays with the letters before it.
 */
function takesPlaceOf(run: Run) {
  const next = runAfter(run.owner.tree, run);
  const end = run.c + sizeOf(run);
  return next &&
    !run.link &&
    !next.link &&
    !next.before &&
    next.s === run.s &&
    next.c === end &&
    next.ps === run.s &&
    next.pc === end - 1
    ? next
    : undefined;
}

/**
 * The text `state` as an operation names it. The root is known by its id: a
 * document that is being loaded does not have its new root yet.
 */
export const textRef = ({ node, key }: TextState): TextRef => [
  node.id === node.doc.root.id ? 0 : node.id,
  key,
];

/**
 * The inserts of `runs`, the letters of a new text: the first at its start,
 * each other one after the one before.
 */
function insertsOf(state: TextState, runs: readonly Run[]) {
  const doc = state.node.doc;
  const inserts: CrdtInsertLetters[] = [];
  let prev: string | 0 = 0;
  for (const run of runs) {
    const start = idOf(doc, run, 0);
    inserts.push(
      prev === 0
        ? [7, start, run.text, textRef(state), 0, 0, run.life]
        : [7, start, run.text, 0, prev, 0, run.life],
    );
    prev = idOf(doc, run, run.text.length - 1);
  }
  return inserts;
}

/** The inserts that put the deleted `runs` back where their marks are. */
export const restoresOf = (doc: Doc, runs: readonly Run[]) =>
  runs.map(
    (run): CrdtInsertLetters => [
      7,
      idOf(doc, run, 0),
      run.text,
      0,
      0,
      0,
      run.life + 1,
    ],
  );

/** Whether an insert puts letters back where their marks are. */
export const isRestore = ([, , , parent, prev, next]: CrdtInsertLetters) =>
  parent === 0 && prev === 0 && next === 0;

/** Adds the node of a text that changes to `diff.updated`, if not new. */
function addUpdated({ node, isOut }: TextState) {
  // Nobody sees it here, but the others need its operations.
  if (isOut) {
    node.doc["_crdt"]!.hasHiddenChanges = true;
    return;
  }
  const { inserted, updated } = node.doc["_diff"];
  if (!inserted.has(node.id)) updated.add(node.id);
}

/** Keeps a change of the text for `changes` and `getPrev`. */
function addChange(state: TextState, splice: Splice) {
  if (state.isOut) return;
  const doc = state.node.doc;
  let byNode = doc["_textChanges"];
  if (!byNode) doc["_textChanges"] = byNode = new Map();
  let byKey = byNode.get(state.node);
  if (!byKey) {
    byKey = new Map();
    byNode.set(state.node, byKey);
  }
  const splices = byKey.get(state.key);
  if (splices) splices.push(splice);
  else byKey.set(state.key, [splice]);
}

/**
 * Inserts `text` at `index`, its letters of session `s` from clock `c`, and
 * records the insert, its inverse and the change.
 */
function insertLetters(
  state: TextState,
  index: number,
  text: string,
  s: number,
  c: number,
  origin: Origin,
  life = 0,
  copyOf?: Letter,
) {
  const { doc } = state.node;
  const { ps, pc, before } = origin;
  const from = ps < 0 ? 0 : letterId(doc, { s: ps, c: pc });
  const start = letterId(doc, { s, c });
  const row: CrdtInsertLetters =
    from === 0
      ? [7, start, text, textRef(state), 0, 0, life]
      : before
        ? // At the start, it names its text too: if another replica deletes
          // that letter, they go at the start of the text (as in v0.5).
          index === 0
          ? [7, start, text, textRef(state), 0, from, life]
          : [7, start, text, 0, 0, from, life]
        : // New letters name the one after them too, as the format of
          // `ordered()` does. Not when they go on with the letters typed
          // right before them: few bytes for typing.
          [
            7,
            start,
            text,
            0,
            from,
            life === 0 && index < state.length && !follows(from, start)
              ? letterAt(state, index)
              : 0,
            life,
          ];
  if (copyOf) row.push(letterId(doc, copyOf));
  recordInsert(state, index, row);
  place(state, index, text, s, c, origin, life, copyOf);
}

/** Records an insert (see `insertLetters`) before it is made. */
function recordInsert(
  state: TextState,
  index: number,
  operation: CrdtInsertLetters,
) {
  const node = state.node;
  const doc = node.doc;
  const [, start, text, , , , life] = operation;
  doc["_operations"][0].push(operation);
  if (!isAllNew(node)) {
    const end = text.length > 1 ? plus(start, text.length - 1) : 0;
    const inverse = doc["_inverseOperations"][0];
    const last = inverse[inverse.length - 1];
    // Letters made right after the ones the delete before deletes (typing):
    // one delete for them all.
    if (
      last?.[0] === 8 &&
      last[3] === life &&
      follows(last[2] || last[1], start)
    )
      inverse[inverse.length - 1] = [8, last[1], end || start, life];
    else inverse.push([8, start, end, life]);
  }
  addUpdated(state);
  addChange(state, [index, "", text]);
}

/**
 * Deletes `length` letters from `index`, and records the delete, its inverse
 * (inserts that put the letters back with their ids) and the change.
 */
export function deleteLetters(state: TextState, index: number, length: number) {
  const node = state.node;
  const doc = node.doc;
  const taken = erase(state, index, length);
  const rows = doc["_operations"][0];
  const before = rows.length;
  pushDeletes(doc, taken, rows);
  let deleted = "";
  for (const run of taken) deleted += run.text;
  // Nothing to put back if the node or the text is new.
  if (!isAllNew(node) && !isDeletedNew(state))
    putBackDeleted(state, taken, before);
  addUpdated(state);
  addChange(state, [index, deleted, ""]);
}

/**
 * Whether `state` is the hidden text of a node that this transaction made and
 * deleted, with nothing old in it: its undo does not bring it back. "Old" is
 * what the rows of the edit say, the same on every replica: letters older
 * than the edit that it moved into the node, also where the move loses (see
 * `applyMove`).
 */
export const isDeletedNew = ({ isOut, node }: TextState) =>
  isOut &&
  node.doc["_deletedNew"]?.has(node.id) === true &&
  node.doc["_crdt"]!.oldLettersInto?.has(node.id) !== true;

/**
 * Where the rows of the delete being applied start (see `crdtTexts.delete`): a
 * row of `pushDeletes` joins the one before only from there on.
 */
let rowsFrom = Infinity;

/** A delete for each of `runs`: it names the ids of its letters, no others. */
export function pushDeletes(
  doc: Doc,
  runs: readonly Run[],
  ordered: DocOperation[],
) {
  // Only with the rows of the same delete: one row that another replica
  // applies in parts (see `crdtTexts.delete`).
  const from = ordered === doc["_operations"][0] ? rowsFrom : ordered.length;
  for (const run of runs) {
    const { length } = run.text;
    const start = idOf(doc, run, 0);
    const end = length > 1 ? idOf(doc, run, length - 1) : 0;
    // Right after the letters of the delete before, in the same life (a
    // delete over letters that others split): one delete for them all.
    const last =
      ordered.length > from ? ordered[ordered.length - 1] : undefined;
    if (
      last?.[0] === 8 &&
      last[3] === run.life &&
      follows(last[2] || last[1], start)
    )
      ordered[ordered.length - 1] = [8, last[1], end || start, run.life];
    else ordered.push([8, start, end, run.life]);
  }
}

const outOfRange = (what: string, index: number, length: number) =>
  new RangeError(
    `The ${what} ${index} is out of the range of a text of length ${length}.`,
  );
const splitPair = (what: string, index: number) =>
  new RangeError(
    `The ${what} ${index} splits a surrogate pair: a letter written with two code units.`,
  );

/** Throws unless `length` letters from `index` are letters of the text. */
function checkRange(
  state: TextState,
  index: number,
  length: number,
  what: "delete" | "move",
) {
  checkIndex(state, index, "index");
  checkLength(length, what);
  checkIndex(state, index + length, "end");
}

/** Throws unless `index` is a place of the text that splits no letter pair. */
function checkIndex(state: TextState, index: number, what: string) {
  if (!Number.isInteger(index) || index < 0 || index > state.length)
    throw outOfRange(what, index, state.length);
  if (index === 0 || index === state.length) return;
  const run = seek(state, index - 1);
  const offset = index - 1 - state.before;
  const high = run.text.charCodeAt(offset);
  const low =
    offset + 1 < run.text.length
      ? run.text.charCodeAt(offset + 1)
      : seek(state, index).text.charCodeAt(0);
  if (isHighSurrogate(high) && isLowSurrogate(low))
    throw splitPair(what, index);
}

/** `checkIndex` for the string of a text. */
function checkPlace(text: string, index: number, what: string) {
  if (!Number.isInteger(index) || index < 0 || index > text.length)
    throw outOfRange(what, index, text.length);
  if (splitsPair(text, index)) throw splitPair(what, index);
}

/** Throws unless `length` letters can be deleted or moved. */
function checkLength(length: number, what: "delete" | "move") {
  if (!Number.isInteger(length) || length < 0)
    throw new RangeError(`Cannot ${what} ${length} letters.`);
}

/**
 * Replaces `length` letters from `index` with `text` in the text of a node
 * that is not in the document. It stays a string: its letters take their ids
 * when the node is inserted (see `attach`), after the ids of the nodes.
 */
function editLoose(
  node: DocNode,
  key: string,
  index: number,
  length: number,
  text: string,
) {
  withTransaction(node.doc, () => {
    const value = valueOf(node, key);
    checkPlace(value, index, "index");
    checkLength(length, "delete");
    checkPlace(value, index + length, "end");
    node["_values"]()[key] =
      value.slice(0, index) + text + value.slice(index + length);
  });
}

/** Inserts `text` at `index` with new ids of the document's session. */
function insertNew(state: TextState, index: number, text: string) {
  if (text === "") return;
  const { doc } = state.node;
  const ids = doc["_crdt"]!.ids;
  const s = ids["_index"];
  const c = ids.take(text.length);
  insertLetters(state, index, text, s, c, originAt(state, index));
}

/**
 * Replaces the text with `next` (see `TextMethods.set`). Ported from the
 * closed #113 (`defineText.ts`, `_replaceDiff`).
 */
function replace(state: TextState, next: string) {
  const current = textOf(state);
  const max = Math.min(current.length, next.length);
  let prefix = 0;
  while (prefix < max && current.charCodeAt(prefix) === next.charCodeAt(prefix))
    prefix++;
  if (prefix > 0 && isHighSurrogate(current.charCodeAt(prefix - 1))) prefix--;
  let suffix = 0;
  while (
    suffix < max - prefix &&
    current.charCodeAt(current.length - 1 - suffix) ===
      next.charCodeAt(next.length - 1 - suffix)
  )
    suffix++;
  if (suffix > 0 && isLowSurrogate(next.charCodeAt(next.length - suffix)))
    suffix--;
  const removed = current.length - prefix - suffix;
  const inserted = next.slice(prefix, next.length - suffix);
  // Inserting first keeps the new letters after the one at `prefix - 1`,
  // even when the deleted ones start right there.
  insertNew(state, prefix, inserted);
  if (removed > 0) deleteLetters(state, prefix + inserted.length, removed);
}

/** Whether `index` falls between the two halves of a surrogate pair. */
const splitsPair = (text: string, index: number) =>
  isHighSurrogate(text.charCodeAt(index - 1)) &&
  isLowSurrogate(text.charCodeAt(index));

// One string, not a join: an app without `crdt()` does not keep it.
const getPrevError =
  "getPrev cannot be used on nodes that are not attached or that " +
  "have been inserted in the current transaction. Usually, you " +
  "will want to use getPrev with nodes from diff.updated.";

/** The changes of the node's key in this transaction. */
const splicesOf = (node: DocNode, key: string): readonly Splice[] =>
  node.doc["_textChanges"]?.get(node)?.get(key) ?? [];

/**
 * A piece of the text at the start of a transaction (see `deltaOf`): kept
 * letters (a number), new ones (a string) or deleted ones.
 */
type Piece = number | string | { deleted: string };

/** The letters a piece of `deltaOf` has in the text now. */
const sizeNow = (piece: Piece) =>
  typeof piece === "number"
    ? piece
    : typeof piece === "string"
      ? piece.length
      : 0;

/**
 * The changes of a transaction as one delta over the text it started with.
 * Inserts go before the deletes at the same place, and letters inserted and
 * deleted in the transaction are left out.
 */
function deltaOf(splices: readonly Splice[]) {
  // The text at the start, in pieces. The rest of it is kept.
  const pieces: Piece[] = [];
  // Where the edit before was, since edits are usually near each other:
  // the pieces before `at` have `before` letters of the text now.
  let at = 0;
  let before = 0;
  for (const [index, deleted, inserted] of splices) {
    if (index < before) at = before = 0;
    // The piece where `index` falls, cut in two there.
    let i = at;
    let offset = index - before;
    while (i < pieces.length && offset >= sizeNow(pieces[i]!)) {
      offset -= sizeNow(pieces[i]!);
      i++;
    }
    if (offset > 0) {
      const piece = pieces[i];
      if (typeof piece === "number")
        pieces.splice(i, 1, offset, piece - offset);
      else if (typeof piece === "string")
        pieces.splice(i, 1, piece.slice(0, offset), piece.slice(offset));
      // After the pieces (a deleted one has no letters now: the loop went
      // past it).
      else pieces.splice(i, 0, offset);
      i++;
    }
    at = i;
    before = index;
    // Kept letters it deletes become deleted; new ones are left out.
    for (let left = deleted.length; left > 0; ) {
      const piece = pieces[i];
      const from = deleted.length - left;
      if (piece === undefined) {
        pieces.push({ deleted: deleted.slice(from) });
        left = 0;
      } else if (typeof piece === "string") {
        const size = Math.min(piece.length, left);
        if (size === piece.length) pieces.splice(i, 1);
        else pieces[i] = piece.slice(size);
        left -= size;
      } else if (typeof piece !== "number") i++;
      else if (piece <= left) {
        pieces[i++] = { deleted: deleted.slice(from, from + piece) };
        left -= piece;
      } else {
        pieces.splice(i, 1, { deleted: deleted.slice(from) }, piece - left);
        left = 0;
      }
    }
    if (inserted === "") continue;
    const prev = pieces[at - 1];
    if (typeof prev === "string") {
      pieces[at - 1] = prev + inserted;
      before += inserted.length;
    } else pieces.splice(at, 0, inserted);
  }
  const delta: TextDelta = [];
  let kept = 0;
  let insert = "";
  let removed = "";
  const retain = (count: number) => {
    const last = delta[delta.length - 1];
    if (last && "retain" in last) last.retain += count;
    else delta.push({ retain: count });
  };
  const flush = () => {
    for (const part of diffOf(removed, insert))
      if (typeof part === "number") retain(part);
      else delta.push(part);
    insert = removed = "";
  };
  // Kept pieces have a letter at least.
  for (const piece of pieces) {
    if (typeof piece === "number") {
      flush();
      kept += piece;
      continue;
    }
    if (kept) retain(kept);
    kept = 0;
    if (typeof piece === "string") insert += piece;
    else removed += piece.deleted;
  }
  flush();
  // What is kept at the end is left out.
  if (delta.length > 0 && "retain" in delta[delta.length - 1]!) delta.pop();
  return delta;
}

/** The most letters times letters that `diffOf` compares letter by letter. */
const MAX_DIFF = 1 << 16;

/** The letters of `text` (code points), sorted. */
const sortedLetters = (text: string) => Array.from(text).sort().join("");

/**
 * Letters deleted and inserted at one place, as the fewest changes. When
 * they are the same letters, a move inside the text, the ones that keep
 * their order are kept (a number) and the others are deleted and inserted
 * (deletes first, as an editor moves text). Otherwise, as they are: an
 * insert, then a delete.
 */
function diffOf(removed: string, inserted: string) {
  type Part = number | { insert: string } | { delete: number };
  const parts: Part[] = [];
  const a = Array.from(removed);
  const b = Array.from(inserted);
  const n = a.length;
  const m = b.length;
  if (
    n === 0 ||
    n !== m ||
    n * m > MAX_DIFF ||
    sortedLetters(removed) !== sortedLetters(inserted)
  ) {
    if (inserted) parts.push({ insert: inserted });
    if (removed) parts.push({ delete: removed.length });
    return parts;
  }
  // The longest common subsequence of the letters from `i` of `a` and from
  // `j` of `b`, at `i * (m + 1) + j`.
  const lcs = new Uint16Array((n + 1) * (m + 1));
  const at = (i: number, j: number) => lcs[i * (m + 1) + j]!;
  for (let i = n - 1; i >= 0; i--)
    for (let j = m - 1; j >= 0; j--)
      lcs[i * (m + 1) + j] =
        a[i] === b[j]
          ? at(i + 1, j + 1) + 1
          : Math.max(at(i + 1, j), at(i, j + 1));
  let i = 0;
  let j = 0;
  let insert = "";
  let deleted = 0;
  const change = () => {
    if (deleted) parts.push({ delete: deleted });
    if (insert) parts.push({ insert });
    insert = "";
    deleted = 0;
  };
  while (i < n || j < m) {
    if (i < n && j < m && a[i] === b[j]) {
      change();
      const last = parts[parts.length - 1];
      const size = a[i]!.length;
      if (typeof last === "number") parts[parts.length - 1] = last + size;
      else parts.push(size);
      i++;
      j++;
    } else if (i < n && (j === m || at(i + 1, j) >= at(i, j + 1)))
      deleted += a[i++]!.length;
    else insert += b[j++];
  }
  change();
  return parts;
}

/**
 * The string of a text that may not be a `TextState` yet: one never edited
 * of a node in a document is empty (see `stateOf`), and one of a node not
 * inserted yet is a string (see `editLoose`).
 */
function valueOf(node: DocNode, key: string) {
  const value = valueAt(node, key);
  if (value instanceof TextState) return textOf(value);
  return typeof value === "string" ? value : "";
}

/** The text that an operation names: if its node is deleted, a hidden one. */
export function textIn(doc: Doc, [nodeId, key]: TextRef) {
  const node = nodeId === 0 ? doc.root : doc.getNodeById(nodeId);
  if (!node) return hiddenIn(doc, nodeId, key);
  const keys = doc["_resolvedNodeDefs"].get(node.type)!.textKeys;
  return keys?.includes(key) ? stateOf(node, key) : undefined;
}

export const hiddenKey = (nodeId: string | 0, key: string) =>
  `${nodeId} ${key}`;

/** What puts back the letters that the delete of a node deleted. */
export const buried = new WeakMap<
  DocNode,
  Map<string, { text: string; inserts: CrdtInsertLetters[] }>
>();

/** Whether letter (or stamp) `a` is newer than `b`. */
function isNewer(doc: Doc, a: Letter, b: Letter) {
  if (a.c !== b.c) return a.c > b.c;
  if (a.s === b.s) return false;
  const ids = doc["_crdt"]!.ids;
  return ids.session(a.s) > ids.session(b.s);
}

/** The letters before the end of `run`. */
const endOf = (state: TextState, run: Run) =>
  startOf(state, run) + run.text.length;

/** The two parts of `run` at letter `offset`: the second can be missing. */
function cutAt(run: Run, offset: number): [Run, Run | undefined] {
  return offset < sizeOf(run)
    ? [run, split(run.owner, run, offset)]
    : [run, undefined];
}

/**
 * Applies an insert of letters of session `s` from clock `c` of which some
 * are here already, from `here` on: the ones that have a mark come back in its
 * place, and the ones that were never here go after the one before. Apart from
 * `crdtTexts.insert`, which runs for every row, so that it stays small.
 */
function insertMissing(
  doc: Doc,
  operation: CrdtInsertLetters,
  letters: Letters,
  here: Run,
  s: number,
  c: number,
) {
  const [, , text, , , , life] = operation;
  const restores = isRestore(operation);
  const end = c + text.length;
  let at = c;
  let run: Run | undefined = here;
  while (at < end) {
    const from = Math.max(at, run && run.c < end ? run.c : end);
    if (from > at) {
      const left = at > c ? letterId(doc, { s, c: at - 1 }) : undefined;
      const place: CrdtInsertLetters = left
        ? [7, "", "", 0, left, 0, life]
        : operation;
      insertAt(doc, place, text.slice(at - c, from - c), s, at);
    }
    if (!run || from === end) return;
    const to = Math.min(end, run.c + sizeOf(run));
    // An undo made here restores the letters from the life that they have now.
    // An abort, in the life they had: no one saw them deleted here.
    const isBack = restores && !doc["_crdt"]!.isRemote;
    const isAbort = restores && doc["_crdt"]!.isAborting;
    const given = isAbort
      ? run.life
      : isBack
        ? run.life + Math.min(run.gone, 1)
        : life;
    if (given > run.life || (isAbort && run.gone > 0))
      revive(run, from, to, text.slice(from - c, to - c), given);
    at = to;
    run = at < end ? letters.from(s, at) : undefined;
  }
}

/** Puts new letters where `operation` says, if what it names is here. */
export function insertAt(
  doc: Doc,
  [, , , parent, prev, next, life, copied]: CrdtInsertLetters,
  text: string,
  s: number,
  c: number,
) {
  // After `prev`, or else before `next`.
  const from = prev || next;
  const letter = from === 0 ? undefined : find(doc, from);
  const isBefore = prev === 0;
  const run = letter && headOrTail(letter, isBefore);
  let state: TextState | undefined;
  if (run) state = run.owner;
  // It names no letter: at the start of its text, if it names it.
  else if (parent === 0) return;
  else state = textIn(doc, parent);
  if (!state) return;
  const ids = doc["_crdt"]!.ids;
  const copyOf =
    copied === undefined
      ? undefined
      : { s: ids.split(copied), c: ids.splitClock };
  const own = { s, c };
  const left = leftFor(
    doc,
    state,
    run,
    isBefore,
    typedRank(copyOf ?? own, own),
  );
  const origin = {
    left,
    ps: run ? run.s : -1,
    pc: run ? (isBefore ? run.c : run.c + sizeOf(run) - 1) : -1,
    before: run && isBefore ? run : undefined,
  };
  const index = left ? endOf(state, left) : 0;
  insertLetters(state, index, text, s, c, origin, life, copyOf);
}

/** The run that starts at a letter (`isHead`), or the one that ends at it. */
export function headOrTail(
  { run, offset }: { run: Run; offset: number },
  isHead: boolean,
) {
  if (isHead) return offset > 0 ? split(run.owner, run, offset) : run;
  return cutAt(run, offset + 1)[0];
}

/** The letters from clock `from` to `to` of a run, as a run of their own. */
function partOf(run: Run, from: number, to: number) {
  const state = run.owner;
  if (from > run.c) run = split(state, run, from - run.c);
  if (to < run.c + sizeOf(run)) split(state, run, to - run.c);
  return run;
}

/**
 * Gives the letters `text` of a run, from clock `from` to `to`, their life
 * `life`: the ones that have a mark come back there.
 */
function revive(
  whole: Run,
  from: number,
  to: number,
  text: string,
  life: number,
) {
  const run = partOf(whole, from, to);
  const state = run.owner;
  run.life = life;
  if (!run.gone) return;
  const start = idOf(state.node.doc, run, 0);
  recordInsert(state, startOf(state, run), [7, start, text, 0, 0, 0, life]);
  run.text = text;
  run.gone = 0;
  state.tree.resize(run, text.length);
  state.at = undefined;
  state.cached = undefined;
}

/** The error of a `letters` column that does not fit its texts. */
const invalidLetters = (what: string) =>
  new Error(`Invalid stored document: ${what}.`);

// ## Links: letters that move without a log
//
// Each letter hangs from another one: the one it was typed after, or, typed at
// the start of a text, the one it was typed before. The first letter of an
// empty text hangs from its start. Reading that tree gives the text: what goes
// before a letter, the letter, what goes after it, and among the ones at the
// same place, the newest first (RGA, as Automerge).
//
// A move hangs a piece from somewhere else. It names only its tops, the letters
// that hang from one out of the piece: the rest comes along, also what others
// type there at the same time. What hangs from the piece but does not move
// stays, with a link to the letter before the hole (a repair).
//
//   "hola mundo", Enter before "m":   m hangs from the start of the new text
//   "!" typed after "o" meanwhile:    it hangs from "o", so it goes with it
//
// For each letter the newest link wins, a move's or a repair's. All the links
// of one move have its clock, so a move wins or loses as a whole against
// another one made at the same time. So what the texts are depends on which
// operations came, and not on their order: nothing is undone and done again,
// and a move that lost is not kept.
//
// Two moves can make a circle (A hangs from B, and B from A). It is cut at its
// newest link, whose piece goes to the start of the text of its move. The next
// move made here writes the cut down as a repair: the piece would jump if the
// circle went away.

/** A stamp of a link: `seq` is the index of its row in its move. */
type Stamp = { s: number; c: number; seq: number };

/**
 * What says where a letter goes among the ones at the same place, and its
 * own first letter (see `goesFirst`).
 */
type Rank = { slot: Letter; stamp: Stamp; low: boolean; own: Letter };

/** The stamp of a link: of its repair if it has one, as that came later. */
const stampOf = ({ real, pin, seq }: Link): Stamp => ({
  ...(pin ?? real)!,
  seq,
});

/**
 * Whether stamp `a` is newer than `b`: by the clock of their move, then their
 * session, then their row.
 */
function isNewerStamp(doc: Doc, a: Stamp, b: Stamp) {
  const [at, bt] = [a.c - a.seq, b.c - b.seq];
  if (at !== bt) return at > bt;
  if (a.s !== b.s) return isNewer(doc, { s: a.s, c: 0 }, { s: b.s, c: 0 });
  return a.seq > b.seq;
}

/**
 * The rank of `run`: its link's, or else its letter's, as typed. A copy (see
 * `Run.copyOf`) ranks as the letter it copies, not by its new id: a move
 * that an undo or a redo makes again keeps its slot, and its place among
 * them, as among the letters they copy. Yjs gives a redone item a new id
 * too, but puts it between the neighbors of the old one (`redoItem`, with a
 * left and a right origin); a letter here names only the one it hangs from,
 * so its rank keeps it in its place among the others there.
 */
export function rankOf(run: Run): Rank {
  const { link } = run;
  if (link?.slot)
    return { slot: link.slot, stamp: stampOf(link), low: link.low, own: run };
  return typedRank(run.copyOf ?? run, run);
}

/** The rank of letters `own` typed with the id of `letter`. */
const typedRank = ({ s, c }: Letter, own: Letter): Rank => ({
  slot: { s, c },
  stamp: { s, c, seq: 0 },
  low: false,
  own,
});

/** Whether `a` goes before `b`, both hanging from the same letter. */
function goesFirst(doc: Doc, a: Rank, b: Rank) {
  if (a.low !== b.low) return b.low;
  if (a.slot.c !== b.slot.c || a.slot.s !== b.slot.s)
    return isNewer(doc, a.slot, b.slot);
  // Two that rank as the same letter, as typed: one copies it, or both do
  // (see `Run.copyOf`). The newer one first, as typed.
  const [x, y] = [a.stamp, b.stamp];
  if (x.c === y.c && x.s === y.s && x.seq === y.seq)
    return isNewer(doc, a.own, b.own);
  return isNewerStamp(doc, a.stamp, b.stamp);
}

/**
 * The run of `runs`, a short list, with the letter `s`, `c`; `undefined` if
 * there is none or the list is long.
 */
const findIn = (runs: Run[], s: number, c: number) =>
  runs.length > 64
    ? undefined
    : runs.find((run) => run.s === s && run.c <= c && c < run.c + sizeOf(run));

/** The run with the letter that `run` hangs from, also if its link is cut. */
const linkedTo = (doc: Doc, run: Run) =>
  run.ps < 0 ? undefined : lettersOf(doc).find(run.ps, run.pc);

/** The run with the letter that `run` hangs from, or the start of a text. */
const parentOf = (doc: Doc, run: Run) =>
  run.link?.cut ? undefined : linkedTo(doc, run);

/**
 * Whether `run` hangs from the last letter of `parent`, and goes after it
 * (from the start of its text without it).
 */
const isAfter = (run: Run, parent: Run | undefined) =>
  parent
    ? !run.before &&
      !run.link?.cut &&
      run.ps === parent.s &&
      run.pc === parent.c + sizeOf(parent) - 1
    : run.ps < 0 || run.link?.cut === true;

/** Whether `run` goes before the letter that it hangs from. */
export const isBefore = (run: Run) => run.before && !run.link?.cut;

/** The first run of the piece of `run`: what hangs from it, in order. */
function firstOfPiece(run: Run) {
  while (run.befores?.length) run = run.befores[0]!;
  return run;
}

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

/** The last run of the piece of `run`. */
function lastOfPiece(doc: Doc, run: Run) {
  const { tree } = run.owner;
  // What is known to be of the piece: the runs passed, and the ones that a
  // run passed goes before, so that a chain of them is climbed only once.
  const piece = new Set([run]);
  let last = run;
  for (;;) {
    const next = runAfter(tree, last);
    const path: Run[] = [];
    for (let at = next; at && !piece.has(at); ) {
      path.push(at);
      const parent = parentOf(doc, at);
      if (!parent || (!isBefore(at) && !piece.has(parent))) return last;
      at = parent;
    }
    if (!next) return last;
    for (const at of path) piece.add(at);
    last = next;
  }
}

/**
 * The run that letters of `rank` go after if they hang from `parent` (from
 * the start of `state` without it), or first if undefined.
 */
function leftFor(
  doc: Doc,
  { tree }: TextState,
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
    let next = left ? runAfter(tree, left) : firstRun(tree);
    if (!next) return left;
    while (isBefore(next)) next = parentOf(doc, next)!;
    if (!isAfter(next, parent) || goesFirst(doc, rank, rankOf(next)))
      return left;
    left = lastOfPiece(doc, next);
  }
}

/** `run` goes before the first letter of `parent`. */
function addBefore(doc: Doc, parent: Run, run: Run) {
  const befores = (parent.befores ??= []);
  const rank = rankOf(run);
  const at = befores.findIndex((other) => goesFirst(doc, rank, rankOf(other)));
  befores.splice(at < 0 ? befores.length : at, 0, run);
  run.target = parent;
}

/** The runs whose first letter was moved, and the ones whose link is cut. */
export class TextLinks {
  readonly linked = new Set<Run>();
  cuts = new Set<Run>();
}

export const textLinksOf = (doc: Doc) =>
  (doc["_crdt"]!.textLinks ??= new TextLinks());

/** Takes the piece of `run` out of its text. */
export function pull(doc: Doc, run: Run) {
  const state = run.owner;
  if (isBefore(run)) {
    const befores = parentOf(doc, run)!.befores!;
    befores.splice(befores.indexOf(run), 1);
  }
  run.target = undefined;
  const runs: Run[] = [];
  const first = firstOfPiece(run);
  const last = lastOfPiece(doc, run);
  const index = startOf(state, first);
  for (let at = first; ; at = runAfter(state.tree, at)!) {
    runs.push(at);
    if (at === last) break;
  }
  let text = "";
  for (const at of runs) {
    state.tree.remove(at);
    text += at.text;
  }
  changed(state, [index, text, ""]);
  return runs;
}

/**
 * Puts `runs`, the piece of `run`, where its link says, or at the start of
 * `into` if it hangs from there with no link.
 */
export function put(doc: Doc, run: Run, runs: Run[], into?: TextState) {
  // Cut there: while the link was cut, marks could be joined over it.
  const to = parentOf(doc, run);
  const parent =
    to && headOrTail({ run: to, offset: run.pc - to.c }, run.before);
  // Else the text its move names: there (see `movePart`), or hidden.
  const state = parent ? parent.owner : (into ?? textIn(doc, run.link!.text)!);
  let left = leftFor(doc, state, parent, run.before, rankOf(run));
  if (parent && run.before) addBefore(doc, parent, run);
  const index = left ? endOf(state, left) : 0;
  let text = "";
  for (const at of runs) {
    at.owner = state;
    state.tree.insert(left, at);
    text += at.text;
    left = at;
  }
  changed(state, [index, "", text]);
}

/** Keeps `runs`, the piece of `run`, until its place is known. */
export function setAside(run: Run, runs: readonly Run[]) {
  const state = new TextState(run.owner.node, run.owner.key, [], "");
  state.isOut = true;
  let left: Run | undefined;
  for (const at of runs) {
    at.owner = state;
    state.tree.insert(left, at);
    left = at;
  }
}

/**
 * The links to cut: the newest of each circle, of the ones with a slot. A
 * letter hangs from an older one, but by a link with a slot: one without
 * hangs from the letter before it, as typed (see `Link`), and a circle has
 * one with a slot at least.
 */
function circlesOf(doc: Doc, linked: ReadonlySet<Run>) {
  const cuts = new Set<Run>();
  const done = new Set<Run>();
  for (const start of linked) {
    const path: Run[] = [];
    let run: Run | undefined = start;
    for (; run && !done.has(run); run = linkedTo(doc, run)) {
      done.add(run);
      path.push(run);
    }
    const from = run ? path.indexOf(run) : -1;
    if (from < 0) continue;
    let newest: Run | undefined;
    for (const other of path.slice(from)) {
      const isNewest =
        other.link?.slot !== undefined &&
        (!newest ||
          isNewerStamp(doc, stampOf(other.link), stampOf(newest.link!)));
      if (isNewest) newest = other;
    }
    cuts.add(newest!);
  }
  return cuts;
}

/**
 * Hangs the piece of `run` from where `link` says. Only its piece moves,
 * unless there is a circle: then the cuts are found again.
 */
function connect(
  doc: Doc,
  run: Run,
  link: Link,
  parent: Letter | undefined,
  before: boolean,
  isRest = false,
) {
  const links = textLinksOf(doc);
  const set = (own: Link | undefined) => {
    run.link = own;
    run.ps = parent ? parent.s : -1;
    run.pc = parent ? parent.c : -1;
    run.before = before;
    if (own) links.linked.add(run);
    else links.linked.delete(run);
  };
  const to = parent && lettersOf(doc).find(parent.s, parent.c);
  const runs = pull(doc, run);
  const isCircle = to !== undefined && runs.includes(to);
  // Letters that go on after the ones before them keep no link (see
  // `movePart`): a circle is not cut there (see `circlesOf`).
  set(isRest ? undefined : link);
  if (links.cuts.size === 0 && !isCircle) return put(doc, run, runs);
  setAside(run, runs);
  if (!isRest) link.cut = true;
  recut(doc, new Set([run]));
}

/**
 * Puts back `pieces`, set aside, with the cuts found again: the pieces cut
 * before and now are set aside too, and go back after them. A piece without
 * a link goes in its text of `into`.
 */
export function recut(
  doc: Doc,
  pieces: Set<Run>,
  into?: ReadonlyMap<Run, TextState | undefined>,
) {
  const links = textLinksOf(doc);
  const aside = (other: Run) => {
    if (pieces.has(other)) return;
    pieces.add(other);
    setAside(other, pull(doc, other));
    other.link!.cut = true;
  };
  links.cuts.forEach(aside);
  links.cuts = circlesOf(doc, links.linked);
  links.cuts.forEach(aside);
  for (const piece of pieces) {
    const runs = pull(doc, piece);
    if (piece.link) piece.link.cut = links.cuts.has(piece);
    put(doc, piece, runs, into?.get(piece));
  }
}

/** The text changed in a way that its cursor does not follow. */
function changed(state: TextState, splice: Splice) {
  state.at = state.cached = undefined;
  if (state.isOut || splice[1] === splice[2]) return;
  addUpdated(state);
  addChange(state, splice);
}

/**
 * The move of `length` letters from `index` of `source` to `state`, where
 * they go after the letter before `at`, and start at `targetIndex` after it.
 */
function linksOf(
  source: TextState,
  index: number,
  length: number,
  state: TextState,
  at: number,
  targetIndex: number,
): CrdtMoveLetters {
  const { doc } = source.node;
  const { tree } = source;
  const letterBefore = (text: TextState, place: number): Letter | undefined => {
    if (place === 0) return undefined;
    const run = seek(text, place - 1);
    return { s: run.s, c: run.c + place - 1 - text.before };
  };
  const target = letterBefore(state, at);
  const isWhole = index === 0 && length === source.length;
  // To the last letter, with the marks after it.
  const toEnd = index + length === source.length;
  const start = seek(source, index);
  const head =
    index > source.before ? split(source, start, index - source.before) : start;
  const first = isWhole ? firstRun(tree)! : head;
  const tail = toEnd ? undefined : seek(source, index + length - 1);
  const last = tail && cutAt(tail, index + length - source.before)[0];
  const taken = new Set<Run>();
  let end = first;
  for (let run: Run | undefined = first; run; run = runAfter(tree, run)) {
    taken.add((end = run));
    if (run === last) break;
  }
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
  let hole = runBefore(tree, first);
  while (hole && starts.size > 0) {
    if (befores.has(hole)) stay.unshift(hole);
    starts.delete(hole);
    hole = runBefore(tree, hole);
  }
  for (let next = runAfter(tree, end); next; ) {
    const run = rootIn(doc, next, taken);
    if (!run) break;
    stay.push(run);
    next = runAfter(tree, lastOfPiece(doc, run));
  }
  const old = hole && { s: hole.s, c: hole.c + sizeOf(hole) - 1 };
  // They take the place among the others of the last top, if it is there.
  const top = tops[tops.length - 1]!;
  const place = rankOf(top);
  let inherits = stay.length > 0 && isAfter(top, hole);
  if (inherits)
    for (let left = hole; ; ) {
      let next = left ? runAfter(tree, left) : firstRun(tree);
      if (!next) break;
      while (isBefore(next)) next = parentOf(doc, next)!;
      if (!isAfter(next, hole)) break;
      const { slot } = rankOf(next);
      if (next !== top && slot.c === place.slot.c && slot.s === place.slot.s)
        inherits = false;
      if (isNewer(doc, place.slot, slot)) break;
      left = lastOfPiece(doc, next);
    }
  // At the end of a text, after what others type there at the same time.
  const size = state.length - (state === source ? length : 0);
  let low = targetIndex === size && target !== undefined;
  if (low) {
    // The letters after the target are not moved ones: a move to the same
    // place moves nothing.
    const letter = find(doc, letterId(doc, target!))!;
    const parent = headOrTail(letter, false);
    let next = runAfter(state.tree, parent);
    while (next && isBefore(next)) next = parentOf(doc, next)!;
    if (next && isAfter(next, parent)) low = rankOf(next).low;
  }
  const idOfLetter = (letter: Letter | undefined) =>
    letter ? letterId(doc, letter) : 0;
  const links: LetterLink[] = [];
  for (const run of stay.reverse())
    links.push({
      text: textRef(source),
      // Only the letter that hung from one that moves: what hangs from it
      // stays with it.
      letter: letterId(doc, run),
      length: 1,
      parent: idOfLetter(old),
      before: false,
      low: inherits && place.low,
      slot: inherits ? letterId(doc, place.slot) : 0,
      real: idOfLetter(run.link?.real),
    });
  for (const run of tops.reverse())
    links.push({
      text: textRef(state),
      letter: letterId(doc, run),
      length: sizeOf(run),
      parent: idOfLetter(target),
      before: false,
      low,
      slot: 0,
      real: undefined,
    });
  return [9, links, ""];
}

/**
 * The link of `run` as it is, for a move that puts back or keeps its first
 * `length` letters.
 */
const linkOf = (
  doc: Doc,
  run: Run,
  isRepair: boolean,
  length = sizeOf(run),
): LetterLink => ({
  text: run.link?.cut ? run.link.text : textRef(run.owner),
  letter: letterId(doc, run),
  length,
  parent:
    run.link?.cut || run.ps < 0 ? 0 : letterId(doc, { s: run.ps, c: run.pc }),
  before: isBefore(run),
  low: run.link?.low ?? false,
  slot: letterId(doc, run.link?.slot ?? run.copyOf ?? run),
  real: isRepair
    ? run.link?.real
      ? letterId(doc, run.link.real)
      : 0
    : undefined,
});

/** Applies a move of letters (see `CrdtMoveLetters`). */
export function applyMove(doc: Doc, operation: CrdtMoveLetters) {
  if (doc["_crdt"]!.isAborting) return restorePlaces(doc, operation);
  const ids = doc["_crdt"]!.ids;
  const isNew = operation[2] === "";
  // A link of others that leaves out its length goes up to the letter of
  // the link before it (see `gapOf`).
  const rows = !isNew
    ? operation[1].map((row, i) => {
        const previous = operation[1][i - 1];
        const gap = previous && gapOf(row.letter, previous.letter);
        return row.length === 0 && gap ? { ...row, length: gap } : row;
      })
    : [...operation[1]];
  if (isNew)
    // What is cut now stays so, also when the circle goes away.
    for (const run of textLinksOf(doc).cuts)
      if (!rows.some(({ letter }) => letter === letterId(doc, run)))
        rows.push(linkOf(doc, run, true, 1));
  const letterOf = (id: string): Letter => ({
    s: ids.split(id),
    c: ids.splitClock,
  });
  // The texts that get letters older than the edit (see `isDeletedNew`).
  // Its letters are of its session, from its tick on.
  const session = isNew ? ids["_index"] : ids.split(operation[2]);
  for (const { letter, text } of rows) {
    const { s, c } = letterOf(letter);
    if (text[0] !== 0 && (s !== session || c < doc["_crdt"]!.txMade))
      (doc["_crdt"]!.oldLettersInto ??= new Set()).add(text[0]);
  }
  // A move right after another one of the same edit goes on with it: an
  // edit has one clock, and wins or loses as a whole (see "Links").
  const ordered = doc["_operations"][0];
  const before = ordered[ordered.length - 1];
  const goesOn =
    isNew &&
    before?.[0] === 9 &&
    before[2] !== "" &&
    ids.split(before[2]) === ids["_index"] &&
    ids.splitClock + before[1].length === ids["_made"];
  const base = goesOn ? before[1].length : 0;
  const first = !isNew
    ? letterOf(operation[2])
    : goesOn
      ? letterOf(before[2])
      : { s: ids["_index"], c: ids.take(rows.length) };
  if (goesOn) ids.take(rows.length);
  if (!isNew) {
    const last = { s: first.s, c: first.c + rows.length - 1 };
    if (ids.collides(letterId(doc, last))) ids.renew();
    doc["_crdt"]!.ids.saw(last.c + 1);
  }
  const applied: LetterLink[] = [];
  let inverse: LetterLink[] = [];
  const ties = isNew ? tiesOf(doc, rows) : [];
  /** The runs that `keepMove` gave a link. */
  const kept: Run[] = [];
  rows.forEach((row, i) => {
    const isRepair = row.real !== undefined;
    // Its first letter is here: no one drops a letter that others can name
    // (see `isDeletedNew`).
    const head = find(doc, row.letter)!;
    // It counts its letters: another person can move the ones after them at
    // the same time.
    const count = row.length;
    // The tick of its edit, as nodes and values have it: an edit wins or
    // loses as a whole (see `crdtNodes.ts`). `seq` is its clock in the edit.
    const c = first.c + base + i;
    const seq = c - doc["_crdt"]!.txMade;
    const stamp = { s: first.s, c, seq };
    const real = !isRepair
      ? { s: stamp.s, c: stamp.c }
      : isNew
        ? headOrTail(head, true).link?.real
        : row.real
          ? letterOf(row.real)
          : undefined;
    applied.push(
      isRepair
        ? { ...row, real: real ? letterId(doc, real) : 0 }
        : { ...row, length: count },
    );
    row = { ...row, length: count };
    const pin = isRepair ? { s: stamp.s, c: stamp.c } : undefined;
    // The letter after the ones that it names, if the last move that named
    // it named these too (see `keepMove`).
    const next = plus(row.letter, row.length);
    const last = lastMoveOfLetter(doc, next);
    // Whether the move took the letters right before the next part.
    let isTaken = false;
    // Its letters can be in several runs here: each one after the one
    // before it, as they were.
    for (let k = 0; k < row.length; ) {
      const id = k === 0 ? row.letter : plus(row.letter, k);
      // A letter that a repair names can be gone here.
      const letter = k === 0 && !isRepair ? head : find(doc, id);
      if (!letter) return;
      const run = headOrTail(letter, true);
      // The letters of the run that the last move of its first one did not
      // name are a part of their own: the move can win on them and not on it
      // (see `lastLinkOf`).
      const move = lastMoveOf(doc, run, 0);
      if (move && move.end < run.c + sizeOf(run)) cutAt(run, move.end - run.c);
      const part =
        k === 0
          ? row
          : {
              ...row,
              letter: id,
              length: row.length - k,
              parent: plus(row.letter, k - 1),
              before: false,
              low: false,
              slot: id,
            };
      k += sizeOf(run);
      // Still right after the letter before it: it goes with it already, if
      // the move took that one. Else the move can still win on it.
      const isRest = !run.link && run.pc === run.c - 1 && !run.before;
      if (part !== row && isRest && isTaken) continue;
      const back = movePart(
        doc,
        run,
        part,
        { stamp, real, pin },
        letterOf,
        part !== row,
        isTaken,
      );
      isTaken = back !== false;
      if (typeof back === "object") inverse.push(back);
    }
    if (last && !lastMoveOfLetter(doc, next))
      kept.push(keepMove(doc, next, last));
  });
  if (goesOn) before[1].push(...applied);
  // An inverse can have no links, only what `keepMove` keeps.
  else if (applied.length > 0) ordered.push([9, applied, letterId(doc, first)]);
  if (inverse.length === 0 && kept.length === 0) return;
  for (const tie of ties) inverse = withTie(inverse, tie);
  const back: CrdtMoveLetters = [9, inverse, ""];
  if (kept.length > 0) keptBy.set(back, kept);
  doc["_inverseOperations"][0].push(back);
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
 * The runs that `rows` move whose slot others at their place have too (a
 * letter that stays takes the slot of the one that leaves, see `linksOf`):
 * each with the ones that go before it, as their stamps say, in order, as
 * the links that keep them there.
 */
function tiesOf(doc: Doc, rows: readonly LetterLink[]) {
  const ties: LetterLink[][] = [];
  for (const { letter, length } of rows)
    for (let k = 0; k < Math.max(length, 1); ) {
      const { run, offset } = find(doc, plus(letter, k))!;
      k += sizeOf(run) - offset;
      if (offset > 0) continue;
      const { slot, low } = rankOf(run);
      const tie = [linkOf(doc, run, true, 1)];
      for (
        let at = siblingBefore(doc, run);
        at && rankOf(at).low === low && sameLetter(rankOf(at).slot, slot);
        at = siblingBefore(doc, at)
      )
        tie.unshift(linkOf(doc, at, true, 1));
      if (tie.length > 1) ties.push(tie);
    }
  return ties;
}

/**
 * The links `inverse`, which put back what a move took, with the ones of
 * `tie` in their order: the newest stamp goes first (see `goesFirst`), and
 * the last link has it. The ones that did not move are linked again.
 */
function withTie(inverse: LetterLink[], tie: readonly LetterLink[]) {
  const isTied = ({ letter }: LetterLink) =>
    tie.some((link) => link.letter === letter);
  const moved = new Map(inverse.map((link) => [link.letter, link]));
  return [
    ...inverse.filter((link) => !isTied(link)),
    ...tie.map((link) => moved.get(link.letter) ?? link).reverse(),
  ];
}

/**
 * Hangs `run` where `row` says, if the move wins: what puts it back, if its
 * text was there before the transaction, else `true`; `false` if the move
 * loses. `isPart`: it is not the first part of its row; `isAfterTaken`: the
 * move took the part right before it.
 */
function movePart(
  doc: Doc,
  run: Run,
  row: LetterLink,
  {
    stamp,
    real,
    pin,
  }: Record<"stamp", Stamp> & Record<"real" | "pin", Letter | undefined>,
  letterOf: (id: string) => Letter,
  isPart: boolean,
  isAfterTaken: boolean,
): LetterLink | boolean {
  // The newest link wins: the same one again changes nothing.
  const current = lastLinkOf(doc, run);
  if (current && !isNewerStamp(doc, stamp, stampOf(current))) return false;
  const parent = row.parent === 0 ? undefined : letterOf(row.parent);
  const at = parent && lettersOf(doc).find(parent.s, parent.c);
  if (at) headOrTail({ run: at, offset: parent.c - at.c }, row.before);
  // Its letter is gone: the move does nothing.
  else if (parent) return false;
  if (!parent && !textIn(doc, row.text)) return false;
  const from = run.owner;
  const isFromNew = isAllNew(from.node);
  const back = linkOf(
    doc,
    run,
    pin !== undefined,
    Math.min(sizeOf(run), row.length),
  );
  // A part that is not the first of its row is as typed, as where the move
  // took the part before it (see below): it ranks so in any order.
  const isTyped = isPart;
  const link: Link = {
    // Its own place: by its own clock (not the tick of its edit), so it goes
    // before the letters typed earlier in its edit.
    slot: isTyped
      ? undefined
      : row.slot !== 0
        ? letterOf(row.slot)
        : { s: stamp.s, c: stamp.c },
    low: row.low,
    real,
    pin,
    seq: stamp.seq,
    text: row.text,
    cut: false,
    length: row.length,
  };
  // Letters that go on right after the ones before them,
  // as typed, keep no link if the move took those: the link of those, which
  // names them too (see `lastLinkOf`), is theirs. So they are as where no
  // other link was.
  const isRest = isTyped && isAfterTaken;
  const { ps, pc, before } = run;
  const text = textRef(run.owner);
  placeOf.set(back, { link: run.link, ps, pc, before, text });
  connect(doc, run, link, parent, row.before, isRest);
  const to = run.owner;
  addMovedInto(to.node, from.node);
  addUpdated(from);
  addUpdated(to);
  if (!isFromNew) return back;
  // New letters that move to a text that was there are as inserted there.
  if (isAllNew(to.node)) return true;
  const runs: Run[] = [];
  const last = lastOfPiece(doc, run);
  for (let at = firstOfPiece(run); ; at = runAfter(to.tree, at)!) {
    if (isThere(at)) runs.push(at);
    if (at === last) break;
  }
  pushDeletes(doc, runs, doc["_inverseOperations"][0]);
  return true;
}

/**
 * The link of the last move of the letters of `run`: its own, or the one of
 * the letters it still follows as typed (a move took them together, and
 * `run` was cut from them later).
 */
const lastLinkOf = (doc: Doc, run: Run) => lastMoveOf(doc, run, 0)?.link;

/**
 * The link of the last move of the letter at `offset` of `run` (see
 * `lastLinkOf`), and the clock after the last letter that its move named.
 */
function lastMoveOf(doc: Doc, run: Run, offset: number) {
  let at: Run | undefined = run;
  while (at && !at.link && !at.before && at.ps === at.s && at.pc === at.c - 1)
    at = linkedTo(doc, at);
  if (!at?.link) return undefined;
  // Only if its move named the letter (see `Link`): else
  // the order the moves come in would decide.
  const { link } = at;
  const end = at.c + link.length;
  return link.length === 0 || run.c + offset < end ? { link, end } : undefined;
}

/** The last move of the letter `id` (see `lastMoveOf`), if it is here. */
function lastMoveOfLetter(doc: Doc, id: string) {
  const letter = find(doc, id);
  return letter && lastMoveOf(doc, letter.run, letter.offset);
}

/**
 * What `node.state[key]` gives for a `text()` key. Exported as a type: it
 * names the type of a text in declarations, and `moveTo` takes only a text.
 */
export class TextMethods {
  protected readonly _node: DocNode;
  protected readonly _key: string;

  constructor(node: DocNode, key: string) {
    this._node = node;
    this._key = key;
  }

  /** The text. */
  readonly get = () => valueOf(this._node, this._key);

  /**
   * The text at the start of the transaction, rebuilt from `changes`, and
   * whether it differs. Like `getPrev` of other states, only for nodes in
   * `diff.updated`.
   */
  readonly getPrev = (): [changed: boolean, value: string] => {
    const node = this._node;
    const id = node["_id"];
    if (id === undefined || !node.doc["_diff"].updated.has(id))
      throw new Error(getPrevError);
    const current = valueOf(node, this._key);
    let prev = current;
    const splices = splicesOf(node, this._key);
    for (let i = splices.length - 1; i >= 0; i--) {
      const [index, deleted, inserted] = splices[i]!;
      prev =
        prev.slice(0, index) + deleted + prev.slice(index + inserted.length);
    }
    return [prev !== current, prev];
  };

  /**
   * Replaces the text with `value`, keeping the common prefix and suffix:
   * the smallest edit. With repeated letters, several places give the same
   * text (typing "a" in "aa"): the edit goes after the common prefix. An
   * editor that knows where the edit was can call `insert` and `delete`.
   */
  readonly set = (value: string | ((prev: string) => string)) => {
    const { _node: node, _key: key } = this;
    withTransaction(node.doc, () => {
      if (!isAttached(node)) {
        const current = valueOf(node, key);
        const next = typeof value === "function" ? value(current) : value;
        if (next !== current) node["_values"]()[key] = next;
        return;
      }
      const state = stateOf(node, key);
      const next = typeof value === "function" ? value(textOf(state)) : value;
      if (next !== textOf(state)) replace(state, next);
    });
  };

  /** Inserts `text` at `index` (in UTF-16 code units, like `string.length`). */
  // The checks run in the transaction, as those of the tree's methods: an
  // error rolls back the whole transaction, not only this edit.
  readonly insert = (index: number, text: string) => {
    const { _node: node, _key: key } = this;
    if (!isAttached(node)) return editLoose(node, key, index, 0, text);
    withTransaction(node.doc, () => {
      const state = stateOf(node, key);
      checkIndex(state, index, "index");
      insertNew(state, index, text);
    });
  };

  /** Deletes `length` letters from `index`. */
  readonly delete = (index: number, length: number) => {
    const { _node: node, _key: key } = this;
    if (!isAttached(node)) return editLoose(node, key, index, length, "");
    withTransaction(node.doc, () => {
      const state = stateOf(node, key);
      checkRange(state, index, length, "delete");
      if (length > 0) deleteLetters(state, index, length);
    });
  };

  /**
   * Moves `length` letters from `index` to `target`, a text of a node of the
   * same document (or this text), where they start at `targetIndex` after
   * the move, as in Loro's `MovableList.move`. The letters keep their ids,
   * so what other replicas do to them follows them. Enter moves the letters
   * after the cursor into the empty text of a new paragraph; Backspace at the
   * start of a paragraph moves all of its letters to the end of the one
   * before. Both nodes must be in the document.
   */
  readonly moveTo = (
    index: number,
    length: number,
    target: TextMethods,
    targetIndex: number,
  ) => {
    const { _node: node, _key: key } = this;
    const { _node: targetNode, _key: targetKey } = target;
    // The checks run in the transaction, as those of `insert` and `delete`.
    withTransaction(node.doc, () => {
      if (
        targetNode.doc !== node.doc ||
        !isAttached(node) ||
        !isAttached(targetNode)
      )
        throw new Error(
          "Letters can only be moved between texts of nodes in the same document.",
        );
      const source = stateOf(node, key);
      checkRange(source, index, length, "move");
      const state = stateOf(targetNode, targetKey);
      // In this text, `targetIndex` is after the letters leave.
      const at =
        state === source && targetIndex > index
          ? targetIndex + length
          : targetIndex;
      checkIndex(state, at, "target index");
      if (length === 0 || (state === source && targetIndex === index)) return;
      const { doc } = node;
      applyMove(doc, linksOf(source, index, length, state, at, targetIndex));
    });
  };

  /**
   * The id of the letter at `index`. The letter keeps it when it moves to
   * another text, and it is gone when the letter is deleted (there are no
   * tombstones). `doc.getLetterById` finds it again: a place in the text
   * kept by its letters, as a Yjs relative position, which edits of other
   * people around it do not shift (a cursor). The node must be in the
   * document.
   */
  readonly idAt = (index: number) => {
    const node = this._node;
    if (!isAttached(node))
      throw new Error("Only the letters of a node in the document have ids.");
    const state = valueAt(node, this._key);
    if (
      !(state instanceof TextState) ||
      !Number.isInteger(index) ||
      index < 0 ||
      index >= state.length
    )
      throw outOfRange("index", index, this.length);
    return letterAt(state, index);
  };

  /** The change of this transaction (local, remote or undo), as a delta. */
  readonly changes = (): TextDelta => deltaOf(splicesOf(this._node, this._key));

  /** The length of the text. */
  get length() {
    const value = valueAt(this._node, this._key);
    if (value instanceof TextState) return value.length;
    return typeof value === "string" ? value.length : 0;
  }
}

/**
 * Deletes the letters of session `s` from clock `at` to `last` that are
 * there, wherever they are now, in their life `life`.
 */
function deleteIds(
  doc: Doc,
  s: number,
  at: number,
  last: number,
  life: number,
) {
  for (const letters = lettersOf(doc); at <= last; ) {
    const run = letters.from(s, at);
    if (!run || run.c > last) return;
    const from = Math.max(at, run.c);
    at = Math.min(last + 1, run.c + sizeOf(run));
    // An undo made here ends the life that they have now.
    const ended = doc["_crdt"]!.isRemote ? life : run.life;
    if (ended < run.life) continue;
    const part = ended > run.life ? partOf(run, from, at) : run;
    part.life = ended;
    if (!part.gone)
      deleteLetters(
        part.owner,
        startOf(part.owner, part) + from - part.c,
        at - from,
      );
  }
}

/** What `doc` asks of texts (see `TextEngine`). */
export const crdtTexts: TextEngine = {
  methods: (node, key) => new TextMethods(node, key),

  attach: (node, keys, ordered) => {
    // A node loaded in the document has its letters there already (see
    // `stateOf`); one being inserted is not in it yet.
    const { doc } = node;
    const isLoaded = isAttached(node);
    const hidden = isLoaded ? undefined : doc["_crdt"]!.hiddenTexts;
    const letters = isLoaded ? undefined : doc["_crdt"]!.letters;
    for (const key of keys) {
      const name = hiddenKey(node.id, key);
      const back = hidden?.get(name);
      if (back) {
        show(node, key, back);
        continue;
      }
      const value = valueAt(node, key);
      if (value === undefined || value === "") continue;
      const state = stateOf(node, key);
      const runs = state.tree.runs();
      if (letters) for (const run of runs) letters.add(run);
      for (const insert of insertsOf(state, runs.filter(isThere)))
        ordered.push(insert);
    }
    buried.delete(node);
  },

  detach: (node, keys, inverse) => {
    const restores = new Map<
      string,
      { text: string; inserts: CrdtInsertLetters[] }
    >();
    for (const key of keys) {
      const value = valueAt(node, key);
      if (value === undefined || value === "") continue;
      const state = stateOf(node, key);
      // The deleted node keeps its text, as a string.
      const text = textOf(state);
      node["_values"]()[key] = text;
      state.isOut = true;
      const inserts = hide(state, text);
      if (inserts) {
        restores.set(key, { text, inserts });
        if (inverse) for (const insert of inserts) inverse.push(insert);
      }
    }
    if (restores.size > 0) buried.set(node, restores);
  },

  letter: (doc, id) => {
    // Not a `session.clock` id: no letter has it (`split` would throw for
    // some of them, and the id can come from the network).
    if (clockAt(id, id.lastIndexOf(".")) < 0) return undefined;
    const letter = indexOf(doc, id);
    if (!letter) return undefined;
    const { node, key, isOut } = letter.state;
    if (isOut) return undefined;
    return { node, key, index: letter.index };
  },

  /**
   * The `letters` column: for each non-empty text, in the order the document
   * writes its values (the root's, then each node's in preorder, by key),
   * the runs of its letters, as Loro stores a text: its string and its id
   * runs. The runs are written in the three columns of the id runs of nodes
   * (`writeIdColumns`, `IdsWriter`): each run's session minus the previous
   * run's (0 before the first run), its first clock minus the clock that
   * follows the last letter written of its session (0 before any), and its
   * length, `0` in the last run of a text: the rest of its string. A mark
   * (deleted letters kept) has its length as negative, and
   * as positive if it ends its text.
   *
   * With sessions `["A", "B"]`, the texts "Hola, mundo" ("Hola" clocks 0-3
   * of A, "," clock 0 of B, " mundo" clocks 4-9 of A) and "chau" (clocks
   * 10-13 of A) are the runs:
   *
   * ```
   * sessions  0, 1, -1, 0      A, B, A, A
   * clocks    0, 0,  0, 0      0 after the last letter of their session
   * lengths   4, 1,  0, 0      4, 1, the rest, the rest
   * ```
   *
   * so the column is `"-32-,15,F311"`.
   */
  lettersWriter: (sessionIndex) => {
    const runs: number[] = [];
    const nextClocks: number[] = [];
    let lastSession = 0;
    // The rows of `links` (see `LINK_COLUMNS`).
    const rows: number[] = [];
    const texts: TextRef[] = [];
    const lives: number[] = [];
    const copies: number[] = [];
    let lastCopy = 0;
    // The hidden texts (see `StoredLinks`).
    const hidden: number[] = [];
    const hiddenKeys: string[] = [];
    const hiddenTexts: string[] = [];
    let lastLife = 0;
    let lastRow = 0;
    /** The rows of runs that go before a letter, until a run older comes. */
    let befores: { row: number; run: Run }[] = [];
    const linkRow = (doc: Doc, run: Run, inferred: Run | undefined) => {
      const { link } = run;
      if (befores.length > 0) befores = beforeFound(doc, befores, run, rows);
      if (!link && !run.before && hangsFrom(run, inferred)) return;
      if (!link && run.before) befores.push({ row: rows.length, run });
      const at = runs.length / 3;
      const isOwnText = !link || sameRef(link.text, textRef(run.owner));
      if (!isOwnText) texts.push(link.text);
      const session = (letter: Letter | undefined) =>
        letter && letter.s >= 0 ? sessionIndex(letter.s) + 1 : 0;
      const clock = (letter: Letter | undefined) =>
        letter && letter.s >= 0 ? letter.c - run.c : 0;
      const parent = { s: run.ps, c: run.pc };
      const slot = link?.slot;
      // Its own place, its clock (see `movePart`): written as a flag.
      const own = link?.real;
      const isOwnSlot = slot && own && sameLetter(slot, own);
      rows.push(
        at - lastRow,
        (run.before ? 1 : 0) +
          (link ? 2 : 0) +
          (link?.low ? 4 : 0) +
          (isOwnText ? 0 : 8) +
          (link?.cut ? 16 : 0) +
          (isOwnSlot ? 32 : 0) +
          (link ? link.seq * 64 : 0),
        session(parent),
        clock(parent),
        session(link?.real),
        clock(link?.real),
        session(link?.pin),
        clock(link?.pin),
        isOwnSlot ? 0 : session(slot),
        isOwnSlot ? 0 : clock(slot),
      );
      rows.push(link ? link.length : 0);
      lastRow = at;
    };
    const writeText = (state: TextState) => {
      const { doc } = state.node;
      let s = -1;
      let session = 0;
      /** The clock after the last run, and its length as it is written. */
      let end = 0;
      let length = 0;
      let last: Run | undefined;
      const open: Run[] = [];
      // One loop, not a call per run: a save runs it for every run.
      for (const run of state.tree.runs()) {
        const more = run.gone === 0 ? run.text.length : -run.gone;
        // Runs that follow in clock are written as one. A mark has a
        // negative length.
        if (last && more < 0 === length < 0 && isRestOf(run, last)) {
          length += more;
          runs[runs.length - 1] = length;
          open[open.length - 1] = run;
        } else {
          linkRow(doc, run, parentIn(doc, open, run));
          if (run.life > 0) {
            lives.push(runs.length / 3 - lastLife, run.life);
            lastLife = runs.length / 3;
          }
          if (run.copyOf) {
            const { s: from, c } = run.copyOf;
            copies.push(
              runs.length / 3 - lastCopy,
              sessionIndex(from) + 1,
              c - run.c,
            );
            lastCopy = runs.length / 3;
          }
          open.push(run);
          let next = end;
          if (run.s !== s) {
            if (s >= 0) nextClocks[session] = end;
            s = run.s;
            session = sessionIndex(s);
            next = nextClocks[session] ?? 0;
          }
          length = more;
          runs.push(session - lastSession, run.c - next, length);
          lastSession = session;
        }
        last = run;
        end = run.c + Math.abs(more);
      }
      // A text that is written has a run at least (see `keeps`).
      nextClocks[session] = end;
      befores = [];
      // The run that ends a text has length 0 (the rest of the string), or
      // its length as positive if it is a mark (after all the letters).
      runs[runs.length - 1] = length < 0 ? -length : 0;
    };
    return {
      runs,
      keeps: (value) =>
        value instanceof TextState && firstRun(value.tree) !== undefined,
      links: () => {
        const parts: StoredLinks = [
          rows.length > 0 ? writeColumns(rows, LINK_COLUMNS + 1) : "",
        ];
        const later = copies.length;
        if (texts.length + lives.length + hidden.length + later > 0)
          parts.push(texts);
        if (lives.length + hidden.length + later > 0)
          parts.push(lives.length > 0 ? writeColumns(lives, 2) : "");
        if (hidden.length > 0) {
          const columns = writeColumns(hidden, 3);
          parts.push(
            hiddenTexts.length > 0
              ? [columns, hiddenKeys, hiddenTexts]
              : [columns, hiddenKeys],
          );
        } else if (later > 0) parts.push(0);
        if (later > 0) parts.push(writeColumns(copies, 3));
        return parts.length === 1 && parts[0] === "" ? undefined : parts;
      },
      hidden(doc) {
        // By id, then key: replicas that got the same edits in other orders
        // save the same.
        const ids = doc["_crdt"]!.ids;
        const states = [...doc["_crdt"]!.hiddenTexts!.values()]
          .filter((state) => firstRun(state.tree))
          .map((state) => {
            const s = ids.split(state.node.id);
            const c = ids.splitClock;
            const clock = String(c).padStart(16, "0");
            const order = `${ids.session(s)} ${clock} ${state.key}`;
            return { state, s, c, order };
          })
          .sort((a, b) => (a.order < b.order ? -1 : 1));
        let lastS = 0;
        let lastC = 0;
        for (const { state, s: own, c } of states) {
          const s = sessionIndex(own) + 1;
          let index = hiddenKeys.indexOf(state.key);
          if (index < 0) index = hiddenKeys.push(state.key) - 1;
          const text = textOf(state);
          hidden.push(
            s,
            s === lastS ? c - lastC : c,
            2 * index + (text ? 1 : 0),
          );
          if (text) hiddenTexts.push(text);
          lastS = s;
          lastC = c;
          writeText(state);
        }
      },
      write: (node, key) => writeText(stateOf(node, key)),
    };
  },

  lettersReader: (column, sessions, stored) => {
    const list: unknown[] = Array.isArray(stored) ? stored : [];
    const links =
      list[0] === undefined || list[0] === ""
        ? []
        : readColumns(list[0], LINK_COLUMNS + 1, MAX_STORED_NODES);
    if (!links) throw invalidLetters("its links are not valid");
    const refs: unknown[] = Array.isArray(list[1]) ? list[1] : [];
    // An empty text: no lives, before the hidden texts.
    const livesText = list[2] === undefined || list[2] === "" ? "," : list[2];
    const lives = readColumns(livesText, 2, MAX_STORED_NODES);
    const hidden = list[3];
    const copies =
      list[4] === undefined
        ? [[], [], []]
        : readColumns(list[4], 3, MAX_STORED_NODES);
    if (!lives || !copies) throw invalidLetters("its links are not valid");
    let lifeRow = 0;
    let lifeRun = lives[0]![0] ?? -1;
    let copyRow = 0;
    let copyRun = copies[0]![0] ?? -1;
    let row = 0;
    let rowRun = links[0]?.[0] ?? -1;
    let ref = 0;
    const befores: Run[] = [];
    /** The runs of each text with runs in `befores`. */
    const runsOf = new Map<TextState, Run[]>();
    const linked: Run[] = [];
    // Each run has a letter at least, and a stored document no more runs
    // than nodes: a few characters cannot ask for more than memory holds.
    const columns =
      // An empty column ("") is as if it were not there.
      column === undefined || column === ""
        ? { sessions: [], clocks: [], lengths: [] }
        : readIdColumns(column, MAX_STORED_NODES);
    if (!columns) throw invalidLetters("its letters are not valid");
    const { sessions: sessionSteps, clocks, lengths } = columns;
    const nextClocks = sessions.map(() => 0);
    let at = 0;
    let session = 0;
    /** Runs that go before the first next run older than them. */
    let beforeNext: Run[] = [];
    /** What the run `at` hangs from: its row, or else what its place says. */
    const hang = (run: Run, open: Run[]) => {
      const { doc } = run.owner.node;
      if (beforeNext.length > 0)
        beforeNext = beforeNext.filter((before) => {
          if (isNewer(doc, run, before)) return true;
          before.ps = run.s;
          before.pc = run.c;
          return false;
        });
      if (lifeRun === at) {
        run.life = lives[1]![lifeRow]!;
        lifeRow++;
        lifeRun = lifeRow < lives[0]!.length ? at + lives[0]![lifeRow]! : -1;
      }
      if (copyRun === at) {
        const s = sessions[copies[1]![copyRow]! - 1];
        if (s === undefined) throw invalidLetters("its links are not valid");
        run.copyOf = { s, c: run.c + copies[2]![copyRow]! };
        copyRow++;
        copyRun = copyRow < copies[0]!.length ? at + copies[0]![copyRow]! : -1;
      }
      const inferred = parentIn(doc, open, run);
      open.push(run);
      if (rowRun !== at) {
        if (inferred) {
          run.ps = inferred.s;
          run.pc = inferred.c + sizeOf(inferred) - 1;
        }
        return;
      }
      const value = (column: number) => links[column]![row]!;
      const letter = (column: number): Letter | undefined => {
        const index = value(column);
        if (index === 0) return undefined;
        const s = sessions[index - 1];
        if (s === undefined) throw invalidLetters("its links are not valid");
        return { s, c: run.c + value(column + 1) };
      };
      const flags = value(1);
      const parent = letter(2);
      if (parent) {
        run.ps = parent.s;
        run.pc = parent.c;
      }
      run.before = (flags & 1) > 0;
      if (run.before) befores.push(run);
      if (run.before && !parent && (flags & 2) === 0) beforeNext.push(run);
      if ((flags & 2) > 0) {
        const real = letter(4);
        const pin = letter(6);
        const seq = Math.floor(flags / 64);
        const slot = (flags & 32) > 0 ? real : letter(8);
        const text = (flags & 8) > 0 ? refs[ref++] : textRef(run.owner);
        if (!isTextRef(text) || !(real ?? pin))
          throw invalidLetters("its links are not valid");
        run.link = {
          slot,
          real,
          pin,
          seq,
          low: (flags & 4) > 0,
          cut: (flags & 16) > 0,
          text,
          length: value(LINK_COLUMNS),
        };
        linked.push(run);
        // New stamps come after these too.
        for (const stamp of [real, pin])
          if (stamp) doc["_crdt"]!.ids.saw(stamp.c + 1);
      }
      row++;
      rowRun = row < links[0]!.length ? at + links[0]![row]! : -1;
    };
    const read = (node: DocNode, key: string, text: string) => {
      if (at === lengths.length)
        throw invalidLetters("it has fewer letter runs than texts");
      // The runs are read after their owner is made.
      const runs: Run[] = [];
      const open: Run[] = [];
      const state = new TextState(node, key, runs, text);
      const beforesFrom = befores.length;
      for (let start = 0, isLast = false; !isLast; at++) {
        if (at === lengths.length)
          throw invalidLetters("it has a letter run that is not valid");
        session += sessionSteps[at]!;
        const length = lengths[at]!;
        const left = text.length - start;
        const clock = nextClocks[session]! + clocks[at]!;
        // A mark: a negative length, or a positive one after all the
        // letters, in the mark that ends its text.
        isLast = length === 0 || (length > 0 && left === 0);
        if (
          (length < 0 || (isLast && length > 0)) &&
          session in sessions &&
          clock >= 0
        ) {
          const mark = new Run(sessions[session]!, clock, "", state);
          mark.gone = Math.abs(length);
          nextClocks[session] = clock + mark.gone;
          hang(mark, open);
          runs.push(mark);
          continue;
        }
        const size = length === 0 ? left : length;
        if (
          !(session in sessions) ||
          size <= 0 ||
          size > left ||
          clock < 0 ||
          clock + size - 1 > MAX_CLOCK
        )
          throw invalidLetters("it has a letter run that is not valid");
        nextClocks[session] = clock + size;
        const end = start + size;
        const run = new Run(
          sessions[session]!,
          clock,
          text.slice(start, end),
          state,
        );
        hang(run, open);
        runs.push(run);
        start = end;
      }
      if (beforeNext.length > 0)
        throw invalidLetters("its links are not valid");
      if (befores.length > beforesFrom) runsOf.set(state, runs);
      // New letters come after all of these (see `NodeIds.saw`).
      let seen = 0;
      for (const run of runs) seen = Math.max(seen, run.c + sizeOf(run));
      node.doc["_crdt"]!.ids.saw(seen);
      return state;
    };
    return {
      read,
      empty: true,
      // The texts of deleted nodes come after the nodes (see `finish`).
      end: () => {
        // Nothing to do here: `finish` reads them.
      },
      finish: (doc) => {
        const parts: unknown[] = Array.isArray(hidden) ? hidden : [];
        const [columns, keys = [], texts = []] = parts;
        const rows =
          columns === undefined
            ? [[], [], []]
            : readColumns(columns, 3, MAX_STORED_NODES);
        if (!rows || !Array.isArray(keys) || !Array.isArray(texts))
          throw invalidLetters("its hidden texts are not valid");
        const ids = doc["_crdt"]!.ids;
        let lastS = 0;
        let lastC = 0;
        let textAt = 0;
        for (let i = 0; i < rows[0]!.length; i++) {
          const s = rows[0]![i]!;
          const c = s === lastS ? lastC + rows[1]![i]! : rows[1]![i]!;
          const code = rows[2]![i]!;
          const key: unknown = keys[code >> 1];
          const text: unknown = code & 1 ? texts[textAt++] : "";
          if (
            !(s - 1 in sessions) ||
            typeof key !== "string" ||
            typeof text !== "string"
          )
            throw invalidLetters("its hidden texts are not valid");
          const id = `${ids.session(sessions[s - 1]!)}.${numberToBase64(c)}`;
          const node = doc["_storedNode"](id, doc.root.type, -1, 0);
          const state = read(node, key, text);
          state.isOut = true;
          (doc["_crdt"]!.hiddenTexts ??= new Map()).set(
            hiddenKey(id, key),
            state,
          );
          lastS = s;
          lastC = c;
        }
        if (at !== lengths.length)
          throw invalidLetters("it has more letter runs than texts");
        if (linked.length > 0) {
          const all = textLinksOf(doc);
          for (const run of linked) {
            all.linked.add(run);
            if (run.link!.cut) all.cuts.add(run);
          }
        }
        // They are in the order of the texts.
        for (const run of befores) {
          // Most hang from a letter of their own text: without the index of
          // all the letters (see `lettersOf`), which a load does not need.
          const parent = run.link?.cut
            ? undefined
            : (findIn(runsOf.get(run.owner)!, run.ps, run.pc) ??
              linkedTo(doc, run));
          if (parent) {
            (parent.befores ??= []).push(run);
            run.target = parent;
          }
        }
        return lengths.length > 0;
      },
    };
  },
};

/**
 * A row of `StoredLinks`: how many runs after the one before it, its flags
 * (goes before, moved, at the end, has a text of its own, cut, its slot is its
 * move, plus 64 times the index of its row in its move), and the session and clock of what it hangs from, its last move, the
 * last repair and its slot: the index of the session plus 1, `0` for none, and
 * the clock from the one of the run.
 */
const LINK_COLUMNS = 10;

/**
 * The runs of `befores` that go before the first letter of `run`, the next
 * one written, if it is older than them: as they mostly do (the newer ones
 * after them hang from them). Their rows do not say it then (`0, 0`), and
 * the reader finds it so. The others wait.
 */
function beforeFound(
  doc: Doc,
  befores: { row: number; run: Run }[],
  run: Run,
  rows: number[],
) {
  return befores.filter((before) => {
    if (isNewer(doc, run, before.run)) return true;
    if (before.run.ps === run.s && before.run.pc === run.c)
      rows[before.row + 2] = rows[before.row + 3] = 0;
    return false;
  });
}

const sameLetter = (a: Letter, b: Letter) => a.s === b.s && a.c === b.c;
const sameRef = (a: TextRef, b: TextRef) => a[0] === b[0] && a[1] === b[1];
const isTextRef = (ref: unknown): ref is TextRef => Array.isArray(ref);

/** Whether `run` hangs from the last letter of `parent`, or from the start. */
const hangsFrom = (run: Run, parent: Run | undefined) =>
  parent
    ? run.ps === parent.s && run.pc === parent.c + sizeOf(parent) - 1
    : run.ps < 0;

/**
 * The run of `open` that `run`, the next one of its text, hangs from if nobody
 * moved it: the last one older than it. The newer ones are done: `open` loses
 * them.
 */
function parentIn(doc: Doc, open: Run[], run: Run) {
  for (;;) {
    const last = open[open.length - 1];
    if (!last) return undefined;
    if (isNewer(doc, run, { s: last.s, c: last.c + sizeOf(last) - 1 }))
      return last;
    open.pop();
  }
}

/** Applies an insert of letters. */
export function insertRow(doc: Doc, operation: CrdtInsertLetters) {
  const [, start, text] = operation;
  const ids = doc["_crdt"]!.ids;
  const s = ids.split(start);
  const c = ids.splitClock;
  // Letters that are here already are left as they are, like nodes: a row
  // with some of them here puts back only the others (`insertMissing`).
  const letters = lettersOf(doc);
  const here = letters.from(s, c);
  if (here && here.c < c + text.length)
    return insertMissing(doc, operation, letters, here, s, c);
  // A letter of this session past what it made: another replica has it.
  const last = `${ids.session(s)}.${numberToBase64(c + text.length - 1)}`;
  if (ids.collides(last)) ids.renew();
  ids.saw(c + text.length);
  insertAt(doc, operation, text, s, c);
}

/** Applies a delete of letters: `life` is the one it ends. */
export function deleteRow(
  doc: Doc,
  start: string,
  end: string | 0,
  life: number,
) {
  // The letters of its ids that are there, wherever they are now.
  const ids = doc["_crdt"]!.ids;
  const s = ids.split(start);
  const at = ids.splitClock;
  const last = end === 0 ? at : ids.split(end) === s ? ids.splitClock : -1;
  rowsFrom = doc["_operations"][0].length;
  // Letters in their first life that an abort deletes: its transaction
  // made them (an undo gives the next life to the ones it puts back).
  isDropping = life === 0 && doc["_crdt"]!.isAborting;
  try {
    deleteIds(doc, s, at, last, life);
  } finally {
    rowsFrom = Infinity;
    isDropping = false;
  }
}

/** The node and key of the text that has the letter `id`, if any. */
export function textOfLetter(doc: Doc, id: string) {
  const owner = find(doc, id)?.run.owner;
  if (!owner) return undefined;
  const where: [node: string, key: string] = [owner.node.id, owner.key];
  return where;
}
