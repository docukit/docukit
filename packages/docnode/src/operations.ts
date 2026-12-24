import { type Doc, type DocNode } from "./main.js";
import {
  type ChangeEvent,
  type Json,
  type ResolvedNodeDefinition,
  type StateDefinition,
  type UnsafeDefinition,
} from "./types.js";
import { isList, isObjectEmpty } from "./utils.js";
import { decodeOperations, encodeOperations } from "./wire.js";
import type { CrdtLetterRow, CrdtRow } from "./modes/crdt/types.js";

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
 * Whether `json` is written as the default `fallback`, which documents and
 * operations leave out. As `JSON.stringify` writes it: a member that is
 * `undefined` is left out, and in a list it is `null`, like a `NaN`. The others
 * only have what is written, so they would leave out a value that its author
 * stores. In `crdt()` also in the order of its keys: a replica that does not
 * get it, or loads it, has the default as its definition gives it.
 *
 * It ends at the first difference: a save does not write each value twice.
 */
export function isDefault(
  doc: Doc,
  json: Json | undefined,
  fallback: Json | undefined,
): boolean {
  if (json === fallback) return true;
  if (fallback === null)
    return json === undefined || (typeof json === "number" && !isFinite(json));
  const plain = toPlainJson(json);
  if (typeof plain !== "object" || !plain || typeof fallback !== "object")
    return plain === fallback;
  if (isList(plain) || isList(fallback))
    return (
      isList(plain) &&
      isList(fallback) &&
      plain.length === fallback.length &&
      fallback.every((item, i) => isDefault(doc, plain[i], item))
    );
  const keys = doc["_crdt"] && Object.keys(fallback);
  let count = 0;
  for (const key in plain) {
    if (plain[key] === undefined) continue;
    if (keys ? keys[count] !== key : !Object.hasOwn(fallback, key))
      return false;
    if (!isDefault(doc, plain[key], fallback[key])) return false;
    count++;
  }
  for (const _ in fallback) count--;
  return count === 0;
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

/** The state value of `json`, as the key's definition reads it. */
export function parseStateKey(node: DocNode, key: string, json: Json): unknown {
  const definition = node.doc["_resolvedNodeDefs"].get(node.type)!;
  return definitionOf(definition, key)?.fromJSON(json);
}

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

export function copyInsertedToDiff(node: DocNode) {
  const doc = node.doc;
  const diff = doc["_diff"];
  const deleted = diff.deleted.get(node.id);
  if (deleted) {
    diff.deleted.delete(node.id);
    if (doc["_crdt"]) doc["_crdt"].reinsert(deleted);
    else (doc["_reinserted"] ??= new Map()).set(node.id, deleted);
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

/** Whether the transaction of `doc` changed something that is seen. */
export const hasChanges = (doc: Doc) => {
  const diff = doc["_diff"];
  return (
    diff.inserted.size > 0 ||
    diff.deleted.size > 0 ||
    diff.moved.size > 0 ||
    diff.updated.size > 0 ||
    doc["_operations"][1].size > 0
  );
};

/**
 * The event of a change. Its own function, so the closures of its getters
 * are made only when someone listens, not in every transaction.
 */
export const changeEvent = (doc: Doc): ChangeEvent => {
  // The mode, not `doc`: an event that is kept does not keep the document.
  const mode = doc["_mode"];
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
      return (encoded ??= mode.encode(operations));
    },
    get inverseOperations() {
      return (inverseEncoded ??= mode.encode(inverseOperations));
    },
    diff: doc["_diff"],
    flags: doc["_transactionFlags"],
  };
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
 * right before `next`. In `crdt()`, the `life` it gives to deleted nodes, if
 * any: they come back where they were.
 */
export type InsertNodes = [
  operation: 0,
  nodes: [id: string, type: string][],
  parent: string | 0,
  prev: string | 0,
  next: string | 0,
  life?: number,
];

/** A delete of the nodes from `start` to `end`: in `crdt()`, of a `life`. */
export type DeleteNodes = [
  operation: 1,
  start: string,
  end: string | 0,
  life?: number,
];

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
 * An insert of `text`, whose letters (see `modes/ordered/text.ts`) take the clocks from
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
 * `applyDraft` in `modes/ordered/index.ts`).
 */
export type DeleteLetters = [operation: 5, start: string, end: string | 0];

/**
 * A move of the letters from `start` to `end` of the text `oldParent` to the
 * text `parent`: right after `prev`, or if it is gone right before `next`, or
 * if it is gone too to the start of `parent`. A `start` of `0` is the start of
 * `oldParent`, and an `end` of `0` is its end. Nothing if they are not both in
 * `oldParent`: THE RANGE RULE (see `applyRows` in `modes/ordered/index.ts`).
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
 * An operation as a document records it, of either mode: its rows of
 * letters have numbers of their own (see `modes/crdt/types.ts`).
 */
export type DocOperation = OrderedOperation | CrdtLetterRow;

/** The operations of a transaction, of either mode (see `DraftOperations`). */
export type DocDraft = readonly [DocOperation[], StatePatch];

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
  | readonly [head: string, ...row: CrdtRow]
  /** A batch that only deletes the head's node. */
  | readonly [head: string, op: 1];

export type OperationsRow = OrderedRow | CrdtRow | PatchRow | LetterRow;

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
export function mergeDrafts<O>(
  ...drafts: (readonly [O[], StatePatch])[]
): readonly [O[], StatePatch] {
  const orderedOperations: O[] = [];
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
 * Concatenates batches of operations of `ordered()` into one, with one head.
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
