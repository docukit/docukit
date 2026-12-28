import {
  Doc,
  type ChangeEvent,
  DocNode,
  defineNode,
  type Operations,
  defineState,
  type Extension,
  boolean,
  number,
  string,
  type Diff,
  type Json,
  type JsonDoc,
  type DocConfig,
  type TextMethods,
  operationsSince,
  versionOf,
} from "@docukit/docnode";
import {
  _INTERNAL_decodeCrdtOperations as decodeCrdt,
  _INTERNAL_decodeOperations as decode,
  _INTERNAL_mergeOperations as mergeOperations,
} from "@docukit/docnode/internal";
import { ULID_REGEX } from "valibot";
import { expect, vi } from "vitest";
import { testMode } from "../utils/mode.js";
import { modes } from "../utils/modes.js";
import { randomBelow } from "../utils/random.js";
import { withSession } from "../utils/session.js";

/**
 * Two replicas' nodes are equal when they have the same id, type, state and
 * neighbours. Each node also points to its own document, which differs (for
 * example, in its listeners), so a deep comparison must not follow it.
 */
expect.addEqualityTesters([
  function replicaNodes(a: unknown, b: unknown) {
    if (!(a instanceof DocNode) || !(b instanceof DocNode) || a.doc === b.doc)
      return undefined;
    return (
      a.id === b.id &&
      a.type === b.type &&
      // As JSON: a text keeps how its letters are laid out in each replica.
      this.equals(a.toJSON()[2], b.toJSON()[2]) &&
      (["parent", "prev", "next", "first", "last"] as const).every(
        (key) => a[key]?.id === b[key]?.id,
      )
    );
  },
]);

/** A DocNode id: the session (9 random characters) and the clock. */
export const DOCNODE_ID = (clockId = "[\\w-]+") =>
  new RegExp(`^[\\w-]{9}\\.${clockId}$`);

export const Text = defineNode({ type: "text", state: { value: string("") } });

export const TextExtension: Extension = { nodes: [Text] };

export const TestNode = defineNode({
  type: "test",
  state: {
    string: string(""),
    number: number(0),
    boolean: boolean(false),
    date: defineState({
      fromJSON: (json) => new Date(typeof json === "string" ? json : 0),
    }),
  },
});

export const TestExtension: Extension = { nodes: [TestNode] };

export const text = (doc: Doc, ...values: string[]) =>
  values.map((value) => {
    const node = doc.createNode(Text);
    node.state.value.set(value);
    return node;
  });

/**
 * A stored document of text nodes with `values`, whose root has `rootId`
 * and whose nodes have `ids`: a generator that takes any id makes them.
 */
export function storedTexts(
  rootId: string,
  ids: string[],
  values = ids.map(() => ""),
) {
  const left = [...ids];
  const doc = new Doc({
    ...textDocConfig,
    id: rootId,
    nodeIdGenerator: {
      generate: () => left.shift()!,
      validate: () => true,
      allNodes: true,
    },
  });
  doc.root.append(...text(doc, ...values));
  doc.forceCommit();
  return doc.toJSON();
}

export function createTextDocWithUndo(
  maxUndoSteps = 10,
  mergeInterval = 0,
): Doc {
  const doc = new Doc({
    type: "root",
    mode: testMode(),
    extensions: [TextExtension],
    undoManager: { maxUndoSteps, mergeInterval },
  });
  doc.forceCommit();
  return doc;
}

function getStateSnapshot(doc: Doc, isTestNode = true): unknown[] {
  let count = 1;
  const state: unknown[] = [];
  doc.root.descendants().forEach((node, deepLevel) => {
    count++;
    if (node.prev) expect(node.prev.next).toBe(node);
    else if (node.parent) expect(node.parent.first).toBe(node);
    if (node.next) expect(node.next.prev).toBe(node);
    else if (node.parent) expect(node.parent.last).toBe(node);
    if (node.first) expect(node.first.parent).toBe(node);
    if (node.last) expect(node.last.parent).toBe(node);
    if (isTestNode) {
      const item = `${"__".repeat(deepLevel - 1)}${(node as DocNode<typeof Text>).state.value.get()}`;
      state.push(item);
    } else {
      // Its place too: an undo can leave the right values in the wrong node.
      state.push([node.id, node.type, node.parent!.id, node.toJSON()[2]]);
    }
  });
  expect(count).toBe(doc["_nodeMap"].size);
  return state;
}

export function assertDoc(doc: Doc, expectedState: string[]) {
  expect(getStateSnapshot(doc, true)).toStrictEqual(expectedState);
}

type JsonWithoutId = [
  type: string,
  state: Record<string, string>,
  children?: [JsonWithoutId, ...JsonWithoutId[]],
];

/**
 * A stored document as a tree without ids, with each state value as its JSON
 * text, which is easier to read in assertions than the stored columns.
 */
export function prettifyJson(json: JsonDoc): JsonWithoutId {
  const doc = readable(json);
  const [type, rootState, types = [], typeColumn = [], children = [0]] = doc;
  const [, , , , , states = [], packedValues = []] = doc;
  // A run of places of the integer column, `-n`, is n places.
  const values = packedValues.flatMap((value) =>
    typeof value === "number" && value < 0 && (value | 0) === value
      ? Array.from({ length: -value }, () => 0)
      : [value],
  );
  const ints = intsOf(json);
  let intAt = 0;
  const stringify = (state: Record<string, unknown>) =>
    Object.fromEntries(
      Object.entries(state).map(([key, value]) => [key, JSON.stringify(value)]),
    );
  let index = 0;
  let valueAt = 0;
  const read = (count: number): JsonWithoutId[] =>
    Array.from({ length: count }, () => {
      const [name, ...keys] = types[typeColumn[index]!]!;
      const state: Record<string, unknown> = {};
      keys.forEach((key, k) => {
        if (Math.floor(states[index]! / 2 ** k) % 2 !== 1) return;
        const value = values[valueAt++];
        state[key] = value === 0 && intAt < ints.length ? ints[intAt++] : value;
      });
      const count = children[++index]!;
      const node: JsonWithoutId = [name, stringify(state)];
      if (count > 0)
        node.push(read(count) as [JsonWithoutId, ...JsonWithoutId[]]);
      return node;
    });
  const nodes = read(children[0]!);
  return nodes.length > 0
    ? [type, stringify(rootState), nodes as [JsonWithoutId, ...JsonWithoutId[]]]
    : [type, stringify(rootState)];
}

