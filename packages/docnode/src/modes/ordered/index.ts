import type { Doc, DocNode } from "../../main.js";
import { Mode, type ModeEngine } from "../mode.js";
import type { OrderedOperation } from "../../operations.js";
import { decodeOperations, encodeOperations } from "../../wire.js";

/**
 * The nodes from `startId` to `endId` (`0`: `startId` alone), if the last one
 * is the first one or a later sibling of it. Else there is no such range, and
 * the operation does nothing: THE RANGE RULE (see `applyRows`). It is
 * checked before anything changes: an error would undo the operations before
 * it too (see `withTransaction`).
 */
function nodesBetween(doc: Doc, startId: string, endId: string | 0) {
  const start = doc.getNodeById(startId);
  const end = doc.getNodeById(endId || startId);
  if (!start?.parent) return undefined;
  const nodes = new Set<DocNode>();
  for (let node: DocNode | undefined = start; node; node = node.next) {
    nodes.add(node);
    if (node === end) return { start, end, nodes };
  }
  return undefined;
}

/**
 * Applies the ordered operations of a batch, in order, right on the document:
 * the server already put every batch in one order (see `ordered`).
 *
 * THE RANGE RULE: an operation with a range (a delete or a move, of nodes or
 * of letters) applies to all of it, or does nothing.
 *
 * - Nodes (`1`, `2`): `end` is `start`, or a later sibling of it.
 * - Letters (`5`, `6`): `end` is `start`, or after it in the same parent, which
 *   is a `text()`. For a move, the one it says (`oldParent`), where a `start`
 *   of `0` is the start of that text, and an `end` of `0` is its end.
 *
 * A range has what is between its ends when the operation is applied.
 *
 * Other replicas can break a range before the operation arrives: they move
 * one end to another parent, or split the text (Enter, a format). The
 * operation then does nothing, and the rest of the batch applies. A range
 * never goes over several parents or several texts, not even over those of
 * sibling nodes: DocNode does not know that they were one, and moving the
 * pieces left texts in another order.
 */
function applyRows(doc: Doc, ordered: readonly OrderedOperation[]) {
  // Up to the length it has now, like `forEach`: an abort applies the inverse
  // batch, and applying it adds to that same batch.
  const length = ordered.length;
  const text = doc["_textEngine"];
  for (let index = 0; index < length; index++) {
    const operation = ordered[index]!;
    switch (operation[0]) {
      case 0:
        // Deleting or moving a missing node skips that operation and keeps
        // applying the batch. Inserting a node that already exists is treated
        // the same way: the intent is already satisfied. Undo steps depend on
        // this when an excluded change restored the node first.
        const list = operation[1];
        const nodes: DocNode[] = [];
        for (const entry of list) {
          if (!doc.getNodeById(entry[0]))
            nodes.push(doc["_insertedNode"](entry[0], entry[1]));
        }
        if (nodes.length === 0) break;
        const prev = operation[3] ? doc.getNodeById(operation[3]) : undefined;
        if (prev) {
          doc["_insertRange"](prev, "after", nodes);
          break;
        }
        const next = operation[4] ? doc.getNodeById(operation[4]) : undefined;
        if (next) {
          doc["_insertRange"](next, "before", nodes);
          break;
        }
        const parent = operation[2] ? doc.getNodeById(operation[2]) : doc.root;
        if (parent) doc["_insertRange"](parent, "append", nodes);
        break;
      case 1:
        const deleted = nodesBetween(doc, operation[1], operation[2]);
        if (deleted) deleted.start.to(deleted.end).delete();
        break;
      case 2:
        const moved = nodesBetween(doc, operation[1], operation[2]);
        if (!moved) break;
        const range = moved.start.to(moved.end);
        // A move is a delete plus an insert. Like an insert, it is dropped
        // when its new parent was deleted by a concurrent change, so the range
        // ends up deleted. Otherwise an anchor deleted concurrently falls back
        // to the next one: previous sibling, next sibling, then the parent.
        const parentNode = operation[3]
          ? doc.getNodeById(operation[3])
          : doc.root;
        const prevNode = operation[4]
          ? doc.getNodeById(operation[4])
          : undefined;
        const nextNode = operation[5]
          ? doc.getNodeById(operation[5])
          : undefined;
        if (!parentNode) {
          range.delete();
          break;
        }
        const target = prevNode ?? nextNode ?? parentNode;
        // Not into itself: another replica moved the target into the range.
        if (
          moved.nodes.has(target) ||
          target.ancestors().find((node) => moved.nodes.has(node))
        )
          break;
        if (prevNode) range.move(prevNode, "after");
        else if (nextNode) range.move(nextNode, "before");
        else range.move(parentNode, "append");
        break;
      case 4:
      case 5:
      case 6:
        // With `text()` only: see `letters.ts`. Its engine, not that of a
        // mode with texts of its own, which never applies these rows.
        text?.applyLetters!(doc, operation);
        break;
    }
  }
}

/** What `ordered()` does (see `Mode`). */
const engine: ModeEngine = {
  encode: encodeOperations,
  decode: decodeOperations,
  applyRows,
};

/**
 * The mode where a server puts the operations of all replicas in one order,
 * and every replica applies them in that order, right on the document:
 * nothing is transformed against other operations.
 *
 * ```ts
 * const doc = new Doc({ ...config, mode: ordered() });
 * ```
 *
 * Every replica of a document must use the same mode.
 */
export const ordered = () => new Mode(engine);
