import type { Doc, DocNode } from "../../main.js";
import type { Undone } from "../../undoOwn.js";
import { Mode, type ModeEngine } from "../mode.js";
import {
  addMovedInto,
  changeEvent,
  copyInsertedToDiff,
  hasChanges,
  isAllNew,
  mergeDrafts,
  parseStateKey,
  patchOf,
  stateKeyToJson,
  type DraftOperations,
  type DocOperation,
  type OrderedOperation,
} from "../../operations.js";
import type { JsonDoc } from "../../types.js";
import {
  detachRange,
  equalJson,
  freezeInDev,
  isObjectEmpty,
  nextIn,
  withTransaction,
} from "../../utils.js";
import { decodeOperations, encodeOperations } from "../../wire.js";
import { applyLetters } from "./letters.js";
import { orderedTexts } from "./text.js";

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
function applyRows(
  doc: Doc,
  ordered: readonly OrderedOperation[],
  undone: Undone | undefined,
) {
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
        if (!deleted) break;
        if (undone) undone.deleteRange(deleted.start, deleted.end);
        else deleted.start.to(deleted.end).delete();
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
          // An undo or a redo leaves it where it is, if it did not insert all of
          // it: the step can have moved some nodes and deleted one of them.
          const isBack = doc.undoManager["_popped"] !== undefined;
          const { inserted } = doc["_diff"];
          if (!isBack || [...moved.nodes].every(({ id }) => inserted.has(id)))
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
        if (text) applyLetters(doc, operation, undone);
        break;
    }
  }
}

/** Applies the operations of a batch: its rows in order, then its state patch. */
function applyDraft(doc: Doc, operations: DraftOperations, undone?: Undone) {
  applyRows(doc, operations[0], undone);
  // Apply state patch
  const toApplyStatePatch = operations[1];
  const currentStatePatch = doc["_operations"][1];
  const currentInverseStatePatch = doc["_inverseOperations"][1];
  for (const [id, state] of toApplyStatePatch) {
    const node = doc.getNodeById(id);
    if (!node) continue;
    const insertedInSameTransaction = doc["_diff"].inserted.has(id);
    const textKeys = doc["_resolvedNodeDefs"].get(node.type)!.textKeys;
    for (const key in state) {
      // A text changes only through its letters (see `modes/ordered/text.ts`).
      if (textKeys?.includes(key)) continue;
      const value = state[key]!;
      // The state of a node inserted in this transaction is part of its
      // creation and needs no inverse: the inverse operation is a delete.
      if (!insertedInSameTransaction) {
        const current = stateKeyToJson(node, key);
        // A value already in place is treated as applied, like an insert of
        // an existing node. It changes nothing and needs no inverse.
        if (equalJson(current, value)) continue;
        doc["_diff"].updated.add(id);
        // The first inverse of a key in the transaction wins, even `null`.
        const inverse = patchOf(currentInverseStatePatch, id);
        if (inverse[key] === undefined) inverse[key] = current;
      }
      patchOf(currentStatePatch, id)[key] = value;
      // The value is the batch's: frozen, like a value set here.
      node["_values"]()[key] = freezeInDev(parseStateKey(node, key, value));
    }
  }
}

/** Ends the transaction of `doc` (see `ModeEngine.commit`). */
function commit(doc: Doc, isForced: boolean) {
  if (!isForced && !hasChanges(doc)) return;
  const normalize = () => {
    for (const listener of doc["_normalizeListeners"])
      listener({ diff: doc["_diff"] });
  };
  try {
    doc["_lifeCycleStage"] = "normalize";
    normalize();
    if (doc["_strictMode"]) {
      doc["_lifeCycleStage"] = "normalize2";
      normalize();
    }
  } catch (error) {
    // Back from the second pass, where nothing can change the document.
    doc["_lifeCycleStage"] = "normalize";
    doc.abort();
    throw error;
  }
  if (!hasChanges(doc)) return;
  // Inverses are recorded in order, normalize listeners included, and undo
  // the transaction in the reverse order (push + reverse is faster than
  // unshift): `abort` before this reverses a copy.
  doc["_inverseOperations"][0].reverse();
  doc["_lifeCycleStage"] = "change";
  // The undo manager first: change listeners may ask it what it can undo.
  doc["_undoListener"]?.(doc["_transactionFlags"]);
  const listeners = doc["_changeListeners"];
  if (listeners.size === 0) return;
  const event = changeEvent(doc);
  for (const listener of listeners) listener(event);
}

