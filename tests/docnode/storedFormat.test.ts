import {
  Doc,
  defineNode,
  defineState,
  number,
  string,
  text as text_,
  type ChangeEvent,
  type DocConfig,
  type Diff,
  type DocNode,
  type Extension,
  type JsonDoc,
} from "@docukit/docnode";
import { fromLegacyJson } from "@docukit/docnode/compat";
import { describe, expect, test } from "vitest";
import {
  TestExtension,
  TestNode,
  Text,
  checkUndoManager,
  humanReadableOperations,
  idColumns,
  idsOf,
  loadAndSave,
  intColumnOf,
  intsOf,
  intWidthOf,
  packed,
  readable,
  repeatedColumn,
  repeatedSignedColumn,
  type ReadableDoc,
  withBase64,
  sessionOf,
  text,
  textDoc,
  textDocConfig as config,
  TextExtension,
  assertDoc,
} from "./utils.js";
import {
  batchesOf,
  config as paragraphConfig,
  first,
  paragraph,
  textDoc as paragraphDoc,
} from "./text/utils.js";

const ROOT_ID = "01kc52hq510g6y44jhq0wqrjb3";
type StoredTypes = [name: string, ...keys: string[]][];

/** `docConfig` with the id `Doc.fromJSON` needs: a stored document has none. */
const withId = (docConfig: DocConfig, id = ROOT_ID) => ({ ...docConfig, id });

/** The `letters` column of a stored document. */
const lettersOf = (json: JsonDoc) => {
  const doc = readable(json);
  return doc.length === 2 ? [] : doc[10];
};

describe("stored format", () => {
  test("the root, then the other nodes in preorder as columns", () => {
    const doc = textDoc();
    checkUndoManager(1, doc, () => {
      doc.root.append(...text(doc, "1", "2", "3"));
      doc.root.first!.next!.append(...text(doc, "2.1", "2.2"));
    });
    doc.forceCommit();
    expect(readable(doc.toJSON())).toStrictEqual([
      "root",
      {},
      [["text", "value"]],
      [0, 0, 0, 0, 0],
      [3, 0, 2, 0, 0, 0],
      [1, 1, 1, 1, 1],
      ["1", "2", "2.1", "2.2", "3"],
      [sessionOf(doc)],
      // clocks 0-1, then 3-4 (1 after the next one, 2), then 2 alone in
      // the same session (3 before 5)
      [0, 0, 2, 0, 1, 2, 0, -3, 1],
    ]);
    expect(loadAndSave(doc)).toStrictEqual(doc.toJSON());
  });

  test("a stored document of 4 nodes, column by column", () => {
    const Item = defineNode({
      type: "item",
      state: { label: string(""), count: number(0) },
    });
    const doc = new Doc({
      type: "root",
      id: ROOT_ID,
      extensions: [{ nodes: [Item] }],
    });
    const item = (label: string, count: number) => {
      const node = doc.createNode(Item);
      if (label) node.state.label.set(label);
      node.state.count.set(count);
      return node;
    };
    doc.root.append(item("a", 5), item("b", 7), item("c", 9));
    doc.root.first!.append(item("", 1));
    doc.forceCommit();
    const json = doc.toJSON();
    // Each character is a digit of 5 bits of "-0123456789A…". In the type,
    // children and masks columns, n is the digit 2n, and "k more of the
    // last" is 2k - 1: "51-2" is 3, 1, 0 and 2 more.
    expect(json).toStrictEqual([
      "root",
      {},
      [["item", "label", "count"]],
      "-4",
      "51-2",
      "5350",
      // The integers 5 and 1 hold two places in a row: -2.
      ["a", -2, "b", 0, "c", 0],
      // The session, which changes with time: "H,-RU204knX5" is its
      // length, 9 (18 in zigzag, "H"), then no characters shared with a
      // session before, and its 9.
      expect.any(String),
      // Sessions 0, 0, 0; clocks 0, then 2 after 1 (3), then 3 before 4
      // (1); lengths 1, 1, 2.
      "13,-7A,517",
      "AQUBBwk",
    ]);
    expect(readable(json).slice(3)).toStrictEqual([
      [0, 0, 0, 0],
      [3, 1, 0, 0, 0],
      [3, 2, 3, 3],
      ["a", -2, "b", 0, "c", 0],
      [sessionOf(doc)],
      [0, 0, 1, 0, 2, 1, 0, -3, 2],
      "AQUBBwk",
    ]);
    expect(loadAndSave(doc)).toStrictEqual(json);
  });

  test("a run of ids can go down, as prepending makes it", () => {
    const doc = textDoc();
    for (const value of ["1", "2", "3"]) doc.root.prepend(...text(doc, value));
    doc.forceCommit();
    expect(idsOf(doc)).toStrictEqual([0, 2, -3]);
    // Session 0, clock 2, length -3: each number n is 2n, in zigzag.
    expect(doc.toJSON()[8]).toStrictEqual("-,7,A");
    expect(loadAndSave(doc)).toStrictEqual(doc.toJSON());
  });

  test("the ids of nodes of other sessions", () => {
    const a = textDoc();
    const b = Doc.fromJSON(withId(config, a.root.id), a.toJSON());
    b.forceCommit();
    const sent: Parameters<Doc["applyOperations"]>[0][] = [];
    b.onChange(({ operations }) => sent.push(operations));
    b.root.append(...text(b, "b1", "b2"));
    b.forceCommit();
    a.root.append(...text(a, "a1"));
    for (const operations of sent) a.applyOperations(operations);
    a.root.append(...text(a, "a2"));
    a.forceCommit();
    const json = a.toJSON();
    expect(readable(json)[7]).toStrictEqual([sessionOf(a), sessionOf(b)]);
    // a1 is clock 0 of the first session, b1 and b2 clocks 0 and 1 of the
    // second, a2 clock 1 of the first: the session is written minus the
    // previous run's, the clock minus the one that follows the session's
    // last.
    expect(readable(json)[8]).toStrictEqual([0, 0, 1, 1, 0, 2, -1, 0, 1]);
    expect(loadAndSave(a)).toStrictEqual(json);
  });

  test("a loaded document finds the stored session of an id it receives", () => {
    const a = textDoc();
    a.root.append(...text(a, "a1"));
    a.forceCommit();
    const b = Doc.fromJSON(withId(config, a.root.id), a.toJSON());
    b.forceCommit();
    const sent: Parameters<Doc["applyOperations"]>[0][] = [];
    a.onChange(({ operations }) => sent.push(operations));
    a.root.append(...text(a, "a2"));
    a.forceCommit();
    for (const operations of sent) b.applyOperations(operations);
    b.forceCommit();
    // a1 and a2 are one run of the same session, as `a` writes them.
    expect(readable(b.toJSON())[7]).toStrictEqual([sessionOf(a)]);
    expect(b.toJSON()).toStrictEqual(a.toJSON());
  });

  test("the ids of a custom generator are written as they are", () => {
    let n = 0;
    const custom = {
      ...config,
      nodeIdGenerator: {
        generate: () => `ok-${n++}`,
        validate: (id: string) => id.startsWith("ok-"),
      },
    };
    const doc = new Doc(custom);
    doc.root.append(...text(doc, "1", "2"));
    doc.forceCommit();
    expect(readable(doc.toJSON()).slice(7)).toStrictEqual([
      [],
      ["ok-1", "ok-2"],
    ]);
    // Each is a run of length 0: 0 and 1 more, "1" and "1" (a number that
    // comes more times is 2n + 1). The ids follow the integer column.
    expect(doc.toJSON().slice(7)).toStrictEqual([
      "",
      "11,11,11",
      "",
      ["ok-1", "ok-2"],
    ]);
    const loaded = Doc.fromJSON(withId(custom, doc.root.id), doc.toJSON());
    loaded.forceCommit();
    expect(loaded.toJSON()).toStrictEqual(doc.toJSON());
  });

  test("state values are JSON, without the defaults, in the order of the keys", () => {
    const doc = new Doc({ type: "root", extensions: [TestExtension] });
    const node = doc.createNode(TestNode);
    node.state.boolean.set(true);
    node.state.number.set(5);
    node.state.string.set("");
    doc.root.append(node, doc.createNode(TestNode));
    doc.forceCommit();
    const json = doc.toJSON();
    expect(json[2]).toStrictEqual([
      ["test", "string", "number", "boolean", "date"],
    ]);
    // 5 and `true` (1) are integers: `values` holds their places, `-2`.
    expect(readable(json).slice(5, 7)).toStrictEqual([[6, 0], [-2]]);
    expect(intsOf(json)).toStrictEqual([5, 1]);
    expect(loadAndSave(doc)).toStrictEqual(json);
  });

  test("a value equal to its default is not stored, also lists and objects", () => {
    const List = defineNode({
      type: "list",
      state: {
        value: defineState({
          fromJSON: (json): unknown => json ?? [1, { a: 2 }],
        }),
      },
    });
    const doc = new Doc({ type: "root", extensions: [{ nodes: [List] }] });
    const stored = (value: unknown) => {
      const node = doc.createNode(List);
      node.state.value.set(value);
      doc.root.replaceChildren(node);
      doc.forceCommit();
      return doc.toJSON()[6];
    };
    expect(stored([1, { a: 2 }])).toStrictEqual([]);
    expect(stored([1, { a: 3 }])).toStrictEqual([[1, { a: 3 }]]);
    expect(stored([1, { b: 2 }])).toStrictEqual([[1, { b: 2 }]]);
    expect(stored([1, { a: 2, b: 3 }])).toStrictEqual([[1, { a: 2, b: 3 }]]);
    expect(stored([1, {}])).toStrictEqual([[1, {}]]);
    expect(stored([1, [2]])).toStrictEqual([[1, [2]]]);
    expect(stored([null])).toStrictEqual([[null]]);
    expect(stored([1])).toStrictEqual([[1]]);
    expect(stored({ 0: 1 })).toStrictEqual([{ 0: 1 }]);
    expect(stored("1")).toStrictEqual(["1"]);
  });

  test("a value that is not plain JSON (a Date) is stored as its JSON", () => {
    const doc = new Doc({ type: "root", extensions: [TestExtension] });
    const node = doc.createNode(TestNode);
    node.state.date.set(new Date(Date.UTC(2026, 10, 25)));
    doc.root.append(node);
    doc.forceCommit();
    expect(doc.toJSON()[6]).toStrictEqual(["2026-11-25T00:00:00.000Z"]);
    expect(loadAndSave(doc)).toStrictEqual(doc.toJSON());
  });

  test("a value whose JSON is undefined throws, also one from operations", () => {
    // `fromJSON` reads "undefined" as `undefined`. Only the sender's
    // definition has a `toJSON` that writes it back.
    const maybe = (toJSON?: (value: unknown) => string) =>
      defineNode({
        type: "maybe",
        state: {
          value: defineState({
            fromJSON: (json) =>
              json === "undefined" ? undefined : (json ?? ""),
            ...(toJSON && { toJSON }),
          }),
        },
      });
    const Sender = maybe((value) => (value === undefined ? "undefined" : ""));
    const sender = new Doc({ type: "root", extensions: [{ nodes: [Sender] }] });
    const receiver = new Doc({
      type: "root",
      id: sender.root.id,
      extensions: [{ nodes: [maybe()] }],
    });
    const events: ChangeEvent[] = [];
    sender.onChange((event) => events.push(event));
    const node = sender.createNode(Sender);
    sender.root.append(node);
    node.state.value.set(undefined);
    sender.forceCommit();
    receiver.applyOperations(events[0]!.operations);
    receiver.forceCommit();
    expect(() => receiver.toJSON()).toThrowError(
      "The JSON serialization for state value on a node of type maybe is undefined.",
    );
  });

  test("a document without other nodes is the root only", () => {
    const doc = textDoc();
    expect(doc.toJSON()).toStrictEqual(["root", {}]);
    expect(loadAndSave(doc)).toStrictEqual(doc.toJSON());
  });
});

