import {
  _INTERNAL_letterId as letterId,
  _INTERNAL_parseLetterId as parseLetterId,
} from "@docukit/docnode/internal";
import {
  isLook,
  isOfNode,
  NO_ATTRS,
  sameAttrs,
  without,
  withOrder,
  type Attrs,
} from "./attrs.js";
import type { Holder } from "./config.js";
import { isList, isRecord } from "./json.js";

// What the letters of a document have (bold, a link, a comment...) is not in
// the letters: a RANGE says it, a key of the root which names them:
//
//   ~a1b2c-: [7, { "f:bold": true }, 0, "k3x.0-", 122, 4, 10]
//
// It is the order of the range, what it gives (`null` to take it out), what it
// names (see below), and its runs: the id of the first letter and how many they
// are. A number in the place of an id is how far the run is from the end of the
// one before. The letters between two runs have it too, unless the length of
// the second one is negative: that one is another piece.
//
// A letter has, for each name (see `Attrs`):
// 1. what the last range that names it says (the largest order);
// 2. or else, between two letters that a range names in one line, what that
//    one says: what somebody types inside a bold word is bold.

/** The range names letters. */
export const LETTERS = 0;
/**
 * As `LETTERS`, and all the ones that its author types from its last run on,
 * until the author types something else and ends it: the document says nothing
 * for each key typed in bold.
 */
export const OPEN = 1;
/** The range names marks: it says what their lines have. */
export const MARKS = 2;

/** Letters with ids one after the other, at `at` in a line. */
export type Run = {
  at: number;
  session: string;
  clock: number;
  length: number;
};

/** Letters that have the same. */
export type Chunk = { text: string; attrs: Attrs };

/** A text in parts, each one of one chunk and of one leaf of it. */
export function partsOf<T extends { text: string }>(
  chunks: readonly Chunk[],
  leaves: readonly T[],
) {
  const parts: { from: number; to: number; has: Attrs; leaf: T }[] = [];
  let [i, k, from] = [0, 0, 0];
  let chunkEnd = chunks[0]?.text.length ?? 0;
  let leafEnd = leaves[0]?.text.length ?? 0;
  for (;;) {
    const [chunk, leaf] = [chunks[i], leaves[k]];
    if (!chunk || !leaf) return parts;
    const to = Math.min(chunkEnd, leafEnd);
    if (from < to) parts.push({ from, to, has: chunk.attrs, leaf });
    from = to;
    if (to === chunkEnd) chunkEnd += chunks[++i]?.text.length ?? 0;
    if (to === leafEnd) leafEnd += leaves[++k]?.text.length ?? 0;
  }
}

export type Range = {
  readonly key: string;
  readonly order: number;
  readonly attrs: Attrs;
  readonly kind: number;
  readonly runs: RangeRun[];
};

type RangeRun = {
  readonly range: Range;
  readonly session: string;
  readonly clock: number;
  readonly end: number;
  /** The same object for the runs of one piece. */
  readonly piece: object;
  /** The largest `end` of the ones before it in its session. */
  max: number;
};

/** Letters of a line that a range gives something to. */
type Cover = { range: Range; from: number; to: number; isNamed: boolean };

/** The first index of `runs` whose clock is `clock` or more. */
function lowerBound(runs: readonly RangeRun[], clock: number) {
  let low = 0;
  let high = runs.length;
  while (low < high) {
    const mid = (low + high) >> 1;
    if (runs[mid]!.clock < clock) low = mid + 1;
    else high = mid;
  }
  return low;
}

/** The ranges of a document, by the letters that they name. */
export class Ranges {
  private readonly _byKey = new Map<string, Range>();
  private readonly _bySession = new Map<string, RangeRun[]>();
  /** What the marks that somebody asked for have. */
  private readonly _marks = new Map<string, Attrs>();
  /** The last letter that was read of each session. */
  private readonly _seen = new Map<string, number>();
  /** The ranges with an END that is hidden (see `readLines`). */
  private readonly _hiding = new Set<string>();
  /** The ones whose author can go on. */
  readonly open = new Set<Range>();
  /** The order of the last one. */
  last = 0;

  constructor(private readonly _props: Holder["additionalState"]) {
    for (const key of _props.keys()) if (isRangeKey(key)) this.load(key);
  }

  /** Whether there is none. */
  get isEmpty() {
    return this._byKey.size === 0;
  }

