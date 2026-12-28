import {
  Doc,
  defineNode,
  number,
  string,
  text as text_,
  type ChangeEvent,
  type DocConfig,
  type JsonDoc,
} from "@docukit/docnode";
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
  packed,
  readable,
  sessionOf,
  text,
  textDoc,
  textDocConfig as config,
  listening,
} from "../../utils.js";
import {
  batchesOf,
  config as paragraphConfig,
  first,
  paragraph,
  textDoc as paragraphDoc,
} from "../../text/utils.js";
import { testMode } from "../../../utils/mode.js";
import {
  ROOT_ID,
  type StoredTypes,
  withId,
  lettersOf,
  storedNodes,
  MAX_CLOCK,
  twoNodesWithIds,
} from "../../format/utils.js";

// The format of `ordered()`. That of `crdt()` is in `crdt/batches` and
// `crdt/load`, and what both do in `format`.

describe("stored format", () => {
  test("a stored document of 4 nodes, column by column", () => {
    const Item = defineNode({
      type: "item",
      state: { label: string(""), count: number(0) },
    });
    const doc = new Doc({
      type: "root",
      id: ROOT_ID,
      mode: testMode(),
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

  test("the ids of a custom generator are written as they are", () => {
    let n = 0;
    const custom = {
      ...config,
      nodeIdGenerator: {
        generate: () => `ok-${n++}`,
        validate: (id: string) => id.startsWith("ok-"),
        allNodes: true,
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
});

describe("stored format: more shapes", () => {
  test("a document with a custom generator loads ids of DocNode's generator", () => {
    const doc = textDoc();
    doc.root.append(...text(doc, "1"));
    doc.forceCommit();
    const custom = {
      ...config,
      nodeIdGenerator: {
        generate: () => "x",
        validate: () => true,
        allNodes: true,
      },
    };
    const loaded = Doc.fromJSON(withId(custom, doc.root.id), doc.toJSON());
    loaded.forceCommit();
    expect(idsOf(loaded)).toStrictEqual([doc.root.first!.id]);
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

  test("without integers there is no column", () => {
    expect(stored([1.5])).toHaveLength(9);
  });

  test("a 0 is a 0 in a document without the column", () => {
    // Integers in values, as a document without the column has them.
    const json = packed([
      "root",
      {},
      [["test", "number"]],
      [0, 0],
      [2, 0, 0],
      [1, 1],
      [0, 7],
      [],
      ["a.0", "a.1"],
    ]);
    expect(intColumnOf(json)).toBe("");
    expect(load(json)).toStrictEqual([0, 7]);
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

  test("with a node id generator with allNodes, letters keep their ids too", () => {
    const nodeIdGenerator = () => {
      let count = 0;
      return {
        generate: () => `user ${count++}`,
        validate: () => true,
        allNodes: true,
      };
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

  test("a document without letters has no column", () => {
    const doc = paragraphDoc();
    paragraph(doc, "");
    doc.forceCommit();
    expect(doc.toJSON()).toHaveLength(9);
  });

  const Root = defineNode({ type: "root", state: { title: text_() } });
  const rootConfig = {
    type: "root",
    mode: testMode(),
    extensions: [{ nodes: [Root] }],
  };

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
  test("a state that is not registered throws, unless no node has it", () => {
    const types: StoredTypes = [["text", "gone", "value"]];
    expect(() =>
      Doc.fromJSON(withId(config), storedNodes(types, [1], ["a.0"])),
    ).toThrowError("with a state that is not registered: gone");
    const doc = Doc.fromJSON(withId(config), storedNodes(types, [2], ["a.0"]));
    const node = doc.root.first!;
    if (!node.is(Text)) throw new Error("The node is of type Text");
    expect(node.state.value.get()).toBe("x");
  });

  test("ids of the form session.clock are read as runs, other ids as they are", () => {
    const ids = ["s.-", "s.0", "s.1", "t.0-", "s.-0", "s.é", "s.123456789"];
    const doc = Doc.fromJSON(
      withId(config),
      storedNodes([["text"]], [0, 0, 0, 0, 0, 0, 0], ids),
    );
    doc.forceCommit();
    expect(readable(doc.toJSON()).slice(7)).toStrictEqual([
      ["s", "t"],
      [0, 0, 3, 1, 64, 1, "s.-0", "s.é", "s.123456789"],
    ]);
    expect(loadAndSave(doc).slice(7)).toStrictEqual(doc.toJSON().slice(7));
    const noDot = Doc.fromJSON(
      withId(config),
      storedNodes([["text"]], [0, 0], [".0", "x."]),
    );
    noDot.forceCommit();
    expect(idsOf(noDot)).toStrictEqual([".0", "x."]);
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
      storedNodes([["text"]], [0, 0, 0], ["s.9", "s.7", "s.5"]),
    );
    doc.forceCommit();
    // Clocks 10, 8 and 6: 8 is 3 before the 11 that follows 10.
    expect(idsOf(doc)).toStrictEqual([0, 10, 1, 0, -3, 1, 0, -3, 1]);
    expect(loadAndSave(doc)).toStrictEqual(doc.toJSON());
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

  test("sessions are one string: their lengths, a dot, then each session", () => {
    const json = twoNodesWithIds(["abc", "abd"], [0, 0, 1, 1, 0, 1]);
    // Lengths 3 and 1 more of it; then "abc" and "abd", whole.
    expect(json[7]).toBe("50.abcabd");
    const doc = Doc.fromJSON(withId(config), json);
    expect([doc.root.first!.id, doc.root.last!.id]).toStrictEqual([
      "abc.-",
      "abd.-",
    ]);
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
      storedNodes(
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
    // Lengths 2 and 1 more of it; then "éa" and "éb".
    expect(readable(doc.toJSON())[7]).toStrictEqual(["éa", "éb"]);
    expect(doc.toJSON()[7]).toBe("30.éaéb");
    expect(loadAndSave(doc)).toStrictEqual(doc.toJSON());
  });
});

describe("the event of a load", () => {
  test("a stored value equal to the default is not in the recorded patch", () => {
    const events: ChangeEvent[] = [];
    const doc = Doc.fromJSON(
      withId(listening(config, (event) => events.push(event))),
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
    expect(humanReadableOperations(doc, events[0]!).operations).toStrictEqual([
      "INSERT: undefined -->  - x <-- undefined | PARENT: ROOT",
      'UPDATE: {"x":{"value":"x"}}',
    ]);
  });
});
