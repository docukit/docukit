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
 * key the definition of its `dynamicKeys()`, if it has one.
 */
export function definitionOf(
  definition: ResolvedNodeDefinition,
  key: string,
): StateDefinition | undefined {
  return Object.hasOwn(definition.state, key)
    ? definition.state[key]
    : definition.dynamic?.definition;
}

/** The JSON of the default of a state key of a type (see `definitionOf`). */
export function defaultJsonOf(
  definition: ResolvedNodeDefinition,
  key: string,
): Json | undefined {
  return Object.hasOwn(definition.defaultJson, key)
    ? definition.defaultJson[key]
    : definition.dynamic?.defaultJson;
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

export const onInsertRange = (
  doc: Doc,
  target: DocNode,
  position: "append" | "before",
  nodes: DocNode[],
  after?: string,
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
  insertRows(doc, nodes, newParent, newPrev, newNext, after);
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
 * every node. `after` is the letter of the first row (see
 * `InsertOperation`).
 */
function insertRows(
  doc: Doc,
  nodes: readonly DocNode[],
  parent: DocNode,
  prev: DocNode | undefined,
  next: DocNode | undefined,
  after?: string,
) {
  // A new parent is deleted as a whole: its children need no undo.
  const undo = !doc["_diff"].inserted.has(parent.id);
  for (let start = 0; start < nodes.length; ) {
    let end = start;
    while (end < nodes.length - 1 && !nodes[end]!.first) end++;
    const written: [string, string][] = [];
    for (let k = start; k <= end; k++) {
      const node = nodes[k]!;
      node["_takeId"]();
      written.push([node.id, node.type]);
    }
    const row: InsertOperation = [
      0,
      written,
      parent === doc.root ? 0 : parent.id,
      prev?.id ?? 0,
      next?.id ?? 0,
    ];
    if (after !== undefined && start === 0) row.push(after);
    doc["_operations"][0].push(row);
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
  const deletedInSameTransaction = diff.deleted.delete(node.id);
  if (deletedInSameTransaction) {
    diff.moved.add(node.id);
    doc["_diff"].updated.add(node.id);
  } else {
    diff.inserted.add(node.id);
  }
  // [#4GOSK]
  const jsonState = node["_stateJson"](false);
  if (!isObjectEmpty(jsonState)) doc["_operations"][1].set(node.id, jsonState);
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
  // If the parent was inserted in the same transaction, it means that
  // is deleted in inverseOps, so it is not possible to insert descendants.
  const shouldAddToInverseOps = !doc["_diff"].inserted.has(parent.id);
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
   * All operations are reversed in main.ts. But we reverse the delete operations
   * again here because they're the only ones that don't need to be reversed
   * (reversed + reversed = not reversed). This is because descendants are removed
   * after the ancestors.
   * TODO: To avoid a reverse and make this more performant, we can use an iterator
   * other than.descendants().forEach above.
   */
  tempInverseOperations.push(...textInserts);
  inverseOperations.push(...tempInverseOperations.reverse());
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
  startNode.to(endNode).forEach((node) => {
    if (!doc["_diff"].inserted.has(node.id)) doc["_diff"].moved.add(node.id);
  });
};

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
        const parent = operation[2] ? doc.getNodeById(operation[2]) : doc.root;
        // After the text that has the letter `after` now, if it is a
        // sibling: another replica may have moved the letter to the text of
        // a node it inserted at the same time (see `insertNodesAfter`).
        const after = operation[5];
        const holder =
          after === undefined
            ? undefined
            : doc["_textEngine"]?.holder(doc, after);
        if (holder?.parent && holder.parent === parent) {
          doc["_insertRange"](holder, "after", nodes, after);
          break;
        }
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
        if (parent) doc["_insertRange"](parent, "append", nodes);
        break;
      case 1:
        const start = doc.getNodeById(operation[1]);
        if (!start) break;
        try {
          start.to(doc.getNodeById(operation[2] || operation[1])!).delete();
        } catch {}
        break;
      case 2:
        const startNode = doc.getNodeById(operation[1]);
        const endNode = doc.getNodeById(operation[2] || operation[1]);
        if (!startNode || !endNode) break;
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
        try {
          if (!parentNode) startNode.to(endNode).delete();
          else if (prevNode) startNode.to(endNode).move(prevNode, "after");
          else if (nextNode) startNode.to(endNode).move(nextNode, "before");
          else startNode.to(endNode).move(parentNode, "append");
        } catch {}
        break;
      case 4:
        doc["_textEngine"]?.insert(doc, operation);
        break;
      case 5:
        doc["_textEngine"]?.delete(doc, operation[1], operation[2]);
        break;
      case 6:
      case 7:
      case 8:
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
    const definition = doc["_resolvedNodeDefs"].get(node.type)!;
    const { textKeys, dynamic } = definition;
    for (const key in state) {
      // A text changes only through its letters (see `text.ts`).
      if (textKeys?.includes(key)) continue;
      if (dynamic && !Object.hasOwn(definition.state, key))
        dynamic.names.add(key);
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
  doc["_lifeCycleStage"] = "normalize";
  normalize(doc);
  if (doc["_strictMode"]) {
    doc["_lifeCycleStage"] = "normalize2";
    normalize(doc);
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
  if (insertedInSameTransaction) {
    diff.moved.delete(node.id);
  } else {
    // backup the previous state in inverseOperations.statePatch
    const inversePatch = doc["_inverseOperations"][1];
    const currentState = node["_stateJson"](false);
    const previousState = { ...currentState, ...inversePatch.get(node.id) };
    inversePatch.set(node.id, previousState);
    // add to diff.deleted
    diff.deleted.set(node.id, node);
  }
};

/**
 * An insert of nodes into `parent`, right after `prev`, or if it is gone
 * right before `next`. With `after`, right after the node whose text has
 * that letter, if it is a child of `parent` (see `insertNodesAfter`).
 */
export type InsertOperation = [
  operation: 0,
  nodes: [id: string, type: string][],
  parent: string | 0,
  prev: string | 0,
  next: string | 0,
  after?: string,
];

type DeleteOperation = [operation: 1, start: string, end: string | 0];

/** A move of nodes from `start` to `end` (`0`: `start` only). */
type MoveOperation = [
  operation: 2,
  start: string,
  end: string | 0,
  parent: string | 0,
  prev: string | 0,
  next: string | 0,
];

/** A delete of the letters from `first` to `last` (see `text.ts`). */
type LettersDeleteOperation = [operation: 5, first: string, last: string | 0];

/**
 * A move of the letters from `first` to `last` (`0`: `first` only, see
 * `text.ts`): right after `prev`, or if it is gone right before `next`. With
 * `key`, to the start of the text of that key of `node` (`0` for the root).
 * `7` moves the letters at the end of their text: with the letters after
 * `last` in its text (see `partsOf`). `8` moves a whole text: also with the
 * letters before `first` in its text. Both name that text, the `sourceKey`
 * of `source`, as it was when the move was made.
 */
export type LettersMoveOperation =
  | [
      operation: 6,
      first: string,
      last: string | 0,
      prev: string,
      next: string | 0,
    ]
  | [
      operation: 6,
      first: string,
      last: string | 0,
      prev: 0,
      next: 0,
      node: string | 0,
      key: string,
    ]
  | [
      operation: 7 | 8,
      first: string,
      last: string | 0,
      prev: string,
      next: string | 0,
      node: undefined,
      key: undefined,
      source: string | 0,
      sourceKey: string,
    ]
  | [
      operation: 7 | 8,
      first: string,
      last: string | 0,
      prev: 0,
      next: 0,
      node: string | 0,
      key: string,
      source: string | 0,
      sourceKey: string,
    ];

/**
 * An insert of letters (see `text.ts`): `text`, whose letters take the
 * clocks from `first` on, right after `prev`, or if it is gone right before
 * `next` (`0` for none). With `key`, at the start of the text of that key of
 * `node` (`0` for the root): right before `next`, the letter that was first,
 * wherever it is now, or at the start of that text if it is gone or `0`.
 */
export type TextOperation =
  | [operation: 4, first: string, prev: string, next: string | 0, text: string]
  | [
      operation: 4,
      first: string,
      prev: 0,
      next: string | 0,
      text: string,
      node: string | 0,
      key: string,
    ];

export type OrderedOperation =
  | InsertOperation
  | DeleteOperation
  | MoveOperation
  | TextOperation
  | LettersDeleteOperation
  | LettersMoveOperation;

// TODO: not implemented yet
// type ChangeTypeOperation = [
//   operation: 3,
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
  | readonly [head: string, ...row: OrderedRow];

export type OperationsRow = OrderedRow | PatchRow | LetterRow;

/**
 * An insert of letters (see `wire.ts`): `"prev,next|text"`, `"prev|text"`
 * or `"@node,key|text"`, after `"N>"` when its letters start elsewhere.
 */
export type LetterRow = string;

/** A row that inserts, deletes or moves nodes, without its trailing zeros. */
export type OrderedRow =
  | readonly [
      op: 0,
      /** A count is a run of nodes made one after the other. */
      nodes: readonly (
        | readonly [node: NodeRef, type: string]
        | readonly [node: NodeRef, type: string, count: number]
      )[],
      parent?: NodeRef,
      prev?: NodeRef,
      next?: NodeRef,
      /** The letter it follows (see `InsertOperation`). */
      after?: NodeRef,
    ]
  /** One node, without the list. */
  | readonly [
      op: 0,
      node: NodeRef,
      type: string,
      parent?: NodeRef,
      prev?: NodeRef,
      next?: NodeRef,
      after?: NodeRef,
    ]
  /**
   * New nodes whose ids continue the count of the batch, without them: a
   * type for each, `[type, count]` for a run of a type, or one type alone.
   */
  | readonly [
      op: 4,
      types:
        | string
        | readonly (string | readonly [type: string, count: number])[],
      parent?: NodeRef,
      prev?: NodeRef,
      next?: NodeRef,
      after?: NodeRef,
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
  | readonly [op: 5, first: NodeRef, last?: NodeRef]
  | readonly [
      op: 6,
      first: NodeRef,
      last?: NodeRef,
      prev?: NodeRef,
      next?: NodeRef,
    ]
  /** A move of letters to the start of the text of `key` of `node`. */
  | readonly [
      op: 6,
      first: NodeRef,
      last: NodeRef,
      text: readonly [node: NodeRef, key: string],
    ]
  /**
   * `7`: letters at the end of their text, `8`: a whole text (see
   * `LettersMoveOperation`), with that text as `"node,key"` first.
   */
  | readonly [
      op: 7 | 8,
      source: string,
      first: NodeRef,
      last?: NodeRef,
      prev?: NodeRef,
      next?: NodeRef,
    ]
  | readonly [
      op: 7 | 8,
      source: string,
      first: NodeRef,
      last: NodeRef,
      text: readonly [node: NodeRef, key: string],
    ];

/**
 * The state patch, always the last row: `[3, node, key, value, ...]`, a
 * triple per key a node changed, or `[node, count], key, values` for a key
 * set on a run of nodes.
 */
export type PatchRow = readonly [op: 3, ...entries: Json[]];

/** Concatenates drafts (see `mergeOperations`). */
export function mergeDrafts(...drafts: DraftOperations[]): DraftOperations {
  const orderedOperations: OrderedOperation[] = [];
  const statePatch: StatePatch = new Map();
  for (const [ordered, patch] of drafts) {
    orderedOperations.push(...ordered);
    for (const [nodeId, state] of patch)
      Object.assign(patchOf(statePatch, nodeId), state);
  }
  return [orderedOperations, statePatch];
}

/** Concatenates batches of operations into one. */
export function mergeOperations(...operationsList: Operations[]): Operations {
  return encodeOperations(mergeDrafts(...operationsList.map(decodeOperations)));
}
