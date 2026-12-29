import type { Doc, DocNode } from "./main.js";
import type { DocDraft } from "./operations.js";

// The undo of an insert deletes what it inserted, and not what was there before
// or what others put in it since then. An id says who made it and when: in a
// node that the step inserted, only what has the session of the node, from the
// first id of the step on, is of the step. What this person put there with
// another session, before the document was loaded again, has its own delete in
// the history, which comes first.

/** The first id that a step inserted: its session and its clock. */
export type First = { readonly s: number; readonly c: number };

const nameOf = (doc: Doc, id: string): First => {
  const ids = doc["_nodeIds"]!;
  return { s: ids.split(id), c: ids.splitClock };
};

/** The first of the ids `id` and `other`. */
export const firstId = (doc: Doc, id: string, other: string | undefined) =>
  other !== undefined && nameOf(doc, other).c <= nameOf(doc, id).c ? other : id;

/** The first id that the operations of an edit of this person insert. */
export function firstOf(doc: Doc, [rows]: DocDraft) {
  if (!doc["_compactIds"]) return undefined;
  let first: string | undefined;
  for (const row of rows)
    if (row[0] === 0)
      for (const [id] of row[1]) first = firstId(doc, id, first);
    else if (row[0] === 4 || row[0] === 7) first = firstId(doc, row[1], first);
  return first;
}

/** What an undo takes out: with `first`, not what is older. */
export class Undone {
  private readonly _first?: First;

  constructor(doc: Doc, first: string | undefined) {
    if (first !== undefined && doc["_compactIds"])
      this._first = nameOf(doc, first);
  }

  /** How many of the ids of session `s` from clock `c` on are older. */
  private _olderAt(s: number, c: number) {
    return this._first?.s === s ? this._first.c - c : 0;
  }

  /** The parts of `runs`, at `index` of a text, to delete, last one first. */
  partsIn(
    runs: Iterable<{
      readonly s: number;
      readonly c: number;
      readonly text: string;
    }>,
    session: number,
    index = 0,
  ) {
    const parts: { index: number; size: number }[] = [];
    for (const { s, c, text } of runs) {
      const older = Math.max(0, this._olderAt(s, c));
      if (s === session && older < text.length)
        parts.push({ index: index + older, size: text.length - older });
      index += text.length;
    }
    return parts.reverse();
  }

  /** Whether `node` has something that stays. */
  private _keeps(node: DocNode, session: number): boolean {
    const { doc } = node;
    const { s, c } = nameOf(doc, node.id);
    if (s !== session || this._olderAt(s, c) > 0) return true;
    for (const key of textKeysOf(node))
      for (const run of doc["_textEngine"]!.runs(node, key))
        if (run.text && (run.s !== session || this._olderAt(run.s, run.c) > 0))
          return true;
    for (let child = node.first; child; child = child.next)
      if (this._keeps(child, session)) return true;
    return false;
  }

  /**
   * Deletes `node`, if nothing in it stays. Else only the letters of the step go,
   * and the nodes in it that had only such letters. The others stay: a table
   * keeps its cells. Returns whether the node stays.
   */
  delete(node: DocNode, session: number, isInner = false) {
    const engine = node.doc["_textEngine"];
    const own = textKeysOf(node).flatMap((key) =>
      this.partsIn(engine!.runs(node, key), session).map((part) => ({
        key,
        ...part,
      })),
    );
    if (!this._keeps(node, session) && (!isInner || own.length > 0)) {
      node.delete();
      return false;
    }
    for (const { key, index, size } of own)
      engine!.methods(node, key).delete(index, size);
    for (let child = node.first; child; ) {
      const { next } = child;
      this.delete(child, session, true);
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
    const { s } = nameOf(start.doc, start.id);
    let first: DocNode | undefined;
    for (let node: DocNode | undefined = start; node; ) {
      const next: DocNode | undefined = node === end ? undefined : node.next;
      if (!this._keeps(node, s)) first ??= node;
      else {
        first?.to(node.prev!).delete();
        first = undefined;
        this.delete(node, s);
      }
      node = next;
    }
    return first?.to(end).delete();
  }
}

const textKeysOf = ({ doc, type }: DocNode) =>
  doc["_resolvedNodeDefs"].get(type)!.textKeys ?? [];