/** Puts back what the transaction changed (see `ModeEngine.abort`). */
function abort(doc: Doc) {
  // A copy, in the order that undoes them (see `commit`): applying them
  // records new inverses, which must not change what it reads.
  const [ordered, patch] = doc["_inverseOperations"];
  doc["_mode"].applyDraft(doc, [ordered.slice().reverse(), new Map(patch)]);
}

/** Loads a stored document (see `Doc.fromJSON`). */
function load(doc: Doc, json: JsonDoc) {
  withTransaction(doc, () => {
    // A type that is not registered throws first.
    const [rootType] = json;
    doc["_storedNode"](doc.root.id, rootType, -1, 0);
    // `crdt()` always writes this column, which `ordered()` would lose.
    if (json[12] !== undefined)
      throw new Error(
        "A stored document of crdt() does not load in ordered(): every copy of a document must use the same mode.",
      );
    doc["_readJson"](json);
  });
  doc.forceCommit();
}

/**
 * Writes the insert of `nodes` into `parent`, after `prev` and before
 * `next`, with their descendants. New nodes and their texts' letters take
 * their ids as their rows are written, so that a batch counts them in that
 * order (see `wire.ts`). A node with children ends its row, and the rows of
 * its descendants follow it: new nodes take their ids in the order of the
 * tree, the order a stored document lists them in, where they make one run
 * of ids (see `IdsWriter`). With one row for all the paragraphs of a paste
 * and then one for the children of each, a stored document had a run for
 * every node.
 */
function insertRows(
  doc: Doc,
  nodes: readonly DocNode[],
  parent: DocNode,
  prev: DocNode | undefined,
  next: DocNode | undefined,
) {
  // A node that this transaction deleted and inserts again is as if it moved
  // from a parent that is not new.
  const { deleted } = doc["_diff"];
  const deletedNew = doc["_deletedNew"];
  if (
    (deleted.size > 0 || deletedNew) &&
    nodes.some((node) => {
      const id = node["_id"] ?? "";
      return deleted.has(id) || deletedNew?.has(id);
    })
  )
    addMovedInto(parent, doc.root);
  // A new parent is deleted as a whole: its children need no undo.
  const undo = !isAllNew(parent);
  for (let start = 0; start < nodes.length; ) {
    let end = start;
    while (end < nodes.length - 1 && !nodes[end]!.first) end++;
    const written: [string, string][] = [];
    for (let k = start; k <= end; k++) {
      const node = nodes[k]!;
      node["_takeId"]();
      written.push([node.id, node.type]);
    }
    doc["_operations"][0].push([
      0,
      written,
      parent === doc.root ? 0 : parent.id,
      prev?.id ?? 0,
      next?.id ?? 0,
    ]);
    const last = nodes[end]!;
    // A delete for each row, as a replica that applies the rows has.
    if (undo)
      doc["_inverseOperations"][0].push([
        1,
        nodes[start]!.id,
        end > start ? last.id : 0,
      ]);
    // After the row: the inserts of its texts' letters follow it.
    for (let k = start; k <= end; k++) copyInsertedToDiff(nodes[k]!);
    if (last.first) {
      const children: DocNode[] = [];
      for (
        let child: DocNode | undefined = last.first;
        child;
        child = child.next
      )
        children.push(child);
      insertRows(doc, children, last, undefined, undefined);
    }
    prev = last;
    start = end + 1;
  }
}

