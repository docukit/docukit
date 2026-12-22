import type { Doc, DocNode } from "../main.js";
import { numberToBase64 } from "../idGenerator.js";
import { lowerBound, valueAt } from "./methods.js";
import type { Leaf, TextTree } from "./tree.js";

// What the texts of both modes do the same with their runs of letters (see
// `../modes/ordered/text.ts` and `../modes/crdt/text.ts`). Where a letter
// goes, and how a move or a delete lands, is each mode's own.

/**
 * Letters of one session with consecutive clocks, the first at `c`. In
 * `crdt()` a run can be a mark of `gone` deleted letters, with no text.
 */
type RunLike<R> = {
  s: number;
  c: number;
  text: string;
  gone?: number;
  leaf: Leaf<R> | undefined;
};

/** A text: its runs in order, and its saved cursor. */
type TextLike<R extends RunLike<R>> = {
  readonly node: DocNode;
  readonly tree: TextTree<R>;
  /** The run of the saved cursor, and the letters before it. */
  at: R | undefined;
  before: number;
  /** The text, until it changes. */
  cached: string | undefined;
};

/** How many clocks a run has, also if it is a mark. */
export const sizeOf = (run: { text: string; gone?: number }) =>
  run.text.length || run.gone!;

/** Whether `run` has the letter at clock `c` of session `s`. */
const hasLetter = (
  run: { s: number; c: number; text: string; gone?: number } | undefined,
  s: number,
  c: number,
) => run?.s === s && c >= run.c && c < run.c + sizeOf(run);

/**
 * The runs of the document's texts by session, each sorted by clock, to find
 * the letter of an id (like Yjs's `findIndexSS`). It has the texts of the
 * nodes in the document only, and in `crdt()` the hidden ones.
 */
export class Letters<R extends RunLike<R>> {
  private readonly _sessions: Map<number, R[]>;
  /** The run `find` found last. */
  private _last: R | undefined;

  /** The runs of each session, sorted by clock. */
  private constructor(sessions: Map<number, R[]>) {
    this._sessions = sessions;
  }

  /** Adds a run whose letters are not here yet. */
  add(run: R) {
    let runs = this._sessions.get(run.s);
    if (!runs) this._sessions.set(run.s, (runs = []));
    // A run of a new letter comes after the others of its session.
    if (runs.length === 0 || runs[runs.length - 1]!.c < run.c) runs.push(run);
    else runs.splice(lowerBound(runs, run.c), 0, run);
  }

  remove(run: R) {
    const runs = this._sessions.get(run.s)!;
    runs.splice(lowerBound(runs, run.c), 1);
    if (this._last === run) this._last = undefined;
  }

  /** The run that has the letter at clock `c` of session `s`. */
  find(s: number, c: number) {
    if (hasLetter(this._last, s, c)) return this._last;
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
    if (!hasLetter(run, s, c)) return undefined;
    this._last = run;
    return run;
  }

  /** The first run of session `s` with a letter at clock `c` or after it. */
  from(s: number, c: number) {
    // The run `find` or this found last, if it has that letter (as `find`).
    if (hasLetter(this._last, s, c)) return this._last;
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

  /**
   * The letters of the texts of `doc`'s nodes, those that `isState` says
   * are texts of its mode, and of the texts `more`.
   */
  static of<R extends RunLike<R>>(
    doc: Doc,
    isState: (value: unknown) => value is TextLike<R>,
    more: Iterable<TextLike<R>> = [],
  ) {
    const states = [...more];
    for (const node of doc["_nodeMap"].values())
      for (const key of doc["_resolvedNodeDefs"].get(node.type)!.textKeys ??
        []) {
        const state = valueAt(node, key);
        if (isState(state)) states.push(state);
      }
    const sessions = new Map<number, R[]>();
    for (const state of states)
      for (const run of state.tree.runs()) {
        let runs = sessions.get(run.s);
        if (!runs) sessions.set(run.s, (runs = []));
        runs.push(run);
      }
    for (const runs of sessions.values()) runs.sort((a, b) => a.c - b.c);
    return new Letters(sessions);
  }
}

/** The string of a text. */
export function textOf<R extends RunLike<R>>(state: TextLike<R>) {
  if (state.cached !== undefined) return state.cached;
  let text = "";
  for (const run of state.tree.runs()) text += run.text;
  return (state.cached = text);
}

/** The run with the letter at `index` of the text, which it sets as cursor. */
export function seek<R extends RunLike<R>>(state: TextLike<R>, index: number) {
  const at = state.at;
  if (at && index >= state.before && index < state.before + at.text.length)
    return at;
  const run = state.tree.find(index);
  state.at = run;
  state.before = state.tree.before;
  return run;
}

/** How many letters of the text are before `run`, which it sets as cursor. */
export function startOf<R extends RunLike<R>>(state: TextLike<R>, run: R) {
  const before = state.tree.startOf(run);
  state.at = run;
  state.before = before;
  return before;
}

/** The code unit of the letter at `index` of the text. */
export function codeAt<R extends RunLike<R>>(
  state: TextLike<R>,
  index: number,
) {
  const run = seek(state, index);
  return run.text.charCodeAt(index - state.before);
}

/** The id of the letter `offset` of a run. */
export const idOf = (doc: Doc, run: { s: number; c: number }, offset: number) =>
  `${doc["_nodeIds"]!.session(run.s)}.${numberToBase64(run.c + offset)}`;

/** The id of the letter at `index` of the text. */
export function letterAt<R extends RunLike<R>>(
  state: TextLike<R>,
  index: number,
) {
  const run = seek(state, index);
  return idOf(state.node.doc, run, index - state.before);
}
