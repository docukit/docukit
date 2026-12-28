import {
  Doc,
  defineNode,
  defineState,
  number,
  string,
  type DocConfig,
  type JsonDoc,
  type Operations,
} from "@docukit/docnode";
import {
  fromLegacyJson,
  fromV05Json,
  upgradeOperations,
  type LegacyJsonDoc,
} from "@docukit/compat/docnode";
import { describe, expect, test } from "vitest";
import {
  assertDoc,
  nextNodeId,
  text,
  textDoc,
  textDocConfig,
} from "../docnode/utils.js";
import {
  Item,
  Note,
  PrefixGenerator,
  config,
  legacyTreeOf,
  loaded,
  oldDocument,
  stored,
  textNoteConfig,
  treeOf,
  type OldOperations,
  v05Document,
} from "./utils.js";
import { only, testMode } from "../utils/mode.js";

const ofOrdered = only(
  "ordered",
  "it converts to documents and operations of ordered()",
);

const ROOT_ID = "01kc52hq510g6y44jhq0wqrjb3";

describe.runIf(ofOrdered)("fromLegacyJson", () => {
  test("a document of DocNode 0.4.1 loads with the same ids, tree and values", () => {
    const { doc: old } = oldDocument();
    const legacy = stored(old.toJSON());
    const doc = loaded(legacy, fromLegacyJson(config, legacy));
    expect(doc.root.id).toBe(legacy[0]);
    expect(treeOf(doc.root)).toStrictEqual(legacyTreeOf(legacy));
    const [full, plain] = [doc.root.first!, doc.root.first!.next!];
    if (!full.is(Item) || !plain.is(Item)) throw new Error("Two items");
    expect(full.state.style.get()).toStrictEqual({ color: "red", size: 2 });
    expect(full.state.done.get()).toBe(true);
    expect(plain.state.style.get()).toStrictEqual({ color: "black", size: 1 });
    expect(plain.first?.is(Note)).toBe(true);
  });

  test("operations of DocNode 0.4.1, upgraded, change it as they changed the old one", () => {
    const { doc: old, OldItem } = oldDocument();
    const legacy = stored(old.toJSON());
    const sent: OldOperations[] = [];
    old.onChange(({ operations }) => sent.push(operations));
    const [full, plain, last] = [
      old.root.first!,
      old.root.first!.next!,
      old.root.last!,
    ];
    const added = old.createNode(OldItem);
    added.state.title.set("Added");
    last.append(added);
    old.forceCommit();
    if (!full.is(OldItem)) throw new Error("An item");
    full.state.count.set(4);
    full.state.style.set({ color: "blue", size: 3 });
    old.forceCommit();
    plain.first!.move(full, "before");
    old.forceCommit();
    plain.delete();
    old.forceCommit();

    const doc = loaded(legacy, fromLegacyJson(config, legacy));
    for (const operations of sent)
      doc.applyOperations(upgradeOperations(operations));
    doc.forceCommit();
    expect(treeOf(doc.root)).toStrictEqual(legacyTreeOf(stored(old.toJSON())));
  });

  test("a string() that the config now declares as text() throws", () => {
    const { doc: old } = oldDocument();
    const legacy = stored(old.toJSON());
    expect(() => fromLegacyJson(textNoteConfig, legacy)).toThrow(
      "the legacy format had no text()",
    );
  });

  test("it throws for a text() whatever its value, an empty string too", () => {
    const legacy: LegacyJsonDoc = [
      ROOT_ID,
      "root",
      {},
      [["a.0", "note", { body: '""' }]],
    ];
    expect(() => fromLegacyJson(textNoteConfig, legacy)).toThrowError(
      "The state key 'body' of the node type 'note' is a text()",
    );
  });

  test("a converted document loads, and stores its ids as runs again", () => {
    const doc = textDoc();
    doc.root.append(...text(doc, "1", "2"));
    doc.forceCommit();
    const [first, second] = [doc.root.first!, doc.root.last!];
    const legacy: LegacyJsonDoc = [
      doc.root.id,
      "root",
      {},
      [
        [first.id, "text", { value: '"1"' }],
        [second.id, "text", { value: '"2"' }],
      ],
    ];
    const json = fromLegacyJson(textDocConfig, legacy);
    const converted = Doc.fromJSON({ ...textDocConfig, id: doc.root.id }, json);
    converted.forceCommit();
    expect(converted.toJSON()).toStrictEqual(doc.toJSON());
  });

  test("the root's state and nested nodes, with ids of any form", () => {
    const Root = defineNode({ type: "root", state: { title: string("") } });
    const Wide = defineNode({
      type: "wide",
      state: { a: string(""), b: number(0) },
    });
    const wideConfig: DocConfig = {
      type: "root",
      mode: testMode(),
      extensions: [{ nodes: [Root, Wide] }],
    };
    const legacy: LegacyJsonDoc = [
      ROOT_ID,
      "root",
      { title: '"Doc"' },
      [
        ["1", "wide", { b: "2", a: '"x"' }, []],
        ["2", "wide", { a: '"y"' }, [["2.1", "wide", {}]]],
      ],
    ];
    const doc = Doc.fromJSON(
      { ...wideConfig, id: ROOT_ID },
      fromLegacyJson(wideConfig, legacy),
    );
    expect(treeOf(doc.root)).toStrictEqual([
      ROOT_ID,
      "root",
      { title: "Doc" },
      [
        ["1", "wide", { a: "x", b: 2 }],
        ["2", "wide", { a: "y" }, [["2.1", "wide", {}]]],
      ],
    ]);
  });

  test("a document without other nodes is the root only", () => {
    expect(fromLegacyJson(config, [ROOT_ID, "root", {}, []])).toStrictEqual([
      "root",
      {},
    ]);
  });

  test("a type with more than 30 state keys keeps every value", () => {
    const state: Record<string, ReturnType<typeof number>> = {};
    const legacyState: Record<string, string> = {};
    for (let k = 0; k < 54; k++) {
      state[`k${k}`] = number(-1);
      legacyState[`k${k}`] = String(k);
    }
    const wideConfig: DocConfig = {
      type: "root",
      mode: testMode(),
      extensions: [{ nodes: [defineNode({ type: "wide", state })] }],
    };
    const legacy: LegacyJsonDoc = [
      ROOT_ID,
      "root",
      {},
      [
        ["a.0", "wide", { k0: "0" }],
        ["a.1", "wide", legacyState],
      ],
    ];
    const doc = Doc.fromJSON(
      { ...wideConfig, id: ROOT_ID },
      fromLegacyJson(wideConfig, legacy),
    );
    expect(treeOf(doc.root)).toStrictEqual(legacyTreeOf(legacy));
  });

  test("each value is read with the fromJSON of its definition", () => {
    const legacy: LegacyJsonDoc = [
      ROOT_ID,
      "root",
      {},
      // value is a number here, but it should be a string
      [["a.0", "text", { value: "1" }]],
    ];
    const json = fromLegacyJson(textDocConfig, legacy);
    assertDoc(Doc.fromJSON({ ...textDocConfig, id: ROOT_ID }, json), [""]);
  });

  test("a type with additionalState takes keys it does not declare", () => {
    const Open = defineNode({
      type: "open",
      state: {},
      additionalState: string(""),
    });
    const openConfig: DocConfig = {
      type: "root",
      mode: testMode(),
      extensions: [{ nodes: [Open] }],
    };
    const legacy: LegacyJsonDoc = [
      ROOT_ID,
      "root",
      {},
      [["a.0", "open", { any: '"value"' }]],
    ];
    const doc = Doc.fromJSON(
      { ...openConfig, id: ROOT_ID },
      fromLegacyJson(openConfig, legacy),
    );
    expect(treeOf(doc.root)).toStrictEqual(legacyTreeOf(legacy));
  });

  test.each<[string, LegacyJsonDoc, string]>([
    [
      "a node type",
      [ROOT_ID, "root", {}, [["a.0", "missing", {}]]],
      "The node 'a.0' is of type 'missing', which the config does not define.",
    ],
    [
      "a state key",
      [ROOT_ID, "root", {}, [["a.0", "item", { missing: "1" }]]],
      "The node 'a.0' of type 'item' has the state key 'missing', which the config does not define.",
    ],
    [
      "a root's state key",
      [ROOT_ID, "root", { missing: "1" }],
      `The node '${ROOT_ID}' of type 'root' has the state key 'missing', which the config does not define.`,
    ],
    [
      "the document's type",
      [ROOT_ID, "other", {}],
      "The legacy document is of type 'other', but the config's type is 'root'.",
    ],
  ])("%s that the config does not define throws", (_, legacy, message) => {
    expect(() => fromLegacyJson(config, legacy)).toThrowError(message);
  });

  test("a generator whose methods read this checks each id", () => {
    const prefixed: DocConfig = {
      ...config,
      nodeIdGenerator: new PrefixGenerator("ok-"),
    };
    const legacy: LegacyJsonDoc = [
      "ok-root",
      "root",
      {},
      [["ok-1", "note", {}]],
    ];
    const doc = Doc.fromJSON(
      { ...prefixed, id: "ok-root" },
      fromLegacyJson(prefixed, legacy),
    );
    expect(treeOf(doc.root)).toStrictEqual(legacyTreeOf(legacy));
    const bad: LegacyJsonDoc = ["ok-root", "root", {}, [["bad", "note", {}]]];
    expect(() => fromLegacyJson(prefixed, bad)).toThrowError(
      "Invalid node id: bad.",
    );
  });

  test("with a generator without allNodes, only the root's id is checked", () => {
    const timeConfig: DocConfig = {
      ...config,
      nodeIdGenerator: {
        generate: () => "ts-1",
        validate: (id) => id.startsWith("ts-"),
      },
    };
    const legacy: LegacyJsonDoc = ["ts-1", "root", {}, [["any", "note", {}]]];
    const json = fromLegacyJson(timeConfig, legacy);
    const doc = Doc.fromJSON({ ...timeConfig, id: "ts-1" }, json);
    expect(treeOf(doc.root)).toStrictEqual(legacyTreeOf(legacy));
  });

  test("the register of the config's extensions does not run", () => {
    // It adds a note to an empty document, as a new document is.
    const normalizing: DocConfig = {
      ...config,
      extensions: [
        ...config.extensions,
        {
          register: (doc) =>
            doc.onNormalize(() => {
              if (!doc.root.first) doc.root.append(doc.createNode(Note));
            }),
        },
      ],
    };
    const legacy: LegacyJsonDoc = [ROOT_ID, "root", {}, [["a.0", "note", {}]]];
    const json = fromLegacyJson(normalizing, legacy);
    const doc = Doc.fromJSON({ ...config, id: ROOT_ID }, json);
    expect(treeOf(doc.root)).toStrictEqual(legacyTreeOf(legacy));
  });

  test("an id twice throws", () => {
    const legacy: LegacyJsonDoc = [
      ROOT_ID,
      "root",
      {},
      [["a.0", "note", {}, [["a.0", "note", {}]]]],
    ];
    expect(() => fromLegacyJson(config, legacy)).toThrowError(
      "The node id 'a.0' is twice in the document.",
    );
  });

  test("a value whose fromJSON throws throws, though applying operations hides it", () => {
    const Strict = defineNode({
      type: "strict",
      state: {
        value: defineState({
          fromJSON: (json) => {
            if (json !== undefined && typeof json !== "string")
              throw new Error("Not a string");
            return json ?? "";
          },
        }),
      },
    });
    const strictConfig: DocConfig = {
      type: "root",
      mode: testMode(),
      extensions: [{ nodes: [Strict] }],
    };
    const legacy: LegacyJsonDoc = [
      ROOT_ID,
      "root",
      {},
      [["a.0", "strict", { value: "1" }]],
    ];
    expect(() => fromLegacyJson(strictConfig, legacy)).toThrowError(
      "The legacy document could not be loaded with this config",
    );
  });

  test("a value that does not end up in the document as its definition reads it throws", () => {
    // Its fromJSON does not give the same value twice for the same JSON.
    let reads = 0;
    const Counted = defineNode({
      type: "counted",
      state: {
        value: defineState({
          fromJSON: (json) => `${String(json)}#${reads++}`,
        }),
      },
    });
    const countedConfig: DocConfig = {
      type: "root",
      mode: testMode(),
      extensions: [{ nodes: [Counted] }],
    };
    const legacy: LegacyJsonDoc = [
      ROOT_ID,
      "root",
      {},
      [["a.0", "counted", { value: '"a"' }]],
    ];
    expect(() => fromLegacyJson(countedConfig, legacy)).toThrowError(
      "The value of the state key 'value' of the node 'a.0' is not the one its definition reads.",
    );
  });
});