export const textDocConfig: DocConfig = {
  type: "root",
  mode: testMode(),
  extensions: [TextExtension],
};

/** An empty document of text nodes. */
export const textDoc = () => new Doc(textDocConfig);

/** The session of the ids `doc` makes now. */
export const sessionOf = (doc: Doc) => nextNodeId(doc).split(".")[0];

/**
 * The integers of a stored document's integer column, read with Node's
 * `Buffer`: a width byte, then that many bytes per integer.
 */
export function intsOf(json: JsonDoc) {
  const column = intColumnOf(json);
  if (column === undefined) return [];
  const bytes = Buffer.from(column, "base64");
  const ints: number[] = [];
  for (let at = bytes[0]!; at < bytes.length; at += bytes[0]!)
    ints.push(bytes.readIntLE(at, bytes[0]!));
  return ints;
}

/** The width in bytes of each integer of a stored document's integer column. */
export const intWidthOf = (json: JsonDoc) =>
  Buffer.from(intColumnOf(json) ?? "", "base64")[0];

/** The integer column of a stored document, if it has one. */
export const intColumnOf = (json: JsonDoc) =>
  json.length === 2 ? undefined : json[9];

/**
 * Runs `callback` with base64 as a runtime without the native `toBase64` and
 * `fromBase64` has it: with Node's `Buffer`, or without it (`btoa` and
 * `atob`, as a browser before them). `"native"` leaves the runtime as it is.
 */
export function withBase64<T>(
  path: "native" | "Buffer" | "btoa",
  callback: () => T,
) {
  const toBase64 = Object.getOwnPropertyDescriptor(
    Uint8Array.prototype,
    "toBase64",
  );
  const fromBase64 = Object.getOwnPropertyDescriptor(Uint8Array, "fromBase64");
  if (path !== "native") {
    Reflect.deleteProperty(Uint8Array.prototype, "toBase64");
    Reflect.deleteProperty(Uint8Array, "fromBase64");
  }
  if (path === "btoa") vi.stubGlobal("Buffer", undefined);
  try {
    return callback();
  } finally {
    vi.unstubAllGlobals();
    if (toBase64)
      Object.defineProperty(Uint8Array.prototype, "toBase64", toBase64);
    if (fromBase64) Object.defineProperty(Uint8Array, "fromBase64", fromBase64);
  }
}

/** The ids column of `doc` stored. */
export const idsOf = (doc: Doc) => readable(doc.toJSON())[8];

// The columns of a stored document, read and written here on their own,
// without DocNode's code: varints of 5 bits per character of the alphabet of
// ids, after zigzag (n is 2n, -n is 2n - 1).

const ALPHABET =
  "-0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ_abcdefghijklmnopqrstuvwxyz";

/** The non-negative number at `at` of `text`, and where the next starts. */
function digits(text: string, at: number) {
  let value = 0;
  for (let scale = 1; ; scale *= 32) {
    const digit = ALPHABET.indexOf(text[at++]!);
    value += (digit % 32) * scale;
    if (digit < 32) return { value, next: at };
  }
}

function varints(text: string) {
  const numbers: number[] = [];
  for (let at = 0; at < text.length; ) {
    const { value, next } = digits(text, at);
    numbers.push(value % 2 === 0 ? value / 2 : -(value + 1) / 2);
    at = next;
  }
  return numbers;
}

function plainVarint(value: number) {
  let text = "";
  for (; value >= 32; value = Math.floor(value / 32))
    text += ALPHABET[32 + (value % 32)];
  return text + ALPHABET[value];
}

const varint = (number: number) =>
  plainVarint(number < 0 ? -2 * number - 1 : 2 * number);

/** Runs of equal numbers: each number, and how many more times it comes. */
function runs(numbers: number[]) {
  const list: [number, number][] = [];
  for (const number of numbers) {
    const last = list.at(-1);
    if (last?.[0] === number) last[1]++;
    else list.push([number, 0]);
  }
  return list;
}

/** A column of `value` `times` times, without making the list. */
export const repeatedColumn = (value: number, times: number) =>
  varint(value) + varint(1 - times);

/** A column of any numbers of `value` `times` times (see `signedColumn`). */
export const repeatedSignedColumn = (value: number, times: number) =>
  varint(2 * value + 1) + varint(times - 1);

/** A column of non-negative numbers: each one, then `-n` for n more of it. */
export const column = (numbers: number[]) =>
  runs(numbers)
    .map(([number, more]) => varint(number) + (more ? varint(-more) : ""))
    .join("");

export const readColumn = (text: string) => {
  const numbers: number[] = [];
  for (const number of varints(text))
    if (number >= 0) numbers.push(number);
    else
      numbers.push(...Array.from({ length: -number }, () => numbers.at(-1)!));
  return numbers;
};

/** A column of any numbers: `2n` once, or `2n + 1` and how many more times. */
export const signedColumn = (numbers: number[]) =>
  runs(numbers)
    .map(([number, more]) =>
      more ? varint(2 * number + 1) + varint(more) : varint(2 * number),
    )
    .join("");

export const readSignedColumn = (text: string) => {
  const numbers: number[] = [];
  const list = varints(text);
  for (let i = 0; i < list.length; i++) {
    const number = list[i]!;
    if (number % 2 === 0) numbers.push(number / 2);
    else
      numbers.push(
        ...Array.from({ length: list[++i]! + 1 }, () => (number - 1) / 2),
      );
  }
  return numbers;
};

/** The column of the sessions' lengths and a dot, then the sessions. */
export const sessionsColumn = (sessions: string[]) =>
  sessions.length === 0
    ? ""
    : `${column(sessions.map((session) => session.length))}.${sessions.join("")}`;

/** Runs of a session, a clock and a length each, as three columns "a,b,c". */
export const idColumns = (runs: number[]) =>
  [0, 1, 2]
    .map((k) => signedColumn(runs.filter((_, at) => at % 3 === k)))
    .join(",");

