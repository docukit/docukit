import type { Doc, DocNode } from "./main.js";
import type { LettersMoveOperation, TextOperation } from "./operations.js";
import type { StateDefinition, TextEngine } from "./types.js";
import { MAX_CLOCK, clockAt, numberToBase64 } from "./idGenerator.js";
import { MAX_STORED_NODES, readIdColumns } from "./columns.js";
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
// - Operations: see `TextOperation` and `wire.ts`. Deleting letters is
//   `[5, first, last]`, apart from deleting nodes (`1`): a custom node id
//   can be the id of a letter, so each row says which one it names. An undo
//   puts letters back with their own ids.
// - Moving letters (`moveTo`, for Enter and for Backspace at the start of a
//   paragraph) is `[6, first, last, prev, next]` (see `LettersMoveOperation`),
//   apart from moving nodes (`2`) for the same reason: the letters keep
//   their ids, so the edits of other replicas follow them. Its undo is a
//   move back. Like Loro's `MovableList`, a letter's id does not change when
//   it moves; without concurrent moves to settle (the server orders them),
//   no other place is kept for it.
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

/**
 * The node of a text as an insert of letters at its start names it: `0` for
 * the root, else its id.
 */
const nodeRef = (node: DocNode) => (node === node.doc.root ? 0 : node.id);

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
  const inserts: TextOperation[] = [];
  for (const run of runs) {
    const first = idOf(doc, run, 0);
    // At the start: the row names its text (see `insertLetters`).
    if (prev === 0)
      inserts.push([
        4,
        first,
        0,
        next,
        run.text,
        nodeRef(state.node),
        state.key,
      ]);
    else inserts.push([4, first, prev, next, run.text]);
    prev = idOf(doc, run, run.text.length - 1);
  }
  return inserts;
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
  const first = idOf(doc, run, 0);
  // At the start, the row names its text as well as the letter after it.
  // It goes before that letter wherever it is now: when another replica
  // moves the letters of the text (a join of two paragraphs), it follows
  // them. If another replica deleted that letter, it goes at the start of
  // the text, which cannot be deleted.
  if (index === 0)
    doc["_operations"][0].push([
      4,
      first,
      0,
      state.length > 0 ? letterAt(state, 0) : 0,
      text,
      nodeRef(node),
      state.key,
    ]);
  else
    doc["_operations"][0].push([
      4,
      first,
      letterAt(state, index - 1),
      index < state.length ? letterAt(state, index) : 0,
      text,
    ]);
  if (!doc["_diff"].inserted.has(node.id)) {
    const last = text.length > 1 ? idOf(doc, run, text.length - 1) : 0;
    const inverse = doc["_inverseOperations"][0];
    const before = inverse[inverse.length - 1];
    // Right after the letters the delete before deletes (an undo that puts
    // back a long delete, or typing): one delete for them all.
    if (
      before?.[0] === 5 &&
      index > 0 &&
      (before[2] || before[1]) === letterAt(state, index - 1)
    )
      inverse[inverse.length - 1] = [5, before[1], last || first];
    else inverse.push([5, first, last]);
    doc["_diff"].updated.add(node.id);
  }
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
  const first = letterAt(state, index);
  const last = length > 1 ? letterAt(state, index + length - 1) : 0;
  doc["_operations"][0].push([5, first, last]);
  const taken = cut(state, index, length);
  let deleted = "";
  for (const run of taken) deleted += run.text;
  if (!doc["_diff"].inserted.has(node.id)) {
    // Reversed with the rest of the inverse when the transaction commits.
    const inserts = insertsOf(state, taken, prev, next);
    for (let i = inserts.length - 1; i >= 0; i--)
      doc["_inverseOperations"][0].push(inserts[i]!);
    doc["_diff"].updated.add(node.id);
  }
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

/**
 * Where an insert or a move at the start of the text of `key` of a node
 * (`0` for the root) puts letters (see `TextOperation`): right before
 * `next`, the letter that was first, wherever it is now, so that letters
 * typed at the start of a text follow the letters after them; if it is
 * gone (or `0`), at the start of that text, if the node is in the
 * document. Else nowhere.
 */
function startTarget(
  doc: Doc,
  next: string | 0,
  nodeId: string | 0,
  key: string,
) {
  const before = next === 0 ? undefined : indexOf(doc, next);
  if (before) return before;
  const node = nodeId === 0 ? doc.root : doc.getNodeById(nodeId);
  const keys = node && doc["_resolvedNodeDefs"].get(node.type)!.textKeys;
  if (!keys?.includes(key)) return undefined;
  // The text has letters already: the new ones go first.
  return { state: stateOf(node!, key), index: 0 };
}