describe("stored format: more shapes", () => {
  test("the root's state is an object of plain JSON", () => {
    const Root = defineNode({
      type: "root",
      state: { a: string(""), b: string("") },
    });
    const doc = new Doc({ type: "root", extensions: [{ nodes: [Root] }] });
    if (!doc.root.is(Root)) throw new Error("The root is of type Root");
    doc.root.state.b.set("x");
    doc.forceCommit();
    expect(doc.toJSON()).toStrictEqual(["root", { b: "x" }]);
    expect(loadAndSave(doc)).toStrictEqual(doc.toJSON());
  });

  test("types alternate", () => {
    const doc = new Doc({
      type: "root",
      extensions: [TextExtension, TestExtension],
    });
    doc.root.append(
      ...text(doc, "1"),
      doc.createNode(TestNode),
      ...text(doc, "2"),
    );
    doc.forceCommit();
    expect(readable(doc.toJSON()).slice(2, 4)).toStrictEqual([
      [
        ["text", "value"],
        ["test", "string", "number", "boolean", "date"],
      ],
      [0, 1, 0],
    ]);
    expect(loadAndSave(doc)).toStrictEqual(doc.toJSON());
  });

  test("an object where the default is not one is stored", () => {
    const Any = defineNode({
      type: "any",
      state: {
        value: defineState({ fromJSON: (json): unknown => json ?? "x" }),
      },
    });
    const doc = new Doc({ type: "root", extensions: [{ nodes: [Any] }] });
    const node = doc.createNode(Any);
    node.state.value.set({ a: 1 });
    doc.root.append(node);
    doc.forceCommit();
    expect(doc.toJSON()[6]).toStrictEqual([{ a: 1 }]);
  });

  test("a document with a custom generator loads ids of DocNode's generator", () => {
    const doc = textDoc();
    doc.root.append(...text(doc, "1"));
    doc.forceCommit();
    const custom = {
      ...config,
      nodeIdGenerator: { generate: () => "x", validate: () => true },
    };
    const loaded = Doc.fromJSON(withId(custom, doc.root.id), doc.toJSON());
    loaded.forceCommit();
    expect(idsOf(loaded)).toStrictEqual([doc.root.first!.id]);
  });
});