/** The runs of `idColumns`, a session, a clock and a length each. */
const readIdColumns = (text: string) => {
  const [sessions, clocks, lengths] = text.split(",").map(readSignedColumn);
  return lengths!.flatMap((length, run) => [
    sessions![run]!,
    clocks![run]!,
    length,
  ]);
};

/**
 * A stored document with its columns as lists, easier to read: `ids` has,
 * for each run, its session (minus the previous run's), its first clock
 * (minus the one that follows its session's last) and its length; or an id
 * of a custom generator, as it is.
 */
export type ReadableDoc =
  | [type: string, state: Record<string, Json>]
  | [
      type: string,
      state: Record<string, Json>,
      types: [name: string, ...keys: string[]][],
      type: number[],
      children: number[],
      states: number[],
      values: Json[],
      sessions: string[],
      ids: (number | string)[],
      ints?: string,
      letters?: number[],
    ];

export function readable(json: JsonDoc): ReadableDoc {
  if (json.length === 2) return json;
  const [type, state, types, typeColumn, children, states, values] = json;
  const [, , , , , , , sessionsText, idColumns, ints, custom = [], letters] =
    json;
  const sessions: string[] = [];
  const dot = sessionsText.indexOf(".");
  let at = dot + 1;
  for (const total of readColumn(sessionsText.slice(0, Math.max(dot, 0)))) {
    sessions.push(sessionsText.slice(at, at + total));
    at += total;
  }
  const [runSessions, runClocks, runLengths] = idColumns
    .split(",")
    .map(readSignedColumn);
  const ids: (number | string)[] = [];
  let customAt = 0;
  runLengths!.forEach((length, run) => {
    if (length === 0) ids.push(custom[customAt++]!);
    else ids.push(runSessions![run]!, runClocks![run]!, length);
  });
  const doc: ReadableDoc = [
    type,
    state,
    types,
    readColumn(typeColumn),
    readColumn(children),
    readColumn(states),
    values,
    sessions,
    ids,
  ];
  if (ints || letters) doc.push(ints ?? "");
  if (letters) doc.push(readIdColumns(letters));
  return doc;
}

/** A `ReadableDoc` as `toJSON` writes it. */
export function packed(doc: ReadableDoc): JsonDoc {
  if (doc.length === 2) return doc;
  const [type, state, types, typeColumn, children, states, values] = doc;
  const [, , , , , , , sessions, ids, ints, letters] = doc;
  const custom: string[] = [];
  const columns: [number[], number[], number[]] = [[], [], []];
  for (let at = 0; at < ids.length; ) {
    const id = ids[at];
    if (typeof id === "string") {
      custom.push(id);
      columns.forEach((list) => list.push(0));
      at++;
    } else {
      columns.forEach((list, k) => list.push(Number(ids[at + k])));
      at += 3;
    }
  }
  const json: JsonDoc = [
    type,
    state,
    types,
    column(typeColumn),
    column(children),
    column(states),
    values,
    sessionsColumn(sessions),
    columns.map(signedColumn).join(","),
  ];
  if (ints !== undefined || custom.length > 0 || letters) json.push(ints ?? "");
  if (custom.length > 0 || letters) json.push(custom);
  if (letters) json.push(idColumns(letters));
  return json;
}

/** The next node id of `doc`, as its generator makes them. */
export const nextNodeId = (doc: Doc) =>
  doc["_nodeIds"]?.generate() ?? doc["_idGen"].generate();

/** The mode of `doc`, made again for another document. */
export const modeOf = (doc: Doc) => modes[doc["_crdt"] ? "crdt" : "ordered"]();

/** `doc` stored and loaded in a new document with its nodes and mode. */
export const reloaded = (doc: Doc) => {
  const loaded = Doc.fromJSON(
    {
      id: doc.root.id,
      type: doc.root.type,
      mode: modeOf(doc),
      extensions: [{ nodes: [...doc["_nodeDefs"]] }],
    },
    doc.toJSON(),
  );
  loaded.forceCommit();
  return loaded;
};

/**
 * `config` with an extension that registers `listener` for change events.
 * `Doc.fromJSON` commits its load before it returns: only a listener that an
 * extension registers sees it.
 */
export const listening = <Config extends DocConfig>(
  config: Config,
  listener: (event: ChangeEvent) => void,
) => ({
  ...config,
  extensions: [
    ...config.extensions,
    { register: (doc: Doc) => void doc.onChange(listener) },
  ],
});

/** `doc` stored, loaded in a new document, and stored again. */
export const loadAndSave = (doc: Doc) => reloaded(doc).toJSON();

export function assertJson(doc: Doc, expected: JsonWithoutId) {
  const json = prettifyJson(doc.toJSON({ unsafe: true }));
  expect(json).toStrictEqual(expected);
}

export function init(
  fn: (ctx: {
    doc: Doc;
    root: DocNode;
    node1: DocNode<typeof Text>;
    node2: DocNode<typeof Text>;
    node3: DocNode<typeof Text>;
    node4: DocNode<typeof Text>;
  }) => void,
) {
  const doc = new Doc({
    type: "root",
    mode: testMode(),
    extensions: [TextExtension],
  });
  const { root } = doc;
  checkUndoManager(1, doc, () => {
    root.append(...text(doc, "1", "2", "3", "4"));
    const node1 = root.first! as DocNode<typeof Text>;
    const node2 = node1.next! as DocNode<typeof Text>;
    const node3 = node2.next! as DocNode<typeof Text>;
    const node4 = node3.next! as DocNode<typeof Text>;
    fn({ doc, root, node1, node2, node3, node4 });
  });
}

/**
 * `changeEvent`, with each node as its `value`. The document and the event
 * do not have the nodes that the transaction inserted and deleted: `gone`.
 */