/** Writes the delete of the nodes from `startNode` to `endNode`. */
function deleteRows(doc: Doc, startNode: DocNode, endNode: DocNode) {
  const operations = doc["_operations"][0];
  const inverseOperations = doc["_inverseOperations"][0];
  const tempInverseOperations: DocOperation[] = [];
  const parent = startNode.parent!;

  operations.push([1, startNode.id, startNode !== endNode ? endNode.id : 0]);
  const jsonNodes: [string, string][] = [];
  startNode.to(endNode).forEach((node) => {
    jsonNodes.push([node.id, node.type]);
    copyDeletedToDiff(node);
  });
  // A new parent is deleted as a whole: its children need no undo.
  const shouldAddToInverseOps = !isAllNew(parent);
  if (shouldAddToInverseOps) {
    tempInverseOperations.push([
      0,
      jsonNodes,
      parent === doc.root ? 0 : parent.id,
      startNode.prev?.id ?? 0,
      endNode.next?.id ?? 0,
    ]);
  }

  detachRange(startNode, endNode);
  // The inserts that put the texts' letters back, after the nodes.
  const textInserts: DocOperation[] = [];
  const definitions = doc["_resolvedNodeDefs"];
  startNode.to(endNode).forEach((node) => {
    node.descendants({ includeSelf: true }).forEach((node) => {
      doc["_operations"][1].delete(node.id);
      doc["_diff"].updated.delete(node.id);
      const textKeys = definitions.get(node.type)!.textKeys;
      if (textKeys)
        doc["_textEngine"]!.detach!(
          node,
          textKeys,
          shouldAddToInverseOps ? textInserts : undefined,
        );
      if (node.first) {
        const jsonNodes: [string, string][] = [];
        node.children().forEach((childNode) => {
          copyDeletedToDiff(childNode);
          jsonNodes.push([childNode.id, childNode.type]);
        });
        if (shouldAddToInverseOps) {
          tempInverseOperations.push([0, jsonNodes, node.id, 0, 0]);
        }
      }
    });
  });
  /**
   * All operations are reversed in main.ts. But we write these from the last
   * one because they're the only ones that don't need to be reversed (reversed
   * + reversed = not reversed). This is because descendants are removed after
   * the ancestors.
   *
   * One by one: `push(...list)` throws if the list is very long.
   */
  for (const list of [textInserts, tempInverseOperations])
    for (let i = list.length - 1; i >= 0; i--) inverseOperations.push(list[i]!);
}

/**
 * Takes a node that the transaction deletes out of the diff, and keeps its
 * values for the undo.
 */
function copyDeletedToDiff(node: DocNode) {
  const doc = node.doc;
  const diff = doc["_diff"];
  // remove from operations.statePatch if its state changed in the same transaction
  // remove from diff if it was inserted in the same transaction
  const insertedInSameTransaction = diff.inserted.delete(node.id);
  diff.moved.delete(node.id);
  if (insertedInSameTransaction) {
    (doc["_deletedNew"] ??= new Set()).add(node.id);
  } else {
    // backup the previous state in inverseOperations.statePatch
    const inversePatch = doc["_inverseOperations"][1];
    const currentState = node["_stateJson"](false);
    const previousState = { ...currentState, ...inversePatch.get(node.id) };
    inversePatch.set(node.id, previousState);
    // A replica inserts a node again as a new one, with its letters but not
    // its other values: the batch leaves them out, as the node ends deleted.
    // It takes them from the node it deleted before. The author's is the
    // same node.
    const before = doc["_reinserted"]?.get(node.id);
    if (before && before !== node) {
      const textKeys = doc["_resolvedNodeDefs"].get(node.type)!.textKeys;
      const values = before["_values"]();
      for (const key in values)
        if (!textKeys?.includes(key)) node["_values"]()[key] = values[key];
    }
    // add to diff.deleted
    diff.deleted.set(node.id, node);
  }
}