describe("integers are stored as bytes in one column", () => {
  const testConfig: DocConfig = { type: "root", extensions: [TestExtension] };

  /** A document with a test node for each of `numbers`, stored. */
  const stored = (numbers: number[]) => {
    const doc = new Doc(testConfig);
    doc.root.append(
      ...numbers.map((value) => {
        const node = doc.createNode(TestNode);
        node.state.number.set(value);
        return node;
      }),
    );
    doc.forceCommit();
    return doc.toJSON();
  };

  /** The numbers of the test nodes of a stored document, loaded. */
  const load = (json: JsonDoc) => {
    const numbers: number[] = [];
    Doc.fromJSON(withId(testConfig), json)
      .root.children()
      .forEach((node) => {
        if (node.is(TestNode)) numbers.push(node.state.number.get());
      });
    return numbers;
  };

  test("values hold 0 in place of each integer, and the column has their bytes", () => {
    const doc = new Doc(testConfig);
    checkUndoManager(1, doc, () => {
      const [a, b] = [doc.createNode(TestNode), doc.createNode(TestNode)];
      a.state.number.set(5);
      b.state.number.set(-3);
      doc.root.append(a, b);
    });
    doc.forceCommit();
    const json = doc.toJSON();
    expect(json[6]).toStrictEqual([-2]);
    // The width (1 byte), then 5 and -3: bytes 1, 5, 253.
    expect(intColumnOf(json)).toBe("AQX9");
    expect(loadAndSave(doc)).toStrictEqual(json);
  });

  test.each([
    [[127, -128], 1],
    [[128], 2],
    [[-129], 2],
    [[32767, -32768], 2],
    [[32768], 4],
    [[-32769], 4],
    [[2 ** 31 - 1, -(2 ** 31)], 4],
  ])(
    "%j take %i bytes each, the fewest that fit them all",
    (numbers, width) => {
      const json = stored([1, ...numbers]);
      expect(intWidthOf(json)).toBe(width);
      expect(intsOf(json)).toStrictEqual([1, ...numbers]);
      expect(load(json)).toStrictEqual([1, ...numbers]);
    },
  );

  test("numbers that are not 32-bit integers stay JSON numbers", () => {
    const numbers = [2 ** 31, -(2 ** 31) - 1, 1.5, 1e12];
    const json = stored([...numbers, 7]);
    expect(json[6]).toStrictEqual([...numbers, 0]);
    expect(intsOf(json)).toStrictEqual([7]);
    expect(load(json)).toStrictEqual([...numbers, 7]);
  });

  test("without integers there is no column", () => {
    expect(stored([1.5])).toHaveLength(9);
  });

  test("the root's state keeps its integers as JSON", () => {
    const Root = defineNode({ type: "root", state: { count: number(0) } });
    const doc = new Doc({
      type: "root",
      extensions: [{ nodes: [Root, TestNode] }],
    });
    if (!doc.root.is(Root)) throw new Error("The root is of type Root");
    doc.root.state.count.set(5);
    const node = doc.createNode(TestNode);
    node.state.number.set(3);
    doc.root.append(node);
    doc.forceCommit();
    const json = doc.toJSON();
    expect(json[1]).toStrictEqual({ count: 5 });
    expect(intsOf(json)).toStrictEqual([3]);
  });

  test("a 0 is a 0 in a document without the column", () => {
    const json = fromLegacyJson([
      ROOT_ID,
      "root",
      {},
      [
        ["a.0", "test", { number: "0" }],
        ["a.1", "test", { number: "7" }],
      ],
    ]);
    expect(json[6]).toStrictEqual([0, 7]);
    expect(load(json)).toStrictEqual([0, 7]);
  });

  // More bytes than `btoa` takes in one chunk.
  const many = Array.from({ length: 30_000 }, (_, i) => i * 100_003 - 1e9);

  test.each(["native", "Buffer", "btoa"] as const)(
    "with %s base64, the column is the same and loads back",
    (path) => {
      const expected = intColumnOf(stored(many));
      const json = withBase64(path, () => stored(many));
      expect(intColumnOf(json)).toBe(expected);
      expect(withBase64(path, () => load(json))).toStrictEqual(many);
      expect(withBase64(path, () => load(stored([1, 2])))).toStrictEqual([
        1, 2,
      ]);
    },
  );

  test("a run of places that its masks do not take throws", () => {
    const json = readable(stored([5, 6]));
    // Three places, for two nodes.
    Reflect.set(json, 6, [-3]);
    expect(() => Doc.fromJSON(withId(testConfig), packed(json))).toThrowError(
      "Invalid stored document: it has more values than its masks say.",
    );
  });

  /** `[5, 6]` stored, with `column` as its integer column. */
  const withColumn = (column: unknown) => {
    const json = stored([5, 6]);
    // Not always a string: what `JSON.parse` of a stored document could return.
    Reflect.set(json, 9, column);
    return json;
  };
  const base64 = (...bytes: number[]) => Buffer.from(bytes).toString("base64");

  test.each([
    [5, "its integers are not valid."],
    [base64(3, 0, 0, 5, 0, 0), "its integers are not valid."],
    [base64(2, 0, 5), "its integers are not valid."],
    [base64(1, 5), "it has fewer integers than its values say."],
    [base64(1, 5, 6, 7), "it has more integers than its values say."],
  ])("the column %j throws", (column, message) => {
    expect(() =>
      Doc.fromJSON(withId(testConfig), withColumn(column)),
    ).toThrowError(`Invalid stored document: ${message}`);
  });
});