export function humanReadableOperations(
  doc: Doc,
  changeEvent: ChangeEvent,
  gone: DocNode[] = [],
) {
  const { diff } = changeEvent;
  const id = (id: string | 0) => {
    if (!id) return "undefined";
    const ULID = /^[0-7][0-9a-hjkmnp-tv-z]{25}$/;
    if (ULID.test(id)) return "ROOT";
    const node =
      doc.getNodeById(id) ?? gone.find((goneNode) => goneNode["_id"] === id);
    if (!node) {
      const jsonState = diff.deleted.get(id)?.toJSON()[2];
      if (jsonState) {
        const { value } = jsonState as { value: string };
        if (!value) return "❌UNDEFINED";
        return value;
      }
      return `❌${id.slice(-4)}`;
    } else if ((node as DocNode<typeof Text>).state.value) {
      return (node as DocNode<typeof Text>).state.value.get();
    } else {
      return JSON.stringify(node.toJSON()[2]);
    }
  };

  const processOperations = (wire: Operations) => {
    const isCrdt = doc["_crdt"] !== undefined;
    const statePatch = (isCrdt ? decodeCrdt : decode)(wire)[1];
    const humanReadableOperations = [];
    for (const operation of isCrdt ? [] : decode(wire)[0]) {
      switch (operation[0]) {
        case 0: {
          const values: string[] = [];
          operation[1].forEach((jsonNode) => {
            values.push(id(jsonNode[0]));
          });
          const parent = operation[2] ? id(operation[2]) : "ROOT";
          const prev = id(operation[3]);
          const next = id(operation[4]);
          humanReadableOperations.push(
            `INSERT: ${prev} --> ${values.join(" - ")} <-- ${next} | PARENT: ${parent}`,
          );
          break;
        }
        case 1: {
          const start = id(operation[1]);
          const end = id(operation[2] || operation[1]);
          humanReadableOperations.push(`DELETE: from ${start} to ${end}`);
          break;
        }
        case 2: {
          const start = id(operation[1]);
          const end = id(operation[2] || operation[1]);
          const parent = operation[3] ? id(operation[3]) : "ROOT";
          const prev = id(operation[4]);
          const next = id(operation[5]);
          humanReadableOperations.push(
            `MOVE: ${start} - ${end} | Parent: ${parent} | Prev: ${prev} | Next: ${next}`,
          );
          break;
        }
        case 4:
          humanReadableOperations.push(`INSERT LETTERS: ${operation[2]}`);
          break;
        case 5:
          humanReadableOperations.push("DELETE LETTERS");
          break;
        case 6:
          humanReadableOperations.push("MOVE LETTERS");
          break;
        default:
          operation satisfies never;
      }
    }
    const readableStatePatch = Object.fromEntries(
      [...statePatch].map(([k, v]) => {
        return [
          id(k),
          Object.fromEntries(
            Object.entries(v).map(([k, v]) => [k, v ?? "❌UNDEFINED"]),
          ),
        ];
      }),
    );
    if (Object.keys(readableStatePatch).length > 0) {
      humanReadableOperations.push(
        `UPDATE: ${JSON.stringify(readableStatePatch)}`,
      );
    }
    return humanReadableOperations;
  };
  const newDiff: Omit<Diff, "deleted"> & {
    deleted: Record<string, JsonWithoutId>;
  } = {
    inserted: new Set([...diff.inserted].map(id)),
    deleted: Object.fromEntries(
      [...diff.deleted].map(([k, v]) => {
        const [_id, ...rest] = v.toJSON();
        return [id(k), rest];
      }),
    ),
    moved: new Set([...diff.moved].map(id)),
    updated: new Set([...diff.updated].map(id)),
  };
  return {
    operations: processOperations(changeEvent.operations),
    inverseOperations: processOperations(changeEvent.inverseOperations),
    diff: newDiff,
  };
}

/**
 * Checks `changeEvent`, with each node as its `value`. The rows are the ones
 * of `ordered()`: `crdt()` writes others, which the tests of
 * `crdt/batches` check, and here what it sets and its diff.
 */
export function expectChange(
  doc: Doc,
  changeEvent: ChangeEvent,
  expected: {
    operations: string[];
    inverseOperations: string[];
    diff: {
      deleted: Record<string, unknown>;
      inserted: Set<unknown>;
      moved: Set<unknown>;
      updated: Set<unknown>;
    };
  },
  gone?: DocNode[],
) {
  const seen = humanReadableOperations(doc, changeEvent, gone);
  if (!doc["_crdt"]) return expect(seen).toStrictEqual(expected);
  const isUpdate = (row: string) => row.startsWith("UPDATE");
  expect(seen.operations).toStrictEqual(expected.operations.filter(isUpdate));
  expect(seen.diff).toStrictEqual(expected.diff);
}

function listen(
  doc: Doc,
  fn: () => void,
  onChangeFn: (changeEvent: ChangeEvent) => void,
) {
  doc.forceCommit();
  const unregister = doc.onChange(onChangeFn);
  fn();
  doc.forceCommit();
  unregister();
}

export function updateAndListen(
  doc: Doc,
  updateFn: () => void,
  onChangeFn: (changeEvent: ChangeEvent) => void,
) {
  let count = 0;
  listen(
    doc,
    () => {
      count++;
      updateFn();
    },
    onChangeFn,
  );
  expect(count).toBe(1);
}

export function emptyUpdate(doc: Doc, fn: () => void) {
  let count = 0;
  doc.forceCommit();
  const unregister = doc.onChange(() => {
    count++;
  });
  fn();
  doc.forceCommit();
  expect(count).toBe(0);
  unregister();
}

export function assertError(
  doc: Doc,
  fn: () => void,
  expectedError: string | RegExp,
) {
  doc.forceCommit();
  let txCount = 0;
  const snapshot = getStateSnapshot(doc);
  const unregister = doc.onChange(() => {
    txCount++;
  });
  expect(fn).toThrowError(expectedError);
  doc.forceCommit();
  expect(getStateSnapshot(doc)).toStrictEqual(snapshot);
  expect(txCount).toBe(0);
  unregister();
}

