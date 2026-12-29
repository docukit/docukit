import {
  Doc,
  type DocNode,
  type JsonDoc,
  type Operations,
  type Version,
  defineNode,
  number,
  operationsSince,
  text,
  versionOf,
  ordered,
} from "@docukit/docnode";
import { describe, expect, test } from "vitest";
import { seedTimeout } from "../../../utils/seeds.js";
import { ofSeeds, seedStarts, syncs } from "../fuzz/trees/utils.js";
import {
  Box,
  Paragraph,
  config,
  paragraph,
  textDoc,
  treeOf,
} from "../../text/utils.js";

const own = { ...config, id: textDoc().root.id };

/** What `operationsSince` sends, as it travels. */
const since = (doc: Doc, version: Version) =>
  JSON.parse(JSON.stringify(operationsSince(doc, version))) as Operations;

/** A document with a paragraph for each of `texts`, and a copy of it. */
function copies(...texts: string[]) {
  const a = new Doc(own);
  for (const value of texts) paragraph(a, value);
  a.forceCommit();
  return [a, Doc.fromJSON(own, a.toJSON())] as const;
}

/** The paragraph at `index` of `doc`. */
const at = (doc: Doc, index: number) => {
  const found: DocNode<typeof Paragraph>[] = [];
  doc.root.descendants().forEach((node) => {
    if (node.is(Paragraph)) found.push(node);
  });
  return found[index]!;
};

/** Each one gets what it does not have of the other. They end the same. */
function meet(a: Doc, b: Doc) {
  const [forA, forB] = [since(b, versionOf(a)), since(a, versionOf(b))];
  a.applyOperations(forA);
  b.applyOperations(forB);
  expect(JSON.stringify(a.toJSON())).toBe(JSON.stringify(b.toJSON()));
  return treeOf(a);
}

