import {
  Doc,
  defineNode,
  defineState,
  string,
  number,
  text as text_,
  type ChangeEvent,
  type DocConfig,
  type DocNode,
  type Extension,
  type JsonDoc,
} from "@docukit/docnode";
import { describe, expect, test } from "vitest";
import {
  TestExtension,
  TestNode,
  checkUndoManager,
  idsOf,
  loadAndSave,
  intColumnOf,
  intsOf,
  intWidthOf,
  packed,
  readable,
  repeatedColumn,
  repeatedSignedColumn,
  withBase64,
  sessionOf,
  text,
  textDoc,
  textDocConfig as config,
  TextExtension,
} from "../utils.js";
import { paragraph, textDoc as paragraphDoc } from "../text/utils.js";
import { isCrdt, testMode } from "../../utils/mode.js";
import {
  ROOT_ID,
  type StoredTypes,
  withId,
  lettersOf,
  readableStored,
  storedNodes,
  MAX_CLOCK,
  twoNodesWithIds,
} from "./utils.js";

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

  test("a run of ids can go down, as prepending makes it", () => {
    const doc = textDoc();
    for (const value of ["1", "2", "3"]) doc.root.prepend(...text(doc, value));
    doc.forceCommit();
    expect(idsOf(doc)).toStrictEqual([0, 2, -3]);
    // Session 0, clock 2, length -3: each number n is 2n, in zigzag.
    expect(doc.toJSON()[8]).toStrictEqual("-,7,A");
    expect(loadAndSave(doc)).toStrictEqual(doc.toJSON());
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

  test("state values are JSON, without the defaults, in the order of the keys", () => {
    const doc = new Doc({
      type: "root",
      mode: testMode(),
      extensions: [TestExtension],
    });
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
    const doc = new Doc({
      type: "root",
      mode: testMode(),
      extensions: [{ nodes: [List] }],
    });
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
    const doc = new Doc({
      type: "root",
      mode: testMode(),
      extensions: [TestExtension],
    });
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
    const sender = new Doc({
      type: "root",
      mode: testMode(),
      extensions: [{ nodes: [Sender] }],
    });
    const receiver = new Doc({
      type: "root",
      id: sender.root.id,
      mode: testMode(),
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
    const doc = new Doc({
      type: "root",
      mode: testMode(),
      extensions: [{ nodes: [Root] }],
    });
    if (!doc.root.is(Root)) throw new Error("The root is of type Root");
    doc.root.state.b.set("x");
    doc.forceCommit();
    // In crdt() the columns with its stamps follow.
    if (isCrdt())
      expect(doc.toJSON().slice(0, 2)).toStrictEqual(["root", { b: "x" }]);
    else expect(doc.toJSON()).toStrictEqual(["root", { b: "x" }]);
    expect(loadAndSave(doc)).toStrictEqual(doc.toJSON());
  });

  test("types alternate", () => {
    const doc = new Doc({
      type: "root",
      mode: testMode(),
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
    const doc = new Doc({
      type: "root",
      mode: testMode(),
      extensions: [{ nodes: [Any] }],
    });
    const node = doc.createNode(Any);
    node.state.value.set({ a: 1 });
    doc.root.append(node);
    doc.forceCommit();
    expect(doc.toJSON()[6]).toStrictEqual([{ a: 1 }]);
  });
});

describe("integers are stored as bytes in one column", () => {
  const testConfig: DocConfig = {
    type: "root",
    mode: testMode(),
    extensions: [TestExtension],
  };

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

  test("the root's state keeps its integers as JSON", () => {
    const Root = defineNode({ type: "root", state: { count: number(0) } });
    const doc = new Doc({
      type: "root",
      mode: testMode(),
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

  const Root = defineNode({ type: "root", state: { title: text_() } });
  const rootConfig = {
    type: "root",
    mode: testMode(),
    extensions: [{ nodes: [Root] }],
  };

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
});

describe("reading a stored document", () => {
  test("an id twice throws", () => {
    expect(() =>
      Doc.fromJSON(
        withId(config),
        storedNodes([["text", "value"]], [0, 0], ["a.0", "a.0"]),
      ),
    ).toThrowError("Node 'a.0' cannot be inserted because it already exists");
  });

  test("a node of the root's type throws", () => {
    expect(() =>
      Doc.fromJSON(withId(config), storedNodes([["root"]], [0], ["a.0"])),
    ).toThrowError("You cannot insert nodes of type 'root'");
  });

  test("a type that is not registered throws", () => {
    expect(() =>
      Doc.fromJSON(withId(config), storedNodes([["other"]], [0], ["a.0"])),
    ).toThrowError(
      "Attempted to create a node of type 'other' that was not registered.",
    );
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
        { id: ROOT_ID, type: "root", mode: testMode(), extensions: [Keep] },
        packed(json),
      ),
    ).toThrowError("A bad value");
    expect(kept!.root).toBe(rootBefore);
    expect(kept!.toJSON()).toStrictEqual(["root", {}]);
    expect(kept!.getNodeById("a.0")).toBeUndefined();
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
      Doc.fromJSON(
        withId(config),
        storedNodes(wide, [0, 0, 0], ["a.0", "a.1"]),
      ),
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

  test("an empty session throws", () => {
    expect(() =>
      Doc.fromJSON(withId(config), twoNodesWithIds([""], [0, 0, 2])),
    ).toThrowError(
      "Invalid stored document: it has a session that is not valid.",
    );
  });

  test("a document of 0.5, whose sessions say what they share, does not load", () => {
    const json = twoNodesWithIds(["abc", "abd"], [0, 0, 1, 1, 0, 1]);
    Reflect.set(json, 7, "50,-abc1d");
    expect(() => Doc.fromJSON(withId(config), json)).toThrowError(
      "Invalid stored document: it has a session that is not valid.",
    );
  });

  const invalidSession = "it has a session that is not valid.";
  test.each([
    // Not a string: what `JSON.parse` of a stored document could return.
    [5, invalidSession],
    // No dot after the lengths, or no lengths before it.
    ["-s", invalidSession],
    [".s", invalidSession],
    // Lengths that are not a column.
    ["!.s", "it has a column that is not valid."],
    // More lengths than sessions the text can hold: 1, and 9 more of it.
    ["1G.s", "a column has more than 2 numbers."],
    // A session of no characters.
    ["-.", invalidSession],
    // More characters than the text has, or text after the last session.
    ["3.s", invalidSession],
    ["1.st", invalidSession],
  ])("sessions %j that are not valid throw", (sessions, message) => {
    const json = twoNodesWithIds(["s"], [0, 0, 2]);
    Reflect.set(json, 7, sessions);
    expect(() => Doc.fromJSON(withId(config), json)).toThrowError(
      `Invalid stored document: ${message}`,
    );
  });

  test("columns without nodes load an empty document", () => {
    const doc = Doc.fromJSON(withId(config), storedNodes([], [], []));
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
    const wideConfig = {
      type: "root",
      mode: testMode(),
      extensions: [{ nodes: [Wide] }],
    };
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
      mode: testMode(),
      extensions: [{ nodes: [WideRoot] }],
    };
    const doc = new Doc(wideConfig);
    const root: DocNode = doc.root;
    if (!root.is(WideRoot)) throw new Error("The root is a WideRoot");
    root.state.s35!.set(36);
    doc.forceCommit();
    const json = doc.toJSON();
    // In crdt() the columns with its stamps follow.
    if (isCrdt())
      expect(json.slice(0, 2)).toStrictEqual(["wideRoot", { s35: 36 }]);
    else expect(json).toStrictEqual(["wideRoot", { s35: 36 }]);
    const loaded = Doc.fromJSON(withId(wideConfig), json);
    loaded.forceCommit();
    expect(loaded.toJSON()).toStrictEqual(json);
  });
});

describe("state values are frozen in development and tests", () => {
  const Any = defineNode({
    type: "any",
    state: {
      value: defineState({ fromJSON: (json): unknown => json ?? null }),
    },
  });
  const anyConfig = {
    type: "root",
    mode: testMode(),
    extensions: [{ nodes: [Any] }],
  };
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