export function checkUndoManager(
  txCount: number,
  doc: Doc,
  callback: () => void,
) {
  const IS_TEST_NODE = false;
  const jsonDoc = doc.toJSON();
  const nodes = Array.from(doc["_nodeDefs"]);
  const id = doc.root.id;
  const isCrdt = doc["_crdt"] !== undefined;
  // This document will replay all doc operations in a single update
  const doc2 = Doc.fromJSON(
    {
      id,
      type: "root",
      mode: modeOf(doc),
      extensions: [{ nodes }],
      undoManager: { maxUndoSteps: 1 },
    },
    jsonDoc,
  );
  const undoManager2 = doc2.undoManager;

  // This document will replay all doc operations in different updates
  const doc3 = Doc.fromJSON(
    {
      id,
      type: "root",
      mode: modeOf(doc),
      extensions: [{ nodes }],
      undoManager: { maxUndoSteps: 10000000, mergeInterval: 0 },
    },
    jsonDoc,
  );
  const undoManager3 = doc3.undoManager;

  // This document will replay all operations, but twice each operation
  const doc4 = Doc.fromJSON(
    { id, type: "root", mode: modeOf(doc), extensions: [{ nodes }] },
    jsonDoc,
  );

  const changeEvents: ChangeEvent[] = [];
  const snapshots: unknown[] = [getStateSnapshot(doc, IS_TEST_NODE)];
  const jsonDocs: JsonDoc[] = [jsonDoc];
  let sizeDo = 0;

  // 1. DO
  listen(doc, callback, (changeEvent) => {
    sizeDo++;
    expect(changeEvent).not.toStrictEqual(changeEvents.at(-1));
    changeEvents.push(changeEvent);

    const snapshot = getStateSnapshot(doc, IS_TEST_NODE);
    expect(snapshot).not.toStrictEqual(snapshots.at(-1));
    snapshots.push(snapshot);

    const jsonDoc = doc.toJSON();
    expect(jsonDoc).not.toStrictEqual(jsonDocs.at(-1));
    jsonDocs.push(jsonDoc);

    // TESTS OVER OPERATIONS AND DIFF
    // Operations need to be json serializable
    expect(
      JSON.parse(JSON.stringify(changeEvent.inverseOperations)),
    ).toStrictEqual(changeEvent.inverseOperations);
    expect(JSON.parse(JSON.stringify(changeEvent.operations))).toStrictEqual(
      changeEvent.operations,
    );

    const { diff } = changeEvent;
    const decodeOf = isCrdt ? decodeCrdt : decode;
    const operations = decodeOf(changeEvent.operations);
    const inverseOperations = decodeOf(changeEvent.inverseOperations);
    const allOperations = [...operations[0], ...inverseOperations[0]];
    allOperations.forEach((op) => {
      switch (op[0]) {
        case 0: {
          // INSERT
          const [, nodes, parent, prev, next] = op;
          expect(nodes).toBeInstanceOf(Array);
          nodes.forEach((insertTuple: [string, string]) => {
            expect(insertTuple[0]).toMatch(DOCNODE_ID());
            expect(typeof insertTuple[1]).toBe("string");
            expect(insertTuple[1]).not.toBe("root");
          });
          if (parent !== 0) expect(parent).toMatch(DOCNODE_ID());
          if (prev !== 0) expect(prev).toMatch(DOCNODE_ID());
          if (next !== 0) expect(next).toMatch(DOCNODE_ID());
          break;
        }
        case 1:
        case 5:
        case 8: {
          // DELETE NODES OR LETTERS
          const [, start, end] = op;
          expect(start).toMatch(DOCNODE_ID());
          if (end !== 0) expect(end).toMatch(DOCNODE_ID());
          expect(start).not.toBe(end);
          break;
        }
        case 2: {
          // MOVE
          const [, start, end, parent, prev, next] = op;
          expect(start).toMatch(DOCNODE_ID());
          if (end !== 0) expect(end).toMatch(DOCNODE_ID());
          if (parent !== 0) expect(parent).toMatch(DOCNODE_ID());
          if (prev !== 0) expect(prev).toMatch(DOCNODE_ID());
          if (next !== 0) expect(next).toMatch(DOCNODE_ID());
          expect(start).not.toBe(end);
          break;
        }
        case 6: {
          // MOVE LETTERS
          const [, oldParent, start, end, parent, prev, next] = op;
          for (const id of [oldParent[0], start, end, parent[0], prev, next])
            if (id !== 0) expect(id).toMatch(DOCNODE_ID());
          break;
        }
        case 4: {
          // INSERT LETTERS
          const [, start, letters, parent, prev, next] = op;
          expect(start).toMatch(DOCNODE_ID());
          expect(letters).not.toBe("");
          // With a letter before them, they do not name their text.
          expect(parent === 0).toBe(prev !== 0);
          for (const id of [parent && parent[0], prev, next])
            if (id !== 0) expect(id).toMatch(DOCNODE_ID());
          break;
        }
        case 9: {
          // MOVE NODES OR LETTERS, OF CRDT()
          const [, items, left, next, , stays, stamp] = op;
          expect(items.length).toBeGreaterThan(0);
          for (const [, length] of items) expect(length).toBeGreaterThan(0);
          const at = typeof left === "object" ? left[0] : left;
          const ids = items.map(([id]) => id);
          for (const id of [...ids, at, next, ...stays.flat(), stamp || 0])
            if (id !== 0) expect(id).toMatch(DOCNODE_ID());
          break;
        }
        case 11: {
          // UNDO OF A MOVE, OF CRDT()
          const [, items, places] = op;
          expect(places).toHaveLength(items.length);
          for (const id of [...items.map(([id]) => id), ...places])
            if (id !== 0) expect(id).toMatch(DOCNODE_ID());
          break;
        }
        case 7: {
          // INSERT LETTERS, OF CRDT()
          const [, start, letters, life, left, next] = op;
          expect(start).toMatch(DOCNODE_ID());
          expect(letters).not.toBe("");
          // Letters that come back are where their marks are.
          if (!left && !next) expect(life).toBeGreaterThan(0);
          for (const id of [typeof left === "object" ? left[0] : left, next])
            if (id !== 0) expect(id).toMatch(DOCNODE_ID());
          break;
        }
        default:
          throw new Error(`Unknown operation type: ${op[0] as number}`);
      }
    });

    diff.updated.forEach((id) => {
      expect(DOCNODE_ID().test(id) || ULID_REGEX.test(id)).toBe(true);
      expect(doc.getNodeById(id)).toBeDefined();
      expect(diff.inserted.has(id)).toBe(false);
      // A node can be in diff.updated and diff.moved at the same time
      // expect(diff.moved.has(id)).toBe(false);
      expect(diff.deleted.has(id)).toBe(false);
      // A change of a text is in its letters, not in the state patch.
      if (textChanged(doc, id)) return;
      expect(operations[1].get(id)).toBeDefined();
      expect(inverseOperations[1].get(id)).toBeDefined();
    });
    diff.inserted.forEach((id) => {
      expect(id).toMatch(DOCNODE_ID());
      expect(doc.getNodeById(id)).toBeDefined();
      expect(diff.moved.has(id)).toBe(false);
      expect(diff.deleted.has(id)).toBe(false);
    });
    diff.moved.forEach((id) => {
      expect(doc.getNodeById(id)).toBeDefined();
      expect(id).toMatch(DOCNODE_ID());
      expect(diff.deleted.has(id)).toBe(false);
    });
    diff.deleted.keys().forEach((id) => {
      expect(id).toMatch(DOCNODE_ID());
      expect(doc.getNodeById(id)).toBeUndefined();
    });
    for (const id of operations[1].keys()) {
      if (!diff.inserted.has(id)) expect(diff.updated.has(id)).toBe(true);
    }
    for (const id of inverseOperations[1].keys()) {
      if (!diff.deleted.has(id)) expect(diff.updated.has(id)).toBe(true);
    }

    // getPrev should change for updated nodes and only for those
    // TODO: later I could include non Text nodes.
    diff.updated.forEach((id) => {
      const node = doc.getNodeById(id)!;
      if (!node.is(Text)) return;
      const [changed, prev] = node.state.value.getPrev();
      // One taken out and inserted again with the value it had: in ordered() it
      // changed, in crdt() it did not.
      if (isCrdt && !changed) expect(prev).toBe(node.state.value.get());
      else expect(changed).toBe(true);
    });
    doc["_nodeMap"].forEach((node) => {
      if (diff.updated.has(node.id)) {
        if (!textChanged(doc, node.id))
          expect(operations[1].get(node.id)).toBeDefined();
      } else if (!diff.inserted.has(node.id)) {
        expect(operations[1].get(node.id)).toBeUndefined();
      }
      if (!node.is(Text) || diff.updated.has(node.id)) return;
      expect(() => node.state.value.getPrev()).toThrowError(getPrevError);
    });
  });
  expect(sizeDo).toBe(txCount);
  checkRefusedUndo(doc, changeEvents, jsonDocs, snapshots);
  if (isCrdt) {
    checkCrdt(doc, changeEvents, jsonDocs, snapshots, [doc2, doc3, doc4]);
    return;
  }

  // 2. REPLAY IN A SINGLE UPDATE (doc2)
  const mergedOperations = mergeOperations(
    ...changeEvents.map((ev) => ev.operations),
  );
  updateAndListen(
    doc2,
    () => {
      doc2.applyOperations(mergedOperations);
    },
    (changeEvent) => {
      // The operations are the conjunction of all those that were in changeEvents
      expect(decode(changeEvent.operations)[0]).toStrictEqual(
        decode(mergedOperations)[0],
      );
      // Inverse operations can't be compared. The following isn't always true because if a node
      // is inserted in one update and its child is inserted in the next update, inverseOperations
      // will have only one delete op (the parent's) instead of the two I get when doing separate updates.
      // expect(changeEvent.inverseOperations[0]).toStrictEqual(
      //   changeEvents.map((ev) => ev.inverseOperations.slice(0, -1)).flat(2),
      // );
    },
  );
  expect(doc2.toJSON()).toStrictEqual(doc.toJSON());
  expect(getStateSnapshot(doc2, IS_TEST_NODE)).toStrictEqual(snapshots.at(-1));
  undoManager2.undo();
  expect(getStateSnapshot(doc2, IS_TEST_NODE)).toStrictEqual(snapshots[0]);

  // 3. REPLAY IN DIFFERENT UPDATES (doc3)
  for (const [i, changeEvent] of changeEvents.entries()) {
    updateAndListen(
      doc3,
      () => {
        doc3.applyOperations(changeEvent.operations);
      },
      (changeEvent) => {
        expect(doc3.toJSON()).toStrictEqual(jsonDocs[i + 1]);
        expect(getStateSnapshot(doc3, IS_TEST_NODE)).toStrictEqual(
          snapshots[i + 1],
        );
        expect(changeEvent).toStrictEqual(changeEvents[i]);
      },
    );
  }

  // 4. REPLAY TWICE EACH OPERATION
  for (const [i, changeEvent] of changeEvents.entries()) {
    updateAndListen(
      doc4,
      () => {
        doc4.applyOperations(changeEvent.operations);
      },
      (changeEvent) => {
        expect(doc4.toJSON()).toStrictEqual(jsonDocs[i + 1]);
        expect(getStateSnapshot(doc4, IS_TEST_NODE)).toStrictEqual(
          snapshots[i + 1],
        );
        expect(changeEvent).toStrictEqual(changeEvents[i]);
      },
    );
    doc4.applyOperations(changeEvent.operations);
  }

  // 5. UNDO
  for (let i = 0; i < sizeDo; i++) {
    listen(
      doc3,
      () => {
        undoManager3.undo();
        const snapshot = getStateSnapshot(doc3, IS_TEST_NODE);
        expect(snapshot).toStrictEqual(snapshots[sizeDo - i - 1]);
        const jsonDoc = doc3.toJSON();
        expect(jsonDoc).toStrictEqual(jsonDocs[sizeDo - i - 1]);
      },
      (_changeEvent) => {
        // The first undo coincides with the first do
        // expect(changeEvent.operations).toStrictEqual(
        //   changeEvents.at(sizeDo - i - 1)?.inverseOperations,
        // );
        // This cannot be compared either. Since operations are executed in reverse,
        // an insertion in undo could have, for example, siblings that it did not have
        // at the time of the insertion in do.
        // expect(changeEvent.inverseOperations).toStrictEqual(
        //   changeEvents.at(sizeDo - i - 1)?.operations,
        // );
      },
    );
  }

  // 6. REDO
  for (let i = 0; i < sizeDo; i++) {
    listen(
      doc3,
      () => {
        undoManager3.redo();
        const snapshot = getStateSnapshot(doc3, IS_TEST_NODE);
        expect(snapshot).toStrictEqual(snapshots[i + 1]);
        const jsonDoc = doc3.toJSON();
        expect(jsonDoc).toStrictEqual(jsonDocs[i + 1]);
      },
      (_changeEvent) => {
        // expect(changeEvent).toStrictEqual(changeEvents[i]);
      },
    );
  }
}

