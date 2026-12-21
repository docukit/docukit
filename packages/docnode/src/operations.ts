import { type Doc, type DocNode } from "./main.js";
import {
  type ChangeEvent,
  type Json,
  type ResolvedNodeDefinition,
  type StateDefinition,
  type UnsafeDefinition,
} from "./types.js";
import { detachRange, equalJson, freezeInDev, isObjectEmpty } from "./utils.js";
import { decodeOperations, encodeOperations } from "./wire.js";

/**
 * The JSON of a node's state value, as its definition's `toJSON` writes it,
 * or of the default when the key was never set. Operations keep it as it is:
 * state values are not changed in place (they are frozen in development).
 */
export function stateKeyToJson(node: DocNode, key: string): Json {
  const resolvedNodeDef = node.doc["_resolvedNodeDefs"].get(node.type)!;
  if (!(key in node["_state"])) return defaultJsonOf(resolvedNodeDef, key)!;
  const stateValue = (node as DocNode<UnsafeDefinition>)["_state"][key];
  return stateValueToJson(
    node.type,
    key,
    definitionOf(resolvedNodeDef, key),
    stateValue,
  );
}

/**
 * The definition of a state key of a type: a declared key's, or for another
 * key the type's `additionalState`, if it has one.
 */
export function definitionOf(definition: ResolvedNodeDefinition, key: string) {
  return Object.hasOwn(definition.state, key)
    ? definition.state[key]
    : definition.additional?.definition;
}

/** The JSON of the default of a state key of a type (see `definitionOf`). */
export function defaultJsonOf(definition: ResolvedNodeDefinition, key: string) {
  return Object.hasOwn(definition.defaultJson, key)
    ? definition.defaultJson[key]
    : definition.additional?.defaultJson;
}

/**
 * The plain JSON of a state `value` of `key` on a node of `type`, through
 * its definition's `toJSON`, which must not return `undefined` or a function.
 */
export function stateValueToJson(
  type: string,
  key: string,
  definition: StateDefinition | undefined,
  value: unknown,
): Json {
  const json: unknown = definition?.toJSON ? definition.toJSON(value) : value;
  if (json === undefined || typeof json === "function")
    throw new Error(
      `The JSON serialization for state ${key} on a node of type ${type} is undefined.`,
    );
  return toPlainJson(json);
}

/**
 * `json` as plain JSON: an object that is not a plain object or list (a
 * Date, a class) is what `JSON.stringify` writes of it, so that it stays the
 * same through `structuredClone` (IndexedDB) and travels as it is stored.
 */
export function toPlainJson(json: unknown): Json {
  if (typeof json === "object" && json) {
    const proto: unknown = Object.getPrototypeOf(json);
    if (proto !== Object.prototype && proto !== Array.prototype)
      return JSON.parse(JSON.stringify(json)) as Json;
  }
  return json as Json;
}

export function stringifyStateKey(node: DocNode, key: string): string {
  return JSON.stringify(stateKeyToJson(node, key));
}

/** The state value of `json`, as the key's definition reads it. */
export function parseStateKey(node: DocNode, key: string, json: Json): unknown {
  const definition = node.doc["_resolvedNodeDefs"].get(node.type)!;
  return definitionOf(definition, key)?.fromJSON(json);
}

