import { numberToBase64 } from "./idGenerator.js";
import type { Doc, DocNode } from "./main.js";

// The undo of an insert deletes what its step inserted, and not what was there
// before or what others put in it since then. The ids say which is which: what
// a step inserted has, in each session, the ids from its first one on, and the
// next ones are of steps that were undone before it.

/**
 * The first clock that a step inserted, by the index of its session. A step
 * that goes on after the document is loaded again has several sessions.
 */
export type Starts = Map<number, number>;

function addStart(starts: Starts, s: number, c: number) {
  if (s >= 0 && c < (starts.get(s) ?? Infinity)) starts.set(s, c);
}

/** What the edit of `doc` that commits now inserted, if it is a new step. */
export function startsOf(doc: Doc, isStep: boolean): Starts | undefined {
  const ids = doc["_nodeIds"];
  if (!ids) return undefined;
  const first = ids["_committed"];
  ids["_committed"] = ids["_made"];
  if (!isStep) return undefined;
  const starts: Starts = new Map();
  const add = (id: string) => {
    const s = ids.split(id);
    addStart(starts, s, ids.splitClock);
    return s === ids["_index"] && ids.splitClock >= first;
  };
  for (const row of doc["_operations"][0])
    if (row[0] === 4 || row[0] === 7) add(row[1]);
    else if (row[0] === 0)
      for (const [id] of row[1]) {
        // One that comes back does it with its letters, which can be of others.
        const isNew = doc["_compactIds"] && add(id);
        const node = isNew ? undefined : doc.getNodeById(id);
        if (node)
          for (const key of textKeysOf(node))
            for (const { s, c } of doc["_textEngine"]!.runs(node, key))
              addStart(starts, s, c);
      }
  return starts;
}

/** Adds `more`, of an edit that goes on with the step of `starts`. */
export const joinStarts = (starts: Starts, more: Starts) =>
  more.forEach((c, s) => addStart(starts, s, c));

export const encodeStarts = (doc: Doc, starts: Starts) =>
  [...starts].map(
    ([s, c]) => `${doc["_nodeIds"]!.session(s)}.${numberToBase64(c)}`,
  );

export function decodeStarts(doc: Doc, starts: readonly string[]) {
  const ids = doc["_nodeIds"];
  return ids && new Map(starts.map((id) => [ids.split(id), ids.splitClock]));
}

/** What the step that is undone inserted. */
export class Undone {
  /** The nodes that it deletes, in `crdt()`. */
  readonly gone = new Set<string>();

  constructor(private readonly _starts: Starts) {}

  /**
   * How many of the `size` ids of session `s` from clock `c` on are not of it.
   * An id of a custom generator, without a session, does not say: none.
   */
  others(s: number, c: number, size: number) {
    if (s < 0) return 0;
    return Math.min(size, Math.max(0, (this._starts.get(s) ?? Infinity) - c));
  }

  /** The parts of `runs`, at `index` of a text, to delete, last one first. */
  partsIn(
    runs: Iterable<{
      readonly s: number;
      readonly c: number;
      readonly text: string;
    }>,
    index = 0,
  ) {
    const parts: { index: number; size: number }[] = [];
    for (const { s, c, text } of runs) {
      const others = this.others(s, c, text.length);
      if (others < text.length)
        parts.push({ index: index + others, size: text.length - others });
      index += text.length;
    }
    return parts.reverse();
  }

  /** Whether `node` has something that stays. */
  private _keeps(node: DocNode): boolean {
    const { doc, id } = node;
    const ids = doc["_nodeIds"]!;
    if (this.others(ids.split(id), ids.splitClock, 1)) return true;
    for (const key of textKeysOf(node))
      for (const { s, c, text } of doc["_textEngine"]!.runs(node, key))
        if (this.others(s, c, text.length)) return true;
    for (let child = node.first; child; child = child.next)
      if (this._keeps(child)) return true;
    return false;
  }

  /**
   * Deletes `node`, if nothing in it stays. Else only the letters of the step go,
   * and the nodes in it that had only such letters. The others stay: a table
   * keeps its cells. Returns whether the node stays.
   */
  delete(node: DocNode, isInner = false) {
    const engine = node.doc["_textEngine"];
    const own = textKeysOf(node).flatMap((key) =>
      this.partsIn(engine!.runs(node, key)).map((part) => ({ key, ...part })),
    );
    if (!this._keeps(node) && (!isInner || own.length > 0)) {
      node.delete();
      return false;
    }
    for (const { key, index, size } of own)
      engine!.methods(node, key).delete(index, size);
    for (let child = node.first; child; ) {
      const { next } = child;
      this.delete(child, true);
      child = next;
    }
    return true;
  }

  /**
   * Deletes the nodes from `start` to `end`, siblings. The ids of a custom
   * generator do not say who made them: all goes.
   */
  deleteRange(start: DocNode, end: DocNode) {
    if (!start.doc["_compactIds"]) return start.to(end).delete();
    let first: DocNode | undefined;
    for (let node: DocNode | undefined = start; node; ) {
      const next: DocNode | undefined = node === end ? undefined : node.next;
      if (!this._keeps(node)) first ??= node;
      else {
        first?.to(node.prev!).delete();
        first = undefined;
        this.delete(node);
      }
      node = next;
    }
    return first?.to(end).delete();
  }
}

const textKeysOf = ({ doc, type }: DocNode) =>
  doc["_resolvedNodeDefs"].get(type)!.textKeys ?? [];