  /** Sets the value of a range (see `rangeValue`), or deletes it without one. */
  set(key: string, value?: readonly unknown[]) {
    this._props.set(key, value ?? null);
    this.load(key);
  }

  /**
   * Reads a key of the root again. Returns the letters that it named, and that
   * it names now.
   */
  load(key: string) {
    const was = this._byKey.get(key);
    const now = parse(key, this._props.get(key));
    if (was) {
      this._byKey.delete(key);
      this.open.delete(was);
      for (const run of was.runs) this._index(run, false);
    }
    this._hiding.delete(key);
    if (now) {
      this._byKey.set(key, now);
      if (now.kind === OPEN) this.open.add(now);
      if (now.attrs.x) this._hiding.add(key);
      for (const run of now.runs) this._index(run, true);
      this.last = Math.max(this.last, now.order);
    }
    return [was, now].flatMap((range) => {
      const areMarks = range?.kind === MARKS;
      return (range?.runs ?? []).map(({ session, clock, end }) => {
        if (areMarks && end - clock > this._marks.size) this._marks.clear();
        else if (areMarks)
          for (let c = clock; c < end; c++)
            this._marks.delete(letterId(session, c));
        const last = (this._seen.get(session) ?? 0) + 1;
        return { session, clock, end: Math.min(end, last), areMarks };
      });
    });
  }

  /** Puts a run in the ones of its session, by clock, or takes it out. */
  private _index(run: RangeRun, isIn: boolean) {
    let runs = this._bySession.get(run.session);
    if (!runs) this._bySession.set(run.session, (runs = []));
    let at = lowerBound(runs, run.clock);
    if (isIn) runs.splice(at, 0, run);
    else runs.splice((at = runs.indexOf(run, at)), 1);
    for (let i = at; i < runs.length; i++) {
      const before = runs[i - 1];
      const max = before ? Math.max(before.max, before.end) : 0;
      if (i > at && runs[i]!.max === max) break;
      runs[i]!.max = max;
    }
  }

  /** The runs that name a letter of `session` from `clock` to `end`. */
  over(session: string, clock: number, end: number) {
    const runs = this._bySession.get(session) ?? [];
    const found: RangeRun[] = [];
    for (let i = lowerBound(runs, end) - 1; i >= 0; i--) {
      if (runs[i]!.end > clock) found.push(runs[i]!);
      if (runs[i]!.max <= clock) break;
    }
    return found;
  }

  /** A run of letters was read: they are in the document. */
  see(session: string, last: number) {
    if ((this._seen.get(session) ?? -1) < last) this._seen.set(session, last);
  }

  /** What the line of a mark has (see `Attrs`). */
  ofMark(id: string): Attrs {
    let attrs = this._marks.get(id);
    if (!attrs) {
      const [session, clock] = parseLetterId(id);
      const covers = this.over(session, clock, clock + 1)
        .filter(({ range }) => range.kind === MARKS)
        .map(({ range }) => ({ range, from: 0, to: 1, isNamed: true }));
      attrs = attrsOf(covers);
      this._marks.set(id, attrs);
    }
    return attrs;
  }

  /** The ranges with an END that is hidden, the oldest one first. */
  hiding() {
    return [...this._hiding]
      .flatMap((key) => this._byKey.get(key) ?? [])
      .sort((a, b) => a.order - b.order);
  }

  /** How many there are. */
  get hidingCount() {
    return this._hiding.size;
  }

  /** Whether the mark is the end of a line that goes on (see `readLines`). */
  isHidden(id: string) {
    return this._hiding.size > 0 && this.ofMark(id).x === true;
  }

  /** The letters of a line, in parts that have the same. */
  chunksOf(text: string, runs: readonly Run[]): Chunk[] {
    if (text === "") return [];
    const covers = this._coversOf(runs);
    if (covers.length === 0) return [{ text, attrs: NO_ATTRS }];
    covers.sort((a, b) => a.from - b.from);
    const chunks: Chunk[] = [];
    let active: Cover[] = [];
    let next = 0;
    for (let at = 0; at < text.length; ) {
      active = active.filter(({ to }) => to > at);
      while (next < covers.length && covers[next]!.from <= at)
        active.push(covers[next++]!);
      let to = covers[next]?.from ?? text.length;
      for (const cover of active) to = Math.min(to, cover.to);
      push(chunks, text.slice(at, to), attrsOf(active));
      at = to;
    }
    return chunks;
  }