/**
 * Where an insert or a move puts letters right after `prev`, or if it is
 * gone right before `next`. If neither is in the document, nowhere.
 */
function anchorTarget(doc: Doc, prev: string, next: string | 0) {
  const after = indexOf(doc, prev);
  if (after) return { state: after.state, index: after.index + 1 };
  return next === 0 ? undefined : indexOf(doc, next);
}

/** Where an insert of letters puts them (see `TextOperation`). */
const insertTarget = (doc: Doc, operation: TextOperation) =>
  operation[2] === 0
    ? startTarget(doc, operation[3], operation[5], operation[6])
    : anchorTarget(doc, operation[2], operation[3]);

/**
 * Applies an insert of letters of session `s` from clock `c` of which some
 * are here already, from `here` on: the others go together where its row
 * says, as the nodes of an insert do (see `onApplyOperations`). Apart from
 * `engine.insert`, which runs for every row, so that it stays small.
 */
function insertMissing(
  doc: Doc,
  operation: TextOperation,
  letters: Letters,
  here: Run,
  s: number,
  c: number,
) {
  const text = operation[4];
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
  const target = insertTarget(doc, operation);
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

/**
 * The letters that a delete from `first` to `last` (`0`: `first` only)
 * takes, as parts of texts in document order. A delete names letters of one
 * text, but another replica may have moved some of them to other texts at
 * the same time: a format splits a Lexical text node into sibling nodes, and
 * Enter makes a paragraph that has a text of its own a sibling. As a move
 * does (see `partsOf`), it then takes the letters from `first` to the end of
 * its text, the whole texts of the siblings between, and the letters from
 * the start of the text of `last` to `last`. The letters between are those
 * of the range, or letters typed in it at the same time (lost, as in one
 * text). If `last` is in a node of another parent, it is dropped: the texts
 * between could be text nobody meant to delete. Nothing if `first` or
 * `last` is gone, or if `last` comes before `first`.
 */
function rangeOf(doc: Doc, first: string, last: string | 0) {
  const from = indexOf(doc, first);
  if (!from) return undefined;
  const to = last === 0 ? from : indexOf(doc, last);
  if (!to || (to.state === from.state && to.index < from.index))
    return undefined;
  return partsTo(from.state, from.index, to.state, to.index + 1, false);
}

/** `length` letters from `index` of a text: a part of a range of letters. */
type Part = { state: TextState; index: number; length: number };

/**
 * The parts of a range of letters (see `rangeOf` and `partsOf`), from
 * `index` of `state` to `end` (not included) of `to`: from `index` to the
 * end of `state`, the whole texts between (see `textsBetween`), and from the
 * start of `to` to `end`. If `to` is in a node of another parent, only the
 * first part if `head` (a move), and nothing if not (a delete). Nothing if
 * `to` comes before `state`.
 */
function partsTo(
  state: TextState,
  index: number,
  to: TextState,
  end: number,
  head: boolean,
) {
  if (to === state) return [{ state, index, length: end - index }];
  const { node } = state;
  const sibling = to.node === node || to.node.parent === node.parent;
  if (!sibling && !head) return undefined;
  const parts: Part[] = [{ state, index, length: state.length - index }];
  if (!sibling) return parts;
  const between = textsBetween(state, to);
  if (!between) return undefined;
  for (const text of between)
    parts.push({ state: text, index: 0, length: text.length });
  parts.push({ state: to, index: 0, length: end });
  return parts;
}

/**
 * The letters that a move (`tag` `6`, `7`, `8`, see `moveOf`) from `first`
 * to `last` (`0`: `first` only) takes, as parts of texts in document order
 * (see `textsBetween`). A move names letters of one text, but another
 * replica may have moved some of them to other texts at the same time
 * (formatting a word splits a Lexical text node, Enter splits a paragraph).
 * Then the range is in parts: from `first` to the end of its text, the whole
 * texts between, and from the start of the text of `last` to `last`.
 *
 * - It takes texts of other nodes only if they are siblings of the node of
 *   `first`: the texts of one paragraph, which a format splits, if they are
 *   children of the paragraph, as Lexical's text nodes are. If `last` is in
 *   a node of another parent (another replica pressed Enter in the range),
 *   it takes the letters from `first` to the end of its text: the ones after
 *   them are where the other replica put them. With paragraphs that have a
 *   text of their own and share a parent, an Enter makes siblings: the move
 *   takes the letters in the next paragraph too.
 * - `7` and `8` name the text of their letters when they were made, the
 *   `sourceKey` of `source`. While `last` is still in it, the move goes on
 *   to its end: it also takes the letters that other replicas typed after
 *   `last` at the same time. Without `last` (`0`, a move of one text, see
 *   `moveTo`: a single letter names `last` too), it goes to the end of the
 *   text that has `first`, wherever that is now: another replica's split
 *   of the source text keeps the letters it moved, and the ones after
 *   `first` there are its own. If `last` is gone, it goes to the end of
 *   the text of `first` while `first` is still in the source text, and is
 *   dropped if not: with no tombstones, where `last` was is not known.
 * - `8` also starts at the start of the source text while `first` is still
 *   in it: it takes what others typed at its start. If `first` is now in
 *   the target text, at or after the target, it starts at the target: the
 *   move was applied already (DocSync can apply a batch again), and the
 *   letters between came with it.
 * - At the author, the letters of a `7` never start their text (all of it
 *   is `8`). If `first` left the source text and starts its text now,
 *   another replica split it right there (formatting the same letters,
 *   Enter at the same place), and the move is dropped, so that it does not
 *   undo what the other replica did.
 *
 * Nothing if `first` is gone (unless `8` and `last` is there: a whole text
 * starts at the start of the text of `last`), if `last` is gone (but see
 * above), or if `last` comes before `first`.
 */
function partsOf(
  doc: Doc,
  tag: 6 | 7 | 8,
  first: string,
  last: string | 0,
  source: string | 0 | undefined,
  sourceKey: string | undefined,
  target: { state: TextState; index: number },
): Part[] | undefined {
  const end = last === 0 ? undefined : indexOf(doc, last);
  // A whole text starts at its start: if another replica deleted `first`,
  // it is the text of `last`.
  const from =
    indexOf(doc, first) ??
    (tag === 8 && end ? { ...end, index: 0 } : undefined);
  if (!from) return undefined;
  const inSource = (at: { state: TextState }) =>
    at.state.key === sourceKey && nodeRef(at.state.node) === source;
  const firstInSource = inSource(from);
  // Without `last`, a `7` or `8` takes one text (see `moveTo`; one letter
  // names `last`): it goes to the end of the text that has `first` now.
  const toEnd = last === 0 ? tag !== 6 : end ? inSource(end) : firstInSource;
  const to = (last === 0 ? from : end) ?? (toEnd ? from : undefined);
  if (!to || (to.state === from.state && to.index < from.index))
    return undefined;
  if (tag === 7 && !firstInSource && from.index === 0) return undefined;
  const { state } = from;
  let index = from.index;
  if (tag === 8 && firstInSource) index = 0;
  // Applied again (DocSync rebases batches that the server may have): it
  // took the letters between the target and `first` with it.
  else if (tag === 8 && from.state === target.state && target.index <= index)
    index = target.index;
  const length = toEnd ? to.state.length : to.index + 1;
  return partsTo(state, index, to.state, length, true);
}

/** No text keys: a node type without texts. */
const NO_KEYS: readonly string[] = [];

/**
 * The non-empty texts between `from` and `to`, two texts of one node or of
 * two siblings, in document order: the texts of a node in the order of its
 * keys, then those of the next sibling. It looks only at the texts of these
 * nodes, never at those of their children: a child is not part of the
 * paragraph's text. Nothing if `to` comes before `from`.
 */
function textsBetween(from: TextState, to: TextState) {
  const defs = from.node.doc["_resolvedNodeDefs"];
  const keysOf = (node: DocNode) => defs.get(node.type)!.textKeys ?? NO_KEYS;
  let node = from.node;
  let keys = keysOf(node);
  let k = keys.indexOf(from.key) + 1;
  if (node === to.node ? keys.indexOf(to.key) < k : !comesAfter(node, to.node))
    return undefined;
  const texts: TextState[] = [];
  for (;;) {
    for (; k < keys.length; k++) {
      const key = keys[k]!;
      if (node === to.node && key === to.key) return texts;
      const value = valueAt(node, key);
      if (value instanceof TextState && value.length > 0) texts.push(value);
    }
    // `to` comes after: `node` has a next sibling.
    node = node.next!;
    keys = keysOf(node);
    k = 0;
  }
}

/**
 * Whether `b` comes after `a`, two different siblings. It walks the
 * siblings between them only, from both sides at once.
 */
function comesAfter(a: DocNode, b: DocNode) {
  let next = a.next;
  let prev = a.prev;
  while (next !== b) {
    if (prev === b) return false;
    next = next?.next;
    prev = prev?.prev;
  }
  return true;
}

/**
 * The move of the letters from `first` to `last` between `prev` and `next`
 * of the text `into`, or to its start if `prev` is `0` (the row names the
 * text, see `insertLetters`). `tag` is `7` if they are the last letters of
 * their text, `from`: the move also takes what other replicas type after
 * `last` at the same time (see `partsOf`), as Enter takes all the letters
 * after the cursor; `8` if they are the whole text, as Backspace at the
 * start of a paragraph. Both name `from`.
 */
function moveOf(
  tag: 6 | 7 | 8,
  into: TextState,
  first: string,
  last: string | 0,
  prev: string | 0,
  next: string | 0,
  from: TextState,
): LettersMoveOperation {
  const node = nodeRef(into.node);
  if (tag === 6) {
    // One letter: `first` only.
    const end = last === first ? 0 : last;
    return prev === 0
      ? [6, first, end, 0, 0, node, into.key]
      : [6, first, end, prev, next];
  }
  const source = nodeRef(from.node);
  return prev === 0
    ? [tag, first, last, 0, 0, node, into.key, source, from.key]
    : [tag, first, last, prev, next, undefined, undefined, source, from.key];
}

/** The tag of a move of letters (see `moveOf`). */
const moveTag = (toEnd: boolean, fromStart: boolean) =>
  toEnd ? (fromStart ? 8 : 7) : 6;

/**
 * Moves `length` letters from `index` of `source` to `target`, where they
 * start at `to` after the move, with their ids. Both nodes are in the
 * document: it records the move, its inverse (a move back) and the changes
 * of both texts. `oneText` (the last letters of `source`) leaves `last` out
 * of the move, not of its inverse: from `first` to the end of the text that
 * has it (see `moveTo`).
 */
function moveLetters(
  source: TextState,
  index: number,
  length: number,
  target: TextState,
  to: number,
  oneText = false,
) {
  const doc = source.node.doc;
  const first = letterAt(source, index);
  // A `7` or `8` of one letter names it as `last` too: without `last`, it
  // is a move of one text (see `partsOf`).
  const last = letterAt(source, index + length - 1);
  // Where they go in the target as it is now, with them.
  const at = source === target && to > index ? to + length : to;
  doc["_operations"][0].push(
    moveOf(
      moveTag(index + length === source.length, index === 0),
      target,
      first,
      oneText ? 0 : last,
      at > 0 ? letterAt(target, at - 1) : 0,
      at < target.length ? letterAt(target, at) : 0,
      source,
    ),
  );
  const inserted = doc["_diff"].inserted;
  const sourceIsNew = inserted.has(source.node.id);
  const targetIsNew = inserted.has(target.node.id);
  // If both nodes are new, the inverse deletes them.
  if (!sourceIsNew || !targetIsNew)
    // Back from the end (or the whole) of the target if they are there after
    // the move. Not from a new target: the letters this transaction puts
    // around them there have no inverse of their own (the node's delete
    // takes them).
    doc["_inverseOperations"][0].push(
      moveOf(
        moveTag(!targetIsNew && at === target.length, at === 0),
        source,
        first,
        last,
        index > 0 ? letterAt(source, index - 1) : 0,
        index + length < source.length ? letterAt(source, index + length) : 0,
        target,
      ),
    );
  if (!sourceIsNew) doc["_diff"].updated.add(source.node.id);
  if (!targetIsNew) doc["_diff"].updated.add(target.node.id);
  let moved = "";
  for (const run of cut(source, index, length)) {
    place(target, to + moved.length, run.text, run.s, run.c);
    moved += run.text;
  }
  addChange(source, [index, moved, ""]);
  addChange(target, [to, "", moved]);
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
   *
   * A move of the last letters of the text with `oneText` takes only the
   * letters of one text: on a replica where another replica moved some of
   * them to other texts at the same time, it moves the letters from the
   * first one to the end of the text that has it now. An editor whose text
   * nodes split a text by format (Lexical) moves the rest of a split this
   * way: the rest of another person's split, in a sibling node, stays there.
   */
  readonly moveTo = (
    index: number,
    length: number,
    target: TextMethods,
    targetIndex: number,
    { oneText = false }: { oneText?: boolean } = {},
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
      if (oneText && index + length !== source.length)
        throw new RangeError(
          "A move of one text takes the last letters of the text.",
        );
      const state = stateOf(targetNode, targetKey);
      // In this text, `targetIndex` is after the letters leave.
      const at =
        state === source && targetIndex > index
          ? targetIndex + length
          : targetIndex;
      checkIndex(state, at, "target index");
      if (length === 0 || (state === source && targetIndex === index)) return;
      moveLetters(source, index, length, state, targetIndex, oneText);
    });
  };

  /**
   * Inserts `nodes` right after this text's node, following its letter at
   * `index`: on a replica where another replica moved that letter to
   * another text (of a node it inserted at the same time, or of another
   * parent), they go right after that text's node instead. An editor whose text nodes split a text by
   * format (Lexical) inserts the new ones this way, so that two people who
   * split the same text at the same time keep the order of its letters.
   * The node must be in the document.
   */
  readonly insertNodesAfter = (index: number, ...nodes: DocNode[]) => {
    const { _node: node, _key: key } = this;
    withTransaction(node.doc, () => {
      if (!isAttached(node))
        throw new Error(
          "Nodes can only follow a letter of a node in the document.",
        );
      const state = stateOf(node, key);
      if (!Number.isInteger(index) || index < 0 || index >= state.length)
        throw outOfRange("index", index, state.length);
      node.doc["_insertRange"](node, "after", nodes, letterAt(state, index));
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
      ordered.push(...insertsOf(state, runs, 0, 0));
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
      if (inverse) inverse.push(...insertsOf(state, runs, 0, 0));
    }
  },

  insert: (doc, operation) => {
    const [, first, , , text] = operation;
    const ids = doc["_nodeIds"]!;
    const s = ids.split(first);
    const c = ids.splitClock;
    // Letters that are here already are left as they are, like nodes: a row
    // with some of them here puts back only the others (`insertMissing`).
    const letters = lettersOf(doc);
    const here = letters.from(s, c);
    if (here && here.c < c + text.length)
      return insertMissing(doc, operation, letters, here, s, c);
    const target = insertTarget(doc, operation);
    if (!target) return;
    // A letter of this session past what it made: another replica has it.
    const last = `${ids.session(s)}.${numberToBase64(c + text.length - 1)}`;
    if (ids.collides(last)) ids.renew();
    insertLetters(target.state, target.index, text, s, c);
  },

  delete: (doc, start, end) => {
    for (const part of rangeOf(doc, start, end) ?? [])
      deleteLetters(part.state, part.index, part.length);
  },

  holder: (doc, id) => find(doc, id)?.run.owner.node,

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
    const [tag, first, last, , , , , source, sourceKey] = operation;
    const target =
      operation[3] === 0
        ? startTarget(doc, 0, operation[5], operation[6])
        : anchorTarget(doc, operation[3], operation[4]);
    if (!target) return;
    // Nothing to move (see `partsOf`): dropped, like a delete.
    const parts = partsOf(doc, tag, first, last, source, sourceKey, target);
    if (!parts) return;
    const { state: into, index: to } = target;
    if (parts.length === 1) {
      const { state, index, length } = parts[0]!;
      let at = to;
      if (state === into) {
        // Into the moved letters, or right before or after them: no change.
        if (at >= index && at <= index + length) return;
        if (at > index) at -= length;
      }
      // Without `last`, it names `first` only again (see `moveTo`).
      return moveLetters(state, index, length, into, at, last === 0);
    }
    // Strictly into a part: dropped. Right before or after one is fine.
    for (const { state, index, length } of parts)
      if (state === into && to > index && to < index + length) return;
    // The parts go one after the other, in order. Moving one can move the
    // next ones in their texts: each is found again by its first letter.
    const firsts = parts.map(({ state, index }) => letterAt(state, index));
    let at = to;
    for (let i = 0; i < parts.length; i++) {
      const { state, index } = indexOf(doc, firsts[i]!)!;
      const { length } = parts[i]!;
      // One before the target in its text moves the target back.
      if (state === into && at > index) at -= length;
      // Already in place, right where the part before ends.
      if (state !== into || index !== at)
        moveLetters(state, index, length, into, at);
      at += length;
    }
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
