/* eslint-disable @typescript-eslint/no-empty-function */
import {
  text,
  Text,
  assertDoc,
  init,
  assertJson,
  TextExtension,
  TestExtension,
  TestNode,
  checkUndoManager,
  packed,
  readable,
  storedTexts,
} from "./utils.js";
import {
  Doc,
  type DocNode,
  defineNode,
  string,
  defineState,
  type Json,
  crdt,
  ordered,
} from "@docukit/docnode";
import { test, expect, describe } from "vitest";
import * as v from "valibot";

const ROOT_ID = "01kdjkhm2wkfkcw7xkjdjrd1cc";

/** A stored document of one text node "1", readable. */
const storedText = () => {
  const stored = readable(storedTexts(ROOT_ID, ["1"], ["1"]));
  if (stored.length === 2) throw new Error("The document has a node");
  return stored;
};

/** `storedText()`, with its node of `type` instead. */
const storedWithType = (type: [name: string, ...keys: string[]]) => {
  const stored = storedText();
  stored[2] = [type];
  return packed(stored);
};

describe.todo("toJSON", () => {});
describe.todo("fromJSON", () => {});

describe("json serialization", () => {
  test("toJSON", () => {
    init(({ doc }) => {
      const state1 = ["1", "2", "__2.1", "__2.2", "3", "4"];
      doc.root.first?.next?.append(...text(doc, "2.1", "2.2"));
      assertDoc(doc, state1);
      // IMPORTANT: Make sure c is always the last property of each node.
      // It makes the JSON more readable/understandable.
      assertJson(doc, [
        "root",
        {},
        [
          ["text", { value: '"1"' }],
          [
            "text",
            { value: '"2"' },
            [
              ["text", { value: '"2.1"' }],
              ["text", { value: '"2.2"' }],
            ],
          ],
          ["text", { value: '"3"' }],
          ["text", { value: '"4"' }],
        ],
      ]);
    });
  });

  test("DocNode.toJSON() - default state should not be included", () => {
    const X = defineNode({ type: "X", state: { foo: string("default") } });
    const doc = new Doc({
      type: "root",
      mode: ordered(),
      extensions: [{ nodes: [X] }],
    });
    const node1 = doc.createNode(X);
    doc.root.append(node1);
    const json = node1.toJSON();
    const [, ...rest] = json;
    expect(rest).toStrictEqual(["X", {}]);
  });

  test("DocNode.toJSON() - default state should not be included - non primitive value", () => {
    const myObject = v.object({ foo: v.string(), bar: v.string() });

    const X = defineNode({
      type: "X",
      state: {
        myObject: defineState({
          fromJSON: (json) =>
            v.parse(myObject, json ?? { foo: "foo", bar: "bar" }),
        }),
      },
    });
    const doc = new Doc({
      type: "root",
      mode: ordered(),
      extensions: [{ nodes: [X] }],
    });
    checkUndoManager(1, doc, () => {
      const node1 = doc.createNode(X);
      doc.root.append(node1);
      assertJson(doc, ["root", {}, [["X", {}]]]);
      node1.state.myObject.set({ foo: "foo2", bar: "bar2" });
      assertJson(doc, [
        "root",
        {},
        [["X", { myObject: '{"foo":"foo2","bar":"bar2"}' }]],
      ]);
      // setting state to default value
      node1.state.myObject.set({ foo: "foo", bar: "bar" });
      assertJson(doc, ["root", {}, [["X", {}]]]);
      const json2 = doc.toJSON({ unsafe: true });
      const doc2 = Doc.fromJSON(
        {
          id: doc.root.id,
          type: "root",
          mode: ordered(),
          extensions: [{ nodes: [X] }],
        },
        json2,
      );
      const node2 = doc2.root.first as DocNode<typeof X>;
      expect(node2.state.myObject.get()).toStrictEqual({
        foo: "foo",
        bar: "bar",
      });
    });
  });

  test("toJSON should throw in normalize or update stage if unsafe is not true", () => {
    const doc = new Doc({
      type: "root",
      mode: ordered(),
      extensions: [
        {
          nodes: [Text],
          register: (doc) => {
            doc.onNormalize(() => {
              expect(() => doc.toJSON()).toThrowError(
                "Cannot serialize a document during an active transaction.",
              );
            });
          },
        },
      ],
    });
    checkUndoManager(1, doc, () => {
      doc.root.append(...text(doc, "1"));
      expect(() => doc.toJSON()).toThrowError(
        "Cannot serialize a document during an active transaction.",
      );
    });
  });

  test("fromJSON", () => {
    const stored = new Doc({
      type: "root",
      mode: ordered(),
      extensions: [TextExtension],
    });
    const [one, two, three, four] = text(stored, "1", "2", "3", "4");
    two!.append(...text(stored, "2.1", "2.2"));
    stored.root.append(one!, two!, three!, four!);
    stored.forceCommit();
    const doc = Doc.fromJSON(
      {
        id: stored.root.id,
        type: "root",
        mode: ordered(),
        extensions: [TextExtension],
      },
      stored.toJSON(),
    );
    assertDoc(doc, ["1", "2", "__2.1", "__2.2", "3", "4"]);
  });

  test("fromJSON with invalid state should not be imported", () => {
    const stored = storedText();
    // value is a number here, but it should be a string
    stored[6] = [1];
    const doc = Doc.fromJSON(
      {
        id: ROOT_ID,
        type: "root",
        mode: ordered(),
        extensions: [TextExtension],
      },
      packed(stored),
    );
    const node = doc.root.first as DocNode<typeof Text>;
    expect(node.state.value.get()).toStrictEqual("");
    assertJson(doc, ["root", {}, [["text", {}]]]);
  });

  test("Boolean state should be serialized as a number", () => {
    const doc = new Doc({
      type: "root",
      mode: ordered(),
      extensions: [TestExtension],
    });
    const node = doc.createNode(TestNode);
    checkUndoManager(1, doc, () => {
      doc.root.append(node);

      // default value is not exported
      const [_id, ...rest] = node.toJSON();
      expect(rest).toStrictEqual(["test", {}]);
      assertJson(doc, ["root", {}, [["test", {}]]]);
      const doc2 = Doc.fromJSON(
        {
          id: doc.root.id,
          type: "root",
          mode: ordered(),
          extensions: [TestExtension],
        },
        doc.toJSON({ unsafe: true }),
      );
      const node2 = doc2.root.first as DocNode<typeof TestNode>;
      expect(node2.state.boolean.get()).toStrictEqual(false);
      assertJson(doc2, ["root", {}, [["test", {}]]]);

      // setting value to true
      node.state.boolean.set(true);
      const [_id2, ...rest2] = node.toJSON();
      expect(rest2).toStrictEqual(["test", { boolean: 1 }]);
      assertJson(doc, ["root", {}, [["test", { boolean: "1" }]]]);
      const doc3 = Doc.fromJSON(
        {
          id: doc.root.id,
          type: "root",
          mode: ordered(),
          extensions: [TestExtension],
        },
        doc.toJSON({ unsafe: true }),
      );
      const node3 = doc3.root.first as DocNode<typeof TestNode>;
      expect(node3.state.boolean.get()).toStrictEqual(true);
      assertJson(doc3, ["root", {}, [["test", { boolean: "1" }]]]);
    });
  });

  test("fromJSON contains a node that is not registered should throw", () => {
    expect(() =>
      Doc.fromJSON(
        {
          id: ROOT_ID,
          type: "root",
          mode: ordered(),
          extensions: [TextExtension],
        },
        storedWithType(["node-not-registered", "value"]),
      ),
    ).toThrowError(
      "Attempted to create a node of type 'node-not-registered' that was not registered.",
    );
  });

  test("fromJSON contains a state that is not registered should throw", () => {
    expect(() =>
      Doc.fromJSON(
        {
          id: ROOT_ID,
          type: "root",
          mode: ordered(),
          extensions: [TextExtension],
        },
        storedWithType(["text", "notRegistered"]),
      ),
    ).toThrowError(
      "Attempted to create a node of type 'text' with a state that is not registered: notRegistered",
    );
  });

  test("an empty document is stored without its id and loads with the given one", () => {
    const id = "01kcfhzz66v3393xhggx6aeb6t";
    const doc = Doc.fromJSON(
      { type: "root", mode: ordered(), extensions: [TextExtension], id },
      ["root", {}],
    );
    doc.forceCommit();
    expect(doc.root.id).toBe(id);
    expect(doc.toJSON()).toStrictEqual(["root", {}]);
  });

  test("fromJSON with custom nodeIdGenerator without allNodes validates only root", () => {
    const baseTime = Date.now();
    const doc = Doc.fromJSON(
      {
        id: `ts-${baseTime}`,
        type: "root",
        mode: ordered(),
        extensions: [TextExtension],
        nodeIdGenerator: {
          generate: () => `ts-${baseTime}`,
          validate: (id) => id.startsWith("ts-"),
        },
      },
      storedTexts(`ts-${baseTime}`, ["compact-1", "compact-2"], ["1", "2"]),
    );
    expect(doc.root.id).toBe(`ts-${baseTime}`);
    assertDoc(doc, ["1", "2"]);
  });

  test("fromJSON with custom nodeIdGenerator without allNodes rejects invalid root", () => {
    const baseTime = Date.now();
    expect(() =>
      Doc.fromJSON(
        {
          id: "bad-root",
          type: "root",
          mode: ordered(),
          extensions: [TextExtension],
          nodeIdGenerator: {
            generate: () => `ts-${baseTime}`,
            validate: (id) => id.startsWith("ts-"),
          },
        },
        ["root", {}],
      ),
    ).toThrowError("Invalid document id: bad-root.");
  });

  test("fromJSON with custom nodeIdGenerator with allNodes validates all nodes", () => {
    const doc = Doc.fromJSON(
      {
        id: "ok-root",
        type: "root",
        mode: ordered(),
        extensions: [TextExtension],
        nodeIdGenerator: {
          generate: () => `ok-${Date.now()}`,
          validate: (id) => id.startsWith("ok-"),
          allNodes: true,
        },
      },
      storedTexts("ok-root", ["ok-1", "ok-2"], ["1", "2"]),
    );
    expect(doc.root.id).toBe("ok-root");
    assertDoc(doc, ["1", "2"]);
  });

  test("fromJSON with custom nodeIdGenerator with allNodes rejects invalid child", () => {
    expect(() =>
      Doc.fromJSON(
        {
          id: "ok-root",
          type: "root",
          mode: ordered(),
          extensions: [TextExtension],
          nodeIdGenerator: {
            generate: () => `ok-${Date.now()}`,
            validate: (id) => id.startsWith("ok-"),
            allNodes: true,
          },
        },
        storedTexts("ok-root", ["bad-child"], ["1"]),
      ),
    ).toThrowError("Invalid node id: bad-child.");
  });
});