describe.runIf(ofOrdered)("upgradeOperations", () => {
  test("a batch of the previous format applies as it did", () => {
    const doc = textDoc();
    const id = nextNodeId(doc);
    const upgraded = upgradeOperations([
      [[0, [[id, "text"]], 0, 0, 0]],
      { [id]: { value: '"old"' } },
    ]);
    expect(upgraded).toStrictEqual([id, [0, "text"], [3, "value", "old"]]);
    doc.applyOperations(upgraded);
    doc.forceCommit();
    assertDoc(doc, ["old"]);
  });

  test("a batch of the current format is returned as it is", () => {
    const batch: Operations = ["", 1, "a"];
    expect(upgradeOperations(batch)).toBe(batch);
  });

  test.each([
    [
      "an old batch's id",
      () => upgradeOperations([[], Object.fromEntries([["__proto__", {}]])]),
    ],
    [
      "an old batch's state key",
      () =>
        upgradeOperations([
          [],
          { a: Object.fromEntries([["__proto__", "1"]]) },
        ]),
    ],
    [
      "a legacy document's id",
      () =>
        fromLegacyJson(config, [
          ROOT_ID,
          "root",
          {},
          [["__proto__", "note", { body: '"a"' }]],
        ]),
    ],
  ])("a key that every object has, from %s, throws", (_, load) => {
    expect(load).toThrowError("is a key that every object has");
    expect(Object.prototype).not.toHaveProperty("value");
  });
});

