import type { Doc, DocNode } from "./main.js";
import { clockAt } from "./idGenerator.js";
import { lowerBound } from "./text/methods.js";
import { idOf } from "./text/runs.js";

// What a step of the undo manager made: the ids of the nodes and letters that
// it inserted. The undo of an insert only says "delete this node". Others can
// have put something in it since then, which is not of the step: with the ids,
// the undo leaves it, and the nodes that it is in.

/**
 * Ids of nodes and letters: `length` ones, from `start` on. A node with an id
 * of a custom generator is alone, without length: a letter can have that id.
 */
export type MadeIds = [start: string, length?: number][];

/** The session of `id` and its clock. */
function partsOf(id: string) {
  const dot = id.lastIndexOf(".");
  return [id.slice(0, dot), clockAt(id, dot)] as const;
}

/** Adds the `length` ids from `id` on to `made`, joined with the last ones. */
function addTo(made: MadeIds, id: string, length: number | undefined) {
  if (length === undefined) return made.push([id]);
  const last = made.at(-1);
  if (last?.[1]) {
    const [session, clock] = partsOf(id);
    const [lastSession, lastClock] = partsOf(last[0]);
    if (lastClock + last[1] === clock && session === lastSession)
      return (last[1] += length);
  }
  return made.push([id, length]);
}

/** Adds `more`, what a step made, to `made`, what the one it joins made. */
export function joinMade(made: MadeIds, more: MadeIds) {
  for (const [id, length] of more) addTo(made, id, length);
}

/** The ids that the transaction of `doc` inserts. */
export function madeIn(doc: Doc) {
  const made: MadeIds = [];
  const length = doc["_compactIds"] ? 1 : undefined;
  for (const row of doc["_operations"][0])
    if (row[0] === 0) for (const [id] of row[1]) addTo(made, id, length);
    else if (row[0] === 4 || row[0] === 7) addTo(made, row[1], row[2].length);
  // What came back in them has no rows.
  for (const [id, size] of doc["_crdt"]?.restored ?? []) addTo(made, id, size);
  return made;
}

/**
 * Notes what is in `node`, which came back in `crdt()`: it came back with it.
 * At once: what the same edit moves there later was seen before.
 */
export function noteRestored(node: DocNode) {
  const { doc } = node;
  const { restored } = doc["_crdt"]!;
  node.descendants().forEach((inner) => {
    restored.set(inner.id, 1);
    for (const key of textKeysOf(inner))
      for (const { s, c, text } of doc["_textEngine"]!.runs(inner, key))
        if (text) restored.set(idOf(doc, { s, c }, 0), text.length);
  });
}

const textKeysOf = ({ doc, type }: DocNode) =>
  doc["_resolvedNodeDefs"].get(type)!.textKeys ?? [];

/** Letters of a text that follow in clock. */
type LettersRun = {
  readonly s: number;
  readonly c: number;
  readonly text: string;
};

/** The clocks from `c` to `end`, without it. */
type Clocks = { c: number; end: number };

/** A part of a text: letters that are all of the step, or all not of it. */
type Part = { isMade: boolean; index: number; size: number };

/** What the step that is undone made, in `doc`. */
export class Made {
  private readonly _doc: Doc;
  /** The clocks of each session, sorted and joined. */
  private readonly _clocks = new Map<number, Clocks[]>();
  /** The nodes with ids of a custom generator. */
  private readonly _ids = new Set<string>();

  constructor(doc: Doc, made: MadeIds) {
    this._doc = doc;
    for (const [id, length] of made) this._add(id, length);
  }

