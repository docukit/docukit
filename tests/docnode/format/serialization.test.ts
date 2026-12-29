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
  storedTexts,
} from "../utils.js";
import {
  Doc,
  type DocNode,
  type Extension,
  defineNode,
  number,
  string,
  defineState,
} from "@docukit/docnode";
import { test, expect, describe } from "vitest";
import * as v from "valibot";
import { customIds, testMode } from "../../utils/mode.js";

const docOf = (extension: Extension) =>
  new Doc({ type: "root", mode: testMode(), extensions: [extension] });

/** Loads what `stored` stores with another definition of its nodes. */
function loadAsText(stored: Doc) {
  stored.forceCommit();
  return Doc.fromJSON(
    {
      id: stored.root.id,
      type: "root",
      mode: testMode(),
      extensions: [TextExtension],
    },
    stored.toJSON(),
  );
}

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
      mode: testMode(),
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
      mode: testMode(),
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
          mode: testMode(),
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
      mode: testMode(),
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
      mode: testMode(),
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
        mode: testMode(),
        extensions: [TextExtension],
      },
      stored.toJSON(),
    );
    assertDoc(doc, ["1", "2", "__2.1", "__2.2", "3", "4"]);
  });

  test("fromJSON with invalid state should not be imported", () => {
    // value is a number here, but it should be a string
    const NumberText = defineNode({
      type: "text",
      state: { value: number(0) },
    });
    const stored = docOf({ nodes: [NumberText] });
    const number1 = stored.createNode(NumberText);
    number1.state.value.set(1);
    stored.root.append(number1);
    const doc = loadAsText(stored);
    const node = doc.root.first as DocNode<typeof Text>;
    expect(node.state.value.get()).toStrictEqual("");
    assertJson(doc, ["root", {}, [["text", {}]]]);
  });

  test("Boolean state should be serialized as a number", () => {
    const doc = new Doc({
      type: "root",
      mode: testMode(),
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
          mode: testMode(),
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
          mode: testMode(),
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
    const Other = defineNode({ type: "node-not-registered", state: {} });
    const stored = docOf({ nodes: [Other] });
    stored.root.append(stored.createNode(Other));
    expect(() => loadAsText(stored)).toThrowError(
      "Attempted to create a node of type 'node-not-registered' that was not registered.",
    );
  });

  test("fromJSON contains a state that is not registered should throw", () => {
    const Other = defineNode({
      type: "text",
      state: { notRegistered: string("") },
    });
    const stored = docOf({ nodes: [Other] });
    const node = stored.createNode(Other);
    node.state.notRegistered.set("1");
    stored.root.append(node);
    expect(() => loadAsText(stored)).toThrowError(
      "Attempted to create a node of type 'text' with a state that is not registered: notRegistered",
    );
  });

  test("an empty document is stored without its id and loads with the given one", () => {
    const id = "01kcfhzz66v3393xhggx6aeb6t";
    const doc = Doc.fromJSON(
      { type: "root", mode: testMode(), extensions: [TextExtension], id },
      ["root", {}],
    );
    doc.forceCommit();
    expect(doc.root.id).toBe(id);
    expect(doc.toJSON()).toStrictEqual(["root", {}]);
  });

  test.runIf(customIds)(
    "fromJSON with custom nodeIdGenerator without allNodes validates only root",
    () => {
      const baseTime = Date.now();
      const doc = Doc.fromJSON(
        {
          id: `ts-${baseTime}`,
          type: "root",
          mode: testMode(),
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
    },
  );

  test("fromJSON with custom nodeIdGenerator without allNodes rejects invalid root", () => {
    const baseTime = Date.now();
    expect(() =>
      Doc.fromJSON(
        {
          id: "bad-root",
          type: "root",
          mode: testMode(),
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

  test.runIf(customIds)(
    "fromJSON with custom nodeIdGenerator with allNodes validates all nodes",
    () => {
      const doc = Doc.fromJSON(
        {
          id: "ok-root",
          type: "root",
          mode: testMode(),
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
    },
  );

  test.runIf(customIds)(
    "fromJSON with custom nodeIdGenerator with allNodes rejects invalid child",
    () => {
      expect(() =>
        Doc.fromJSON(
          {
            id: "ok-root",
            type: "root",
            mode: testMode(),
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
    },
  );
});