export const onSetState = {
  operations: (node: DocNode, key: string) => {
    const { doc } = node;
    const statePatchs = doc["_operations"][1];
    const value = stateKeyToJson(node, key);

    const inversePatch = doc["_inverseOperations"][1].get(node.id);
    const prevValue = inversePatch?.[key];
    const nodePatch = statePatchs.get(node.id);
    if (prevValue !== undefined && nodePatch && equalJson(prevValue, value)) {
      delete nodePatch[key];
      if (isObjectEmpty(nodePatch)) {
        statePatchs.delete(node.id);
        // A change of its text keeps it updated.
        if (!doc["_textChanges"]?.has(node))
          doc["_diff"].updated.delete(node.id);
      }
      delete inversePatch![key];
    } else {
      patchOf(statePatchs, node.id)[key] = value;
      if (!doc["_diff"].inserted.has(node.id))
        doc["_diff"].updated.add(node.id);
    }
  },
  inverseOps: (node: DocNode, key: string) => {
    const { doc } = node;
    const insertedInSameTransaction = doc["_diff"].inserted.has(node.id);
    if (insertedInSameTransaction) return;
    const inverseStatePatchs = doc["_inverseOperations"][1];
    const inverse = patchOf(inverseStatePatchs, node.id);
    if (inverse[key] !== undefined) return;
    inverse[key] = stateKeyToJson(node, key);
  },
};

/**
 * Whether a node, and all that is or was in it, is of this transaction. Its
 * undo deletes the node, so a change in it needs no inverse. A change in a
 * new node that something old was moved into does (see `addMovedInto`): what
 * is old must come back, and what is new must not come back with it.
 */
export function isAllNew(node: DocNode) {
  const { doc } = node;
  return doc["_diff"].inserted.has(node.id) && !doc["_movedInto"]?.has(node);
}

/**
 * Nodes or letters move from `from` to `to`. If they can be old, `to` is not
 * all new any more (see `isAllNew`), nor the new nodes that it is in.
 */
export function addMovedInto(to: DocNode, from: DocNode) {
  if (isAllNew(from)) return;
  const { doc } = to;
  const { inserted } = doc["_diff"];
  let node: DocNode | undefined = to;
  for (; node && inserted.has(node.id); node = node.parent)
    (doc["_movedInto"] ??= new Set()).add(node);
}

export const onInsertRange = (
  doc: Doc,
  target: DocNode,
  position: "append" | "before",
  nodes: DocNode[],
) => {
  let newNext: DocNode | undefined;
  let newPrev: DocNode | undefined;
  let newParent: DocNode;

  switch (position) {
    case "append":
      newPrev = target.last;
      newParent = target;
      break;
    case "before":
      newNext = target;
      newPrev = target.prev;
      newParent = target.parent!;
      break;
  }
  insertRows(doc, nodes, newParent, newPrev, newNext);
};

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

function copyInsertedToDiff(node: DocNode) {
  const doc = node.doc;
  const diff = doc["_diff"];
  const deleted = diff.deleted.get(node.id);
  if (deleted) {
    diff.deleted.delete(node.id);
    (doc["_reinserted"] ??= new Map()).set(node.id, deleted);
    diff.moved.add(node.id);
  } else {
    diff.inserted.add(node.id);
  }
  // [#4GOSK]
  const jsonState = node["_stateJson"](false);
  if (!isObjectEmpty(jsonState)) {
    doc["_operations"][1].set(node.id, jsonState);
    // Inserted again, it is updated only if a replica needs its values.
    if (deleted) diff.updated.add(node.id);
  }
  const textKeys = doc["_resolvedNodeDefs"].get(node.type)!.textKeys;
  if (textKeys)
    doc["_textEngine"]!.attach(node, textKeys, doc["_operations"][0]);
}