describe("texts keep the ids of their letters in a column", () => {
  test("the string in values, and the id runs of its letters in letters", () => {
    const a = paragraphDoc();
    checkUndoManager(1, a, () => {
      paragraph(a, "Hola mundo");
      paragraph(a, "chau");
    });
    a.forceCommit();
    // Another session types "," after "Hola".
    const b = Doc.fromJSON(withId(paragraphConfig, a.root.id), a.toJSON());
    b.forceCommit();
    const batches = batchesOf(b, () => first(b).state.body.insert(4, ","));
    for (const batch of batches) a.applyOperations(batch);
    a.forceCommit();
    expect(readable(a.toJSON())).toStrictEqual([
      "root",
      {},
      [["p", "body", "bold", "title"]],
      [0, 0],
      [2, 0, 0],
      [1, 1],
      ["Hola, mundo", "chau"],
      [sessionOf(a), sessionOf(b)],
      // The paragraphs are clocks 0 and 11 of the first session.
      [0, 0, 1, 0, 10, 1],
      // No integers.
      "",
      // Runs of a session, a clock and a length. "Hola": clocks 1-4 of the
      // first session (1 after the paragraph's 0), length 4. ",": the next
      // session, clock 0, length 1. " mundo": the session before, clock 5
      // (0 after "Hola"), and 0: the rest of the string. "chau": clocks
      // 12-15 of the same session (1 after the 11 that follows " mundo"),
      // the rest of its string.
      [0, 1, 4, 1, 0, 1, -1, 0, 0, 0, 1, 0],
    ]);
    // Three columns, each with repeats once: sessions 0, 1, -1, 0; clocks
    // 1, 0 and 1 more of it, 1; lengths 4, 1, 0 and 1 more of it.
    expect(a.toJSON()[11]).toBe("-32-,3113,F311");
    expect(loadAndSave(a)).toStrictEqual(a.toJSON());
  });

  test("with a node id generator without extractTime, letters keep their ids too", () => {
    const nodeIdGenerator = () => {
      let count = 0;
      return { generate: () => `user ${count++}`, validate: () => true };
    };
    const a = paragraphDoc({ nodeIdGenerator: nodeIdGenerator() });
    paragraph(a, "Hello");
    a.forceCommit();
    const loaded = Doc.fromJSON(
      { ...paragraphConfig, id: a.root.id, nodeIdGenerator: nodeIdGenerator() },
      a.toJSON(),
    );
    for (const batch of batchesOf(a, () => first(a).state.body.insert(5, "!")))
      loaded.applyOperations(batch);
    expect(first(loaded).state.body.get()).toBe("Hello!");
  });

  test("runs that follow in clock are written as one", () => {
    const doc = paragraphDoc();
    const node = paragraph(doc, "abc");
    node.state.body.insert(1, "X");
    node.state.body.delete(1, 1);
    doc.forceCommit();
    // Clocks 1-3 again, though "a" and "bc" are runs apart.
    expect(lettersOf(doc.toJSON())).toStrictEqual([0, 1, 0]);
    expect(loadAndSave(doc)).toStrictEqual(doc.toJSON());
  });

  test("an empty text has no letters, and with integers the column follows them", () => {
    const doc = paragraphDoc();
    paragraph(doc, "");
    paragraph(doc, "a").state.bold.set(true);
    doc.forceCommit();
    const json = doc.toJSON();
    expect(intsOf(json)).toStrictEqual([1]);
    // Clock 2, after the paragraphs at 0 and 1.
    expect(lettersOf(json)).toStrictEqual([0, 2, 0]);
    expect(loadAndSave(doc)).toStrictEqual(json);
  });

  test("a document without letters has no column", () => {
    const doc = paragraphDoc();
    paragraph(doc, "");
    doc.forceCommit();
    expect(doc.toJSON()).toHaveLength(9);
  });

  const Root = defineNode({ type: "root", state: { title: text_() } });
  const rootConfig = { type: "root", extensions: [{ nodes: [Root] }] };

  test("the text of the root needs the columns, even without other nodes", () => {
    const doc = new Doc(rootConfig);
    if (!doc.root.is(Root)) throw new Error("The root is a Root");
    doc.root.state.title.insert(0, "T");
    doc.forceCommit();
    expect(readable(doc.toJSON())).toStrictEqual([
      "root",
      { title: "T" },
      [],
      [],
      [0],
      [],
      [],
      [sessionOf(doc)],
      [],
      "",
      [0, 0, 0],
    ]);
    expect(loadAndSave(doc)).toStrictEqual(doc.toJSON());
  });

  test("a root's text without its letters throws", () => {
    expect(() =>
      Doc.fromJSON(withId(rootConfig), ["root", { title: "T" }]),
    ).toThrowError(
      "Invalid stored document: it has fewer letter runs than texts.",
    );
  });

  /** A paragraph "abcd" of node `s.0`, with `letters` as its column. */
  const withLetters = (letters: unknown): JsonDoc => {
    const json = packed([
      "root",
      {},
      [["p", "body"]],
      [0],
      [1, 0],
      [1],
      ["abcd"],
      ["s"],
      [0, 0, 1],
      "",
      [],
    ]);
    // Not always a string: what `JSON.parse` of a stored document could
    // return.
    Reflect.set(json, 11, letters);
    return json;
  };

  test("a loaded text has the ids of its letters", () => {
    // Letters at clocks 1-2 and 5-6 of `s`.
    const doc = Doc.fromJSON(
      withId(paragraphConfig),
      withLetters(idColumns([0, 1, 2, 0, 2, 0])),
    );
    // A row that names "c" (`s.4`: clock 5) inserts after it.
    doc.applyOperations(["t.0", "s.4,0|X"]);
    expect(first(doc).state.body.get()).toBe("abcXd");
  });

  /** The largest clock of an id, `zzzzzzzz`: 8 digits of 64. */
  const MAX_CLOCK = 64 ** 8 - 1;

  test.each([
    [5, "its letters are not valid."],
    // Not three columns, or columns of different lengths.
    ["-,-", "its letters are not valid."],
    ["-,--,-", "its letters are not valid."],
    ["!,-,-", "it has a column that is not valid."],
    [undefined, "it has fewer letter runs than texts."],
    [",,", "it has fewer letter runs than texts."],
    [idColumns([0, 0, 0, 0, 0, 0]), "it has more letter runs than texts."],
    // Runs of 2 and 1 letters leave one out.
    [idColumns([0, 0, 2, 0, 0, 1]), "it has a letter run that is not valid."],
    [idColumns([0, 0, 5]), "it has a letter run that is not valid."],
    [idColumns([0, 0, -1]), "it has a letter run that is not valid."],
    [idColumns([1, 0, 0]), "it has a letter run that is not valid."],
    [idColumns([0, -1, 0]), "it has a letter run that is not valid."],
    [
      idColumns([0, MAX_CLOCK - 2, 0]),
      "it has a letter run that is not valid.",
    ],
  ])("letters %j that do not fit throw", (letters, message) => {
    expect(() =>
      Doc.fromJSON(withId(paragraphConfig), withLetters(letters)),
    ).toThrowError(`Invalid stored document: ${message}`);
  });

  test("a run can end at the largest clock, and a length can be the rest", () => {
    const json = withLetters(idColumns([0, MAX_CLOCK - 3, 4]));
    expect(
      first(Doc.fromJSON(withId(paragraphConfig), json)).state.body.get(),
    ).toBe("abcd");
  });
});

