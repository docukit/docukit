import type { Doc, DocNode } from "../../main.js";
import type { DocOperation, TextRef } from "../../operations.js";
import type {
  CrdtDeleteLetters,
  CrdtInsertLetters,
  CrdtMoveLetters,
  LetterLink,
  StoredLinks,
} from "./types.js";
import type { TextEngine } from "../../types.js";
import { MAX_CLOCK, clockAt, numberToBase64 } from "../../idGenerator.js";
import { addMovedInto, isAllNew } from "../../operations.js";
import { follows } from "../../wire.js";

import { hiddenIn, hide, keepMarks, keepMove, show } from "./hidden.js";
import {
  byId,
  invalidLinks,
  must,
  nameWriter,
  readName,
  readRows,
  trim,
  writeRows,
} from "./stored.js";
import { TextTree, isLeaf, type Branch, type Leaf } from "../../text/tree.js";
import {
  Letters,
  codeAt,
  idOf,
  letterAt,
  seek,
  sizeOf,
  startOf,
  textOf,
} from "../../text/runs.js";
import {
  TextMethods,
  isAttached,
  replace as replaceText,
  valueAt,
  valueOf as textValueOf,
  type Splice,
  type TextParts,
} from "../../text/methods.js";

// The texts of `crdt()`: a string whose letters have ids, so that an edit of
// one replica lands in the same place on the others, whatever the order in
// which they get the edits. A deleted letter keeps its place as a mark, and a
// moved one a link (see "Links" below). The texts of `ordered()` are in
// `../ordered/text.ts`, and what both give as `node.state[key]` in `../../text/methods.ts`.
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
// - Operations: see `types.ts` and `wire.ts`. Deleting letters is apart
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
  life: number;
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

  constructor(s: number, c: number, text: string, owner: TextState, life = 0) {
    this.life = life;
    this.s = s;
    this.c = c;
    this.text = text;
    this.owner = owner;
  }
}

/** Records `undo`, which undoes a change of `state`, for an abort. */
export function record(state: TextState, undo: () => void) {
  state.node.doc["_crdt"]!.links.record(() => {
    undo();
    state.at = state.cached = undefined;
  });
}

/**
 * Sets the value of `node` for the key of `state`: `state`, or its string. An
 * abort puts back what was there, but on a node that the transaction made
 * and deleted: it keeps its string.
 */
export function setText(
  state: TextState,
  node: DocNode,
  value: TextState | string,
) {
  const { key } = state;
  const values = node["_values"]();
  const old = values[key];
  values[key] = value;
  record(state, () => {
    if (value === state ? values[key] !== state : isDeletedNew(state)) return;
    if (old === undefined) Reflect.deleteProperty(values, key);
    else values[key] = old;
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

/** Puts `run` right after `left` in `state`, or first without it. */
export function insertRun(state: TextState, left: Run | undefined, run: Run) {
  const { owner } = run;
  run.owner = state;
  state.tree.insert(left, run);
  record(state, () => {
    state.tree.remove(run);
    run.owner = owner;
  });
}

/** Puts `runs` after `left` (see `insertRun`): returns their letters. */
function insertRuns(state: TextState, left: Run | undefined, runs: Run[]) {
  let text = "";
  for (const run of runs) {
    insertRun(state, left, run);
    text += run.text;
    left = run;
  }
  return text;
}

/** Takes `run` out of its text. */
export function removeRun(run: Run) {
  const { owner } = run;
  const left = runBefore(owner.tree, run);
  owner.tree.remove(run);
  record(owner, () => owner.tree.insert(left, run));
}

/** Gives the first letter of `run` the link `link`, or none. */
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

const runAfter = (tree: TextTree<Run>, run: Run) => nextRun(tree, run, 1);
const runBefore = (tree: TextTree<Run>, run: Run) => nextRun(tree, run, -1);

/** The first run of `tree`, which can be a mark. */
export const firstRun = (tree: TextTree<Run>) => endRun(tree["_rootOf"](), 1);

/** The letter `c` of session `s`. */
type Letter = { readonly s: number; readonly c: number };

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
  !run.link;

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

/** Whether a state value is a text of `crdt()`, not a string yet. */
const isState = (value: unknown) => value instanceof TextState;

/** The letters of `doc`, which it builds the first time (see `Letters`). */
export const lettersOf = (doc: Doc) =>
  (doc["_crdt"]!.letters ??= Letters.of(
    doc,
    isState,
    doc["_crdt"]!.hiddenTexts.values(),
  ));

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
  setText(state, node, state);
  return state;
}

/** The id `count` clocks after `id`. */
export function plus(id: string, count: number) {
  const dot = id.lastIndexOf(".");
  return id.slice(0, dot + 1) + numberToBase64(clockAt(id, dot) + count);
}

/** The id of a letter. */
const letterId = (doc: Doc, letter: Letter) => idOf(doc, letter, 0);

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
  const right = new Run(
    run.s,
    run.c + offset,
    run.text.slice(offset),
    state,
    run.life,
  );
  right.ps = run.s;
  right.pc = run.c + offset - 1;
  keep(run);
  if (run.gone) {
    right.gone = run.gone - offset;
    run.gone = offset;
  } else {
    run.text = run.text.slice(0, offset);
    state.tree.resize(run, -right.text.length);
  }
  insertRun(state, run, right);
  state.node.doc["_crdt"]!.letters?.add(right);
  return right;
}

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
) {
  const offset =
    left && !before && left.s === ps && pc >= left.c ? pc - left.c + 1 : 0;
  if (
    left?.life === life &&
    ps === s &&
    pc === c - 1 &&
    offset > 0 &&
    offset === left.text.length
  ) {
    // Typing after the letter typed before, the most common edit: the cursor
    // stays on the run.
    keep(left);
    left.text += text;
    state.tree.resize(left, text.length);
    state.at = left;
    state.before = index - offset;
  } else {
    if (left && offset > 0 && offset < sizeOf(left)) split(state, left, offset);
    const run = new Run(s, c, text, state, life);
    run.ps = ps;
    run.pc = pc;
    run.before = before !== undefined;
    insertRun(state, left, run);
    state.node.doc["_crdt"]!.letters?.add(run);
    if (before) addBefore(state.node.doc, before, run);
    state.at = run;
    state.before = index;
  }
  state.cached = undefined;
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
  let prev: string | 0 = 0;
  return runs.map((run) => {
    const place = prev || textRef(state);
    prev = idOf(doc, run, run.text.length - 1);
    return insertOf(doc, run, run.life, place);
  });
}