  private _coversOf(runs: readonly Run[]) {
    const covers: Cover[] = [];
    // What each piece has between its first and last letters in the line.
    const pieces = new Map<object, Cover>();
    for (const { at, session, clock, length } of runs)
      for (const own of this.over(session, clock, clock + length)) {
        const { range, piece } = own;
        if (range.kind === MARKS) continue;
        const from = at + Math.max(0, own.clock - clock);
        const to = at + Math.min(length, own.end - clock);
        covers.push({ range, from, to, isNamed: true });
        const all = pieces.get(piece);
        if (all) {
          all.from = Math.min(all.from, from);
          all.to = Math.max(all.to, to);
        } else pieces.set(piece, { range, from, to, isNamed: false });
      }
    covers.push(...pieces.values());
    return covers;
  }
}

export const isRangeKey = (key: string) => key.startsWith("~");

/** What some letters have: all of `covers` are of ranges that have them. */
function attrsOf(covers: readonly Cover[]): Attrs {
  if (covers.length === 0) return NO_ATTRS;
  const attrs: Record<string, unknown> = {};
  const inOrder = [...covers].sort(
    (a, b) =>
      Number(a.isNamed) - Number(b.isNamed) ||
      a.range.order - b.range.order ||
      (a.range.key < b.range.key ? -1 : 1),
  );
  for (const { range, isNamed } of inOrder)
    for (const name in range.attrs)
      if (isNamed || !isOfNode(name)) attrs[name] = range.attrs[name];
  return withOrder(without(attrs, (name) => attrs[name] === null));
}

/** Adds letters to the parts of a line. A line break has no look. */
function push(chunks: Chunk[], text: string, attrs: Attrs) {
  if (text.includes("\n")) {
    const plain = without(attrs, isLook);
    if (plain !== attrs) {
      for (const part of text.split(/(\n)/))
        if (part) join(chunks, part, part === "\n" ? plain : attrs);
      return;
    }
  }
  join(chunks, text, attrs);
}

function join(chunks: Chunk[], text: string, attrs: Attrs) {
  const last = chunks.at(-1);
  if (last && sameAttrs(last.attrs, attrs)) last.text += text;
  else chunks.push({ text, attrs });
}

/** No document has a line of this many letters: something else wrote that. */
const MAX_LENGTH = 2 ** 24;

/** Reads the value of a range. */
function parse(key: string, value: unknown): Range | undefined {
  if (!isList(value)) return undefined;
  const [order, attrs, kind, ...rest] = value;
  if (typeof order !== "number" || typeof kind !== "number" || !isRecord(attrs))
    return undefined;
  const range: Range = { key, order, attrs, kind, runs: [] };
  let session = "";
  let end = 0;
  let piece = {};
  for (let i = 0; i < rest.length; i += 2) {
    const first = rest[i];
    const length = Number(rest[i + 1]);
    let clock = end + Number(first);
    if (typeof first === "string") [session, clock] = parseLetterId(first);
    if (!Number.isSafeInteger(clock) || !Number.isInteger(length))
      return undefined;
    if (clock < 0 || Math.abs(length) > MAX_LENGTH) return undefined;
    if (length < 0) piece = {};
    const isOpen = kind === OPEN && i === rest.length - 2;
    end = clock + Math.abs(length);
    range.runs.push({
      range,
      session,
      clock,
      end: isOpen ? Infinity : end,
      piece,
      max: 0,
    });
  }
  return range;
}

/** The value of a range that names `pieces`, each one some runs. */
export function rangeValue(
  order: number,
  attrs: Attrs,
  kind: number,
  pieces: readonly (readonly Omit<Run, "at">[])[],
): unknown[] {
  const value: unknown[] = [order, attrs, kind];
  let last: string | undefined;
  let end = 0;
  for (const [i, runs] of pieces.entries())
    for (const [k, { session, clock, length }] of runs.entries()) {
      // Marks need no pieces: they are not in the letters of a line.
      const isPiece = i > 0 && k === 0 && kind !== MARKS;
      value.push(
        session === last ? clock - end : letterId(session, clock),
        isPiece ? -length : length,
      );
      last = session;
      end = clock + length;
    }
  return value;
}
