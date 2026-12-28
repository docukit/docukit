import type { Doc, DocNode } from "./main.js";
import type { TextKit } from "./text/index.js";
import type {
  Json,
  NodeDefinition,
  StateDefinition,
  StateRecord,
} from "./types.js";

/**
 * What each definition `text()` made gives to the mode (see `TextKit`): a
 * document reaches it only through the definition, so that it is bundled
 * only with `text()`.
 */
export const textKits = new WeakMap<StateDefinition, TextKit>();

// lowercase ulid
export const ULID_REGEX = /^[0-7][0-9a-hjkmnp-tv-z]{25}$/;

/**
 * A node type: its `type`, the keys it declares in `state`, and optionally
 * the definition of every other key (`additionalState`).
 */
export function defineNode<
  T extends string,
  S extends StateRecord,
  A extends StateDefinition,
>(nodeDefinition: {
  type: T;
  state?: S;
  additionalState: A;
}): NodeDefinition<T, S> & { additionalState: A };
export function defineNode<
  T extends string,
  S extends StateRecord,
>(nodeDefinition: { type: T; state?: S }): NodeDefinition<T, S>;
export function defineNode(nodeDefinition: {
  type: string;
  state?: StateRecord;
  additionalState?: StateDefinition;
}) {
  return { state: {}, ...nodeDefinition };
}

/** The node after `node` in preorder, in the tree of `root`. */
export function nextIn(root: DocNode, node: DocNode) {
  if (node.first) return node.first;
  while (node !== root && !node.next) node = node.parent!;
  return node === root ? undefined : node.next;
}

/** Whether `node` is among the children of `parent`, which it names. */
export const isListed = (node: DocNode, parent: DocNode) =>
  (node.prev ? node.prev.next : parent.first) === node;

export function detachRange(startNode: DocNode, endNode: DocNode) {
  const oldPrev = startNode.prev;
  const oldNext = endNode.next;
  const oldParent = startNode.parent!;
  if (oldPrev) oldPrev["_set"]("next", oldNext);
  else oldParent["_set"]("first", endNode.next);
  if (oldNext) oldNext["_set"]("prev", oldPrev);
  else oldParent["_set"]("last", startNode.prev);
}

/** Puts the nodes from `start` to `end` between `prev` and `next` of `parent`. */
export function attachRange(
  start: DocNode,
  end: DocNode,
  parent: DocNode,
  prev: DocNode | undefined,
  next: DocNode | undefined,
) {
  start["_set"]("prev", prev);
  if (prev) prev["_set"]("next", start);
  else parent["_set"]("first", start);
  end["_set"]("next", next);
  if (next) next["_set"]("prev", end);
  else parent["_set"]("last", end);
}

/**
 * Throws if `id` is a key that every object inherits, like `__proto__` or
 * `toString`: node ids are keys of plain objects, such as state patches.
 */
export function ownId(id: string) {
  if (id in Object.prototype)
    throw new Error(`Invalid node id: '${id}' is a key that every object has.`);
  return id;
}

/** Like `ownId`, for the state keys of a state patch. */
export function ownKey(key: string) {
  if (key in Object.prototype)
    throw new Error(
      `Invalid state key: '${key}' is a key that every object has.`,
    );
  return key;
}

/**
 * Only way to check if an object is empty in O(1)
 * see https://stackoverflow.com/a/59787784/10476393
 */
export function isObjectEmpty(obj: object) {
  for (const _ in obj) return false;
  return true;
}

/** The id of `node`, which `getPrev` needs to be in `diff.updated`. */
export function updatedId(node: DocNode) {
  const id = node["_id"];
  if (
    id === undefined ||
    !node["_isAttached"]() ||
    !node.doc["_diff"].updated.has(id)
  )
    throw new Error(
      "getPrev cannot be used on nodes that are not attached or that have been inserted in the current transaction. Usually, you will want to use getPrev with nodes from diff.updated.",
    );
  return id;
}

/** The error of a stored document that is not as `toJSON` writes it. */
export const invalidStored = (what: string) =>
  new Error(`Invalid stored document: ${what}.`);

/** Throws if the document cannot change in its stage. */
export function checkWritable(doc: Doc) {
  const stage = doc["_lifeCycleStage"];
  if (stage === "change" || stage === "disposed")
    throw new Error(`You can't trigger an update inside a ${stage} stage`);
  if (stage === "normalize2")
    throw new Error(
      "Strict mode has caught an error: normalize listeners are not idempotent. I.e, they should not mutate the document on the second pass.",
    );
}

/**
 * - Starts the tx if it's idle,
 * - Executes the callback,
 * - Rolls back if it fails,
 * - Schedules the commit at the end of the microtask.
 */
export function withTransaction(
  doc: Doc,
  fn: () => void,
  isApplyOperations = false,
): void {
  checkWritable(doc);
  const isNewTx = doc["_lifeCycleStage"] === "idle";
  if (isNewTx) {
    doc["_lifeCycleStage"] = "update";
    queueMicrotask(doc["_commitTask"]);
  }

  doc["_crdt"]?.begin(isNewTx);
  try {
    return fn();
  } catch (errorInUpdate) {
    try {
      doc.abort();
    } catch (errorInRevert) {
      /* v8 ignore next -- @preserve */
      console.error("Error applying inverse operations: ", errorInRevert);
    }
    if (!isApplyOperations) throw errorInUpdate;
  }
}

