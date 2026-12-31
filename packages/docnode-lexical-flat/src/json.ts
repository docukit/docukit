/**
 * `value` as JSON stores it: a copy, where a Date is its ISO string. It is
 * `undefined` for a value that JSON cannot store (`undefined`, a function, a
 * bigint), which an object leaves out.
 */
export function toJson(value: unknown): unknown {
  if (value === null || typeof value === "string" || typeof value === "boolean")
    return value;
  const text = JSON.stringify(value, withoutBigInts);
  return text === undefined ? undefined : JSON.parse(text);
}

const withoutBigInts = (_name: string, value: unknown) =>
  typeof value === "bigint" ? undefined : value;

export const isList = (value: unknown): value is readonly unknown[] =>
  Array.isArray(value);

export const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** Whether two JSON values are the same, in any order of their keys. */
export function sameJson(left: unknown, right: unknown): boolean {
  if (left === right) return true;
  if (isList(left) || isList(right))
    return (
      isList(left) &&
      isList(right) &&
      left.length === right.length &&
      left.every((value, index) => sameJson(value, right[index]))
    );
  if (!isRecord(left) || !isRecord(right)) return false;
  const keys = Object.keys(left);
  return (
    keys.length === Object.keys(right).length &&
    keys.every(
      (key) => Object.hasOwn(right, key) && sameJson(left[key], right[key]),
    )
  );
}

/**
 * A value as the document stores it, where `null` is "it does not have it": a
 * `null` that is a value is `[]`, and a list that could be read as one of
 * those (`[]`, or one list) is in a list of its own.
 */
export const stored = (value: unknown): unknown =>
  value === null ? [] : isWrapped(value) ? [value] : value;

/** The value of a stored value (see `stored`). */
export const valueOf = (value: unknown): unknown =>
  isWrapped(value) ? (value.length === 0 ? null : value[0]) : value;

const isWrapped = (value: unknown): value is readonly unknown[] =>
  isList(value) &&
  (value.length === 0 || (value.length === 1 && isList(value[0])));

/**
 * Sets `name` of `object` as a prop of its own: `object.__proto__ = value`
 * would set its prototype instead.
 */
export function setOwn(
  object: Record<string, unknown>,
  name: string,
  value: unknown,
) {
  if (name !== "__proto__") object[name] = value;
  else
    Object.defineProperty(object, name, {
      value,
      writable: true,
      enumerable: true,
      configurable: true,
    });
}
