import {
  Doc,
  defineNode,
  defineState,
  mergeOperations,
  type Operations,
  _INTERNAL_decodeOperations as decode,
} from "@docukit/docnode";
import { upgradeOperations } from "@docukit/docnode/compat";
import { describe, expect, test } from "vitest";
import {
  TestExtension,
  TestNode,
  Text,
  assertDoc,
  checkUndoManager,
  loadAndSave,
  nextNodeId,
  text,
  textDoc,
  textDocConfig as config,
  packed,
  readable,
} from "./utils.js";

/** The ids of the root's children. */
const childIds = (doc: Doc) => {
  const ids: string[] = [];
  doc.root.children().forEach((node) => ids.push(node.id));
  return ids;
};

/** The batches `doc` writes while `edit` runs, one per commit. */
const batchesOf = (doc: Doc, edit: () => void) => {
  doc.forceCommit();
  const batches: Operations[] = [];
  const stop = doc.onChange(({ operations }) => batches.push(operations));
  edit();
  doc.forceCommit();
  stop();
  return batches;
};

/** Each change of `edit` as its own commit. */
const commits =
  (doc: Doc, ...edits: (() => void)[]) =>
  () =>
    edits.forEach((edit) => {
      edit();
      doc.forceCommit();
    });

describe("operations format", () => {
  test("a subtree inserted at once takes its ids in the order of the tree", () => {
    const doc = textDoc();
    const [a, b] = text(doc, "a", "b");
    a!.append(...text(doc, "a1", "a2"));
    b!.append(...text(doc, "b1"));
    const [batch] = batchesOf(doc, () => doc.root.append(a!, b!));
    // A node with children ends its row, and the rows of its children
    // follow it: a (1), its two children (2, 3), b after a (4), its child
    // (5). One row for a and b would give a and b 1 and 2, and a stored
    // document, which lists a, a1, a2, b, b1, a run for each.
    expect(batch).toStrictEqual([
      a!.id,
      [0, "text"],
      [0, "2text", 1],
      [0, "text", 0, 1],
      [0, "text", 4],
      ...[3, [1, 5], "value", ["a", "a1", "a2", "b", "b1"]],
    ]);
    // One run: session 0, clock 0, 5 nodes.
    expect(readable(doc.toJSON())[8]).toStrictEqual([0, 0, 5]);
    const replica = new Doc({ ...config, id: doc.root.id });
    replica.applyOperations(batch!);
    expect(replica.toJSON()).toStrictEqual(doc.toJSON());
  });

  test("a subtree inserted or moved at once is undone and redone", () => {
    const doc = textDoc();
    checkUndoManager(2, doc, () => {
      const [a, b, c] = text(doc, "a", "b", "c");
      a!.append(...text(doc, "a1", "a2"));
      b!.append(...text(doc, "b1"));
      doc.root.append(a!, b!, c!);
      doc.forceCommit();
      // a and b, with their children, into c.
      a!.to(b!).move(c!, "append");
    });
  });

  test("the head is the first node's id, and its session's nodes are numbers", () => {
    const doc = textDoc();
    const [batch] = batchesOf(doc, () => doc.root.append(...text(doc, "a")));
    // A new node is counted from the head: its type, without its id, its
    // list and the zeros of no parent and no siblings. The state patch, the
    // last row, has no brackets, and leaves out its first node, the head's.
    expect(batch).toStrictEqual([
      doc.root.first!.id,
      [0, "text"],
      ...[3, "value", "a"],
    ]);
  });

  test("inserting after the node inserted before writes the same rows", () => {
    const doc = textDoc();
    doc.root.append(...text(doc, "a"));
    const batches = batchesOf(
      doc,
      commits(
        doc,
        () => doc.root.append(...text(doc, "b")),
        () => doc.root.append(...text(doc, "c")),
      ),
    );
    const [b, c] = batches.map(([head, ...rows]) => ({ head, rows }));
    expect(b!.rows).toStrictEqual([[0, "text", 0, -1], ...[3, "value", "b"]]);
    expect(c!.rows).toStrictEqual([b!.rows[0], ...[3, "value", "c"]]);
    expect(c!.head).not.toBe(b!.head);
  });

  test("nodes made one after the other are a run, in the insert and in the patch", () => {
    const doc = textDoc();
    const [batch] = batchesOf(doc, () =>
      doc.root.append(...text(doc, "a", "b", "c")),
    );
    // A run of a type is its count and its type in one string.
    expect(batch).toStrictEqual([
      doc.root.first!.id,
      [0, "3text"],
      ...[3, [1, 3], "value", ["a", "b", "c"]],
    ]);
    expect(decode(batch!)[0][0]![1]).toStrictEqual(
      childIds(doc).map((id) => [id, "text"]),
    );
  });

  test("new nodes of other types are a list of their types", () => {
    const doc = new Doc({
      ...config,
      extensions: [...config.extensions, TestExtension],
    });
    const [batch] = batchesOf(doc, () =>
      doc.root.append(...text(doc, "a", "b"), doc.createNode(TestNode)),
    );
    expect(batch![1]).toStrictEqual([0, ["2text", TestNode.type]]);
    expect(decode(batch!)[0][0]![1]).toStrictEqual(
      childIds(doc).map((id) => [id, doc.getNodeById(id)!.type]),
    );
  });

  test("a type that starts with a digit goes after a 0, a node each", () => {
    const TwoL = defineNode({ type: "2l", state: {} });
    const Two = defineNode({ type: "2", state: {} });
    const digitConfig = {
      ...config,
      extensions: [...config.extensions, { nodes: [TwoL, Two] }],
    };
    const doc = new Doc(digitConfig);
    const replica = Doc.fromJSON(
      { ...digitConfig, id: doc.root.id },
      doc.toJSON(),
    );
    const old = doc.createNode(TwoL);
    const batches = batchesOf(
      doc,
      commits(
        doc,
        () => doc.root.append(doc.createNode(TwoL)),
        () =>
          doc.root.append(
            ...text(doc, "a", "b"),
            doc.createNode(TwoL),
            doc.createNode(TwoL),
            doc.createNode(Two),
          ),
        () => doc.root.append(old),
        () => old.delete(),
        // `old` is put back with its id: the row writes the ids.
        () => doc.root.append(doc.createNode(TwoL), old, doc.createNode(TwoL)),
      ),
    );
    expect(batches.map(([, ...rows]) => rows)).toStrictEqual([
      [0, "02l"],
      [
        [0, ["2text", "02l", "02l", "02"], 0, -1],
        3,
        [1, 2],
        "value",
        ["a", "b"],
      ],
      [0, "02l", 0, -1],
      [1],
      [
        0,
        [
          [1, "02l"],
          [-1, "02l"],
          [2, "02l"],
        ],
        0,
        -2,
      ],
    ]);
    batches.forEach((batch) => replica.applyOperations(batch));
    replica.forceCommit();
    expect(replica.toJSON()).toStrictEqual(doc.toJSON());
    expect(loadAndSave(doc)).toStrictEqual(doc.toJSON());
    expect(childIds(doc).map((id) => doc.getNodeById(id)!.type)).toStrictEqual([
      "2l",
      "text",
      "text",
      "2l",
      "2l",
      "2",
      "2l",
      "2l",
      "2l",
    ]);
  });

  test("nodes take their ids when inserted, in the order of the rows", () => {
    const doc = textDoc();
    doc.createNode(Text); // Never inserted: it takes no clock.
    const [a, b, c] = text(doc, "a", "b", "c");
    const [batch] = batchesOf(doc, () => doc.root.append(c!, a!, b!));
    expect(batch![1]).toStrictEqual([0, "3text"]);
    expect(c!.id).toMatch(/\.-$/); // The first clock of the session.
  });

  test("a node that does not continue the count is written with its id", () => {
    const doc = textDoc();
    const replica = Doc.fromJSON({ ...config, id: doc.root.id }, doc.toJSON());
    const [a, , c] = batchesOf(
      doc,
      commits(
        doc,
        () => doc.root.append(...text(doc, "a")),
        () => doc.root.append(...text(doc, "b")),
        () => doc.root.append(...text(doc, "c")),
      ),
    );
    // `b` took the clock between them: `c` is not the next one of the count.
    const merged = mergeOperations(a!, c!);
    expect(merged.slice(1)).toStrictEqual([
      [0, "text"],
      [0, [[3, "text"]], 0, 2],
      ...[3, "value", "a", 2, "value", "c"],
    ]);
    replica.applyOperations(merged);
    replica.forceCommit();
    const [first, , third] = childIds(doc);
    expect(childIds(replica)).toStrictEqual([first, third]);
  });

  test("a run stops where the clocks do not follow", () => {
    const doc = textDoc();
    const [old] = text(doc, "old");
    doc.root.append(old!);
    doc.forceCommit();
    old!.delete();
    doc.forceCommit();
    const [a, b] = text(doc, "a", "b");
    const [batch] = batchesOf(doc, () => doc.root.append(a!, old!, b!));
    // `old` is put back with its id, a clock before the head `a`.
    expect(batch![1]).toStrictEqual([
      0,
      [
        [1, "text"],
        [-1, "text"],
        [2, "text"],
      ],
    ]);
  });

  test("a number node of the patch is its difference from the one before", () => {
    const doc = new Doc({ type: "root", extensions: [TestExtension] });
    const nodes = [1, 2, 3, 4].map(() => doc.createNode(TestNode));
    const [batch] = batchesOf(doc, () => {
      nodes.forEach((node, at) => {
        node.state.string.set(`${at}`);
        node.state.number.set(at + 1);
      });
      doc.root.append(...nodes);
    });
    // A run writes its first node again for each key: 0 from the one before.
    expect(batch!.slice(2)).toStrictEqual([
      3,
      [1, 4],
      "string",
      ["0", "1", "2", "3"],
      [0, 4],
      "number",
      [1, 2, 3, 4],
    ]);

    // The second node has other keys than the first: no run.
    const [first, second, , fourth] = nodes;
    const [edited] = batchesOf(doc, () => {
      first!.state.string.set("a");
      first!.state.number.set(5);
      second!.state.number.set(6);
      fourth!.state.number.set(8);
    });
    expect(edited).toStrictEqual([
      first!.id,
      ...[3, "string", "a", 0, "number", 5, 1, "number", 6, 2, "number", 8],
    ]);
  });

  test("a batch of one row has no brackets, and nodes before the head's are negative", () => {
    const doc = textDoc();
    doc.root.append(...text(doc, "a", "b", "c"));
    const [first, second, last] = [
      doc.root.first!,
      doc.root.first!.next!,
      doc.root.last!,
    ];
    const batches = batchesOf(
      doc,
      commits(
        doc,
        () => last.move(first, "before"),
        () => first.to(doc.root.last!).delete(),
      ),
    );
    expect(batches).toStrictEqual([
      [last.id, 2, 1, 0, 0, 0, -2],
      [first.id, 1, 1, 2],
    ]);
    expect(decode(batches[1]!)).toStrictEqual([
      [[1, first.id, second.id]],
      new Map(),
    ]);
    assertDoc(doc, ["c"]);
  });

  test("other nodes are whole ids, and a batch without nodes of a session has no head", () => {
    const doc = textDoc();
    const replica = Doc.fromJSON({ ...config, id: doc.root.id }, doc.toJSON());
    replica.forceCommit();
    const [inserted] = batchesOf(doc, () =>
      doc.root.append(...text(doc, "a", "b")),
    );
    replica.applyOperations(inserted!);
    const [edited] = batchesOf(replica, () => {
      replica.root.append(...text(replica, "c"));
      replica.root.children().forEach((node) => {
        if (node.is(Text) && node.id !== replica.root.last!.id)
          node.state.value.set(node.state.value.get().toUpperCase());
      });
    });
    const [a, b] = childIds(doc);
    expect(edited).toStrictEqual([
      replica.root.last!.id,
      [0, "text", 0, b!],
      ...[3, "value", "c", [a!, 2], "value", ["A", "B"]],
    ]);
    doc.applyOperations(edited!);
    doc.forceCommit();
    assertDoc(doc, ["A", "B", "c"]);

    let n = 0;
    const custom = new Doc({
      ...config,
      nodeIdGenerator: { generate: () => `n${n++}`, validate: () => true },
    });
    const [plain] = batchesOf(custom, () =>
      custom.root.append(...text(custom, "x")),
    );
    expect(plain).toStrictEqual([
      "",
      [0, [["n1", "text"]]],
      ...[3, "n1", "value", "x"],
    ]);
  });

  test("an id whose session is longer than 64 characters is written whole", () => {
    /** The batch of two nodes of a custom generator, of a session of `length`. */
    const batchOfSession = (length: number) => {
      const session = "s".repeat(length);
      let n = 0;
      const doc = new Doc({
        ...config,
        nodeIdGenerator: {
          generate: () => `${session}.${n++}`,
          validate: () => true,
        },
      });
      return batchesOf(doc, () => doc.root.append(...text(doc, "a", "b")))[0]!;
    };
    const a = `${"s".repeat(64)}.1`;
    expect(batchOfSession(64)).toStrictEqual([
      a,
      [0, "2text"],
      ...[3, [1, 2], "value", ["a", "b"]],
    ]);
    const [long, longer] = [`${"s".repeat(65)}.1`, `${"s".repeat(65)}.2`];
    const batch = batchOfSession(65);
    expect(batch).toStrictEqual([
      "",
      [
        0,
        [
          [long, "text"],
          [longer, "text"],
        ],
      ],
      ...[3, long, "value", "a", longer, "value", "b"],
    ]);

    // A document with sessions of its own writes them whole too.
    const doc = textDoc();
    doc.applyOperations(batch);
    doc.forceCommit();
    assertDoc(doc, ["a", "b"]);
    const [deleted] = batchesOf(doc, () =>
      doc.root.first!.to(doc.root.last!).delete(),
    );
    expect(deleted).toStrictEqual(["", 1, long, longer]);
  });

  test("an id of the head's session that its generator would not write stays whole", () => {
    expect(
      mergeOperations(["S.0", 1, 1], ["", 1, "S.-0", "S.0.1"]),
    ).toStrictEqual(["S.0", [1, 1], ...[1, "S.-0", "S.0.1"]]);
  });

  test("moves of one node each, each after the one before, are one row", () => {
    const doc = textDoc();
    const [a, b, c, d] = text(doc, "a", "b", "c", "d");
    doc.root.append(a!, b!, c!, d!);
    doc.forceCommit();
    const replica = Doc.fromJSON({ ...config, id: doc.root.id }, doc.toJSON());
    const [batch] = batchesOf(doc, () => {
      b!.move(d!, "after");
      c!.move(b!, "after");
    });
    // b (the head, 1) after d (3), then c (2) right after b.
    expect(batch).toStrictEqual([b!.id, 2, [1, 2], 0, 3]);
    expect(decode(batch!)[0]).toStrictEqual([
      [2, b!.id, 0, 0, d!.id, 0],
      [2, c!.id, 0, 0, b!.id, 0],
    ]);
    replica.applyOperations(batch!);
    replica.forceCommit();
    assertDoc(replica, ["a", "d", "b", "c"]);
  });

  test("a batch with only a state patch takes its head from it", () => {
    const doc = textDoc();
    doc.root.append(...text(doc, "a", "b"));
    const second = doc.root.last!;
    const [batch] = batchesOf(doc, () => {
      if (second.is(Text)) second.state.value.set("B");
    });
    expect(batch).toStrictEqual([second.id, ...[3, "value", "B"]]);
  });

  test("the change event writes each batch once, when it is read", () => {
    const doc = textDoc();
    const read: Operations[] = [];
    doc.onChange((event) => read.push(event.operations, event.operations));
    doc.root.append(...text(doc, "a"));
    doc.forceCommit();
    expect(read[0]).toBe(read[1]);
  });
});