describe("reading a stored document", () => {
  /** A document with a node in the root for each of `ids`, with lists for columns. */
  const readableStored = (
    types: StoredTypes,
    states: number[],
    ids: string[],
  ): ReadableDoc => [
    "root",
    {},
    types,
    ids.map(() => 0),
    [ids.length, ...ids.map(() => 0)],
    states,
    states.filter((state) => state > 0).map(() => "x"),
    [],
    ids,
  ];

  const stored = (types: StoredTypes, states: number[], ids: string[]) =>
    packed(readableStored(types, states, ids));

  test("an id twice throws", () => {
    expect(() =>
      Doc.fromJSON(
        withId(config),
        stored([["text", "value"]], [0, 0], ["a.0", "a.0"]),
      ),
    ).toThrowError("Node 'a.0' cannot be inserted because it already exists");
  });

  test("a node of the root's type throws", () => {
    expect(() =>
      Doc.fromJSON(withId(config), stored([["root"]], [0], ["a.0"])),
    ).toThrowError("You cannot insert nodes of type 'root'");
  });

  test("a type that is not registered throws", () => {
    expect(() =>
      Doc.fromJSON(withId(config), stored([["other"]], [0], ["a.0"])),
    ).toThrowError(
      "Attempted to create a node of type 'other' that was not registered.",
    );
  });

  test("a state that is not registered throws, unless no node has it", () => {
    const types: StoredTypes = [["text", "gone", "value"]];
    expect(() =>
      Doc.fromJSON(withId(config), stored(types, [1], ["a.0"])),
    ).toThrowError("with a state that is not registered: gone");
    const doc = Doc.fromJSON(withId(config), stored(types, [2], ["a.0"]));
    const node = doc.root.first!;
    if (!node.is(Text)) throw new Error("The node is of type Text");
    expect(node.state.value.get()).toBe("x");
  });

  /** Two text nodes in the root, with the type or children column changed. */
  const twoNodes = (columns: { type?: number[]; children?: number[] }) => {
    const json = readableStored([["text"]], [0, 0], ["a.0", "a.1"]);
    if (columns.type) Reflect.set(json, 3, columns.type);
    if (columns.children) Reflect.set(json, 4, columns.children);
    return packed(json);
  };

  test.each([
    [{ type: [0] }, "a column has more than 2 numbers."],
    [{ children: [2, 0] }, "its columns do not have matching lengths."],
    [{ children: [3, 0, 0] }, "it counts more children than it has nodes."],
    [{ children: [1, 0, 0] }, "it has nodes that no parent counts."],
    [{ type: [0, 1] }, "node 'a.1' has type 1, which is not in its types."],
  ])("columns %j that do not fit throw", (columns, message) => {
    expect(() => Doc.fromJSON(withId(config), twoNodes(columns))).toThrowError(
      `Invalid stored document: ${message}`,
    );
  });

  test("a load that throws halfway leaves the document as it was", () => {
    const Picky = defineNode({
      type: "picky",
      state: {
        value: defineState({
          fromJSON: (json) => {
            if (json === "bad") throw new Error("A bad value");
            return json ?? "";
          },
        }),
      },
    });
    let kept: Doc | undefined;
    let rootBefore: DocNode | undefined;
    const Keep: Extension = {
      nodes: [Picky],
      register: (doc) => {
        kept = doc;
        rootBefore = doc.root;
      },
    };
    const json = readableStored([["picky", "value"]], [1, 1], ["a.0", "a.1"]);
    Reflect.set(json, 6, ["good", "bad"]);
    expect(() =>
      Doc.fromJSON(
        { id: ROOT_ID, type: "root", extensions: [Keep] },
        packed(json),
      ),
    ).toThrowError("A bad value");
    expect(kept!.root).toBe(rootBefore);
    expect(kept!.toJSON()).toStrictEqual(["root", {}]);
    expect(kept!.getNodeById("a.0")).toBeUndefined();
  });

  test("ids of the form session.clock are read as runs, other ids as they are", () => {
    const ids = ["s.-", "s.0", "s.1", "t.0-", "s.-0", "s.é", "s.123456789"];
    const doc = Doc.fromJSON(
      withId(config),
      stored([["text"]], [0, 0, 0, 0, 0, 0, 0], ids),
    );
    doc.forceCommit();
    expect(readable(doc.toJSON()).slice(7)).toStrictEqual([
      ["s", "t"],
      [0, 0, 3, 1, 64, 1, "s.-0", "s.é", "s.123456789"],
    ]);
    expect(loadAndSave(doc).slice(7)).toStrictEqual(doc.toJSON().slice(7));
    const noDot = Doc.fromJSON(
      withId(config),
      stored([["text"]], [0, 0], [".0", "x."]),
    );
    noDot.forceCommit();
    expect(idsOf(noDot)).toStrictEqual([".0", "x."]);
  });

  test.each([
    [[2, 0], ["x"], "node 'a.0' has a mask that is not valid."],
    [[1, 1], ["x"], "it has fewer values than its masks say."],
    [[1, 0], ["x", "y"], "it has more values than its masks say."],
    [[0], [], "it has fewer masks than its nodes need."],
    [[0, 0, 0], [], "a column has more than 2 numbers."],
  ])(
    "masks %j with values %j that do not fit throw",
    (masks, values, message) => {
      const json = readableStored([["text", "value"]], masks, ["a.0", "a.1"]);
      Reflect.set(json, 6, values);
      expect(() => Doc.fromJSON(withId(config), packed(json))).toThrowError(
        `Invalid stored document: ${message}`,
      );
    },
  );

  /** The largest clock of an id, `zzzzzzzz`: 8 digits of 64. */
  const MAX_CLOCK = 64 ** 8 - 1;

  /**
   * Two text nodes in the root, with the given sessions and ids: for each
   * run, its session, clock and length (see `ReadableDoc`).
   */
  const twoNodesWithIds = (sessions: string[], ids: (string | number)[]) =>
    packed([
      "root",
      {},
      [["text"]],
      [0, 0],
      [2, 0, 0],
      [0, 0],
      [],
      sessions,
      ids,
    ]);

  test.each([
    [[0, 0, 1], "it has fewer ids than nodes."],
    [[0, 0, 3], "it has more ids than nodes."],
    [[0, 0, 2, "x.0"], "it has more ids than nodes."],
    // A run of length 0 is an id of a custom generator, and there is none.
    [[0, 0, 0, 0, 0, 0], "it has fewer ids than nodes."],
    [[2, 0, 2], "it has an id run that is not valid."],
    [[-1, 0, 2], "it has an id run that is not valid."],
    [[0, -1, 2], "it has an id run that is not valid."],
    [[0, 0, -2], "it has an id run that is not valid."],
    // Clocks have at most 8 digits, as in an id read as text.
    [[0, MAX_CLOCK, 2], "it has an id run that is not valid."],
    [[0, MAX_CLOCK + 1, -2], "it has an id run that is not valid."],
  ])("ids %j that do not fit throw", (ids, message) => {
    expect(() =>
      Doc.fromJSON(withId(config), twoNodesWithIds(["s"], ids)),
    ).toThrowError(`Invalid stored document: ${message}`);
  });

  test("a run's clock is written minus the one that follows its session's last", () => {
    const doc = Doc.fromJSON(
      withId(config),
      twoNodesWithIds(["s"], [0, 0, 1, 0, 1, 1]),
    );
    doc.forceCommit();
    // Clock 0, then clock 2: 1 after the 1 that follows clock 0.
    expect([doc.root.first!.id, doc.root.last!.id]).toStrictEqual([
      "s.-",
      "s.1",
    ]);
    expect(loadAndSave(doc)).toStrictEqual(doc.toJSON());
  });

  test("a clock that goes back by the same amount repeats in its column", () => {
    const doc = Doc.fromJSON(
      withId(config),
      stored([["text"]], [0, 0, 0], ["s.9", "s.7", "s.5"]),
    );
    doc.forceCommit();
    // Clocks 10, 8 and 6: 8 is 3 before the 11 that follows 10.
    expect(idsOf(doc)).toStrictEqual([0, 10, 1, 0, -3, 1, 0, -3, 1]);
    expect(loadAndSave(doc)).toStrictEqual(doc.toJSON());
  });

  test("a run needs a session", () => {
    expect(() =>
      Doc.fromJSON(withId(config), twoNodesWithIds([], [0, 0, 2])),
    ).toThrowError(
      "Invalid stored document: it has an id run that is not valid.",
    );
  });

  test.each([
    ["5", "it has an id that is not valid."],
    [[5], "it has an id that is not valid."],
  ])("ids of a custom generator %j throw", (custom, message) => {
    const json = twoNodesWithIds(["s"], ["a", "b"]);
    // Not a list of strings: what `JSON.parse` of a stored document could return.
    Reflect.set(json, 10, custom);
    expect(() => Doc.fromJSON(withId(config), json)).toThrowError(
      `Invalid stored document: ${message}`,
    );
  });

  test.each([
    // A character that is not of the alphabet.
    ["!"],
    ["é"],
    // A number without its last digit (one of 32 or more says more follow).
    ["z"],
    // More than 11 digits: more than 55 bits.
    ["zzzzzzzzzzz-"],
    // How many more times, with no number before it.
    ["A"],
    [5],
  ])("a column %j that is not valid throws", (column) => {
    const json = twoNodes({});
    Reflect.set(json, 4, column);
    expect(() => Doc.fromJSON(withId(config), json)).toThrowError(
      "Invalid stored document: it has a column that is not valid.",
    );
  });

  test("a node of a wide type takes more masks, and no more than it needs", () => {
    // A type of 31 keys takes 2 masks per node: the column may have up to
    // 4 for 2 nodes, but these nodes are of the type of 1 mask.
    const wide: StoredTypes = [
      ["text", "value"],
      ["text", ...Array.from({ length: 31 }, (_, k) => `k${k}`)],
    ];
    expect(() =>
      Doc.fromJSON(withId(config), stored(wide, [0, 0, 0], ["a.0", "a.1"])),
    ).toThrowError(
      "Invalid stored document: it has more masks than its nodes need.",
    );
  });

  test.each([
    // More nodes than a stored document loads, in 10 characters.
    [
      3,
      repeatedColumn(0, 4_000_001),
      "a column has more than 4000000 numbers.",
    ],
    // Two nodes: the root and each node count their children, 3 numbers.
    [4, "3-1-", "a column has more than 3 numbers."],
    [4, repeatedColumn(0, 2 ** 27), "a column has more than 3 numbers."],
    // One mask per node.
    [5, repeatedColumn(0, 1000), "a column has more than 2 numbers."],
    // At most one id run per node.
    [8, "---,---,---", "a column has more than 2 numbers."],
    [
      8,
      `${repeatedSignedColumn(0, 1000)},-,-`,
      "a column has more than 2 numbers.",
    ],
  ])(
    "column %i as %j asks for more numbers than the nodes need, and throws before reading them",
    (index, column, message) => {
      const json = twoNodesWithIds(["s"], [0, 0, 2]);
      Reflect.set(json, index, column);
      expect(() => Doc.fromJSON(withId(config), json)).toThrowError(
        `Invalid stored document: ${message}`,
      );
    },
  );

  test.each([
    // Not three columns.
    ["-,-"],
    ["-,-,-,-"],
    // Columns of different lengths.
    ["-,--,-"],
    // A number that comes more times, without how many.
    ["1,-,-"],
    // How many more times, less than 1.
    ["1-,-,-"],
    // How many more times, negative.
    ["1zzzzz6,-,-"],
    ["!,-,-"],
    ["é,-,-"],
    ["z,-,-"],
    ["zzzzzzzzzzz-,-,-"],
    [5],
  ])("ids %j that are not valid columns throw", (ids) => {
    const json = twoNodesWithIds(["s"], [0, 0, 2]);
    Reflect.set(json, 8, ids);
    expect(() => Doc.fromJSON(withId(config), json)).toThrowError(
      "Invalid stored document: it has a column that is not valid.",
    );
  });

  test("a run can reach the largest clock", () => {
    const doc = Doc.fromJSON(
      withId(config),
      twoNodesWithIds(["s"], [0, MAX_CLOCK - 1, 2]),
    );
    doc.forceCommit();
    expect([doc.root.first!.id, doc.root.last!.id]).toStrictEqual([
      "s.zzzzzzzy",
      "s.zzzzzzzz",
    ]);
  });

  test("an empty session throws", () => {
    expect(() =>
      Doc.fromJSON(withId(config), twoNodesWithIds([""], [0, 0, 2])),
    ).toThrowError(
      "Invalid stored document: it has a session that is not valid.",
    );
  });

  test("a session longer than 64 characters throws, and its ids are written whole", () => {
    const session = "s".repeat(65);
    expect(() =>
      Doc.fromJSON(withId(config), twoNodesWithIds([session], [0, 0, 2])),
    ).toThrowError(
      "Invalid stored document: it has a session that is not valid.",
    );
    const ids = [`${session}.-`, `${session}.0`];
    const doc = Doc.fromJSON(withId(config), twoNodesWithIds([], ids));
    doc.forceCommit();
    expect(readable(doc.toJSON()).slice(7)).toStrictEqual([[], ids]);
    expect(loadAndSave(doc)).toStrictEqual(doc.toJSON());
    // One character shorter, they are a run.
    const shorter = session.slice(1);
    const short = Doc.fromJSON(
      withId(config),
      twoNodesWithIds([], [`${shorter}.-`, `${shorter}.0`]),
    );
    short.forceCommit();
    expect(readable(short.toJSON()).slice(7)).toStrictEqual([
      [shorter],
      [0, 0, 2],
    ]);
  });

  test("sessions are one string: each says what it shares with the one before", () => {
    const json = twoNodesWithIds(["abc", "abd"], [0, 0, 1, 1, 0, 1]);
    // Lengths 3 and 1 more of it; 0 shared, "abc"; 2 shared, "d".
    expect(json[7]).toBe("50,-abc1d");
    const doc = Doc.fromJSON(withId(config), json);
    expect([doc.root.first!.id, doc.root.last!.id]).toStrictEqual([
      "abc.-",
      "abd.-",
    ]);
  });

  test("a session that shares 32 characters or more takes 2 digits for them", () => {
    const sessions = ["s".repeat(40) + "a", "s".repeat(40) + "b"];
    const doc = Doc.fromJSON(
      withId(config),
      twoNodesWithIds(sessions, [0, 0, 1, 1, 0, 1]),
    );
    doc.forceCommit();
    const json = doc.toJSON();
    // Lengths 41 (82: "m1") and 1 more of it ("0"); 0 shared, then 40
    // ("c0").
    expect(json[7]).toBe(`m10,-${sessions[0]}c0b`);
    expect(readable(json)[7]).toStrictEqual(sessions);
    expect(loadAndSave(doc)).toStrictEqual(json);
  });

  test("long columns are written and read back", () => {
    // A session of 20 characters for each node, and clocks that do not
    // repeat: columns of thousands of characters.
    const count = 3000;
    const alphabet =
      "-0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ_abcdefghijklmnopqrstuvwxyz";
    const ids = Array.from(
      { length: count },
      (_, i) =>
        `${String(i).padStart(20, "s")}.${alphabet[1 + Math.floor(i / 64)]}${alphabet[i % 64]}`,
    );
    const doc = Doc.fromJSON(
      withId(config),
      stored(
        [["text"]],
        ids.map(() => 0),
        ids,
      ),
    );
    doc.forceCommit();
    const json = doc.toJSON();
    if (json.length === 2) throw new Error("The document has nodes");
    expect(json[7].length).toBeGreaterThan(4096);
    expect(json[8].length).toBeGreaterThan(4096);
    expect(readable(json)[7]).toStrictEqual(ids.map((id) => id.split(".")[0]));
    expect(loadAndSave(doc)).toStrictEqual(json);
  });

  test("a session with a character that is not ASCII is written the same", () => {
    const doc = Doc.fromJSON(
      withId(config),
      twoNodesWithIds([], ["éa.-", "éb.-"]),
    );
    doc.forceCommit();
    // Lengths 2 and 1 more of it; 0 shared, "éa"; 1 shared, "b".
    expect(readable(doc.toJSON())[7]).toStrictEqual(["éa", "éb"]);
    expect(doc.toJSON()[7]).toBe("30,-éa0b");
    expect(loadAndSave(doc)).toStrictEqual(doc.toJSON());
  });

  const invalidSession = "it has a session that is not valid.";
  test.each([
    // Not a string: what `JSON.parse` of a stored document could return.
    [5, invalidSession],
    // No comma after the lengths, or no lengths before it.
    ["-s", invalidSession],
    [",-s", invalidSession],
    // Lengths that are not a column.
    ["!,-s", "it has a column that is not valid."],
    // More lengths than sessions the text can hold: 1, and 9 more of it.
    ["1G,-s", "a column has more than 2 numbers."],
    // A shared length that is not a number, or of more than 2 digits: no
    // session has more than 64 characters.
    ["1,!", invalidSession],
    ["1,é", invalidSession],
    ["1,zzz", invalidSession],
    // More shared characters than the session before has, or than the
    // session has (lengths 2 and 1).
    ["1,0s", invalidSession],
    ["31,-st1", invalidSession],
    // More characters than the text has, or text after the last session.
    ["3,-s", invalidSession],
    ["1,-st", invalidSession],
  ])("sessions %j that are not valid throw", (sessions, message) => {
    const json = twoNodesWithIds(["s"], [0, 0, 2]);
    Reflect.set(json, 7, sessions);
    expect(() => Doc.fromJSON(withId(config), json)).toThrowError(
      `Invalid stored document: ${message}`,
    );
  });

  test("columns without nodes load an empty document", () => {
    const doc = Doc.fromJSON(withId(config), stored([], [], []));
    const events: ChangeEvent[] = [];
    doc.onChange((event) => events.push(event));
    doc.forceCommit();
    expect(events).toStrictEqual([]);
    expect(doc.toJSON()).toStrictEqual(["root", {}]);
  });

  /** `count` number states, `s0`, `s1`... */
  const manyStates = (count: number) =>
    Object.fromEntries(
      Array.from({ length: count }, (_, i) => [
        `s${i}`,
        defineState({ fromJSON: (json) => json ?? 0 }),
      ]),
    );

  test("a node type can have any number of states: one mask per 30 keys", () => {
    const Wide = defineNode({ type: "wide", state: manyStates(120) });
    const wideConfig = { type: "root", extensions: [{ nodes: [Wide] }] };
    const doc = new Doc(wideConfig);
    const node = doc.createNode(Wide);
    doc.root.append(node, doc.createNode(Wide));
    for (const k of [0, 52, 53, 105, 106, 119]) node.state[`s${k}`]!.set(k + 1);
    doc.forceCommit();
    const json = doc.toJSON();
    expect(readable(json)[5]).toStrictEqual([
      1,
      2 ** 22 + 2 ** 23,
      0,
      2 ** 15 + 2 ** 16 + 2 ** 29,
      0,
      0,
      0,
      0,
    ]);
    const loaded = Doc.fromJSON(withId(wideConfig), json);
    loaded.forceCommit();
    expect(loaded.toJSON()).toStrictEqual(json);
  });

  test("so can the root's type", () => {
    const WideRoot = defineNode({ type: "wideRoot", state: manyStates(40) });
    const wideConfig = {
      type: "wideRoot",
      extensions: [{ nodes: [WideRoot] }],
    };
    const doc = new Doc(wideConfig);
    const root: DocNode = doc.root;
    if (!root.is(WideRoot)) throw new Error("The root is a WideRoot");
    root.state.s35!.set(36);
    doc.forceCommit();
    const json = doc.toJSON();
    expect(json).toStrictEqual(["wideRoot", { s35: 36 }]);
    const loaded = Doc.fromJSON(withId(wideConfig), json);
    loaded.forceCommit();
    expect(loaded.toJSON()).toStrictEqual(json);
  });
});