/** Writes the move of the nodes from `startNode` to `endNode`. */
function moveRows(
  doc: Doc,
  startNode: DocNode,
  endNode: DocNode,
  newParent: DocNode,
  newPrev: DocNode | undefined,
  newNext: DocNode | undefined,
) {
  const endId = endNode.id === startNode.id ? 0 : endNode.id;
  doc["_operations"][0].push([
    2,
    startNode.id,
    endId,
    newParent === doc.root ? 0 : newParent.id,
    newPrev?.id ?? 0,
    newNext?.id ?? 0,
  ]);
  // TODO: non-null assertion because it doesn't make sense to move root
  // but should be tested!
  const currentParent = startNode.parent!;
  const currentPrev = startNode.prev;
  const currentNext = endNode.next;
  // What leaves a new parent, which the undo deletes, is as inserted here (see
  // `moveLetters`).
  if (!isAllNew(currentParent))
    doc["_inverseOperations"][0].push([
      2,
      startNode.id,
      endId,
      currentParent === doc.root ? 0 : currentParent.id,
      currentPrev?.id ?? 0,
      currentNext?.id ?? 0,
    ]);
  else if (!isAllNew(newParent))
    doc["_inverseOperations"][0].push([1, startNode.id, endId]);
  addMovedInto(newParent, currentParent);
  startNode.to(endNode).forEach((node) => {
    if (!doc["_diff"].inserted.has(node.id)) doc["_diff"].moved.add(node.id);
  });
}

/** Sets a value of a node (see `ModeEngine.set`). */
function setValue(node: DocNode, key: string, next: unknown) {
  const values = node["_values"]();
  // Not in the operations: its insert has it.
  if (!node["_isAttached"]()) {
    values[key] = freezeInDev(next);
    return;
  }
  const { doc, id } = node;
  const [, patch] = doc["_operations"];
  const [, inversePatch] = doc["_inverseOperations"];
  const { inserted, updated } = doc["_diff"];
  if (!inserted.has(id)) {
    const inverse = patchOf(inversePatch, id);
    if (inverse[key] === undefined) inverse[key] = stateKeyToJson(node, key);
  }
  // Frozen in development, once it is accepted: a value changed in place would
  // change the document without an operation (see `freezeInDev`).
  values[key] = freezeInDev(next);
  const value = stateKeyToJson(node, key);
  const inverse = inversePatch.get(id);
  const prevValue = inverse?.[key];
  const nodePatch = patch.get(id);
  if (prevValue !== undefined && nodePatch && equalJson(prevValue, value)) {
    delete nodePatch[key];
    if (isObjectEmpty(nodePatch)) {
      patch.delete(id);
      // A change of its text keeps it updated.
      if (!doc["_textChanges"]?.has(node)) updated.delete(id);
    }
    delete inverse![key];
  } else {
    patchOf(patch, id)[key] = value;
    if (!inserted.has(id)) updated.add(id);
  }
}

/**
 * What `ModeEngine.insert` records when a tree is appended to the root (see
 * `ModeEngine.recordLoad`): an insert per list of children, in the order a
 * walk finds them, their state, `diff.inserted` and the inverse delete.
 */
function recordLoad(doc: Doc) {
  const { root } = doc;
  const inserts = doc["_operations"][0];
  // A walk along the links, as in `_writeJson`.
  let node: DocNode | undefined = root;
  while (node) {
    if (node !== root) copyInsertedToDiff(node);
    if (node.first) {
      const list: [string, string][] = [];
      for (
        let child: DocNode | undefined = node.first;
        child;
        child = child.next
      )
        list.push([child.id, child.type]);
      inserts.push([0, list, node === root ? 0 : node.id, 0, 0]);
    }
    node = nextIn(root, node);
  }
  const { first, last } = root;
  doc["_inverseOperations"][0].push([
    1,
    first!.id,
    last !== first ? last!.id : 0,
  ]);
}

/** See `ModeEngine.live`. */
function live(doc: Doc, node: DocNode) {
  const id = node["_id"];
  // Not one of another replica, which has the same ids.
  const own =
    id === undefined || node.doc !== doc ? undefined : doc.getNodeById(id);
  if (!own) throw new Error("This node is not in the document");
  return own;
}

/** What `ordered()` does (see `Mode`). */
const engine: ModeEngine = {
  encode: encodeOperations,
  decode: decodeOperations,
  receive: (doc, operations, flags) =>
    doc["_applyDraft"](decodeOperations(operations), flags),
  applyDraft,
  commit,
  abort,
  load,
  recordLoad,
  live,
  insert: (doc, nodes, parent, next) =>
    insertRows(doc, nodes, parent, next ? next.prev : parent.last, next),
  delete: deleteRows,
  move: moveRows,
  set: setValue,
  isDefault: equalJson,
  mergeUndo: mergeDrafts,
  text: orderedTexts,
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