  private _add(id: string, length: number | undefined) {
    if (length === undefined) return this._ids.add(id);
    const ids = this._doc["_nodeIds"];
    // A history of a document with other ids.
    if (!ids) return;
    const s = ids.split(id);
    let c = ids.splitClock;
    let end = c + length;
    let own = this._clocks.get(s);
    if (!own) this._clocks.set(s, (own = []));
    // Joined with the ones that it touches: from `from` to `to`.
    let from = lowerBound(own, c);
    if (from > 0 && own[from - 1]!.end >= c) c = own[--from]!.c;
    let to = from;
    for (; to < own.length && own[to]!.c <= end; to++)
      end = Math.max(end, own[to]!.end);
    return own.splice(from, to - from, { c, end });
  }

  /**
   * How many of the `length` ids from clock `c` of session `s` on are all of
   * the step, or all not of it, and which of both.
   */
  private _next(s: number, c: number, length: number) {
    const own = this._clocks.get(s) ?? [];
    const at = lowerBound(own, c + 1);
    const before = own[at - 1];
    const isMade = before !== undefined && c < before.end;
    const end = isMade ? before.end : (own[at]?.c ?? Infinity);
    return { isMade, size: Math.min(length, end - c) };
  }

  /** The parts of the letters `runs`, the first one at `index` of its text. */
  private _parts(runs: Iterable<LettersRun>, index: number) {
    const parts: Part[] = [];
    for (const { s, c, text } of runs)
      for (let k = 0; k < text.length; ) {
        const { isMade, size } = this._next(s, c + k, text.length - k);
        const last = parts.at(-1);
        if (last?.isMade === isMade) last.size += size;
        else parts.push({ isMade, index, size });
        index += size;
        k += size;
      }
    return parts;
  }

  /**
   * The parts of `runs`, which are at `index` of a text, that the step made:
   * from the last one, so that a delete leaves the others where they were.
   */
  partsIn(runs: Iterable<LettersRun>, index = 0) {
    return this._parts(runs, index)
      .filter(({ isMade }) => isMade)
      .reverse();
  }

  /** Whether the step made the node `id`. */
  has(id: string) {
    if (!this._doc["_compactIds"]) return this._ids.has(id);
    const ids = this._doc["_nodeIds"]!;
    return this._next(ids.split(id), ids.splitClock, 1).isMade;
  }

  /** Whether the step made `node` and all that is in it. */
  private _hasAll(node: DocNode): boolean {
    if (!this.has(node.id)) return false;
    const engine = this._doc["_textEngine"];
    for (const key of textKeysOf(node))
      if (this._parts(engine!.runs(node, key), 0).some((part) => !part.isMade))
        return false;
    for (let child = node.first; child; child = child.next)
      if (!this._hasAll(child)) return false;
    return true;
  }

  /**
   * Takes the letters of the step out of `node`, and the nodes in it that had
   * only such letters. The other nodes stay, for what others put there to be
   * in the same place: a table keeps its cells.
   */
  private _empty(node: DocNode) {
    const engine = this._doc["_textEngine"];
    for (const key of textKeysOf(node)) {
      const text = engine!.methods(node, key);
      for (const { index, size } of this.partsIn(engine!.runs(node, key)))
        text.delete(index, size);
    }
    for (let child = node.first; child; ) {
      const { next } = child;
      const hasLetters = textKeysOf(child).some(
        (key) => this.partsIn(engine!.runs(child!, key)).length > 0,
      );
      if (hasLetters && this._hasAll(child)) child.delete();
      else this._empty(child);
      child = next;
    }
  }

  /**
   * Deletes the nodes from `start` to `end`, siblings, but not what others put
   * in them. Returns whether something stays.
   */
  delete(start: DocNode, end: DocNode) {
    /** The first of the ones to delete before `node`. */
    let first: DocNode | undefined;
    let stays = false;
    for (let node: DocNode | undefined = start; node; ) {
      const next: DocNode | undefined = node === end ? undefined : node.next;
      if (this._hasAll(node)) first ??= node;
      else {
        first?.to(node.prev!).delete();
        first = undefined;
        stays = true;
        this._empty(node);
      }
      node = next;
    }
    first?.to(end).delete();
    return stays;
  }
}
