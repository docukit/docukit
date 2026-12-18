import type { Doc, DocNode } from "./main.js";
import type { InsertLetters, MoveLetters, TextRef } from "./operations.js";
import type { StateDefinition, TextEngine } from "./types.js";
import { MAX_CLOCK, clockAt, numberToBase64 } from "./idGenerator.js";
import { MAX_STORED_NODES, readIdColumns } from "./columns.js";
import { addMovedInto, isAllNew } from "./operations.js";
import { textEngines, withTransaction } from "./utils.js";
import { TextTree, type Leaf } from "./textTree.js";

// `text()`: a string whose letters have ids, so that an edit of one replica
// lands in the same place on the others. The server orders the edits (Base
// mode): there are no tombstones, and a letter that is deleted is gone.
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
// - Operations: see the table in `wire.ts`. Deleting letters (`5`) is apart
//   from deleting nodes (`1`): a custom node id can be the id of a letter, so
//   each row says which one it names. An undo puts letters back with their
//   own ids.
// - Moving letters (`moveTo`, for Enter and for Backspace at the start of a
//   paragraph, see `MoveLetters`) is apart from moving nodes (`2`) for the
//   same reason: the letters keep their ids, so the edits of other replicas
//   follow them. Its undo is a move back. Like Loro's `MovableList`, a
//   letter's id does not change when it moves; without concurrent moves to
//   settle (the server orders them), no other place is kept for it.
// - A stored document keeps a text as its string, in `values`, and the id
//   runs of its letters in the `letters` column (see `engine.lettersWriter`).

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
 * A text: a string whose letters have ids. Each node and key gets its own
 * text the first time it is edited (see `stateOf`).
 */
export function text(): StateDefinition<string, string, TextMethods> {
  const definition: StateDefinition<string, string, TextMethods> = {
    // A stored document keeps a text as its string, and the ids of its
    // letters in another column (see `engine.lettersReader`).
    fromJSON: (json) => (typeof json === "string" ? json : ""),
    toJSON: (value: string | TextState) =>
      typeof value === "string" ? value : textOf(value),
  };
  textEngines.set(definition, engine);
  return definition;
}

/**
 * Whether `text()` made `definition`.
 *
 * @internal Exported as `_INTERNAL_isText` for `@docukit/compat`.
 */
export const isText = (definition: StateDefinition) =>
  textEngines.has(definition);

/** Letters of one session with consecutive clocks, the first at `c`. */
class Run {
  /** The index of its session in the document's `NodeIds`. */
  s: number;
  c: number;
  text: string;
  readonly owner: TextState;
  /** Its leaf in the owner's tree, while it is there. */
  leaf: Leaf<Run> | undefined = undefined;

  constructor(s: number, c: number, text: string, owner: TextState) {
    this.s = s;
    this.c = c;
    this.text = text;
    this.owner = owner;
  }
}