describe("loading a stored document is a transaction that inserts it", () => {
  /** "1" with "1.1" and "1.2" in it, an empty "2", and "3", stored. */
  const storedTree = () => {
    const doc = textDoc();
    doc.root.append(...text(doc, "1", "", "3"));
    doc.root.first!.append(...text(doc, "1.1", "1.2"));
    doc.forceCommit();
    return doc.toJSON();
  };

  test("normalize and change see the loaded nodes on the first commit", () => {
    const normalized: string[][] = [];
    const Normalize: Extension = {
      register: (doc) =>
        doc.onNormalize(({ diff }) => normalized.push([...diff.inserted])),
    };
    const doc = Doc.fromJSON(
      {
        ...config,
        id: ROOT_ID,
        strictMode: false,
        extensions: [TextExtension, Normalize],
      },
      storedTree(),
    );
    // The document's creation, before the load.
    expect(normalized).toStrictEqual([[]]);
    const events: ChangeEvent[] = [];
    doc.onChange((event) => events.push(event));
    doc.forceCommit();
    const ids: string[] = [];
    doc.root.descendants().forEach((node) => ids.push(node.id));
    expect(normalized).toStrictEqual([[], ids]);
    expect(events).toHaveLength(1);
    expect(humanReadableOperations(doc, events[0]!)).toStrictEqual({
      operations: [
        "INSERT: undefined --> 1 -  - 3 <-- undefined | PARENT: ROOT",
        "INSERT: undefined --> 1.1 - 1.2 <-- undefined | PARENT: 1",
        'UPDATE: {"1":{"value":"1"},"3":{"value":"3"},"1.1":{"value":"1.1"},"1.2":{"value":"1.2"}}',
      ],
      inverseOperations: ["DELETE: from 1 to 3"],
      diff: {
        deleted: {},
        inserted: new Set(["1", "1.1", "1.2", "", "3"]),
        moved: new Set(),
        updated: new Set(),
      },
    });
  });

  test("its operations build the same document from an empty one", () => {
    const json = storedTree();
    const doc = Doc.fromJSON(withId(config), json);
    const events: ChangeEvent[] = [];
    doc.onChange((event) => events.push(event));
    doc.forceCommit();
    const replica = new Doc({ ...config, id: ROOT_ID });
    replica.applyOperations(events[0]!.operations);
    replica.forceCommit();
    expect(replica.toJSON()).toStrictEqual(json);
  });
});