/** The insert of the letters of `run` (see `CrdtInsertLetters`). */
const insertOf = (
  doc: Doc,
  run: Run,
  life: number,
  place: CrdtInsertLetters[4],
): CrdtInsertLetters => [7, idOf(doc, run, 0), run.text, life, place, false];

/** The inserts that put the deleted `runs` back where their marks are. */
export const restoresOf = (doc: Doc, runs: readonly Run[]) =>
  runs.map((run) => insertOf(doc, run, run.life + 1, 0));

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
) {
  const { doc } = state.node;
  const { ps, pc, before } = origin;
  const at = ps < 0 ? textRef(state) : letterId(doc, { s: ps, c: pc });
  const start = letterId(doc, { s, c });
  const row: CrdtInsertLetters = [7, start, text, life, at, !!before];
  recordInsert(state, index, row);
  place(state, index, text, s, c, origin, life);
}

/** Records an insert (see `insertLetters`) before it is made. */
function recordInsert(
  state: TextState,
  index: number,
  operation: CrdtInsertLetters,
) {
  const node = state.node;
  const doc = node.doc;
  const [, start, text, life, place] = operation;
  const rows = doc["_operations"][0];
  const last = rows.at(-1);
  if (place !== 0 || last?.[0] !== 7 || last[4] !== 0 || last[3] !== life)
    rows.push(operation);
  // Letters that come back next to the ones before: one insert for them all.
  else if (plus(last[1], last[2].length) === start)
    rows[rows.length - 1] = [7, last[1], last[2] + text, life, 0, false];
  else if (plus(start, text.length) === last[1])
    rows[rows.length - 1] = [7, start, text + last[2], life, 0, false];
  else rows.push(operation);
  if (!isAllNew(node)) {
    const end = text.length > 1 ? plus(start, text.length - 1) : 0;
    pushDelete(doc["_inverseOperations"][0], [8, start, end, life]);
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
  const taken = keepMarks(state, index, length);
  pushDeletes(doc, taken, doc["_operations"][0]);
  let deleted = "";
  for (const run of taken) deleted += run.text;
  // Nothing to put back if the node or the text is new.
  if (!isAllNew(node) && !isDeletedNew(state))
    // From the last one: the undo reverses them.
    for (const insert of restoresOf(doc, taken).reverse())
      doc["_inverseOperations"][0].push(insert);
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
 * Adds `row` to `rows`: joined with the last one, if that is of the same
 * life and its letters are right before or after.
 */
function pushDelete(rows: DocOperation[], row: CrdtDeleteLetters) {
  const last = rows.at(-1);
  const [, start, end, life] = row;
  if (last?.[0] !== 8 || last[3] !== life) rows.push(row);
  else if (follows(last[2] || last[1], start))
    rows[rows.length - 1] = [8, last[1], end || start, life];
  else if (follows(end || start, last[1]))
    rows[rows.length - 1] = [8, start, last[2] || last[1], life];
  else rows.push(row);
}

/** A delete for each of `runs`: it names the ids of its letters, no others. */
export function pushDeletes(
  doc: Doc,
  runs: readonly Run[],
  ordered: DocOperation[],
) {
  for (const run of runs) {
    const { length } = run.text;
    const end = length > 1 ? idOf(doc, run, length - 1) : 0;
    pushDelete(ordered, [8, idOf(doc, run, 0), end, run.life]);
  }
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

/** The most letters times letters that `diffOf` compares letter by letter. */
const MAX_DIFF = 1 << 16;

/** The letters of `text` (code points), sorted. */
const sortedLetters = (text: string) => Array.from(text).sort().join("");

/**
 * Letters deleted and inserted at one place, as the fewest changes, when
 * they are the same letters: a move inside the text. The ones that keep
 * their order are kept (a number) and the others are deleted and inserted
 * (deletes first, as an editor moves text). Otherwise nothing: they are as
 * they are (see `TextParts.diff`).
 */
function diffOf(removed: string, inserted: string) {
  const a = Array.from(removed);
  const b = Array.from(inserted);
  const n = a.length;
  const m = b.length;
  if (
    n === 0 ||
    n !== m ||
    n * m > MAX_DIFF ||
    sortedLetters(removed) !== sortedLetters(inserted)
  )
    return undefined;
  const parts: (number | { insert: string } | { delete: number })[] = [];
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
      parts.push(a[i]!.length);
      i++;
      j++;
    } else if (i < n && (j === m || at(i + 1, j) >= at(i, j + 1)))
      deleted += a[i++]!.length;
    else insert += b[j++];
  }
  change();
  return parts;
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

/** The texts of a deleted node, and what puts back the letters it deleted. */
export const buried = new WeakMap<
  DocNode,
  Map<string, { text: string; inserts: CrdtInsertLetters[] }>
>();

/**
 * Whether letter or stamp `a` is newer than `b`: by clock, then session, then
 * its place in its edit.
 */
export function isNewer(
  doc: Doc,
  a: Letter & { q?: number },
  b: Letter & { q?: number },
) {
  if (a.c !== b.c) return a.c > b.c;
  if (a.s === b.s) return (a.q ?? 0) > (b.q ?? 0);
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
  letters: Letters<Run>,
  here: Run,
  s: number,
  c: number,
) {
  const [, , text, life, where] = operation;
  const end = c + text.length;
  let at = c;
  let run: Run | undefined = here;
  while (at < end) {
    const from = Math.max(at, run && run.c < end ? run.c : end);
    if (from > at) {
      const left = at > c ? letterId(doc, { s, c: at - 1 }) : undefined;
      const place: CrdtInsertLetters = left
        ? [7, "", "", life, left, false]
        : operation;
      insertAt(doc, place, text.slice(at - c, from - c), s, at);
    }
    if (!run || from === end) return;
    const to = Math.min(end, run.c + sizeOf(run));
    // An undo made here restores the letters from the life that they have now.
    const isBack = where === 0 && !doc["_crdt"]!.isRemote;
    const given = isBack ? run.life + Math.min(run.gone, 1) : life;
    if (given > run.life)
      revive(run, from, to, text.slice(from - c, to - c), given);
    at = to;
    run = at < end ? letters.from(s, at) : undefined;
  }
}

/** Puts new letters where `operation` says, if what it names is here. */
function insertAt(
  doc: Doc,
  [, , , life, place, isBefore]: CrdtInsertLetters,
  text: string,
  s: number,
  c: number,
) {
  const letter = typeof place === "string" ? find(doc, place) : undefined;
  const run = letter && headOrTail(letter, isBefore);
  // It names no letter: at the start of its text, if it names it.
  const state =
    run?.owner ?? (typeof place === "object" ? textIn(doc, place) : undefined);
  if (!state) return;
  const left = leftFor(doc, state, run, isBefore, typedRank({ s, c }));
  const origin = {
    left,
    ps: run ? run.s : -1,
    pc: run ? (isBefore ? run.c : run.c + sizeOf(run) - 1) : -1,
    before: run && isBefore ? run : undefined,
  };
  const index = left ? endOf(state, left) : 0;
  insertLetters(state, index, text, s, c, origin, life);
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
  keep(run);
  run.life = life;
  if (!run.gone) return;
  const start = idOf(state.node.doc, run, 0);
  recordInsert(state, startOf(state, run), [7, start, text, life, 0, false]);
  run.text = text;
  run.gone = 0;
  state.tree.resize(run, text.length);
  state.at = state.cached = undefined;
}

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

/**
 * Which of two edits is newer: the clock of its tick, its session, and `q`,
 * the place of a change in its edit.
 */
export type Stamp = { s: number; c: number; q: number };

/** What a link has of its move (see `Link`). */
type Move = Pick<Link, "real" | "pin" | "seq">;

/** What says where a letter goes among the ones at the same place. */
type Rank = { slot: Letter; stamp: Stamp; low: boolean };

/** The stamp of a link: of its repair if it has one, as that came later. */
function stampOf({ real, pin, seq }: Move): Stamp {
  const { s, c } = (pin ?? real)!;
  return { s, c: c - seq, q: seq };
}

/** The rank of `run`: its link's, or else its letter's, as typed. */
function rankOf(run: Run): Rank {
  const { link } = run;
  if (link?.slot)
    return { slot: link.slot, stamp: stampOf(link), low: link.low };
  return typedRank(run);
}

/** The rank of letters typed with the id of `letter`. */
const typedRank = ({ s, c }: Letter): Rank => ({
  slot: { s, c },
  stamp: { s, c, q: 0 },
  low: false,
});

/** Whether `a` goes before `b`, both hanging from the same letter. */
function goesFirst(doc: Doc, a: Rank, b: Rank) {
  if (a.low !== b.low) return b.low;
  if (!sameLetter(a.slot, b.slot)) return isNewer(doc, a.slot, b.slot);
  return isNewer(doc, a.stamp, b.stamp);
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
const isBefore = (run: Run) => run.before && !run.link?.cut;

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
 * The run right after `left` (the first of `tree` without it), or the one that
 * it goes before.
 */
function topAfter(doc: Doc, tree: TextTree<Run>, left: Run | undefined) {
  let next = left ? runAfter(tree, left) : firstRun(tree);
  while (next && isBefore(next)) next = parentOf(doc, next)!;
  return next;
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
    const next = topAfter(doc, tree, left);
    if (!next || !isAfter(next, parent) || goesFirst(doc, rank, rankOf(next)))
      return left;
    left = lastOfPiece(doc, next);
  }
}

/** `run` goes before the first letter of `parent`. */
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

/** The runs of the piece of `run`, in the order of the text. */
function pieceOf(doc: Doc, run: Run) {
  const runs: Run[] = [];
  const last = lastOfPiece(doc, run);
  for (let at = firstOfPiece(run); ; at = runAfter(run.owner.tree, at)!) {
    runs.push(at);
    if (at === last) return runs;
  }
}

/** Takes the piece of `run` out of its text. */
function pull(doc: Doc, run: Run) {
  const state = run.owner;
  if (isBefore(run)) {
    const parent = parentOf(doc, run)!;
    keep(parent);
    parent.befores = parent.befores!.filter((other) => other !== run);
  }
  keep(run);
  run.target = undefined;
  const runs = pieceOf(doc, run);
  const index = startOf(state, runs[0]!);
  let text = "";
  // From the last one: the one before it, which `removeRun` looks for, is
  // then right there, and not past the leaves that this empties.
  for (const at of [...runs].reverse()) {
    removeRun(at);
    text = at.text + text;
  }
  changed(state, [index, text, ""]);
  return runs;
}

/**
 * Puts `runs`, the piece of `run`, where its link says.
 */
function put(doc: Doc, run: Run, runs: Run[]) {
  // Cut there: while the link was cut, marks could be joined over it.
  const to = parentOf(doc, run);
  const parent =
    to && headOrTail({ run: to, offset: run.pc - to.c }, run.before);
  // Else the text its move names: there (see `movePart`), or hidden.
  const state = parent ? parent.owner : textIn(doc, run.link!.text)!;
  const left = leftFor(doc, state, parent, run.before, rankOf(run));
  if (parent && run.before) addBefore(doc, parent, run);
  const index = left ? endOf(state, left) : 0;
  const text = insertRuns(state, left, runs);
  changed(state, [index, "", text]);
}

/** Keeps `runs`, the piece of `run`, until its place is known. */
function setAside(run: Run, runs: Run[]) {
  const state = new TextState(run.owner.node, run.owner.key, [], "");
  state.isOut = true;
  insertRuns(state, undefined, runs);
}

/**
 * What `cutOf` cuts of each circle that `next` makes from `starts`: a walk
 * from each one goes on until `next` gives nothing, or it gets to where a
 * walk was. Of letters (see `circlesOf`) and of nodes (see `nodes.ts`).
 */
export function circleCuts<T>(
  starts: Iterable<T>,
  next: (at: T) => T | undefined,
  cutOf: (circle: T[]) => T,
) {
  const cuts = new Set<T>();
  const done = new Set<T>();
  for (const start of starts) {
    const path: T[] = [];
    let at: T | undefined = start;
    for (; at !== undefined && !done.has(at); at = next(at)) {
      done.add(at);
      path.push(at);
    }
    const from = at === undefined ? -1 : path.indexOf(at);
    if (from >= 0) cuts.add(cutOf(path.slice(from)));
  }
  return cuts;
}

/**
 * The links to cut: the newest of each circle, of the ones with a slot. A
 * letter hangs from an older one, but by a link with a slot: one without
 * hangs from the letter before it, as typed (see `Link`), and a circle has
 * one with a slot at least.
 */
const circlesOf = (doc: Doc, starts: ReadonlySet<Run>) =>
  circleCuts(
    starts,
    (run) => linkedTo(doc, run),
    (circle) =>
      circle
        .filter((run) => run.link?.slot !== undefined)
        .reduce((newest, run) =>
          isNewer(doc, stampOf(run.link!), stampOf(newest.link!))
            ? run
            : newest,
        ),
  );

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
  const to = parent && lettersOf(doc).find(parent.s, parent.c);
  const runs = pull(doc, run);
  const cut =
    doc["_crdt"]!.cuts.size > 0 || (to !== undefined && runs.includes(to));
  run.ps = parent ? parent.s : -1;
  run.pc = parent ? parent.c : -1;
  run.before = before;
  // Letters that go on after the ones before them keep no link (see
  // `movePart`): a circle is not cut there (see `circlesOf`). They have it
  // while they are set aside: it is cut, so what they go after does not take
  // them with it.
  setLink(run, isRest && !cut ? undefined : { ...link, cut });
  if (!cut) return put(doc, run, runs);
  setAside(run, runs);
  recut(doc, new Set([run]), isRest ? run : undefined);
}

/**
 * Puts back `pieces`, set aside, with the cuts found again: the pieces cut
 * before and now are set aside too, and go back after them. `rest` goes back
 * without its link (see `connect`).
 */
function recut(doc: Doc, pieces: Set<Run>, rest?: Run) {
  const aside = (other: Run) => {
    if (pieces.has(other)) return;
    pieces.add(other);
    setAside(other, pull(doc, other));
    setLink(other, { ...other.link!, cut: true });
  };
  [...doc["_crdt"]!.cuts].forEach(aside);
  // A new circle goes through a link that changed.
  const now = circlesOf(doc, pieces);
  now.forEach(aside);
  for (const piece of pieces) {
    const runs = pull(doc, piece);
    setLink(
      piece,
      piece === rest ? undefined : { ...piece.link!, cut: now.has(piece) },
    );
    put(doc, piece, runs);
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
  const target = at > 0 ? letterAt(state, at - 1) : 0;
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
  const old = hole ? idOf(doc, hole, sizeOf(hole) - 1) : 0;
  // They take the place among the others of the last top, if it is there.
  const top = tops[tops.length - 1]!;
  const place = rankOf(top);
  let inherits = stay.length > 0 && isAfter(top, hole);
  if (inherits)
    for (let left = hole; ; ) {
      const next = topAfter(doc, tree, left);
      if (!next || !isAfter(next, hole)) break;
      const { slot } = rankOf(next);
      if (next !== top && sameLetter(slot, place.slot)) inherits = false;
      if (isNewer(doc, place.slot, slot)) break;
      left = lastOfPiece(doc, next);
    }
  // At the end of a text, after what others type there at the same time.
  const size = state.length - (state === source ? length : 0);
  let low = targetIndex === size;
  if (!target) low = false;
  else if (low) {
    // The letters after the target are not moved ones: a move to the same
    // place moves nothing.
    const letter = find(doc, target)!;
    const parent = headOrTail(letter, false);
    const next = topAfter(doc, state.tree, parent);
    if (next && isAfter(next, parent)) low = rankOf(next).low;
  }
  const link = (
    run: Run,
    length: number,
    text: TextState,
    parent: string | 0,
  ) => ({ text: textRef(text), letter: letterId(doc, run), length, parent });
  const links: LetterLink[] = [];
  for (const run of stay.reverse()) {
    const real = run.link?.real;
    links.push({
      // Only the letter that hung from one that moves: what hangs from it
      // stays with it.
      ...link(run, 1, source, old),
      before: false,
      low: inherits && place.low,
      slot: inherits ? letterId(doc, place.slot) : 0,
      real: real ? letterId(doc, real) : 0,
    });
  }
  for (const run of tops.reverse())
    links.push({
      ...link(run, sizeOf(run), state, target),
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
  slot: letterId(doc, run.link?.slot ?? run),
  real: isRepair
    ? run.link?.real
      ? letterId(doc, run.link.real)
      : 0
    : undefined,
});

/** Applies a move of letters (see `CrdtMoveLetters`). */
function applyMove(doc: Doc, operation: CrdtMoveLetters) {
  const ids = doc["_crdt"]!.ids;
  const isNew = operation[2] === "";
  const rows = [...operation[1]];
  if (isNew)
    // What is cut now stays so, also when the circle goes away.
    for (const run of doc["_crdt"]!.cuts)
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
  const first = isNew
    ? { s: ids["_index"], c: ids.take(rows.length) }
    : letterOf(operation[2]);
  if (!isNew) {
    const last = { s: first.s, c: first.c + rows.length - 1 };
    if (ids.collides(letterId(doc, last))) ids.renew();
    doc["_crdt"]!.ids.saw(last.c + 1);
  }
  const applied: LetterLink[] = [];
  let inverse: LetterLink[] = [];
  const ties = isNew ? tiesOf(doc, rows) : [];

  rows.forEach((row, i) => {
    const isRepair = row.real !== undefined;
    // Its letters are here: the batch waited for them (see `missingOf`), and
    // no one drops a letter that others can name (see `isDeletedNew`).
    const head = find(doc, row.letter)!;

    // The tick of its edit, as nodes and values have it: an edit wins or
    // loses as a whole (see `nodes.ts`). `seq` is its clock in the edit.
    const c = first.c + i;
    const seq = c - doc["_crdt"]!.txMade;
    const own = { s: first.s, c };
    const real = !isRepair
      ? own
      : isNew
        ? headOrTail(head, true).link?.real
        : row.real
          ? letterOf(row.real)
          : undefined;
    applied.push(
      isRepair ? { ...row, real: real ? letterId(doc, real) : 0 } : row,
    );
    const pin = isRepair ? own : undefined;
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
      const letter = k === 0 && !isRepair ? head : find(doc, id)!;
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
        { real, pin, seq },
        letterOf,
        part !== row,
        isTaken,
      );
      isTaken = back !== false;
      if (typeof back === "object") inverse.push(back);
    }
    if (last && !lastMoveOfLetter(doc, next)) keepMove(doc, next, last);
  });
  doc["_operations"][0].push([9, applied, letterId(doc, first)]);
  if (inverse.length === 0) return;
  for (const tie of ties) inverse = withTie(inverse, tie);
  doc["_inverseOperations"][0].push([9, inverse, ""]);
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
  move: Move,
  letterOf: (id: string) => Letter,
  isPart: boolean,
  isAfterTaken: boolean,
): LetterLink | boolean {
  // The newest link wins: the same one again changes nothing.
  const current = lastLinkOf(doc, run);
  if (current && !isNewer(doc, stampOf(move), stampOf(current))) return false;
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
    move.pin !== undefined,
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
        : (move.pin ?? move.real),
    low: row.low,
    ...move,
    text: row.text,
    cut: false,
    length: row.length,
  };
  // Letters that go on right after the ones before them,
  // as typed, keep no link if the move took those: the link of those, which
  // names them too (see `lastLinkOf`), is theirs. So they are as where no
  // other link was.
  const isRest = isTyped && isAfterTaken;
  connect(doc, run, link, parent, row.before, isRest);
  const to = run.owner;
  addMovedInto(to.node, from.node);
  addUpdated(from);
  addUpdated(to);
  if (!isFromNew) return back;
  // New letters that move to a text that was there are as inserted there.
  if (isAllNew(to.node)) return true;
  const runs = pieceOf(doc, run).filter(isThere);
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
    const part = ended === run.life ? run : partOf(run, from, at);
    keep(part);
    part.life = ended;
    if (!part.gone)
      deleteLetters(
        part.owner,
        startOf(part.owner, part) + from - part.c,
        at - from,
      );
  }
}