/** The text of a node's key: its runs in order. */
class TextState {
  readonly node: DocNode;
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
    if (last?.s === s && c >= last.c && c < last.c + last.text.length)
      return last;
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
    if (!run || c < run.c || c >= run.c + run.text.length) return undefined;
    this._last = run;
    return run;
  }

  /** The first run of session `s` with a letter at clock `c` or after it. */
  from(s: number, c: number) {
    // The run `find` or this found last, if it has that letter (as `find`).
    const last = this._last;
    if (last?.s === s && c >= last.c && c < last.c + last.text.length)
      return last;
    const runs = this._sessions.get(s);
    if (!runs) return undefined;
    let low = 0;
    let high = runs.length;
    while (low < high) {
      const mid = (low + high) >> 1;
      const run = runs[mid]!;
      if (run.c + run.text.length <= c) low = mid + 1;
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
    for (const node of doc["_nodeMap"].values()) {
      const keys = doc["_resolvedNodeDefs"].get(node.type)!.textKeys;
      if (!keys) continue;
      for (const key of keys) {
        const state = valueAt(node, key);
        if (!(state instanceof TextState)) continue;
        for (const run of state.tree.runs()) {
          let runs = sessions.get(run.s);
          if (!runs) sessions.set(run.s, (runs = []));
          runs.push(run);
        }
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

/** The letters of `doc`, which it builds the first time (see `Letters`). */
const lettersOf = (doc: Doc) => (doc["_letters"] ??= Letters.of(doc));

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
 * The document does not have those letters yet: `engine.attach` adds them.
 */
function stateOf(node: DocNode, key: string) {
  const value = valueAt(node, key);
  if (value instanceof TextState) return value;
  const text = typeof value === "string" ? value : "";
  const state = new TextState(node, key, [], text);
  if (text !== "") {
    const ids = node.doc["_nodeIds"]!;
    state.tree.insert(
      undefined,
      new Run(ids["_index"], ids.take(text.length), text, state),
    );
  }
  node["_values"]()[key] = state;
  return state;
}

/** The run with the letter at `index` of the text, which it sets as cursor. */
function seek(state: TextState, index: number) {
  const at = state.at;
  if (at && index >= state.before && index < state.before + at.text.length)
    return at;
  const run = state.tree.find(index);
  state.at = run;
  state.before = state.tree.before;
  return run;
}

/** How many letters of the text are before `run`, which it sets as cursor. */
function startOf(state: TextState, run: Run) {
  const before = state.tree.startOf(run);
  state.at = run;
  state.before = before;
  return before;
}

/** The id of the letter `offset` of a run. */
const idOf = (doc: Doc, run: Run, offset: number) =>
  `${doc["_nodeIds"]!.session(run.s)}.${numberToBase64(run.c + offset)}`;

/** The id of the letter at `index` of the text. */
function letterAt(state: TextState, index: number) {
  const run = seek(state, index);
  return idOf(state.node.doc, run, index - state.before);
}

/** The letter of `id` in a text of the document: its run and offset. */
function find(doc: Doc, id: string) {
  const ids = doc["_nodeIds"]!;
  const session = ids.split(id);
  if (session < 0) return undefined;
  const clock = ids.splitClock;
  const run = lettersOf(doc).find(session, clock);
  return run && { run, offset: clock - run.c };
}

/** The index of the letter of `id` in its text, if it is in the document. */
function indexOf(doc: Doc, id: string) {
  const letter = find(doc, id);
  if (!letter) return undefined;
  const { run, offset } = letter;
  return { state: run.owner, index: startOf(run.owner, run) + offset };
}

/**
 * Cuts `run` in two: the second part, which it returns, starts at letter
 * `offset`. The cursor stays right: no letter moves.
 */
function split(state: TextState, run: Run, offset: number) {
  const right = new Run(run.s, run.c + offset, run.text.slice(offset), state);
  run.text = run.text.slice(0, offset);
  state.tree.resize(run, -right.text.length);
  state.tree.insert(run, right);
  state.node.doc["_letters"]?.add(right);
  return right;
}

/** Puts `text`, letters of session `s` from clock `c`, at `index`. */
function place(
  state: TextState,
  index: number,
  text: string,
  s: number,
  c: number,
) {
  const tree = state.tree;
  const run = new Run(s, c, text, state);
  const left = index > 0 ? seek(state, index - 1) : undefined;
  const offset = index - state.before;
  if (left?.s === s && left.c + offset === c && offset === left.text.length) {
    // Typing after the letter typed before, the most common edit: the cursor
    // stays on the run.
    left.text += text;
    tree.resize(left, text.length);
  } else {
    if (left && offset < left.text.length) split(state, left, offset);
    tree.insert(left, run);
    state.node.doc["_letters"]?.add(run);
    state.at = run;
    state.before = index;
  }
  state.cached = undefined;
}

/**
 * Takes `length` letters from `index` out of the text. Returns them as runs,
 * in order, the ones that follow in clock joined.
 */
function cut(state: TextState, index: number, length: number) {
  const tree = state.tree;
  const letters = state.node.doc["_letters"];
  let run = seek(state, index);
  const offset = index - state.before;
  if (offset > 0) run = split(state, run, offset);
  const taken: Run[] = [];
  for (let left = length; left > 0; ) {
    if (run.text.length > left) split(state, run, left);
    left -= run.text.length;
    tree.remove(run);
    letters?.remove(run);
    const last = taken[taken.length - 1];
    if (last?.s === run.s && last.c + last.text.length === run.c)
      last.text += run.text;
    else taken.push(run);
    // The letters after the ones taken start at `index` now.
    if (left > 0) run = tree.find(index);
  }
  state.at = undefined;
  state.cached = undefined;
  return taken;
}

/** The text `state` as an operation names it. */
const textRef = ({ node, key }: TextState): TextRef => [
  node === node.doc.root ? 0 : node.id,
  key,
];

/**
 * The inserts that put `runs` back with their ids, in order: the first
 * between `prev` and `next` (or, if `prev` is `0`, at the start of the
 * node's text, before `next`), each other one after the one before.
 */
function insertsOf(
  state: TextState,
  runs: readonly Run[],
  prev: string | 0,
  next: string | 0,
) {
  const doc = state.node.doc;
  const inserts: InsertLetters[] = [];
  for (const run of runs) {
    const start = idOf(doc, run, 0);
    inserts.push(
      prev === 0
        ? [4, start, run.text, textRef(state), 0, next]
        : [4, start, run.text, 0, prev, next],
    );
    prev = idOf(doc, run, run.text.length - 1);
  }
  return inserts;
}

/** Adds a node whose text changes to `diff.updated`, if it is not new. */
function addUpdated(node: DocNode) {
  const { inserted, updated } = node.doc["_diff"];
  if (!inserted.has(node.id)) updated.add(node.id);
}

/** Keeps a change of the text for `changes` and `getPrev`. */
function addChange(state: TextState, splice: Splice) {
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
) {
  const node = state.node;
  const doc = node.doc;
  const run = new Run(s, c, text, state);
  const start = idOf(doc, run, 0);
  // At the start, it names its text as well as the letter after it.
  // It goes before that letter wherever it is now: when another replica
  // moves the letters of the text (a join of two paragraphs), it follows
  // them. If another replica deleted that letter, it goes at the start of
  // the text, which cannot be deleted.
  if (index === 0)
    doc["_operations"][0].push([
      4,
      start,
      text,
      textRef(state),
      0,
      state.length > 0 ? letterAt(state, 0) : 0,
    ]);
  else
    doc["_operations"][0].push([
      4,
      start,
      text,
      0,
      letterAt(state, index - 1),
      index < state.length ? letterAt(state, index) : 0,
    ]);
  if (!isAllNew(node)) {
    const end = text.length > 1 ? idOf(doc, run, text.length - 1) : 0;
    const inverse = doc["_inverseOperations"][0];
    const before = inverse[inverse.length - 1];
    // Right after the letters the delete before deletes (an undo that puts
    // back a long delete, or typing): one delete for them all.
    if (
      before?.[0] === 5 &&
      index > 0 &&
      (before[2] || before[1]) === letterAt(state, index - 1)
    )
      inverse[inverse.length - 1] = [5, before[1], end || start];
    else inverse.push([5, start, end]);
  }
  addUpdated(node);
  addChange(state, [index, "", text]);
  place(state, index, text, s, c);
}

/**
 * Deletes `length` letters from `index`, and records the delete, its inverse
 * (inserts that put the letters back with their ids) and the change.
 */
function deleteLetters(state: TextState, index: number, length: number) {
  const node = state.node;
  const doc = node.doc;
  const prev = index > 0 ? letterAt(state, index - 1) : 0;
  const next =
    index + length < state.length ? letterAt(state, index + length) : 0;
  const start = letterAt(state, index);
  const end = length > 1 ? letterAt(state, index + length - 1) : 0;
  doc["_operations"][0].push([5, start, end]);
  const taken = cut(state, index, length);
  let deleted = "";
  for (const run of taken) deleted += run.text;
  if (!isAllNew(node)) {
    // Reversed with the rest of the inverse when the transaction commits.
    const inserts = insertsOf(state, taken, prev, next);
    for (let i = inserts.length - 1; i >= 0; i--)
      doc["_inverseOperations"][0].push(inserts[i]!);
  }
  addUpdated(node);
  addChange(state, [index, deleted, ""]);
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
  const ids = state.node.doc["_nodeIds"]!;
  const s = ids["_index"];
  insertLetters(state, index, text, s, ids.take(text.length));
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

const getPrevError = [
  "getPrev cannot be used on nodes that are not attached or that",
  "have been inserted in the current transaction. Usually, you",
  "will want to use getPrev with nodes from diff.updated.",
].join(" ");

/** The changes of the node's key in this transaction. */
const splicesOf = (node: DocNode, key: string): readonly Splice[] =>
  node.doc["_textChanges"]?.get(node)?.get(key) ?? [];

/** The letters a piece of `deltaOf` has in the text now. */
const sizeNow = (piece: number | string) =>
  typeof piece === "string" ? piece.length : Math.max(piece, 0);

/**
 * The changes of a transaction as one delta over the text it started with.
 * Inserts go before the deletes at the same place, and letters inserted and
 * deleted in the transaction are left out.
 */
function deltaOf(splices: readonly Splice[]) {
  // The text at the start, in pieces: kept (a positive number of letters),
  // new (a string) or deleted (a negative number). The rest of it is kept.
  const pieces: (number | string)[] = [];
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
      if (piece === undefined) pieces.push(offset);
      else if (typeof piece === "number")
        pieces.splice(i, 1, offset, piece - offset);
      else pieces.splice(i, 1, piece.slice(0, offset), piece.slice(offset));
      i++;
    }
    at = i;
    before = index;
    // Kept letters it deletes become deleted; new ones are left out.
    for (let left = deleted.length; left > 0; ) {
      const piece = pieces[i];
      if (piece === undefined) {
        pieces.push(-left);
        left = 0;
      } else if (typeof piece === "string") {
        const size = Math.min(piece.length, left);
        if (size === piece.length) pieces.splice(i, 1);
        else pieces[i] = piece.slice(size);
        left -= size;
      } else if (piece < 0) i++;
      else if (piece <= left) {
        pieces[i++] = -piece;
        left -= piece;
      } else {
        pieces.splice(i, 1, -left, piece - left);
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
  let removed = 0;
  const flush = () => {
    if (insert) delta.push({ insert });
    if (removed) delta.push({ delete: removed });
    insert = "";
    removed = 0;
  };
  for (const piece of pieces) {
    if (typeof piece === "number" && piece > 0) {
      flush();
      kept += piece;
      continue;
    }
    if (kept) delta.push({ retain: kept });
    kept = 0;
    if (typeof piece === "string") insert += piece;
    else removed -= piece;
  }
  flush();
  return delta;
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

/** The text that an operation names, if its node is in the document. */
function textIn(doc: Doc, [nodeId, key]: TextRef) {
  const node = nodeId === 0 ? doc.root : doc.getNodeById(nodeId);
  const keys = node && doc["_resolvedNodeDefs"].get(node.type)!.textKeys;
  return keys?.includes(key) ? stateOf(node!, key) : undefined;
}

/**
 * Where an insert or a move puts letters: right after `prev`, or if it is gone
 * right before `next`, wherever they are now, or if it is gone too at the
 * start of `parent`. If that is gone too, or not named, nowhere.
 */
function placeIn(
  doc: Doc,
  parent: TextRef | 0,
  prev: string | 0,
  next: string | 0,
): LetterPlace | undefined {
  const before = prev === 0 ? undefined : indexOf(doc, prev);
  if (before) return { state: before.state, index: before.index + 1 };
  const after = next === 0 ? undefined : indexOf(doc, next);
  if (after) return after;
  const state = parent === 0 ? undefined : textIn(doc, parent);
  return state && { state, index: 0 };
}

/**
 * Applies an insert of letters of session `s` from clock `c` of which some
 * are here already, from `here` on: the others go together where its row
 * says, as the nodes of an insert do (see `applyRows` in `ordered.ts`).
 * Apart from `engine.insert`, which runs for every row, so that it stays
 * small.
 */
function insertMissing(
  doc: Doc,
  operation: InsertLetters,
  letters: Letters,
  here: Run,
  s: number,
  c: number,
) {
  const [, , text, parent, prev, next] = operation;
  const end = c + text.length;
  const missing: [clock: number, length: number][] = [];
  let at = c;
  let run: Run | undefined = here;
  while (run && run.c < end) {
    if (run.c > at) missing.push([at, run.c - at]);
    at = run.c + run.text.length;
    run = at < end ? letters.from(s, at) : undefined;
  }
  if (at < end) missing.push([at, end - at]);
  if (missing.length === 0) return;
  const target = placeIn(doc, parent, prev, next);
  if (!target) return;
  let index = target.index;
  for (const [clock, length] of missing) {
    const from = clock - c;
    insertLetters(
      target.state,
      index,
      text.slice(from, from + length),
      s,
      clock,
    );
    index += length;
  }
}

/** The error of a `letters` column that does not fit its texts. */
const invalidLetters = (what: string) =>
  new Error(`Invalid stored document: ${what}.`);

/** A place in a text: its letter at `index`, or its end. */
type LetterPlace = { state: TextState; index: number };

/**
 * The letters from `start` to `end`, both included, if they are in the same
 * text, in that order. Else there is no such range, and the operation does
 * nothing: THE RANGE RULE (see `applyRows` in `ordered.ts`).
 */
function rangeBetween(
  start: LetterPlace | undefined,
  end: LetterPlace | undefined,
) {
  if (!start || start.state !== end?.state || end.index < start.index)
    return undefined;
  const { state, index } = start;
  return { state, index, length: end.index - index + 1 };
}

/** The letters that a delete takes (see `DeleteLetters`), if any. */
function deletedBy(doc: Doc, start: string, end: string | 0) {
  const from = indexOf(doc, start);
  return rangeBetween(from, end === 0 ? from : indexOf(doc, end));
}

/**
 * The letters that a move takes (see `MoveLetters`), if any: they are still
 * in the text it says.
 */
function movedBy(doc: Doc, [, oldParent, start, end]: MoveLetters) {
  const state = textIn(doc, oldParent);
  if (!state) return undefined;
  const range = rangeBetween(
    start === 0 ? { state, index: 0 } : indexOf(doc, start),
    end === 0 ? { state, index: state.length - 1 } : indexOf(doc, end),
  );
  return range?.state === state ? range : undefined;
}

/**
 * Moves `length` letters from `index` of `oldParent` to `parent`, where they
 * start at `to` after the move, with their ids. Both nodes are in the
 * document: it records the move, its inverse (a move back) and the changes
 * of both texts.
 */
function moveLetters(
  oldParent: TextState,
  index: number,
  length: number,
  parent: TextState,
  to: number,
) {
  const doc = oldParent.node.doc;
  const start = letterAt(oldParent, index);
  const end = letterAt(oldParent, index + length - 1);
  // Where they go in the parent as it is now, with them.
  const at = oldParent === parent && to > index ? to + length : to;
  doc["_operations"][0].push([
    6,
    textRef(oldParent),
    index === 0 ? 0 : start,
    index + length === oldParent.length ? 0 : end,
    textRef(parent),
    at > 0 ? letterAt(parent, at - 1) : 0,
    at < parent.length ? letterAt(parent, at) : 0,
  ]);
  // New letters that move to a text that was there are as inserted there.
  if (isAllNew(oldParent.node)) {
    if (!isAllNew(parent.node))
      doc["_inverseOperations"][0].push([5, start, length > 1 ? end : 0]);
  } else
    doc["_inverseOperations"][0].push([
      6,
      textRef(parent),
      at === 0 ? 0 : start,
      at === parent.length ? 0 : end,
      textRef(oldParent),
      index > 0 ? letterAt(oldParent, index - 1) : 0,
      index + length < oldParent.length
        ? letterAt(oldParent, index + length)
        : 0,
    ]);
  addMovedInto(parent.node, oldParent.node);
  addUpdated(oldParent.node);
  addUpdated(parent.node);
  let moved = "";
  for (const run of cut(oldParent, index, length)) {
    place(parent, to + moved.length, run.text, run.s, run.c);
    moved += run.text;
  }
  addChange(oldParent, [index, moved, ""]);
  addChange(parent, [to, "", moved]);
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
      moveLetters(source, index, length, state, targetIndex);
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

/** What `doc` asks of texts (see `TextEngine`). */
const engine: TextEngine = {
  methods: (node, key) => new TextMethods(node, key),

  attach: (node, keys, ordered) => {
    // A node loaded in the document has its letters there already (see
    // `stateOf`); one being inserted is not in it yet.
    const letters = isAttached(node) ? undefined : node.doc["_letters"];
    for (const key of keys) {
      const value = valueAt(node, key);
      if (value === undefined || value === "") continue;
      const state = stateOf(node, key);
      const runs = state.tree.runs();
      if (letters) for (const run of runs) letters.add(run);
      for (const insert of insertsOf(state, runs, 0, 0)) ordered.push(insert);
    }
  },

  detach: (node, keys, inverse) => {
    const letters = node.doc["_letters"];
    for (const key of keys) {
      const value = valueAt(node, key);
      if (value === undefined || value === "") continue;
      const state = stateOf(node, key);
      const runs = state.tree.runs();
      if (letters) for (const run of runs) letters.remove(run);
      if (inverse)
        for (const insert of insertsOf(state, runs, 0, 0)) inverse.push(insert);
    }
  },

  insert: (doc, operation) => {
    const [, start, text, parent, prev, next] = operation;
    const ids = doc["_nodeIds"]!;
    const s = ids.split(start);
    const c = ids.splitClock;
    // Letters that are here already are left as they are, like nodes: a row
    // with some of them here puts back only the others (`insertMissing`).
    const letters = lettersOf(doc);
    const here = letters.from(s, c);
    if (here && here.c < c + text.length)
      return insertMissing(doc, operation, letters, here, s, c);
    const target = placeIn(doc, parent, prev, next);
    if (!target) return;
    // A letter of this session past what it made: another replica has it.
    const last = `${ids.session(s)}.${numberToBase64(c + text.length - 1)}`;
    if (ids.collides(last)) ids.renew();
    insertLetters(target.state, target.index, text, s, c);
  },

  delete: (doc, start, end) => {
    const range = deletedBy(doc, start, end);
    if (range) deleteLetters(range.state, range.index, range.length);
  },

  letter: (doc, id) => {
    // Not a `session.clock` id: no letter has it (`split` would throw for
    // some of them, and the id can come from the network).
    if (clockAt(id, id.lastIndexOf(".")) < 0) return undefined;
    const letter = indexOf(doc, id);
    if (!letter) return undefined;
    const { node, key } = letter.state;
    return { node, key, index: letter.index };
  },

  move: (doc, operation) => {
    const [, , , , parent, prev, next] = operation;
    const target = placeIn(doc, parent, prev, next);
    const range = movedBy(doc, operation);
    if (!target || !range) return;
    const { state, index, length } = range;
    const inside = state === target.state ? target.index - index : 0;
    // Strictly into the letters it moves, or where they are already.
    if (inside > 0 && inside < length) return;
    const to = inside > 0 ? target.index - length : target.index;
    if (state === target.state && to === index) return;
    moveLetters(state, index, length, target.state, to);
  },

  /**
   * The `letters` column: for each non-empty text, in the order the document
   * writes its values (the root's, then each node's in preorder, by key),
   * the runs of its letters, as Loro stores a text: its string and its id
   * runs. The runs are written in the three columns of the id runs of nodes
   * (`writeIdColumns`, `IdsWriter`): each run's session minus the previous
   * run's (0 before the first run), its first clock minus the clock that
   * follows the last letter written of its session (0 before any), and its
   * length, `0` in the last run of a text: the rest of its string.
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
    const push = (s: number, c: number, length: number, last: boolean) => {
      const session = sessionIndex(s);
      runs.push(
        session - lastSession,
        c - (nextClocks[session] ?? 0),
        last ? 0 : length,
      );
      lastSession = session;
      nextClocks[session] = c + length;
    };
    return {
      runs,
      write: (node, key) => {
        const textRuns = stateOf(node, key).tree.runs();
        // Runs that follow in clock are written as one.
        let { s, c } = textRuns[0]!;
        let length = textRuns[0]!.text.length;
        for (let i = 1; i < textRuns.length; i++) {
          const run = textRuns[i]!;
          if (run.s === s && run.c === c + length) {
            length += run.text.length;
            continue;
          }
          push(s, c, length, false);
          ({ s, c } = run);
          length = run.text.length;
        }
        push(s, c, length, true);
      },
    };
  },

  lettersReader: (column, sessions) => {
    // Each run has a letter at least, and a stored document no more runs
    // than nodes: a few characters cannot ask for more than memory holds.
    const columns =
      column === undefined
        ? { sessions: [], clocks: [], lengths: [] }
        : readIdColumns(column, MAX_STORED_NODES);
    if (!columns) throw invalidLetters("its letters are not valid");
    const { sessions: sessionSteps, clocks, lengths } = columns;
    const nextClocks = sessions.map(() => 0);
    let at = 0;
    let session = 0;
    return {
      read: (node, key, text) => {
        if (at === lengths.length)
          throw invalidLetters("it has fewer letter runs than texts");
        // The runs are read after their owner is made.
        const runs: Run[] = [];
        const state = new TextState(node, key, runs, text);
        for (let start = 0; start < text.length; at++) {
          if (at === lengths.length)
            throw invalidLetters("it has a letter run that is not valid");
          session += sessionSteps[at]!;
          const length = lengths[at]!;
          const left = text.length - start;
          const clock = nextClocks[session]! + clocks[at]!;
          const size = length === 0 ? left : length;
          if (
            !(session in sessions) ||
            length < 0 ||
            length > left ||
            clock < 0 ||
            clock + size - 1 > MAX_CLOCK
          )
            throw invalidLetters("it has a letter run that is not valid");
          nextClocks[session] = clock + size;
          const end = start + size;
          runs.push(
            new Run(sessions[session]!, clock, text.slice(start, end), state),
          );
          start = end;
        }
        return state;
      },
      end: () => {
        if (at !== lengths.length)
          throw invalidLetters("it has more letter runs than texts");
      },
    };
  },
};
