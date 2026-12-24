import {
  Doc,
  type Json,
  type JsonDoc,
  type Operations,
  crdt,
  defineNode,
  defineState,
} from "@docukit/docnode";
import { describe, expect, test } from "vitest";
import * as v from "valibot";

// `crdt()` has no server that says what a value is: who sets it, who gets its
// operations and who loads the document must have the same one, also if
// `JSON.stringify` or its type changes it.

/** How the type of a value reads it. */
type Read = (json: unknown) => unknown;

const isJson = v.custom<Json>(() => true);
const isOperations = v.custom<Operations>(() => true);
const isStored = v.custom<JsonDoc>(() => true);

/** `value` as it is after it travels or is stored. */
const parsed = (value: unknown): unknown => JSON.parse(JSON.stringify(value));

/**
 * A document with items, and another replica that gets its edits. `show` is what
 * is compared of a value.
 */
function replicas(read: Read, show = (value: unknown) => value) {
  const Item = defineNode({
    type: "item",
    state: {
      value: defineState({
        fromJSON: (json: unknown) => read(json),
        // The value as it is, also one that is not JSON.
        toJSON: (value) => v.parse(isJson, value),
      }),
    },
  });
  const own = { type: "root", mode: crdt(), extensions: [{ nodes: [Item] }] };
  const undoManager = { maxUndoSteps: 9, mergeInterval: 0 };
  const author = new Doc({ ...own, undoManager });
  const config = { ...own, id: author.root.id };
  const other = new Doc(config);
  author.onChange(({ operations }) =>
    other.applyOperations(v.parse(isOperations, parsed(operations))),
  );
  const append = () => {
    const item = author.createNode(Item);
    author.root.append(item);
    return item;
  };
  /** The value that everyone has and stores: throws if it is not the same. */
  const everyone = () => {
    author.forceCommit();
    const stored = parsed(author.toJSON());
    const loaded = Doc.fromJSON(config, v.parse(isStored, stored));
    const merged = new Doc(config);
    merged.applyOperations(v.parse(isOperations, ["=", 10, stored]));
    const [first, ...others] = [author, other, loaded, merged].map((doc) => {
      const item = doc.root.first;
      return {
        stored: JSON.stringify(doc.toJSON()),
        value: item?.is(Item) && show(item.state.value.get()),
      };
    });
    expect(others).toStrictEqual([first, first, first]);
    return parsed(author.root.first?.toJSON()[2] ?? {});
  };
  return { author, append, everyone };
}

/** What everyone stores of `value`, set before or after its item is sent. */
function storedOf(
  read: Read,
  value: unknown,
  show?: (value: unknown) => unknown,
) {
  const [json, later] = [false, true].map((isLater) => {
    const { author, append, everyone } = replicas(read, show);
    const item = append();
    if (isLater) author.forceCommit();
    item.state.value.set(value);
    return everyone();
  });
  expect(later).toStrictEqual(json);
  return json;
}

/** A type that gives what it gets. */
const plain =
  (fallback: Json): Read =>
  (json) =>
    json === undefined ? fallback : json;

/** A list that is not a plain one: it is stored as `JSON.stringify` writes it. */
class Numbers extends Array<number> {}

/** A list with a slot that has no item. */
const sparse = () => Array<unknown>(1);

describe("crdt(), a value that JSON writes as another one", () => {
  test.each<[string, Json, unknown]>([
    ["an undefined member", {}, { x: undefined }],
    ["one between others", { a: 1, b: 2 }, { a: 1, x: undefined, b: 2 }],
    ["a nested one", { a: { b: [{}] } }, { a: { b: [{ x: undefined }] } }],
    ["a number that is not finite", { x: null }, { x: NaN }],
    ["a negative zero", { x: 0 }, { x: -0 }],
    ["a slot without an item", { x: [null] }, { x: sparse() }],
    ["a list of a class", { x: [1, 2] }, { x: Numbers.of(1, 2) }],
    ["a date", { x: "1970-01-01T00:00:00.000Z" }, { x: new Date(0) }],
    ["a date that is not valid", { x: null }, { x: new Date(NaN) }],
    ["an object that JSON writes as null", null, { toJSON: () => null }],
    ["an object that JSON leaves out", null, { toJSON: () => undefined }],
  ])("is the default with %s, and it is not stored", (_, fallback, value) => {
    expect(storedOf(plain(fallback), value)).toStrictEqual({});
  });

  test.each<[string, Json, unknown]>([
    ["a member less", { a: 1, b: 2 }, { a: 1, b: undefined }],
    ["a member more", { a: 1 }, { a: 1, b: 2 }],
    ["another member", { a: { b: 1 } }, { a: { b: 2, x: undefined } }],
    ["its keys in another order", { x: 0, y: 0 }, { y: 0, x: 0 }],
    ["a longer list", { a: [1] }, { a: [1, 2] }],
    ["an object for a list", { a: [] }, { a: {} }],
    ["a list for an object", { a: {} }, { a: [] }],
    ["a date for an object", { a: {} }, { a: new Date(0) }],
    ["a string for null", { a: null }, { a: "null" }],
    ["a string for an object", { a: {} }, "a"],
    ["true for a string", { a: "true" }, { a: true }],
    ["null for an object", { a: {} }, { a: null }],
    ["an object for a number", { a: 1 }, { a: {} }],
  ])("is not the default with %s, and it is stored", (_, fallback, value) => {
    expect(JSON.stringify(storedOf(plain(fallback), value))).toBe(
      JSON.stringify({ value }),
    );
  });
});