describe("the load is recorded only if someone will use it", () => {
  /** "1" with "1.1" in it, and "2", stored. */
  const stored = () => {
    const doc = textDoc();
    doc.root.append(...text(doc, "1", "2"));
    doc.root.first!.append(...text(doc, "1.1"));
    doc.forceCommit();
    return doc.toJSON();
  };

  /** `Doc.fromJSON`, counting how many times it records the load. */
  const load = (docConfig: DocConfig = config) => {
    const doc = Doc.fromJSON(withId(docConfig), stored());
    let records = 0;
    const record = doc["_recordLoad"].bind(doc);
    doc["_recordLoad"] = () => {
      records++;
      record();
    };
    return { doc, records: () => records };
  };

  /** The inserts of `event`, as lists of values under a parent's value. */
  const inserts = (doc: Doc, event: ChangeEvent) =>
    humanReadableOperations(doc, event).operations.filter((op) =>
      op.startsWith("INSERT"),
    );

  const loadedInserts = [
    "INSERT: undefined --> 1 - 2 <-- undefined | PARENT: ROOT",
    "INSERT: undefined --> 1.1 <-- undefined | PARENT: 1",
  ];

  test("nobody listening: nothing is recorded", () => {
    const { doc, records } = load();
    expect(doc["_operations"]).toStrictEqual([[], new Map()]);
    expect(doc["_diff"].inserted.size).toBe(0);
    doc.forceCommit();
    expect(records()).toBe(0);
    // Nothing of the load leaks into the next transaction.
    const events: ChangeEvent[] = [];
    doc.onChange((event) => events.push(event));
    doc.root.append(...text(doc, "3"));
    doc.forceCommit();
    expect(events.map((event) => inserts(doc, event))).toStrictEqual([
      ["INSERT: 2 --> 3 <-- undefined | PARENT: ROOT"],
    ]);
  });

  test("a normalize callback sees the loaded nodes", () => {
    const normalized: string[][] = [];
    const Normalize: Extension = {
      register: (doc) =>
        doc.onNormalize(({ diff }) => normalized.push([...diff.inserted])),
    };
    const { doc, records } = load({
      ...config,
      strictMode: false,
      extensions: [TextExtension, Normalize],
    });
    doc.forceCommit();
    expect(records()).toBe(1);
    const ids: string[] = [];
    doc.root.descendants().forEach((node) => ids.push(node.id));
    expect(normalized.at(-1)).toStrictEqual(ids);
  });

  test("a change listener added after fromJSON, before the commit, sees them", () => {
    const { doc, records } = load();
    const events: ChangeEvent[] = [];
    doc.onChange((event) => events.push(event));
    doc.forceCommit();
    expect(records()).toBe(1);
    expect(events.map((event) => inserts(doc, event))).toStrictEqual([
      loadedInserts,
    ]);
    expect(events[0]!.diff.inserted.size).toBe(3);
  });

  test("a change listener that reads nothing still records it", () => {
    const { doc, records } = load();
    doc.onChange(() => undefined);
    doc.forceCommit();
    expect(records()).toBe(1);
  });

  test("an undo manager alone does not record it: the load skips undo", () => {
    const { doc, records } = load({
      ...config,
      undoManager: { maxUndoSteps: 10 },
    });
    expect(doc["_undoListener"]).toBeDefined();
    expect(doc["_changeListeners"].size).toBe(0);
    doc.forceCommit();
    expect(records()).toBe(0);
    expect(doc["_unrecordedLoad"]).toBe(false);
    expect(doc.undoManager.canUndo()).toBe(false);
    // The next change is undoable, and its undo leaves the load.
    const loaded = idsOf(doc);
    doc.root.append(...text(doc, "3"));
    doc.forceCommit();
    doc.undoManager.undo();
    expect(idsOf(doc)).toStrictEqual(loaded);
    expect(records()).toBe(0);
  });

  test("with an undo manager alone, a change in the load's transaction records it", () => {
    const { doc, records } = load({
      ...config,
      undoManager: { maxUndoSteps: 10 },
    });
    doc.root.append(...text(doc, "3"));
    doc.forceCommit();
    expect(records()).toBe(1);
    // That transaction skips undo, as the load.
    expect(doc.undoManager.canUndo()).toBe(false);
  });

  test("reading the load's event does not load the document again", () => {
    let registers = 0;
    const Counted: Extension = { register: () => void registers++ };
    const { doc } = load({ ...config, extensions: [TextExtension, Counted] });
    const sizes: number[] = [];
    doc.onChange((event) => sizes.push(event.diff.inserted.size));
    const events: ChangeEvent[] = [];
    doc.onChange((event) => events.push(event));
    doc.forceCommit();
    expect(inserts(doc, events[0]!)).toStrictEqual(loadedInserts);
    expect(sizes).toStrictEqual([3]);
    expect(registers).toBe(1);
  });

  test("an event read after the document changed shows the load as it was", () => {
    const { doc, records } = load();
    const events: ChangeEvent[] = [];
    doc.onChange((event) => events.push(event));
    doc.forceCommit();
    doc.root.append(...text(doc, "3"));
    doc.forceCommit();
    expect(records()).toBe(1);
    expect(events.map((event) => inserts(doc, event))).toStrictEqual([
      loadedInserts,
      ["INSERT: 2 --> 3 <-- undefined | PARENT: ROOT"],
    ]);
  });

  test("a normalize event read after a later commit shows the load as it was", () => {
    const events: { diff: Diff }[] = [];
    const { doc } = load({
      ...config,
      strictMode: false,
      extensions: [
        TextExtension,
        { register: (doc) => doc.onNormalize((event) => events.push(event)) },
      ],
    });
    doc.forceCommit();
    doc.root.append(...text(doc, "3"));
    doc.forceCommit();
    // Empty at the document's first commit, then the load, then "3".
    expect(events.map(({ diff }) => diff.inserted.size)).toStrictEqual([
      0, 3, 1,
    ]);
  });

  test("a change in the load's transaction comes after the recorded load", () => {
    const { doc, records } = load();
    doc.root.append(...text(doc, "3"));
    expect(records()).toBe(1);
    const events: ChangeEvent[] = [];
    doc.onChange((event) => events.push(event));
    doc.forceCommit();
    expect(records()).toBe(1);
    expect(events.map((event) => inserts(doc, event))).toStrictEqual([
      [...loadedInserts, "INSERT: 2 --> 3 <-- undefined | PARENT: ROOT"],
    ]);
  });

  test("a stored value equal to the default is not in the recorded patch", () => {
    const doc = Doc.fromJSON(
      withId(config),
      packed([
        "root",
        {},
        [["text", "value"]],
        [0, 0],
        [2, 0, 0],
        [1, 1],
        ["", "x"],
        [],
        ["a.0", "a.1"],
      ]),
    );
    const events: ChangeEvent[] = [];
    doc.onChange((event) => events.push(event));
    doc.forceCommit();
    expect(humanReadableOperations(doc, events[0]!).operations).toStrictEqual([
      "INSERT: undefined -->  - x <-- undefined | PARENT: ROOT",
      'UPDATE: {"x":{"value":"x"}}',
    ]);
  });

  test("abort in the load's transaction rolls the load back, as before", () => {
    const { doc } = load();
    doc.abort();
    doc.forceCommit();
    assertDoc(doc, []);
  });
});

