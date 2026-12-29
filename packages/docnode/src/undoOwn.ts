import type { Doc, DocNode } from "./main.js";

// The undo of an insert deletes what it inserted, and not what others put in
// it since then. An id says who made it: what is in a node, with another session
// than the node, is of others. What this person put there with another session,
// before the document was loaded again, has its own delete in the history, which
// comes first.

/** The index of the session of `id`. */
const sessionOf = (doc: Doc, id: string) => doc["_nodeIds"]!.split(id);

const textKeysOf = ({ doc, type }: DocNode) =>
  doc["_resolvedNodeDefs"].get(type)!.textKeys ?? [];

type LettersRun = { readonly s: number; readonly text: string };

/** The parts of `runs`, at `index` of a text, of session `s`, last one first. */
export function ownParts(runs: Iterable<LettersRun>, s: number, index = 0) {
  const parts: { index: number; size: number }[] = [];
  for (const run of runs) {
    const size = run.text.length;
    if (run.s === s && size > 0) parts.push({ index, size });
    index += size;
  }
  return parts.reverse();
}

/** Whether `node` has something of another session than `s`. */
function hasOthers(node: DocNode, s: number): boolean {
  const { doc } = node;
  if (sessionOf(doc, node.id) !== s) return true;
  for (const key of textKeysOf(node))
    for (const run of doc["_textEngine"]!.runs(node, key))
      if (run.s !== s && run.text) return true;
  for (let child = node.first; child; child = child.next)
    if (hasOthers(child, s)) return true;
  return false;
}

/**
 * Deletes `node`, but not what others put in it: then only the letters of
 * session `s` go, and the nodes in it that had only such letters. The others
 * stay: a table keeps its cells. Returns whether the node stays.
 */
export function deleteOwn(node: DocNode, s: number, isInner = false): boolean {
  const engine = node.doc["_textEngine"];
  const own = textKeysOf(node).flatMap((key) =>
    ownParts(engine!.runs(node, key), s).map((part) => ({ key, ...part })),
  );
  if (!hasOthers(node, s) && (!isInner || own.length > 0)) {
    node.delete();
    return false;
  }
  for (const { key, index, size } of own)
    engine!.methods(node, key).delete(index, size);
  for (let child = node.first; child; ) {
    const { next } = child;
    deleteOwn(child, s, true);
    child = next;
  }
  return true;
}

/**
 * Deletes the nodes from `start` to `end`, siblings (see `deleteOwn`). The ids of
 * a custom generator do not say who made them: all goes.
 */
export function deleteOwnRange(start: DocNode, end: DocNode) {
  if (!start.doc["_compactIds"]) return start.to(end).delete();
  const s = sessionOf(start.doc, start.id);
  let first: DocNode | undefined;
  for (let node: DocNode | undefined = start; node; ) {
    const next: DocNode | undefined = node === end ? undefined : node.next;
    if (!hasOthers(node, s)) first ??= node;
    else {
      first?.to(node.prev!).delete();
      first = undefined;
      deleteOwn(node, s);
    }
    node = next;
  }
  return first?.to(end).delete();
}