describe.runIf(ofOrdered)("fromV05Json", () => {
  test("a document of DocNode 0.5.1 loads with the same ids, tree and values", () => {
    const { id, json, tree } = v05Document();
    const load = (stored: JsonDoc) => {
      const doc = Doc.fromJSON({ ...textNoteConfig, id }, stored);
      doc.forceCommit();
      return doc;
    };
    expect(() => load(json)).toThrowError(
      "convert it with `fromV05Json` from `@docukit/compat/docnode`",
    );
    const doc = load(fromV05Json(json));
    expect(treeOf(doc.root)).toStrictEqual(tree);
    // Saved again, the document is of the current version: converted again,
    // it stays the same, so a migration can run twice or on each load.
    const saved = doc.toJSON();
    expect(load(saved).toJSON()).toStrictEqual(saved);
    expect(fromV05Json(saved)).toBe(saved);
  });

  const long = ["s".repeat(40) + "a", "s".repeat(40) + "b"];
  test.each([
    // Lengths 3 and 1 more of it; 0 shared, "abc"; 2 shared, "d".
    ["50,-abc1d", "50.abcabd"],
    // The ones of `v05Document`.
    ["70,--d1A1eZ", "70.-d1A-deZ"],
    // 40 shared characters take 2 digits ("c0").
    [`m10,-${long[0]}c0b`, `m10.${long.join("")}`],
    ["30,-éa0b", "30.éaéb"],
    // A session with a dot, after the comma: "a." and "ab".
    ["30,-a.0b", "30.a.ab"],
    // Only ids of a custom generator: no sessions.
    ["", ""],
  ])("the sessions %j of 0.5 are %j", (sessions, converted) => {
    const { json } = v05Document();
    Reflect.set(json, 7, sessions);
    expect(fromV05Json(json)[7]).toBe(converted);
  });

  test.each([
    "50.abcabd",
    // Sessions with a comma, after the dot: "a," and "b,".
    "30.a,b,",
  ])("a document whose sessions %j are of 0.6 stays the same", (sessions) => {
    const { json } = v05Document();
    Reflect.set(json, 7, sessions);
    expect(fromV05Json(json)).toBe(json);
  });

  test("a document without nodes stays the same", () => {
    const empty: JsonDoc = ["root", {}];
    expect(fromV05Json(empty)).toBe(empty);
  });

  test.each([
    // A shared count of 3 digits, more shared characters than the session
    // before has, more characters than the text has, or text after them.
    "1,zzzs",
    "1,0s",
    "3,-s",
    "1,-st",
    // No comma, or a second session without its shared count.
    "1-s",
    "50,-abc",
  ])("sessions %j that are not of 0.5 throw", (sessions) => {
    const { json } = v05Document();
    Reflect.set(json, 7, sessions);
    expect(() => fromV05Json(json)).toThrowError(
      "The document's sessions are not the ones of DocNode 0.5.",
    );
  });
});