export const onDeleteRange = (
  doc: Doc,
  startNode: DocNode,
  endNode: DocNode,
) => {
  const operations = doc["_operations"][0];
  const inverseOperations = doc["_inverseOperations"][0];
  const tempInverseOperations: OrderedOperation[] = [];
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
  const textInserts: OrderedOperation[] = [];
  const definitions = doc["_resolvedNodeDefs"];
  startNode.to(endNode).forEach((node) => {
    node.descendants({ includeSelf: true }).forEach((node) => {
      doc["_operations"][1].delete(node.id);
      doc["_diff"].updated.delete(node.id);
      const textKeys = definitions.get(node.type)!.textKeys;
      if (textKeys)
        doc["_textEngine"]!.detach(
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
};

export const onMoveRange = (
  doc: Doc,
  startNode: DocNode,
  endNode: DocNode,
  newParent: DocNode,
  newPrev: DocNode | undefined,
  newNext: DocNode | undefined,
) => {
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
  doc["_inverseOperations"][0].push([
    2,
    startNode.id,
    endId,
    currentParent === doc.root ? 0 : currentParent.id,
    currentPrev?.id ?? 0,
    currentNext?.id ?? 0,
  ]);
  addMovedInto(newParent, currentParent);
  startNode.to(endNode).forEach((node) => {
    if (!doc["_diff"].inserted.has(node.id)) doc["_diff"].moved.add(node.id);
  });
};

/**
 * The nodes from `startId` to `endId` (`0`: `startId` alone), if the last one
 * is the first one or a later sibling of it. Else there is no such range, and
 * the operation does nothing: THE RANGE RULE (see `onApplyOperations`). It is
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
 * Applies the operations of a batch, in order.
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
export const onApplyOperations = (doc: Doc, operations: DraftOperations) => {
  // Up to the length it has now, like `forEach`: an abort applies the inverse
  // batch, and applying it adds to that same batch.
  const ordered = operations[0];
  const length = ordered.length;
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
        doc["_textEngine"]?.insert(doc, operation);
        break;
      case 5:
        doc["_textEngine"]?.delete(doc, operation[1], operation[2]);
        break;
      case 6:
        doc["_textEngine"]?.move(doc, operation);
        break;
    }
  }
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
      // A text changes only through its letters (see `text.ts`).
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
};

/** Whether the transaction of `doc` changed something. */
const hasChanges = (doc: Doc) => {
  const diff = doc["_diff"];
  return (
    diff.inserted.size > 0 ||
    diff.deleted.size > 0 ||
    diff.moved.size > 0 ||
    diff.updated.size > 0 ||
    doc["_operations"][1].size > 0
  );
};

/** Calls each normalize listener of `doc`, if it has any. */
const normalize = (doc: Doc) => {
  const listeners = doc["_normalizeListeners"];
  if (listeners.size === 0) return;
  for (const listener of listeners) listener({ diff: doc["_diff"] });
};

/**
 * The event of a change. Its own function, so the closures of its getters
 * are made only when someone listens, not in every transaction.
 */
const changeEvent = (doc: Doc): ChangeEvent => {
  const operations = doc["_operations"];
  const inverseOperations = doc["_inverseOperations"];
  let encoded: Operations | undefined;
  let inverseEncoded: Operations | undefined;
  // The batches are written when a listener reads them, once for all, as
  // Yjs writes its update only when someone listens to it (`Transaction.js`):
  // the undo manager keeps the inverse as it is built, and loading a
  // document inserts all its nodes.
  return {
    get operations() {
      return (encoded ??= encodeOperations(operations));
    },
    get inverseOperations() {
      return (inverseEncoded ??= encodeOperations(inverseOperations));
    },
    diff: doc["_diff"],
    flags: doc["_transactionFlags"],
  };
};

/** We trigger listeners at the end of each update if there were operations (i.e. something changed) */
export const maybeTriggerListeners = (doc: Doc, ignoreEmptyDiff = false) => {
  if (!ignoreEmptyDiff && !hasChanges(doc)) return;
  try {
    doc["_lifeCycleStage"] = "normalize";
    normalize(doc);
    if (doc["_strictMode"]) {
      doc["_lifeCycleStage"] = "normalize2";
      normalize(doc);
    }
  } catch (error) {
    // Back from the second pass, where nothing can change the document.
    doc["_lifeCycleStage"] = "normalize";
    // Without its load the document is empty, and the app could save it so.
    if (!doc["_recordedLoad"]) doc.abort();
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
};

const copyDeletedToDiff = (node: DocNode) => {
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
    if (before && before !== node) node["_takeState"](before);
    // add to diff.deleted
    diff.deleted.set(node.id, node);
  }
};

// The operations, one type for each, whose first item is its number (see
// the table in `wire.ts`). `3`, the state patch, is not one of them: it is
// apart from the ordered operations (see `StatePatch`).
//
// A letter or a node is its id. As a node, `0` is the root; as a neighbour
// (`prev`, `next`), it is none; and as the end of a range, it is the one that
// starts it, alone.

/**
 * An insert of nodes into `parent`, right after `prev`, or if it is gone
 * right before `next`.
 */
export type InsertNodes = [
  operation: 0,
  nodes: [id: string, type: string][],
  parent: string | 0,
  prev: string | 0,
  next: string | 0,
];

/** A delete of the nodes from `start` to `end`. */
type DeleteNodes = [operation: 1, start: string, end: string | 0];

/** A move of the nodes from `start` to `end`, to a place as `InsertNodes`. */
export type MoveNodes = [
  operation: 2,
  start: string,
  end: string | 0,
  parent: string | 0,
  prev: string | 0,
  next: string | 0,
];

/** A text, the parent of its letters: its node (`0` is the root) and its key. */
export type TextRef = [node: string | 0, key: string];

/**
 * An insert of `text`, whose letters (see `text.ts`) take the clocks from
 * `start` on, into `parent`: right after `prev`, or if it is gone right before
 * `next`, or if it is gone too at the start of `parent`. With a `prev`, which
 * says the text, `parent` is `0`.
 */
export type InsertLetters =
  | [
      operation: 4,
      start: string,
      text: string,
      parent: 0,
      prev: string,
      next: string | 0,
    ]
  | [
      operation: 4,
      start: string,
      text: string,
      parent: TextRef,
      prev: 0,
      next: string | 0,
    ];

/**
 * A delete of the letters from `start` to `end` (`0` is `start` alone).
 * Nothing if they are not in one text: THE RANGE RULE (see
 * `onApplyOperations`).
 */
type DeleteLetters = [operation: 5, start: string, end: string | 0];

/**
 * A move of the letters from `start` to `end` of the text `oldParent` to the
 * text `parent`: right after `prev`, or if it is gone right before `next`, or
 * if it is gone too to the start of `parent`. A `start` of `0` is the start of
 * `oldParent`, and an `end` of `0` is its end. Nothing if they are not both in
 * `oldParent`: THE RANGE RULE (see `onApplyOperations`).
 */
export type MoveLetters = [
  operation: 6,
  oldParent: TextRef,
  start: string | 0,
  end: string | 0,
  parent: TextRef,
  prev: string | 0,
  next: string | 0,
];

export type OrderedOperation =
  | InsertNodes
  | DeleteNodes
  | MoveNodes
  | InsertLetters
  | DeleteLetters
  | MoveLetters;

// TODO: not implemented yet
// type ChangeType = [
//   operation: number,
//   type: string,
//   start: string,
//   end: string | 0,
//   includeDescendants: 1 | 0,
// ]

/**
 * The new value of each changed key of each node, as JSON. A `Map`, since its
 * keys are mostly new node ids: an object would get a new shape for each.
 */
export type StatePatch = Map<string, Record<string, Json>>;

/** The patch of node `id` in `patch`, which it adds if missing. */
export function patchOf(patch: StatePatch, id: string) {
  let state = patch.get(id);
  if (!state) patch.set(id, (state = {}));
  return state;
}

/**
 * The operations of a transaction as the document records and applies them,
 * with whole node ids. `Operations` is how they travel (see `wire.ts`).
 */
export type DraftOperations = readonly [OrderedOperation[], StatePatch];

/**
 * A node in a batch: a number is a node of the head's session, by its
 * clock's distance from the head's (see `wire.ts`); a string is a whole node
 * id. `0` is none: the root as a parent, or no sibling.
 */
export type NodeRef = string | number;

/**
 * A batch of operations as it travels and is stored: plain JSON, read on its
 * own. See `wire.ts`.
 */
export type Operations =
  | readonly [head: string, ...rows: OperationsRow[]]
  /** A batch of one row that is not a state patch, without its brackets. */
  | readonly [head: string, ...row: OrderedRow]
  /** A batch that only deletes the head's node. */
  | readonly [head: string, op: 1];

export type OperationsRow = OrderedRow | PatchRow | LetterRow;

/**
 * An insert of letters (see `wire.ts`): `"prev,next|text"`, `"prev|text"`
 * or `"@node,key|text"`, after `"N>"` when its letters start elsewhere.
 */
export type LetterRow = string;

/** A row that is not an insert of letters or the state patch. */
export type OrderedRow =
  | readonly [
      op: 0,
      nodes:
        | string
        | readonly (string | readonly [node: NodeRef, type: string])[],
      parent?: NodeRef,
      prev?: NodeRef,
      next?: NodeRef,
    ]
  | readonly [op: 1, start: NodeRef, end?: NodeRef]
  | readonly [
      op: 2,
      start: NodeRef,
      end?: NodeRef,
      parent?: NodeRef,
      prev?: NodeRef,
      next?: NodeRef,
    ]
  | readonly [op: 5, start: NodeRef, end?: NodeRef]
  | readonly [
      op: 6,
      oldParent: TextRefRow,
      start: NodeRef,
      end: NodeRef,
      parent: TextRefRow,
      prev?: NodeRef,
      next?: NodeRef,
    ]
  /** A move of letters that leaves out the text they are in. */
  | readonly [
      op: 6,
      start: NodeRef,
      end: NodeRef,
      parent: TextRefRow,
      prev?: NodeRef,
      next?: NodeRef,
    ];

/** A text in a row, which can leave out the last key its batch named. */
export type TextRefRow =
  | readonly [node: NodeRef]
  | readonly [node: NodeRef, key: string];

/**
 * The state patch, always the last row: `[3, node, key, value, ...]`, a
 * triple per key a node changed, or `[node, count], key, values` for a key
 * set on a run of nodes. It leaves out a first node that is the head's.
 */
export type PatchRow = readonly [op: 3, ...entries: Json[]];

/** Concatenates drafts (see `mergeOperations`). */
export function mergeDrafts(...drafts: DraftOperations[]): DraftOperations {
  const orderedOperations: OrderedOperation[] = [];
  const statePatch: StatePatch = new Map();
  for (const [ordered, patch] of drafts) {
    // One by one: `push(...list)` throws if the list is very long.
    for (const operation of ordered) orderedOperations.push(operation);
    for (const [nodeId, state] of patch)
      Object.assign(patchOf(statePatch, nodeId), state);
  }
  return [orderedOperations, statePatch];
}

/**
 * Concatenates batches of operations into one, with one head.
 *
 * TODO: before something joins batches that are sent (see the TODO in the
 * IndexedDB provider of DocSync), it needs a form for `crdt()`. There, the
 * head has the number of the edit, which says whether a replica has it
 * already and which of two values is newer. With one head for all, a replica
 * that has the first batch drops the others, and the values of the others
 * count as older than they are: the replicas end different.
 *
 * The plan: a number between the rows of two edits, how many clocks it skips
 * (`0` if it goes on from the last one):
 *
 *   ["S.2","-1|!"] + ["S.3","-1|?"]  =>  ["S.2","-1|!",0,"1|?"]
 *
 * The one who gets it splits it there, and applies each part as a batch of
 * its own. 100 keys take 2,239 characters apart, and would take about 904.
 * It is a new format: a replica without it cannot read a joined batch.
 *
 * @internal Exported for tests as `_INTERNAL_mergeOperations`.
 */
export function mergeOperations(...operationsList: Operations[]): Operations {
  return encodeOperations(mergeDrafts(...operationsList.map(decodeOperations)));
}