type JsonObject = { readonly [key: string]: Json | undefined };

/** Whether it is a list: a value, or a part of a batch. */
export const isList = (json: Json | undefined): json is readonly Json[] =>
  Array.isArray(json);

/**
 * Whether state values are frozen, as Yjs does in development
 * (`ContentAny.js`): stored documents and the live state share objects, so a
 * value changed in place, instead of with `set`, would change the document
 * without an operation. Freezing makes that throw in development and tests.
 * In production, or when `NODE_ENV` is not set, it costs nothing.
 *
 * `process.env.NODE_ENV` is written literally so that bundlers replace it.
 */
let freeze: typeof deepFreeze | undefined;
try {
  /* v8 ignore else -- @preserve */
  if (process.env.NODE_ENV === "development" || process.env.NODE_ENV === "test")
    freeze = deepFreeze;
} catch {
  // No `process` (a browser without a bundler that replaces it).
}

/** Freezes `value` and the plain objects and lists in it (see `freeze`). */
export function freezeInDev<V>(value: V): V {
  freeze?.(value);
  return value;
}

/** Whether it is a plain object or list, not a class, a Date or a `Number`. */
export function isPlain(value: object) {
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === Array.prototype;
}

function deepFreeze(value: unknown) {
  if (typeof value !== "object" || !value || Object.isFrozen(value)) return;
  if (!isPlain(value)) return;
  Object.freeze(value);
  for (const key in value) {
    const item: unknown = Reflect.get(value, key);
    deepFreeze(item);
  }
}

/** Whether two JSON values are equal. */
export function equalJson(a: Json | undefined, b: Json | undefined): boolean {
  if (a === b) return true;
  if (typeof a !== "object" || !a) return false;
  if (typeof b !== "object" || !b) return false;
  if (isList(a)) {
    if (!isList(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) if (!equalJson(a[i], b[i])) return false;
    return true;
  }
  if (isList(b)) return false;
  let count = 0;
  for (const key in a) {
    if (!Object.hasOwn(b, key) || !equalJson(a[key], b[key])) return false;
    count++;
  }
  for (const _ in b) count--;
  return count === 0;
}

/** The JSON text of each default that `sameText` compared. */
const texts = new WeakMap<object, string>();

/**
 * Whether `a` is written as the default `b`, which is plain JSON: the same JSON
 * text, also in the order of the keys. A save of `crdt()` compares each object,
 * so the text is only for a value that `walk` cannot decide. It is the one of
 * the whole value, as what a `toJSON` writes can depend on where it is.
 */
export const equalInOrder = (a: Json | undefined, b: Json | undefined) =>
  walk(a, b, true) ?? sameText(a, b);

function sameText(a: Json | undefined, b: Json | undefined) {
  // Read before `a` is written: a `toJSON` can compare other values.
  let text = typeof b === "object" && b && texts.get(b);
  if (!text) {
    text = JSON.stringify(b);
    if (typeof b === "object" && b) texts.set(b, text);
  }
  try {
    return JSON.stringify(a) === text;
  } catch {
    // Not here: it throws where the value is written.
  }
  return false;
}

/**
 * Whether they are equal, or `undefined` if only the JSON text says it: `a` has
 * something that is not plain JSON, or a `toJSON`, which `in` finds without
 * running a getter. The prototype of the whole value is plain (`toPlainJson`).
 */
function walk(
  a: Json | undefined,
  b: Json | undefined,
  isWhole?: boolean,
): boolean | undefined {
  if (
    typeof a === "string" ||
    typeof a === "boolean" ||
    a === null ||
    Number.isFinite(a)
  )
    return a === b;
  if (typeof a !== "object" || (!isWhole && !isPlain(a)) || "toJSON" in a)
    return undefined;
  if (typeof b !== "object" || !b) return false;
  let isEqual: boolean | undefined;
  if (isList(a)) {
    if (!isList(b) || b.length !== a.length) return false;
    for (let i = 0; i < a.length; i++) {
      isEqual = walk(a[i], b[i]);
      if (!isEqual) return isEqual;
    }
    // `in` runs no getter, but a proxy can have it and not say so.
    const list: { readonly toJSON?: unknown; readonly length: number } = a;
    if (list.toJSON) return undefined;
    return true;
  }
  if (isList(b)) return false;
  for (const key in a) {
    isEqual = walk(a[key], b[key]);
    if (!isEqual) return isEqual;
  }
  return sameKeys(a, b);
}

/**
 * The rest of `walk`, for an object without a value that differs. Apart, as most
 * values differ: V8 is slower with it there, and `b` can have many keys.
 */
function sameKeys(a: JsonObject, b: JsonObject) {
  const keys = Object.keys(a);
  let count = 0;
  for (const key in b) if (key !== keys[count++]) return false;
  return a.toJSON ? undefined : count === keys.length;
}