describe("a batch that does not follow the format", () => {
  /** A batch with `head` and `rows` as they come, whatever their shape. */
  const batch = (head: unknown, ...rows: unknown[]) => {
    const parts: Operations = [""];
    [head, ...rows].forEach((part, at) => Reflect.set(parts, at, part));
    return parts;
  };

  test.each([
    [batch([], {}), "These operations are in the previous format"],
    [batch("s.0", [0, [[1, "0text"]], 0, 0, 0]), "a run of 0 nodes"],
    [batch("s.0", [0, [[1, "1000000000text"]]]), "more than 1000000"],
    [batch("", [0, [["x", "3text"]], 0, 0, 0]), "a run of 3 nodes from 'x'"],
    [batch("", [1, 5, 0]), "5 is not a node of the head's session"],
    [batch("s.0", [1, -5, 0]), "-5 is not a node of the head's session"],
    [batch("s.zzzzzzzz", [0, [[1, "2text"]]]), "a run of 2 nodes"],
    [batch("", 1, 5), "5 is not a node of the head's session"],
    [batch("s.0", 0, 1, 2), "its row 1 is not an operation"],
    [batch("s.0", [0, [1]]), "its row 1 is not an operation"],
    [batch("s.0", [3, 1, "value", "a", 2]), "not triples of node, key and"],
    [batch("s.0", [3, 1, 2, "a"]), "a key that is not a string"],
    [batch("s.0", [3, 1, "__proto__", {}]), "every object has"],
    [batch("s.0", [3, [1, 1], "value", ["a"]]), "a run of 1 nodes"],
    [batch("s.0", [3, [1, 2], "value", ["a"]]), "not have a value for each"],
    [batch("s.0", [3, [1, 2], "value", "ab"]), "not have a value for each"],
    [batch("s.0", [7]), "its row 1 is not an operation"],
    [batch("s.0", [16]), "its row 1 is not an operation"],
    [batch("s.0", 16), "its row 1 is not an operation"],
    // Letters are inserted by a string, without its number.
    [batch("s.0", [4, 1, 2, 0, "a"]), "its row 1 is not an operation"],
    [batch("s.0", "x"), "its row 1 is not an operation"],
    [batch("", [0, [["__proto__", "text"]], 0, 0, 0]), "every object has"],
    [batch("s.0", [3, 1, "value", "a"], [1, 1]), "patch is not the last row"],
    [batch("s.0", [0, []]), "its row 1 is not an operation"],
    [batch("s.0", [0, [[1, "2text", 0]]]), "its row 1 is not an operation"],
    [batch("s.0", [0, [[1, "text"]], 0, 0, 0, 2]), "row 1 has items after"],
    [batch("s.0", [7, [[1, "text"]], 0, 0, 0, 2, 0]), "row 1 has items after"],
    [batch("s.0", [7, [[1, "text"]], 0, 0, 0, 0]), "0 is not a node"],
    [batch("s.0", [1, 1, 0, 0]), "row 1 has items after"],
    [batch("s.0", [2, 1, 0, 0, 0, 0, 0]), "row 1 has items after"],
    [batch("s.0", [6, 1, 0, 0]), "row 1 has items after"],
    [batch("s.0", [8, 1, 0, 1, 0, 0]), "row 1 has items after"],
    [batch("s.0", [8, 1, 0, 0, 1]), "0 is not a node"],
    [batch("s.0", [8, 1, 0, [1, "body"]]), '[1,"body"] is not a node'],
    [batch("s.0", [9, 1, 0, 1]), "its row 1 is not an operation"],
    [batch("s.0", [9, 1, 0, [1]]), "its row 1 names a text before a key"],
    [batch("s.0", [9, 1, 0, [1, 2]]), "its row 1 is not an operation"],
    [batch("s.0", [9, 1, 0, [1, "a", 2]]), "its row 1 is not an operation"],
    [batch("s.0", [9, 1, 0, [0, "body"], 0]), "row 1 has items after"],
    [batch("s.0", [10, 1, 1, 1]), "its row 1 does not name a text"],
    [batch("s.0", [12, "1", 1, 1]), "its row 1 does not name a text"],
    [batch("s.0", [0, "p"], [10, 1, 1, 1]), "its row 2 does not name a text"],
    [batch("s.0", [10, '"n,body', 1]), "its row 1 does not name a key"],
    [batch("s.0", [10, '"\\x",body', 1]), "its row 1 names a node that is not"],
    [batch("s.0", [10, "1,body", 1, 1, 1, 0, 0]), "row 1 has items after"],
    // Only a move of one text has no last letter, and it has none.
    [batch("s.0", [10, "1,body", 1, 0, 1]), "0 is not a node"],
    [batch("s.0", [14, "1,body", 1, 1, 0, 0]), "row 1 has items after"],
    [
      batch("s.0", [13, "1,body", 1, 1, [0, "body"], 0]),
      "row 1 has items after",
    ],
    [batch("s.0", 1, 1, 0, 0), "its row 2 is not an operation"],
    [batch("s.0", [3, [1, 2, 0], "value", ["a", "b"]]), "not a node and a"],
    [batch("", [0, "text"]), "row 1 counts nodes without a head"],
    [batch("s.0", [0, 1]), "its row 1 is not an operation"],
    [batch("s.0", [0, ["text", 2]]), "its row 1 is not an operation"],
    // A node whose id is written goes in the list, alone too.
    [batch("s.0", [0, 1, "text"]), "its row 1 is not an operation"],
    [batch("s.0", [0, "1text"]), "its row 1 has a run of 1 nodes"],
    [batch("s.0", [0, ["text", "0text"]]), "its row 1 has a run of 0 nodes"],
    [batch("s.0", [0, "2"]), "its row 1 has a run of nodes without a type"],
    [batch("s.0", [2, [1]]), "its row 1 is not an operation"],
    [batch("s.0", [7, "text", 0, 0, 0, 2, 0]), "row 1 has items after"],
    [batch("s.0", [7, "text", 0, 0, 0, 0]), "0 is not a node"],
    [batch("s.0", [0, "text", 0, 0, 0, 2]), "row 1 has items after"],
    [batch("s.0", [7, "text"]), "follows a letter before no move of letters"],
    [
      batch("s.0", [7, "text"], [8, "x.-"]),
      "row 2 moves no letter after another",
    ],
    [batch("s.0", [0, "1000001text"]), "more than 1000000"],
    [batch("s.zzzzzzzz", [0, "2text"]), "counts nodes past the last"],
    // Each node counts, those before a run too, before the run is expanded.
    [
      batch("s.9", [
        0,
        [
          [-1, "text"],
          [-2, "text"],
          [1, "999999text"],
        ],
      ]),
      "more than 1000000",
    ],
    [
      batch(
        "s.9",
        [0, [[-1, "text"]]],
        [0, [[-2, "text"]]],
        [0, [[1, "999999text"]]],
      ),
      "more than 1000000",
    ],
    [batch("s.0", 0, [[1, "1000001text"]]), "more than 1000000"],
  ])("%j throws and changes nothing", (operations, message) => {
    const doc = textDoc();
    doc.root.append(...text(doc, "a"));
    doc.forceCommit();
    const before = doc.toJSON();
    expect(() => doc.applyOperations(operations)).toThrowError(message);
    doc.forceCommit();
    expect(doc.toJSON()).toStrictEqual(before);
  });

  test("a run or a head with a session longer than 64 characters throws before it is expanded", () => {
    // Expanded, each of a million ids would have the million characters.
    const id = `${"s".repeat(1e6)}.0`;
    const doc = textDoc();
    doc.root.append(...text(doc, "a"));
    doc.forceCommit();
    const before = doc.toJSON();
    const broken: [Operations, string][] = [
      [
        [id, [0, [[1, "1000000text"]]]],
        "1 is not a node of the head's session",
      ],
      [["", [0, [[id, "1000000text"]]]], "a run of 1000000 nodes"],
      [["", [3, [id, 2], "value", ["a", "b"]]], "a run of 2 nodes"],
    ];
    for (const [operations, message] of broken)
      expect(() => doc.applyOperations(operations)).toThrowError(message);
    doc.forceCommit();
    expect(doc.toJSON()).toStrictEqual(before);
    // Written whole, the same id is a node like any other.
    doc.applyOperations([id, 0, [[id, "text"]]]);
    doc.forceCommit();
    expect(doc.root.last!.id).toBe(id);
  });

  test.each([
    ["a batch", () => decode(["", [3, "__proto__", "value", "a"]])],
    [
      "a custom generator",
      () => {
        let made = 0;
        // The root first, then a node with an id that every object has.
        const generate = () => (made++ === 0 ? "root" : "toString");
        const doc = new Doc({
          ...config,
          nodeIdGenerator: { generate, validate: () => true },
        });
        doc.root.append(doc.createNode(Text));
      },
    ],
    [
      "a stored document",
      () => {
        const doc = textDoc();
        doc.root.append(...text(doc, "a"));
        doc.forceCommit();
        const json = readable(doc.toJSON());
        Reflect.set(json, 8, ["__proto__"]);
        Doc.fromJSON({ ...config, id: doc.root.id }, packed(json));
      },
    ],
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
  ])("a key that every object has, from %s, throws", (_, load) => {
    expect(load).toThrowError("is a key that every object has");
    expect(Object.prototype).not.toHaveProperty("value");
  });
});