/** Whether a text of node `id` changed in the transaction of `doc`. */
const textChanged = (doc: Doc, id: string) =>
  doc["_textChanges"]?.has(doc.getNodeById(id)!) ?? false;

export const getPrevError = [
  "getPrev cannot be used on nodes that are not attached or that",
  "have been inserted in the current transaction. Usually, you",
  "will want to use getPrev with nodes from diff.updated.",
].join(" ");

// not used anywhere. Written here just in case I need it later.
const _sessionSort = (a: string, b: string): number => {
  a = a.split(".")[0]!.padStart(12, "z");
  b = b.split(".")[0]!.padStart(12, "z");
  return a > b ? 1 : a < b ? -1 : 0;
};

/**
 * Two replicas edit the same document at once. The server applies `first`
 * before `second`, and each replica applies the other's change on top of its
 * own. Returns the three documents.
 */
export function applyInServerOrder(
  config: DocConfig & { id: string },
  initial: JsonDoc,
  first: (doc: Doc) => void,
  second: (doc: Doc) => void,
) {
  // Each one has a newer session than the one before: in crdt() that decides
  // between two edits of the same turn.
  let session = 1;
  const load = () =>
    withSession(session++, () => {
      const doc = Doc.fromJSON(config, initial);
      doc.forceCommit();
      return doc;
    });
  const edit = (change: (doc: Doc) => void) => {
    const replica = load();
    const batches: Operations[] = [];
    const stop = replica.onChange(({ operations }) => batches.push(operations));
    change(replica);
    replica.forceCommit();
    stop();
    return { replica, batches };
  };
  const [a, b] = [edit(first), edit(second)];
  const server = load();
  const send = (to: Doc, batches: Operations[]) => {
    for (const batch of batches) to.applyOperations(batch);
    to.forceCommit();
  };
  send(server, [...a.batches, ...b.batches]);
  send(a.replica, b.batches);
  send(b.replica, a.batches);
  return { server, replicas: [a.replica, b.replica] };
}