describe("crdt(), two copies that were apart", () => {
  test("get what each other did", () => {
    const [a, b] = copies("hello world", "second");
    at(a, 0).state.body.insert(5, " big");
    at(a, 1).state.title.set("title");
    paragraph(a, "of a");
    a.forceCommit();
    at(b, 0).state.body.delete(0, 3);
    at(b, 1).move(at(b, 0), "before");
    b.forceCommit();
    // What a put after "second" goes with it.
    expect(meet(a, b)).toStrictEqual(["second", "of a", "lo big world"]);
    expect(at(b, 0).state.title.get()).toBe("title");
  });

  test("fire no event if there is nothing new", () => {
    const [a, b] = copies("one");
    at(a, 0).state.body.delete(0, 1);
    a.forceCommit();
    meet(a, b);
    let events = 0;
    b.onChange(() => events++);
    b.applyOperations(since(a, versionOf(b)));
    expect(events).toBe(0);
  });

  test("get a delete that was lost", () => {
    const [a, b] = copies("one", "two");
    at(a, 0).delete();
    a.forceCommit();
    // Nobody knows that it is missing: a delete takes no id.
    paragraph(a, "three");
    a.onChange(({ operations }) => b.applyOperations(operations));
    a.forceCommit();
    expect(treeOf(b)).toStrictEqual(["one", "two", "three"]);
    expect(meet(a, b)).toStrictEqual(["two", "three"]);
  });

  test("get what an undo brought back", () => {
    const undoManager = { maxUndoSteps: 10, mergeInterval: 0 };
    const [first] = copies("one", "two");
    const json = first.toJSON();
    const a = Doc.fromJSON({ ...own, undoManager }, json);
    const b = Doc.fromJSON(own, json);
    at(a, 0).state.title.set("title");
    a.forceCommit();
    at(a, 0).delete();
    at(a, 0).state.body.delete(1, 1);
    a.forceCommit();
    meet(a, b);
    a.undoManager.undo();
    expect(meet(a, b)).toStrictEqual(["one", "two"]);
    expect(at(b, 0).state.title.get()).toBe("title");
  });

  test("get a value whose turn is lower than the ids of its edit", () => {
    const [a, b] = copies("x".repeat(100), "last");
    // The new node takes an id above the one before it, but no turn.
    const node = paragraph(b, "");
    at(b, 0).state.title.set("title");
    b.forceCommit();
    node.state.body.insert(0, "more");
    b.forceCommit();
    meet(a, b);
    expect(at(a, 0).state.title.get()).toBe("title");
  });

  test("get the batches that wait", () => {
    const [a, b] = copies("one");
    const c = Doc.fromJSON(own, a.toJSON());
    const sent: Operations[] = [];
    c.onChange(({ operations }) => sent.push(operations));
    for (const letter of ["a", "b"]) {
      at(c, 0).state.body.insert(0, letter);
      c.forceCommit();
    }
    a.applyOperations(sent[1]!);
    expect(meet(a, b)).toStrictEqual(["one"]);
    b.applyOperations(sent[0]!);
    expect(treeOf(b)).toStrictEqual(["baone"]);
  });

  test("get all of it with an empty version", () => {
    const [a] = copies("one");
    at(a, 0).state.body.insert(3, "!");
    a.forceCommit();
    expect(operationsSince(a, {})).toStrictEqual(["=", 10, a.toJSON()]);
    const b = textDoc({ id: a.root.id });
    b.applyOperations(since(a, versionOf(b)));
    expect(b.toJSON()).toStrictEqual(a.toJSON());
  });

  test("get nothing from an empty document", () => {
    const [a] = copies("one");
    const json = a.toJSON();
    a.applyOperations(since(new Doc(own), {}));
    expect(a.toJSON()).toStrictEqual(json);
  });

  test("get the text and the values of the root", () => {
    const Root = defineNode({
      type: "root",
      state: { title: text(), count: number(0) },
    });
    const make = () => {
      const doc = new Doc({ ...own, extensions: [{ nodes: [Root] }] });
      if (!doc.root.is(Root)) throw new Error("another root");
      return { doc, state: doc.root.state };
    };
    const [a, b] = [make(), make()];
    b.state.count.set(1);
    b.doc.forceCommit();
    a.state.title.insert(0, "title");
    a.state.count.set(2);
    a.doc.forceCommit();
    meet(a.doc, b.doc);
    expect(b.state.title.get()).toBe("title");
  });

  test("get what is in a new box", () => {
    const [a, b] = copies("one");
    const box = a.createNode(Box);
    a.root.append(box);
    at(a, 0).move(box, "append");
    a.forceCommit();
    expect(meet(a, b)).toStrictEqual([["one"]]);
  });

  test("a message is about as long as what changed", () => {
    const [a, b] = copies(
      ...Array.from({ length: 200 }, (_, i) => `line ${i}`),
    );
    const version = versionOf(b);
    for (let i = 0; i < 20; i++) at(a, 3).state.body.insert(i, "x");
    a.forceCommit();
    const operations = JSON.stringify(operationsSince(a, version));
    expect(operations.length).toBeLessThan(150);
  });

  test("throw in a document of ordered(), or in a transaction", () => {
    const ofOrdered = new Doc({ ...config, mode: ordered() });
    expect(() => versionOf(ofOrdered)).toThrow("need a document of crdt()");
    expect(() => operationsSince(ofOrdered, {})).toThrow("of crdt()");
    const [a] = copies("one");
    paragraph(a, "two");
    expect(() => versionOf(a)).toThrow("during an active transaction");
  });

  test("throw for a copy that does not have the version", () => {
    const [a] = copies("one");
    const version = versionOf(a);
    paragraph(a, "two");
    a.forceCommit();
    const b = textDoc({ id: a.root.id });
    const json: JsonDoc = b.toJSON();
    expect(() => b.applyOperations(operationsSince(a, version))).toThrow(
      "this document does not have the version they start from",
    );
    expect(b.toJSON()).toStrictEqual(json);
  });

  test("throw for a copy that does not have a node that got a value", () => {
    const [a, b] = copies("one");
    const version = versionOf(a);
    at(b, 0).state.title.set("title");
    b.forceCommit();
    const c = new Doc(own);
    const json = c.toJSON();
    const send = () => c.applyOperations(since(b, version));
    expect(send).toThrow(
      "this document does not have the version they start from",
    );
    expect(c.toJSON()).toStrictEqual(json);
    // Once it has the node, it gets the value.
    c.applyOperations(since(a, versionOf(c)));
    send();
    expect(at(c, 0).state.title.get()).toBe("title");
  });

  test("get the values that an extension sets as the document is made", () => {
    const Root = defineNode({
      type: "root",
      state: { count: number(0), size: number(0) },
    });
    const setSize = (doc: Doc) =>
      void (doc.root.is(Root) && doc.root.state.size.set(5));
    const a = new Doc({
      ...own,
      extensions: [{ nodes: [Root], register: setSize }],
    });
    const b = new Doc({ ...own, extensions: [{ nodes: [Root] }] });
    if (!b.root.is(Root)) throw new Error("another root");
    b.root.state.count.set(1);
    b.forceCommit();
    meet(a, b);
    expect(b.root.state.size.get()).toBe(5);
  });

  /** A message with a bit of everything, and copies of the document it is for. */
  const message = () => {
    const undoManager = { maxUndoSteps: 10, mergeInterval: 0 };
    const [first] = copies("one", "two", "three");
    const json = first.toJSON();
    const a = Doc.fromJSON({ ...own, undoManager }, json);
    // What comes in the tick of a load has no undo.
    a.forceCommit();
    at(a, 1).delete();
    a.forceCommit();
    a.undoManager.undo();
    at(a, 0).state.title.set("title");
    at(a, 0).move(at(a, 2), "after");
    at(a, 1).state.body.insert(1, "new");
    at(a, 1).state.body.delete(0, 1);
    paragraph(a, "last");
    a.forceCommit();
    const copy = () => Doc.fromJSON(own, json);
    return { copy, parts: listOf(since(a, versionOf(copy()))[2]) };
  };
  const listOf = (part: unknown): unknown[] =>
    Array.isArray(part) ? part : [];
  const send = (doc: Doc, parts: unknown) => {
    const json = JSON.stringify(["=", 11, parts]);
    doc.applyOperations(JSON.parse(json) as Operations);
  };

  test.each([
    ["no parts", () => 1],
    ["no sessions", (parts: unknown[]) => parts.with(0, 1)],
    ["a text that is not one", (parts: unknown[]) => parts.with(3, {})],
    [
      // The third column, with 7 zeros.
      "runs of no items",
      (parts: unknown[]) =>
        parts.with(2, String(parts[2]).split(",").with(2, "1B").join(",")),
    ],
    ["less letters", (parts: unknown[]) => parts.with(3, "")],
    ["no nodes", (parts: unknown[]) => parts.with(4, [])],
    ["nodes without values", (parts: unknown[]) => parts.with(4, [["p", 1]])],
    [
      "a clock that is too high",
      (parts: unknown[]) => parts.with(1, "-,-,oVVVVVVVVV0"),
    ],
    ["no keys", (parts: unknown[]) => parts.with(5, [])],
    ["no values", (parts: unknown[]) => parts.with(7, [])],
    ["a batch that is not one", (parts: unknown[]) => [...parts, [1]]],
  ])("a message with %s is not valid", (_, change) => {
    const { copy, parts } = message();
    const b = copy();
    const json = b.toJSON();
    expect(() => send(b, change(parts))).toThrow("Invalid operations");
    expect(b.toJSON()).toStrictEqual(json);
  });

  test("a message with any character changed throws and changes nothing, or is applied", () => {
    const { copy, parts } = message();
    const digits = "-0Az,";
    const wrong = new Set<string>();
    for (const [i, part] of parts.entries()) {
      if (typeof part !== "string") continue;
      for (let k = 0; k < part.length; k++)
        for (const digit of digits) {
          const b = copy();
          const json = JSON.stringify(b.toJSON());
          try {
            send(
              b,
              parts.with(i, part.slice(0, k) + digit + part.slice(k + 1)),
            );
          } catch (error) {
            const isSame = JSON.stringify(b.toJSON()) === json;
            if (!String(error).startsWith("Error: Invalid") || !isSame)
              wrong.add(`${i} ${k} ${digit} ${String(error)}`);
          }
        }
    }
    expect([...wrong]).toStrictEqual([]);
  });

  test.each(seedStarts(400))(
    "save the same document, 25 seeds from %i",
    { timeout: seedTimeout(6000) },
    ofSeeds(syncs),
  );
});