/** `json` as it is after it travels or is stored. */
const parsed = <T>(json: T) =>
  v.parse(
    v.custom<T>(() => true),
    JSON.parse(JSON.stringify(json)),
  );

/** A list that is not a plain one: it is stored as `JSON.stringify` writes it. */
class Numbers extends Array<number> {}

describe.each([
  ["ordered()", ordered],
  ["crdt()", crdt],
])("%s, a value that JSON writes as another one", (_, mode) => {
  /**
   * What is stored of `value`, whose default is `fallback`: by who sets it, by
   * who gets its operations, and by who loads the document. It is set before
   * and after its node is in the document.
   */
  const stored = (fallback: Json, value: Json) => {
    const Item = defineNode({
      type: "item",
      state: {
        value: defineState({
          fromJSON: (json) => (json === undefined ? fallback : json),
        }),
      },
    });
    const extensions = [{ nodes: [Item] }];
    const author = new Doc({ type: "root", mode: mode(), extensions });
    const own = { type: "root", mode: mode(), extensions, id: author.root.id };
    const other = new Doc(own);
    author.onChange(({ operations }) =>
      other.applyOperations(parsed(operations)),
    );
    const [before, after] = [author.createNode(Item), author.createNode(Item)];
    before.state.value.set(value);
    author.root.append(before, after);
    author.forceCommit();
    after.state.value.set(value);
    author.forceCommit();
    const loaded = Doc.fromJSON(own, parsed(author.toJSON()));
    const [first, ...others] = [author, other, loaded].map((doc) =>
      JSON.stringify(doc.toJSON()),
    );
    expect(others).toStrictEqual([first, first]);
    return [before, after].map((node) => node.toJSON()[2]);
  };

  test.each<[string, Json, Json]>([
    ["an undefined member", {}, { x: undefined }],
    ["one between others", { a: 1, b: 2 }, { a: 1, x: undefined, b: 2 }],
    ["a nested one", { a: { b: [{}] } }, { a: { b: [{ x: undefined }] } }],
    ["a number that is not finite", { x: null }, { x: NaN }],
    ["one that is the value", null, Infinity],
    ["a list of a class", { x: [1, 2] }, { x: Numbers.of(1, 2) }],
  ])("the default with %s is not stored", (_, fallback, value) => {
    expect(stored(fallback, value)).toStrictEqual([{}, {}]);
  });

  test.each<[string, Json, Json]>([
    ["a member less", { a: 1, b: 2 }, { a: 1, b: undefined }],
    ["a member more", { a: 1 }, { a: 1, b: 2 }],
    ["another member", { a: { b: 1 } }, { a: { b: 2, x: undefined } }],
    ["a longer list", { a: [1] }, { a: [1, 2] }],
    ["an object for a list", { a: [] }, { a: {} }],
    ["a list for an object", { a: {} }, { a: [] }],
    ["a string for null", { a: null }, { a: "null" }],
    ["null for an object", { a: 1 }, null],
  ])("another one with %s is stored", (_, fallback, value) => {
    expect(parsed(stored(fallback, value))).toStrictEqual([
      { value: parsed(value) },
      { value: parsed(value) },
    ]);
  });
});