/**
 * The batch of each change, made one after the other on a replica of
 * `initial`, so that they can be applied in any order.
 */
export function batchesOf(
  config: DocConfig & { id: string },
  initial: JsonDoc,
  ...changes: ((doc: Doc) => void)[]
) {
  const replica = Doc.fromJSON(config, initial);
  replica.forceCommit();
  const batches: Operations[] = [];
  const stop = replica.onChange(({ operations }) => batches.push(operations));
  for (const change of changes) {
    change(replica);
    replica.forceCommit();
  }
  stop();
  return batches;
}

/** A replica of `initial` after `batches`, applied one by one in order. */
export function replicaAfter(
  config: DocConfig & { id: string },
  initial: JsonDoc,
  batches: Operations[],
) {
  const replica = Doc.fromJSON(config, initial);
  replica.forceCommit();
  for (const batch of batches) {
    replica.applyOperations(batch);
    replica.forceCommit();
  }
  return replica;
}

/** The stored `json` of `doc` in another document, with undo of `events`. */
function copyWithHistory(
  doc: Doc,
  json: JsonDoc,
  events: ChangeEvent[] = [],
  register?: (copy: Doc) => void,
) {
  const { id, type } = doc.root;
  const nodes = [...doc["_nodeDefs"]];
  const copy = Doc.fromJSON(
    {
      id,
      type,
      mode: modeOf(doc),
      extensions: [{ nodes, ...(register && { register }) }],
      undoManager: { maxUndoSteps: 10000000, mergeInterval: 0 },
    },
    json,
  );
  copy.forceCommit();
  copy.undoManager.importHistory({
    docId: id,
    docType: type,
    undoStack: events.map(({ inverseOperations }) => ({
      operations: inverseOperations,
      meta: {},
    })),
    redoStack: [],
  });
  return copy;
}

/**
 * The undo of each edit, refused by a normalize listener that throws, leaves the
 * document as it was: the rollback of every kind of edit.
 */
function checkRefusedUndo(
  doc: Doc,
  changeEvents: ChangeEvent[],
  jsonDocs: JsonDoc[],
  snapshots: unknown[],
) {
  for (const [i, event] of changeEvents.entries()) {
    let isRefusing = false;
    const copy = copyWithHistory(doc, jsonDocs[i + 1]!, [event], (copy) =>
      copy.onNormalize(() => {
        if (isRefusing) throw new Error("refused");
      }),
    );
    const before = copy.toJSON();
    isRefusing = true;
    expect(() => copy.undoManager.undo()).toThrowError("refused");
    expect(copy.toJSON()).toStrictEqual(before);
    expect(getStateSnapshot(copy, false)).toStrictEqual(snapshots[i + 1]);
  }
}

const isText = (state: unknown): state is TextMethods =>
  typeof state === "object" && state !== null && "moveTo" in state;

/** A random edit of `doc`, whatever its types of nodes: of nodes or letters. */
function editAnything(doc: Doc, random: (n: number) => number) {
  const pick = <T>(list: readonly T[]) => list[random(list.length)]!;
  const nodes: DocNode[] = [];
  doc.root.descendants().forEach((node) => nodes.push(node));
  const defs = [...doc["_nodeDefs"]].filter(
    ({ type }) => type !== doc.root.type,
  );
  const target = pick([doc.root, ...nodes]);
  const kind = random(6);
  if (nodes.length === 0 || kind === 0) {
    if (defs.length === 0) return;
    const inserts =
      target === doc.root
        ? (["append", "prepend"] as const)
        : (["append", "prepend", "insertBefore", "insertAfter"] as const);
    target[pick(inserts)](doc.createNode(pick(defs)));
    return;
  }
  const node = pick(nodes);
  if (kind === 1) node.delete();
  else if (kind < 4) {
    if (target.ancestors({ includeSelf: true }).find((at) => at === node))
      return;
    const positions = ["append", "prepend", "before", "after"] as const;
    node.move(target, positions[random(target === doc.root ? 2 : 4)]!);
  } else
    for (const text of Object.values(node.state).filter(isText)) {
      const at = random(text.length + 1);
      if (kind === 4) text.insert(at, "xyz".slice(random(3)));
      else text.delete(at, random(text.length - at + 1));
    }
}