describe("crdt(), a type that sees what JSON changes", () => {
  const list =
    (read: (list: unknown[]) => unknown[]): Read =>
    (json) =>
      Array.isArray(json) ? read(json) : [];

  test("keeps the slots that have no item", () => {
    const nulls = list((json) => json.filter((item) => item === null));
    expect(storedOf(nulls, sparse())).toStrictEqual({ value: [null] });
  });

  test("fills the slots that have no item", () => {
    const zeros = list((json) => json.map((item) => item ?? 0));
    expect(storedOf(zeros, sparse())).toStrictEqual({ value: [0] });
  });

  test("refuses the slots that have no item", () => {
    const numbers = list((json) =>
      json.every((item) => typeof item === "number") ? json : [],
    );
    expect(storedOf(numbers, sparse())).toStrictEqual({});
  });

  test("does not see a negative zero", () => {
    const sign: Read = (json) =>
      typeof json === "number" ? (Object.is(json, -0) ? 1 : json) : 5;
    expect(storedOf(sign, -0)).toStrictEqual({ value: 0 });
  });

  test("can give a number that is not finite, stored as null", () => {
    const numbers: Read = (json) => (typeof json === "number" ? json : NaN);
    expect(storedOf(numbers, Infinity)).toStrictEqual({});
  });
});

describe("crdt(), a value whose type gives an object with `toJSON`", () => {
  // Not of a class: it looks like plain JSON.
  const wrap = (number: number) => ({ toJSON: () => number });
  const wrapped: Read = (json) => wrap(typeof json === "number" ? json : 0);
  // Each replica has a function of its own.
  const show = (value: unknown) => JSON.stringify(value);

  /** Two replicas with an item of value 42, which an undo does not take out. */
  const with42 = async () => {
    const { author, append, everyone } = replicas(wrapped, show);
    const item = append();
    item.state.value.set(wrap(42));
    author.forceCommit();
    await Promise.resolve();
    return { author, item, everyone };
  };

  test("is what it gives", () => {
    expect(storedOf(wrapped, wrap(0), show)).toStrictEqual({});
    expect(storedOf(wrapped, wrap(42), show)).toStrictEqual({ value: 42 });
  });

  test("comes back in an undo of a new value", async () => {
    const { author, item, everyone } = await with42();
    item.state.value.set(wrap(7));
    expect(show(item.state.value.getPrev())).toBe("[true,42]");
    expect(everyone()).toStrictEqual({ value: 7 });
    author.undoManager.undo();
    expect(everyone()).toStrictEqual({ value: 42 });
  });

  test("comes back in an undo of a delete", async () => {
    const { author, item, everyone } = await with42();
    item.delete();
    everyone();
    author.undoManager.undo();
    expect(everyone()).toStrictEqual({ value: 42 });
  });

  test("comes back in an abort", async () => {
    const { author, item, everyone } = await with42();
    item.state.value.set(wrap(7));
    author.abort();
    expect(everyone()).toStrictEqual({ value: 42 });
  });
});

test("crdt(), a plain value that is set again is no change", () => {
  const { author, append } = replicas((json = {}) => parsed(json));
  const item = append();
  const value = { a: [1, { b: null }], c: "d" };
  item.state.value.set(value);
  author.forceCommit();
  let changes = 0;
  author.onChange(() => changes++);
  item.state.value.set(value);
  author.forceCommit();
  expect(changes).toBe(0);
});