describe("fromLegacyJson", () => {
  test("converts a document of the previous format", () => {
    const legacy = fromLegacyJson([
      ROOT_ID,
      "root",
      { title: '"Doc"' },
      [
        ["a.-", "text", { value: '"1"' }],
        ["a.0", "item", { b: "2", a: '"x"' }, []],
        ["a.1", "item", { a: '"y"' }, [["a.2", "text", {}]]],
      ],
    ]);
    expect(readable(legacy)).toStrictEqual([
      "root",
      { title: "Doc" },
      [
        ["text", "value"],
        ["item", "b", "a"],
      ],
      [0, 1, 1, 0],
      [3, 0, 0, 1, 0],
      [1, 3, 2, 0],
      ["1", 2, "x", "y"],
      [],
      ["a.-", "a.0", "a.1", "a.2"],
    ]);
    expect(fromLegacyJson([ROOT_ID, "root", {}, []])).toStrictEqual([
      "root",
      {},
    ]);
  });

  test("a type with more than 30 state keys takes one mask per 30 keys", () => {
    const state: Record<string, string> = {};
    for (let k = 0; k < 54; k++) state[`k${k}`] = String(k);
    const json = fromLegacyJson([
      ROOT_ID,
      "root",
      {},
      [
        ["a.0", "wide", { k0: "0" }],
        ["a.1", "wide", state],
      ],
    ]);
    const doc = readable(json);
    if (doc.length === 2) throw new Error("The document has nodes");
    const [, , types, , , masks, values] = doc;
    expect(types[0]!.length).toBe(55);
    expect(masks).toStrictEqual([1, 0, 2 ** 30 - 1, 2 ** 24 - 1]);
    expect(values).toStrictEqual([
      0,
      ...Array.from({ length: 54 }, (_, k) => k),
    ]);
  });

  test("a converted document loads, and stores its ids as runs again", () => {
    const doc = textDoc();
    doc.root.append(...text(doc, "1", "2"));
    doc.forceCommit();
    const [first, second] = [doc.root.first!, doc.root.last!];
    const loaded = Doc.fromJSON(
      withId(config, doc.root.id),
      fromLegacyJson([
        doc.root.id,
        "root",
        {},
        [
          [first.id, "text", { value: '"1"' }],
          [second.id, "text", { value: '"2"' }],
        ],
      ]),
    );
    loaded.forceCommit();
    expect(loaded.toJSON()).toStrictEqual(doc.toJSON());
  });
});

describe("state values are frozen in development and tests", () => {
  const Any = defineNode({
    type: "any",
    state: {
      value: defineState({ fromJSON: (json): unknown => json ?? null }),
    },
  });
  const anyConfig = { type: "root", extensions: [{ nodes: [Any] }] };
  const anyDoc = (value: unknown) => {
    const doc = new Doc(anyConfig);
    const node = doc.createNode(Any);
    node.state.value.set(value);
    doc.root.append(node);
    doc.forceCommit();
    return doc;
  };
  type Value = { a: [number, { b: number }] };
  const valueOf = (doc: Doc) => {
    const node = doc.root.first!;
    if (!node.is(Any)) throw new Error("The first node is of type Any");
    return node.state.value.get() as Value;
  };
  const storedValue = (json: JsonDoc) => json[6]![0] as Value;

  test("a value set cannot be changed in place", () => {
    const value = { a: [1, { b: 2 }] };
    anyDoc(value);
    expect(() => (value.a[1] = 3)).toThrow(TypeError);
    expect(Object.isFrozen(value.a[1])).toBe(true);
  });

  test("toJSON does not copy values: it returns the frozen state", () => {
    const doc = anyDoc({ a: [1, { b: 2 }] });
    const stored = storedValue(doc.toJSON());
    expect(stored).toBe(valueOf(doc));
    expect(() => (stored.a[1].b = 3)).toThrow(TypeError);
    expect(valueOf(doc)).toStrictEqual({ a: [1, { b: 2 }] });
  });

  test("fromJSON does not copy values: it keeps them, frozen", () => {
    const json = anyDoc({ a: [1, { b: 2 }] }).toJSON();
    const loaded = Doc.fromJSON(withId(anyConfig), json);
    expect(valueOf(loaded)).toBe(storedValue(json));
    expect(() => (valueOf(loaded).a[1].b = 3)).toThrow(TypeError);
  });

  test("a value applied from operations is frozen", () => {
    const source = anyDoc(null);
    const replica = Doc.fromJSON(
      withId(anyConfig, source.root.id),
      source.toJSON(),
    );
    replica.forceCommit();
    source.onChange(({ operations }) => replica.applyOperations(operations));
    const node = source.root.first!;
    if (node.is(Any)) node.state.value.set({ a: [3, { b: 4 }] });
    source.forceCommit();
    expect(valueOf(replica)).toStrictEqual({ a: [3, { b: 4 }] });
    expect(() => (valueOf(replica).a[1].b = 5)).toThrow(TypeError);
  });

  test("only plain objects and lists are frozen", () => {
    const date = new Date(Date.UTC(2026, 10, 25));
    const value = { at: date };
    anyDoc(value);
    expect(Object.isFrozen(value)).toBe(true);
    expect(Object.isFrozen(date)).toBe(false);
  });
});
