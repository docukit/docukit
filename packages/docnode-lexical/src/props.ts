import type { Json } from "@docukit/docnode";
import type { SerializedPartialNode } from "lexical";

// The props of a Lexical node, as the document stores them: each one by a key
// of its own, for the blocks (see `lexicalDocNode.ts`) and for what is in
// their lines (see `letters.ts`).

/**
 * The key of a prop: its name, or `_` and its name for a name that is one of
 * the keys of a block (`t`, `k`), that every object has (`constructor`), or
 * that starts as a key that is not a prop: a NodeState key (`$`), one of the
 * binding (`~`), or what a letter has (see `Attrs`).
 */
function keyOfProp(name: string) {
  return /^(?:[_$~+:<@*|]|[tk]$)/.test(name) || name in Object.prototype
    ? `_${name}`
    : name;
}

/** The names in the JSON of a node that are not props. */
const NOT_PROPS = new Set(["type", "children", "$slots"]);

/**
 * The props of the JSON of a node, by key: each NodeState key has `$` before
 * its name. A value that JSON cannot store is left out (see `toJson`).
 */
export function propsOfJson(json: object) {
  const props = new Map<string, Json>();
  const add = (key: string, value: unknown) => {
    const stored = toJson(value);
    if (stored !== undefined) props.set(key, storedValue(stored));
  };
  for (const [name, value] of Object.entries(json)) {
    if (NOT_PROPS.has(name)) continue;
    if (name !== "$") add(keyOfProp(name), value);
    else if (isRecord(value))
      for (const [key, item] of Object.entries(value)) add(`$${key}`, item);
  }
  return props;
}

/**
 * The JSON of a node of `type` with `props` (see `propsOfJson`).
 *
 * @internal Exported as `_INTERNAL_jsonOfProps`.
 */
export function jsonOfProps(type: string, props: Iterable<[string, Json]>) {
  const json: SerializedPartialNode = { type };
  let nodeState: Record<string, Json> | undefined;
  for (const [key, stored] of props) {
    const value = valueOf(stored);
    if (key.startsWith("$")) setOwn((nodeState ??= {}), key.slice(1), value);
    else setOwn(json, key.startsWith("_") ? key.slice(1) : key, value);
  }
  if (nodeState) json.$ = nodeState;
  return json;
}

/**
 * A value as the document stores it. `null` is a prop at its default, which
 * compact JSON leaves out: a `null` that is not the default is `[]`, and a list
 * that could be read as one of those (`[]`, or one list) is in a list of its
 * own.
 */
function storedValue(value: Json): Json {
  if (value === null) return [];
  if (
    isList(value) &&
    (value.length === 0 || (value.length === 1 && isList(value[0])))
  )
    return [value];
  return value;
}

/** The value of a stored value (see `storedValue`). */
function valueOf(stored: Json): Json {
  if (!isList(stored)) return stored;
  if (stored.length === 0) return null;
  return stored.length === 1 && isList(stored[0]) ? stored[0] : stored;
}

export const isList = (value: unknown): value is readonly Json[] =>
  Array.isArray(value);

export const isJsonObject = (
  value: Json | undefined,
): value is { [name in string]?: Json } =>
  typeof value === "object" && value !== null && !isList(value);

/**
 * Sets `name` of `object` as a prop of its own: `object.__proto__ = value`
 * would set its prototype instead.
 */
function setOwn(object: Record<string, unknown>, name: string, value: Json) {
  if (name !== "__proto__") object[name] = value;
  else
    Object.defineProperty(object, name, {
      value,
      writable: true,
      enumerable: true,
      configurable: true,
    });
}

/**
 * `value` as JSON stores it, a copy made with JSON.stringify and JSON.parse:
 * a Date is its ISO string, a hole in a list is `null`, and every prop is
 * the object's own, `__proto__` too. `undefined` for a value JSON cannot
 * store (`undefined`, a function, a symbol, a bigint): in a list it is
 * `null`, and an object leaves it out, as JSON.stringify does.
 */
export function toJson(value: unknown): Json | undefined {
  const text = JSON.stringify(value, withoutBigInts);
  return text === undefined ? undefined : parseJson(text);
}

/** JSON.stringify writes no bigint, as it writes no function or symbol. */
const withoutBigInts = (_name: string, value: unknown) =>
  typeof value === "bigint" ? undefined : value;

const parseJson: (text: string) => Json = JSON.parse;

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Whether two JSON values are the same. Objects are compared by their
 * props, so the order of their keys does not make a false difference.
 */
export function equalJson(left: unknown, right: unknown): boolean {
  if (Object.is(left, right)) return true;
  if (Array.isArray(left) || Array.isArray(right))
    return (
      Array.isArray(left) &&
      Array.isArray(right) &&
      left.length === right.length &&
      left.every((value, index) => equalJson(value, right[index]))
    );
  if (!isRecord(left) || !isRecord(right)) return false;
  const leftKeys = Object.keys(left);
  return (
    leftKeys.length === Object.keys(right).length &&
    leftKeys.every(
      (key) => Object.hasOwn(right, key) && equalJson(left[key], right[key]),
    )
  );
}