/**
 * From each step of `doc`, another person edits at random at the same time as
 * the rest of the steps. They must end the same, and again after both undo at
 * once; and so must one who gets it all mixed, saved and loaded in between, and
 * one who asks for what it lacks.
 */
function checkOtherPerson(
  doc: Doc,
  changeEvents: ChangeEvent[],
  jsonDocs: JsonDoc[],
) {
  const saved = (of: Doc) => JSON.stringify(of.toJSON());
  // Of two edits at once, the session can decide: older and newer than `doc`'s.
  const rounds = jsonDocs
    .slice(0, -1)
    .flatMap((json, step) =>
      [1e4, 4e9].map((session) => ({ json, step, session })),
    );
  for (const [round, { json, step, session }] of rounds.entries()) {
    const random = randomBelow(round + changeEvents.length);
    const other = withSession(session, () => copyWithHistory(doc, json));
    const author = copyWithHistory(doc, doc.toJSON(), changeEvents);
    let mixed = copyWithHistory(doc, json);
    let late = copyWithHistory(doc, json);
    const theirs: Operations[] = [];
    const own = changeEvents.slice(step).map(({ operations }) => operations);
    const meet = () => {
      const all = [...own, ...theirs];
      for (const batch of own.splice(0)) other.applyOperations(batch);
      for (const batch of theirs.splice(0)) author.applyOperations(batch);
      while (all.length > 0) {
        mixed.applyOperations(all.splice(random(all.length), 1)[0]!);
        mixed = copyWithHistory(doc, mixed.toJSON());
      }
      late.applyOperations(operationsSince(other, versionOf(late)));
      late = copyWithHistory(doc, late.toJSON());
      for (const replica of [author, mixed, late])
        expect(
          saved(replica),
          `another person of session ${session}, step ${step}`,
        ).toBe(saved(other));
      getStateSnapshot(other, false);
    };
    const edit = (count: number) => {
      const stop = other.onChange(({ operations }) => theirs.push(operations));
      for (; count > 0; count--) {
        editAnything(other, random);
        other.forceCommit();
      }
      while (other.undoManager.canUndo() && random(3) === 0)
        other.undoManager.undo();
      stop();
    };
    edit(1 + random(3));
    meet();
    const stop = author.onChange(({ operations }) => own.push(operations));
    // All of `doc`'s edits, also the ones that the other person started from.
    while (author.undoManager.canUndo()) author.undoManager.undo();
    for (let i = random(changeEvents.length + 1); i > 0; i--)
      author.undoManager.redo();
    stop();
    edit(random(2));
    meet();
  }
}

/**
 * A copy of `doc` with its history undoes each edit and redoes it. It is a copy
 * because most documents have no undo, and a test can look at `doc` later.
 */
function checkUndoOfCopy(
  doc: Doc,
  changeEvents: ChangeEvent[],
  snapshots: unknown[],
) {
  const copy = copyWithHistory(doc, doc.toJSON(), changeEvents);
  const past = snapshots.slice(0, -1);
  for (const snapshot of past.toReversed()) {
    copy.undoManager.undo();
    expect(getStateSnapshot(copy, false)).toStrictEqual(snapshot);
  }
  for (const snapshot of snapshots.slice(1)) {
    copy.undoManager.redo();
    expect(getStateSnapshot(copy, false)).toStrictEqual(snapshot);
  }
}

/**
 * The rest of `checkUndoManager` in `crdt()`: replicas that get the batches
 * of `doc` in order, each twice, or backwards (they wait for what they need)
 * end as `doc`; a copy undoes and redoes each edit; another person edits at the
 * same time (see `checkOtherPerson`); and `doc` undoes its edits
 * if it has undo (others do not undo them: an undo is of a replica's own
 * edits), and redoes them, and the replicas get those too.
 */
function checkCrdt(
  doc: Doc,
  changeEvents: ChangeEvent[],
  jsonDocs: JsonDoc[],
  snapshots: unknown[],
  [inOrder, twice, backwards]: [Doc, Doc, Doc],
) {
  const batches = changeEvents.map((event) => event.operations);
  for (const [i, batch] of batches.entries()) {
    inOrder.applyOperations(batch);
    expect(inOrder.toJSON()).toStrictEqual(jsonDocs[i + 1]);
    expect(getStateSnapshot(inOrder, false)).toStrictEqual(snapshots[i + 1]);
    twice.applyOperations(batch);
    twice.applyOperations(batch);
  }
  for (const batch of batches.toReversed()) backwards.applyOperations(batch);
  for (const replica of [twice, backwards])
    expect(replica.toJSON()).toStrictEqual(doc.toJSON());
  checkUndoOfCopy(doc, changeEvents, snapshots);
  checkOtherPerson(doc, changeEvents, jsonDocs);
  const { undoManager } = doc;
  if (!undoManager.isEnabled) return;
  const send = (step: () => void) => {
    const stop = doc.onChange(({ operations }) =>
      inOrder.applyOperations(operations),
    );
    step();
    doc.forceCommit();
    stop();
    expect(inOrder.toJSON()).toStrictEqual(doc.toJSON());
  };
  let undone = 0;
  for (; undoManager.canUndo(); undone++) send(() => undoManager.undo());
  const first = getStateSnapshot(doc, false);
  // `maxUndoSteps`, or an undo of the callback, leaves fewer steps than edits.
  if (undone < batches.length) expect(snapshots).toContainEqual(first);
  else expect(first).toStrictEqual(snapshots[0]);
  while (undone--) send(() => undoManager.redo());
  expect(getStateSnapshot(doc, false)).toStrictEqual(snapshots.at(-1));
}