/** The string of a text of `crdt()` (see `valueOf` in `../../text/methods.ts`). */
export const valueOf = (node: DocNode, key: string) =>
  textValueOf(parts, node, key);

/** Replaces a text of `crdt()` with `next` (see `TextMethods.set`). */
export const replace = (state: TextState, next: string) =>
  replaceText(parts, state, next);

/** What `TextMethods` asks of the texts of `crdt()`. */
const parts: TextParts<TextState> = {
  isState,
  stateOf,
  textOf,
  codeAt,
  letterAt,
  insert: insertNew,
  delete: deleteLetters,
  move: (source, index, length, state, targetIndex, at) =>
    applyMove(
      source.node.doc,
      linksOf(source, index, length, state, at, targetIndex),
    ),
  diff: diffOf,
};

/** What `doc` asks of texts (see `TextEngine`). */
export const crdtTexts: TextEngine = {
  methods: (node, key) => new TextMethods(node, key, parts),

  attach: (node, keys, ordered) => {
    // A node loaded in the document has its letters there already (see
    // `stateOf`); one being inserted is not in it yet.
    const { doc } = node;
    const isLoaded = isAttached(node);
    const { hiddenTexts } = doc["_crdt"]!;
    // The index is made now if one of these can need it (see `show`): the
    // nodes of this insert are not in the document yet, for it to find them.
    if (!isLoaded && hiddenTexts.size > 0) lettersOf(doc);
    const letters = isLoaded ? undefined : doc["_crdt"]!.letters;
    for (const key of keys) {
      const name = hiddenKey(node.id, key);
      const back = isLoaded ? undefined : hiddenTexts.get(name);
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
      state.isOut = true;
      record(state, () => (state.isOut = false));
      setText(state, node, text);
      const inserts = hide(state, text);
      restores.set(key, { text, inserts });
      // Not of a node that the edit made: no undo brings it back.
      if (inverse && !isDeletedNew(state))
        for (const insert of inserts) inverse.push(insert);
    }
    buried.set(node, restores);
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
   * (`writeIdColumns`, `idsWriter`): each run's session minus the previous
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
    const writeName = nameWriter(sessionIndex);
    const runs: number[] = [];
    const nextClocks: number[] = [];
    let lastSession = 0;
    // The rows of `links` (see `LINK_COLUMNS`).
    const rows: number[] = [];
    const texts: TextRef[] = [];
    const lives: number[] = [];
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
        link?.length ?? 0,
      );
      for (const letter of [
        { s: run.ps, c: run.pc },
        link?.real,
        link?.pin,
        isOwnSlot ? undefined : slot,
      ])
        writeName(rows, letter, run.c);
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
          writeRows(rows, LINK_COLUMNS),
          texts,
          writeRows(lives, 2),
          writeRows(hidden, 3),
          hiddenKeys,
          hiddenTexts,
        ];
        trim(parts);
        return parts.length > 0 ? parts : undefined;
      },
      hidden(doc) {
        // By id, then key.
        const states = [...doc["_crdt"]!.hiddenTexts.values()]
          .filter((state) => firstRun(state.tree))
          .sort((a, b) => (a.key < b.key ? -1 : 1));
        let last = 0;
        for (const own of byId(doc, states, (state) => state.node.id)) {
          const { item: state, c } = own;
          let index = hiddenKeys.indexOf(state.key);
          if (index < 0) index = hiddenKeys.push(state.key) - 1;
          const text = textOf(state);
          writeName(hidden, own, last);
          last = c;
          hidden.push(2 * index + (text ? 1 : 0));
          if (text) hiddenTexts.push(text);
          writeText(state);
        }
      },
      write: (node, key) => writeText(stateOf(node, key)),
    };
  },

  lettersReader: (column, sessions, stored) => {
    const parts = listOf(stored);
    const links = readRows(parts[0], LINK_COLUMNS);
    const lives = readRows(parts[2], 2);
    // The next row of each, and the run it is of, if any.
    let row = 0;
    let rowRun = links[0]![0];
    let lifeRow = 0;
    let lifeRun = lives[0]![0];
    let ref = 0;
    const befores: Run[] = [];
    /** The runs of each text with runs in `befores`. */
    const runsOf = new Map<TextState, Run[]>();
    // The runs, by column and not by row, for a faster load: the step of its
    // session, of its clock, and its length.
    const [steps, skips, lengths] = readRows(column, 3);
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
      if (at === lifeRun) {
        run.life = lives[1]![lifeRow++]!;
        lifeRun = at + (lives[0]![lifeRow] ?? NaN);
      }
      const inferred = parentIn(doc, open, run);
      open.push(run);
      if (at !== rowRun) {
        if (inferred) {
          run.ps = inferred.s;
          run.pc = inferred.c + sizeOf(inferred) - 1;
        }
        return;
      }
      const letter = (column: number) =>
        readName(doc, sessions, links, row, column, run.c);
      const flags = links[1]![row]!;
      const parent = letter(3);
      if (parent) {
        run.ps = parent.s;
        run.pc = parent.c;
      }
      run.before = (flags & 1) > 0;
      if (run.before) befores.push(run);
      if (run.before && !parent && (flags & 2) === 0) beforeNext.push(run);
      if ((flags & 2) > 0) {
        const real = letter(5);
        const pin = letter(7);
        const seq = Math.floor(flags / 64);
        const slot = (flags & 32) > 0 ? real : letter(9);
        const text =
          (flags & 8) > 0 ? listOf(parts[1])[ref++] : textRef(run.owner);
        must(real ?? pin);
        if (!isTextRef(text)) throw invalidLinks();
        setLink(run, {
          slot,
          real,
          pin,
          seq,
          low: (flags & 4) > 0,
          cut: (flags & 16) > 0,
          text,
          length: links[2]![row]!,
        });
      }
      rowRun = at + (links[0]![++row] ?? NaN);
    };
    const read = (node: DocNode, key: string, text: string) => {
      const { ids } = node.doc["_crdt"]!;
      // The runs are read after their owner is made.
      const runs: Run[] = [];
      const open: Run[] = [];
      const state = new TextState(node, key, runs, text);
      const beforesFrom = befores.length;
      for (let start = 0, isLast = false; !isLast; at++) {
        session += must(steps![at]);
        const length = lengths![at]!;
        const s = must(sessions[session]);
        const c = nextClocks[session]! + skips![at]!;
        const left = text.length - start;
        // A mark: a negative length, or a positive one after all the
        // letters, in the mark that ends its text.
        const isEnd = length > 0 && left === 0;
        const isMark = length < 0 || isEnd;
        isLast = length === 0 || isEnd;
        const size = Math.abs(length) || left;
        const end = c + size;
        if (
          size === 0 ||
          (!isMark && size > left) ||
          c < 0 ||
          end - 1 > MAX_CLOCK
        )
          throw invalidLinks();
        nextClocks[session] = end;
        const letters = isMark ? "" : text.slice(start, (start += size));
        const run = new Run(s, c, letters, state);
        if (isMark) run.gone = size;
        hang(run, open);
        runs.push(run);
        // New letters come after all of these (see `CrdtIds.saw`).
        ids.saw(end);
      }
      if (beforeNext.length > 0) throw invalidLinks();
      if (befores.length > beforesFrom) runsOf.set(state, runs);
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
        const keys = listOf(parts[4]);
        const texts = listOf(parts[5]);
        let textAt = 0;
        let last = 0;
        const hidden = readRows(parts[3], 3);
        for (let i = 0; i < hidden[0]!.length; i++) {
          const { s, c } = must(readName(doc, sessions, hidden, i, 0, last));
          last = c;
          const code = hidden[2]![i]!;
          const key = keys[code >> 1];
          const text = code & 1 ? texts[textAt++] : "";
          if (typeof key !== "string" || typeof text !== "string")
            throw invalidLinks();
          const id = `${doc["_crdt"]!.ids.session(s)}.${numberToBase64(c)}`;
          const node = doc["_storedNode"](id, doc.root.type, -1, 0);
          const state = read(node, key, text);
          state.isOut = true;
          doc["_crdt"]!.hiddenTexts.set(hiddenKey(id, key), state);
        }
        if (at !== steps!.length) throw invalidLinks();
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
        return at > 0;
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
const LINK_COLUMNS = 11;

const listOf = (value: unknown): unknown[] =>
  Array.isArray(value) ? value : [];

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
      rows[before.row + 3] = rows[before.row + 4] = 0;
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

/** Applies a row of letters. */
export function applyLetters(doc: Doc, row: DocOperation) {
  switch (row[0]) {
    case 7:
      return insertRow(doc, row);
    case 8:
      return deleteRow(doc, row);
    case 9:
      return applyMove(doc, row);
  }
}

/** Applies a delete of letters: `life` is the one it ends. */
function deleteRow(doc: Doc, [, start, end, life]: CrdtDeleteLetters) {
  // The letters of its ids that are there, wherever they are now.
  const ids = doc["_crdt"]!.ids;
  const s = ids.split(start);
  const at = ids.splitClock;
  const last = end === 0 ? at : ids.split(end) === s ? ids.splitClock : -1;
  deleteIds(doc, s, at, last, life);
}