describe("applying operations", () => {
  /** A node whose state is any JSON value, `null` when unset. */
  const Maybe = defineNode({
    type: "maybe",
    state: { value: defineState({ fromJSON: (json) => json ?? null }) },
  });

  /** A document with one `Maybe` node, and a replica loaded from it. */
  const maybeDocs = (register?: (doc: Doc) => void) => {
    const extension = register
      ? { nodes: [Maybe], register }
      : { nodes: [Maybe] };
    const maybeConfig = { type: "root", extensions: [extension] };
    const sender = new Doc(maybeConfig);
    const node = sender.createNode(Maybe);
    sender.root.append(node);
    sender.forceCommit();
    const receiver = Doc.fromJSON(
      { ...maybeConfig, id: sender.root.id },
      sender.toJSON(),
    );
    receiver.forceCommit();
    return { sender, node, receiver };
  };

  test("the inverse of a key changed twice in a transaction is its first value, even null", () => {
    // The second batch is applied in the same transaction as the first.
    let next: Operations | undefined;
    const { sender, node, receiver } = maybeDocs((doc) =>
      doc.onNormalize(() => {
        const batch = next;
        next = undefined;
        if (batch) doc.applyOperations(batch);
      }),
    );
    const [first, second] = batchesOf(
      sender,
      commits(
        sender,
        () => node.state.value.set("first"),
        () => node.state.value.set("second"),
      ),
    );
    const inverses: Operations[] = [];
    receiver.onChange(({ inverseOperations }) =>
      inverses.push(inverseOperations),
    );
    next = second;
    receiver.applyOperations(first!);
    expect(inverses).toHaveLength(1);
    receiver.applyOperations(inverses[0]!);
    receiver.forceCommit();
    const undone = receiver.getNodeById(node.id);
    if (!undone?.is(Maybe)) throw new Error("The node is a Maybe");
    expect(undone.state.value.get()).toBe(null);
  });

  test("a value with an own `__proto__` key differs from one without it", () => {
    const { sender, node, receiver } = maybeDocs();
    const [first, second] = batchesOf(
      sender,
      commits(
        sender,
        () => node.state.value.set(Object.fromEntries([["__proto__", {}]])),
        () => node.state.value.set({ other: {} }),
      ),
    );
    receiver.applyOperations(first!);
    receiver.applyOperations(second!);
    receiver.forceCommit();
    expect(receiver.toJSON()).toStrictEqual(sender.toJSON());
  });
});

describe("upgradeOperations", () => {
  test("a batch of the previous format applies as it did", () => {
    const doc = textDoc();
    const id = nextNodeId(doc);
    const upgraded = upgradeOperations([
      [[0, [[id, "text"]], 0, 0, 0]],
      { [id]: { value: '"old"' } },
    ]);
    expect(upgraded).toStrictEqual([id, [0, "text"], ...[3, "value", "old"]]);
    doc.applyOperations(upgraded);
    doc.forceCommit();
    assertDoc(doc, ["old"]);
  });

  test("a batch with the state patch in brackets applies", () => {
    const doc = textDoc();
    const head = nextNodeId(doc);
    doc.applyOperations([head, [0, "2text"], [3, [1, 2], "value", ["a", "b"]]]);
    doc.forceCommit();
    assertDoc(doc, ["a", "b"]);
  });

  test("a batch of the current format is returned as it is", () => {
    const batch: Operations = ["", 1, "a"];
    expect(upgradeOperations(batch)).toBe(batch);
  });
});
