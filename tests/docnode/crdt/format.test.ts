import {
  Doc,
  type DocNode,
  type JsonDoc,
  type Operations,
  crdt,
} from "@docukit/docnode";
import { _INTERNAL_decodeCrdtOperations as decode } from "@docukit/docnode/internal";
import { describe, expect, test } from "vitest";
import { readSignedColumn, reloaded, signedColumn } from "../utils.js";
import {
  Paragraph,
  RootWithText,
  batchesOf,
  byText,
  config,
  exchange,
  first,
  normalizing,
  orderedServer,
  paragraph,
  paragraphs,
  rootTextDoc,
  textDoc,
  texts,
} from "../text/utils.js";

// The rows of `crdt()` that `ordered()` does not have (see `modes/crdt/wire.ts`).

/** A batch with `head` and `rows` as they come, whatever their shape. */
const batch = (head: unknown, ...rows: unknown[]) => {
  const parts: Operations = [""];
  [head, ...rows].forEach((part, at) => Reflect.set(parts, at, part));
  return parts;
};

describe("a crdt() batch that does not follow the format", () => {
  test.each([
    [batch([], "a.1|x"), "they have no head"],
    [batch("s.0", "a.1"), "its row 1 is not an operation"],
    [batch("s.0", [3], [8, 1]), "its row 1 is not an operation"],
    [batch("s.0", "1+x>|a"), "its row 1 is not an operation"],
    [batch("s.0", "1+-1>|a"), "its row 1 is not an operation"],
    [batch("s.0", "a.1|"), "its row 1 is not an operation"],
    [batch("s.0", "a.|x"), "names 'a.', not a session.clock"],
    // Letters past the last clock.
    [batch("s.0", "a.zzzzzzzz>a.1|xy"), "its row 1 is not an operation"],
    // A life that is not a safe integer: it would be another one.
    [batch("s.0", "a.1+9007199254740993>|x"), "its row 1 is not an operation"],
    // The rows of before `crdt()` had numbers of its own: a node in another
    // one, which now would go next to it, a delete, and moves of nodes and of
    // letters.
    [batch("s.0", [0, "p"], [0, "p", 1]), "its row 1 is not an operation"],
    [batch("s.0", 1, 1, 2), "its row 1 is not an operation"],
    [batch("s.0", [2, 1, 0, -2], [8, 1]), "its row 1 is not an operation"],
    [batch("s.0", [4, 1, 0, -2], [8, 1]), "its row 1 is not an operation"],
    [batch("s.0", [5, 1, 0, 1], [8, 1]), "its row 1 is not an operation"],
    [batch("s.0", 6, [1, "body"], 1), "its row 1 is not an operation"],
    // Letters that come back do not say where: it is where their marks are.
    [batch("s.0", "a.1+2>b.3|x"), "its row 1 is not an operation"],
    [batch("s.0", "a.1+2>@b.3,body|x"), "its row 1 is not an operation"],
    [batch("s.0", "@|x"), "its row 1 is not an operation"],
    [batch("s.0", "a.1@a.2,body|x"), "its row 1 is not an operation"],
    [batch("s.0", "a.1+2>b.3^x"), "its row 1 is not an operation"],
    [batch("s.0", "a.1+2>^x"), "its row 1 is not an operation"],
    [batch("s.0", "a.1+2>@|x"), "its row 1 is not an operation"],
    [batch("s.0", "^x"), "its row 1 is not an operation"],
    [batch("s.0", "b.3@|x"), "its row 1 is not an operation"],
    [batch("s.0", [7, []], [8, 1]), "its row 1 is not an operation"],
    [batch("s.0", [8, 1, 0, 0.5], [8, 1]), "its row 1 is not an operation"],
    // A move of nothing, and two with new places that no edit has.
    [batch("s.0", 9), "names '', not a session.clock"],
    [batch("s.0", 9, 1, 2, 0, 0), "names '', not a session.clock"],
    [batch("s.0", 9, 1, 2, 0, "x"), "names 'x', not a session.clock"],
    [batch("s.0", 9, [], 1), "its row 1 is not an operation"],
    [batch("s.0", 9, [2, 0], 1), "its row 1 is not an operation"],
    [batch("s.0", 9, 1, 2, 0, "a.zzzzzzzz"), "its row 1 is not an operation"],
    // Numbers that are not of a move.
    [batch("s.0", -4, 1, 2, 3), "its row 1 is not an operation"],
    [batch("s.0", -0.5, 1, 2), "its row 1 is not an operation"],
    // Nowhere, and before nothing.
    [batch("s.0", 9, 1), "names '', not a session.clock"],
    [batch("s.0", 9, 1, []), "names '', not a session.clock"],
    [batch("s.0", -1, 1), "names '', not a session.clock"],
    [batch("s.0", -3, 1, 2), "names '', not a session.clock"],
    // One with no session before it to take.
    [batch("s.0", 9, ".1", 2), "names '.1', not a session.clock"],
    // A key that is none, one part too many, and the end of a start.
    [batch("s.0", 9, 1, [2, 0.5]), "its row 1 is not an operation"],
    [batch("s.0", 9, 1, [2, "body", 3]), "its row 1 is not an operation"],
    [batch("s.0", -2, 1, [2]), "its row 1 is not an operation"],
    [batch("s.0", 9, 1, 2, 0), "names '', not a session.clock"],
    [batch("s.0", 9, 1, 2, 3, 4, 5), "its row 1 is not an operation"],
    // What stays is no id, or does not say where.
    [batch("s.0", 9, 1, 2, "x"), "names 'x', not a session.clock"],
    [batch("s.0", 9, 1, 2, false), "false is not a node of the head's"],
    [batch("s.0", 9, 1, 2, [3]), "names '', not a session.clock"],
    // What undoes a move, without the places.
    [batch("s.0", 11, 1), "its row 1 is not an operation"],
    [batch("s.0", 11, 1, [2, 3]), "its row 1 is not an operation"],
    [batch("s.0", 11, 1, [2], 3), "its row 1 is not an operation"],
    // It is only for the undo of who made the move.
    [batch("s.0", 11, 1, [2]), "they undo a move"],
    // New nodes before one, with a place too many.
    [batch("s.0", 7, "p", [2, 3, 4]), "its row 1 is not an operation"],
    [batch("s.0", 7, "p", [2], 3), "its row 1 is not an operation"],
    [batch("s.0", [7], [8, 1]), "its row 1 is not an operation"],
    [batch("s.0", [8, 1, 0, 0, 0], [8, 1]), "its row 1 is not an operation"],
    // A delete, and the life of a value, of nothing.
    [batch("s.0", 8, 0, 1), "names '', not a session.clock"],
    [
      batch("s.0", [3, 0, 1], [3, 1, "title", "x"]),
      "names '', not a session.clock",
    ],
    // The life of a node: which one it gets, ends, or was given a value in.
    [batch("s.0", [7, 0, [[1, "p"]]], [8, 1]), "its row 1 is not an operation"],
    [batch("s.0", [7, 1, []], [8, 1]), "its row 1 is not an operation"],
    [batch("s.0", [7, 1, "p"], [8, 1]), "its row 1 is not an operation"],
    [batch("s.0", [7, 0.5, [[1, "p"]]]), "its row 1 is not an operation"],
    [batch("s.0", [7, 1, [[1, "p"]], 0]), "its row 1 is not an operation"],
    [batch("s.0", [8, 1, 0, -1], [8, 1]), "its row 1 is not an operation"],
    [batch("s.0", [3, 1], [3, 1, "title", "x"]), "its row 1 is not an"],
    // The lives of a state patch, without it, also before a delete, and of a
    // node that the patch gives no value.
    [batch("s.0", 3, "a.1", 1), "its row 1 is not an operation"],
    [batch("s.0", [3, "a.1", 1], [8, 1]), "the life of a value"],
    [
      batch("s.0", [3, "a.1", 1], [3, "a.2", "title", "x"]),
      "the life of a value",
    ],
    [
      batch("s.0", [3, "x", 1], [3, 1, "title", "x"]),
      "names 'x', not a session.clock",
    ],
    [batch("s.0", "a.1|x", 5), "its row 2 is not an operation"],
    // Its links name nodes by session and clock (see `modes/crdt/seq.ts`).
    [batch("", [7, [["a,b|c", "p"]]]), "names 'a,b|c', not a session.clock"],
    [batch("s.0", '@"a,b|c",body|x'), "names '\"a', which is not a node"],
  ])("%j throws and changes nothing", (operations, message) => {
    const doc = textDoc({}, true);
    paragraph(doc, "ab");
    doc.forceCommit();
    const before = doc.toJSON();
    expect(() => doc.applyOperations(operations)).toThrowError(message);
    doc.forceCommit();
    expect(doc.toJSON()).toStrictEqual(before);
  });

  test("in its last row does nothing of the ones before it", () => {
    const { replica } = orderedServer((doc) => {
      for (const text of ["a", "b"]) paragraph(doc, text);
    }, true);
    const doc = replica();
    const [a, b] = paragraphs(doc).map(({ id }) => id);
    const before = doc.toJSON();
    const move = [9, b, [0], false];
    const sent = batchesOf(doc, () =>
      expect(() =>
        doc.applyOperations(batch("q.3,", [8, a], move)),
      ).toThrowError("false is not a node"),
    );
    expect(sent).toStrictEqual([]);
    expect(doc.toJSON()).toStrictEqual(before);
  });
});

describe("rows of letters of crdt()", () => {
  test("a text of the root is the node 0", () => {
    const [[insert]] = decode(["s.0", "@0,title|x"]);
    expect(insert).toStrictEqual([7, "s.0", "x", 0, [0, "title"], 0]);
  });

  // The setup made "s.-" (the paragraph) and "s.0" to "s.3" ("abcd").
  type Body = ReturnType<typeof first>["state"]["body"];
  test.each<[string, ((body: Body) => void)[], rows: string]>([
    ["after the last one", [(t) => t.insert(4, "x")], '".3|x"'],
    ["at the start of the text", [(t) => t.insert(0, "x")], '".0^x"'],
    ["between two", [(t) => t.insert(2, "x")], '".2^x"'],
    [
      "at the end of new ones",
      [(t) => t.insert(2, "x"), (t) => t.insert(3, "y")],
      '".2^x","-1|y"',
    ],
    [
      "at the start of new ones",
      [(t) => t.insert(2, "x"), (t) => t.insert(2, "y")],
      '".2^x","-1^y"',
    ],
    [
      "in new ones",
      [(t) => t.insert(2, "xz"), (t) => t.insert(3, "y")],
      '".2^xz","-1^y"',
    ],
    [
      "at the start of a text without its first one, which go with the next one",
      [(t) => t.delete(0, 1), (t) => t.insert(0, "x")],
      '".1@.1|x"',
    ],
    [
      "with the marks of the format in them",
      [(t) => t.insert(2, "^|@"), (t) => t.insert(5, "|^@")],
      '".2^^|@","-1||^@"',
    ],
  ])("new ones %s", (_, edits, expected) => {
    const setup = (doc: Doc) => paragraph(doc, "abcd");
    const { server, replica, edit } = orderedServer(setup, true);
    const [doc, other] = [replica(), replica()];
    const batches = edits.flatMap((write) =>
      edit(doc, (doc) => write(first(doc).state.body)),
    );
    const session = server.root.first!.id.split(".")[0]!;
    const rows = JSON.stringify(
      batches.flatMap(([, ...rest]): unknown[] => rest),
    );
    expect(rows.replaceAll(`${session}.`, ".")).toBe(`[${expected}]`);
    exchange([other, batches]);
    expect(other.toJSON()).toStrictEqual(doc.toJSON());
    expect(reloaded(doc).toJSON()).toStrictEqual(doc.toJSON());
  });
});

test("a crdt() document stores no row for letters typed in any order", () => {
  const { replica } = orderedServer((doc) => paragraph(doc, "abcd"), true);
  const doc = replica();
  // At the end of a word, before it, in it, and at both ends of the text.
  for (const [at, text] of [
    [2, "xz"],
    [2, "y"],
    [4, "w"],
    [0, "v"],
    [0, "u"],
    [10, "."],
  ] as const) {
    first(doc).state.body.insert(at, text);
    doc.forceCommit();
  }
  expect(texts(doc)).toStrictEqual(["uvabyxwzcd."]);
  const [, , , , , , , , , , , , links] = doc.toJSON();
  // Only the last clock of each session.
  expect(links).toHaveLength(1);
});

test("a crdt() document stores no row for a letter typed in a paragraph that Enter cut later", () => {
  /** The rows of "abcdef" cut after "ab", with what `type` typed before. */
  const rowsWith = (expected: string[], type?: (doc: Doc) => void) => {
    const { replica } = orderedServer((doc) => paragraph(doc, "abcdef"), true);
    const doc = replica();
    type?.(doc);
    doc.forceCommit();
    const { body } = first(doc).state;
    const node = paragraph(doc);
    const at = body.get().indexOf("c");
    body.moveTo(at, body.length - at, node.state.body, 0);
    doc.forceCommit();
    expect(texts(doc)).toStrictEqual(expected);
    expect(reloaded(doc).toJSON()).toStrictEqual(doc.toJSON());
    const [, links] = doc.toJSON()[12]!;
    return readSignedColumn(links!.split(",")[0]!).length;
  };
  const typed = rowsWith(["a1b", "c2d3ef"], (doc) => {
    first(doc).state.body.insert(4, "3");
    first(doc).state.body.insert(3, "2");
    first(doc).state.body.insert(1, "1");
  });
  expect(typed).toBe(rowsWith(["ab", "cdef"]));
});

test("a crdt() document stores the letters of two people that write in turns, each in a paragraph, as two runs", () => {
  const { replica, edit } = orderedServer((doc) => {
    for (const text of ["a", "b"]) paragraph(doc, text);
  }, true);
  const [ana, bob] = [replica(), replica()];
  for (let i = 1; i <= 20; i++) {
    const [byAna, byBob] = [ana, bob].map((doc, at) =>
      edit(doc, () => paragraphs(doc)[at]!.state.body.insert(i, "x")),
    );
    exchange([ana, byBob!], [bob, byAna!]);
  }
  expect(texts(ana)).toStrictEqual([
    `a${"x".repeat(20)}`,
    `b${"x".repeat(20)}`,
  ]);
  // Each one is the letter that was there and the 20 letters after it.
  const lengths = ana.toJSON()[11]!.split(",").map(readSignedColumn)[2];
  expect(lengths).toStrictEqual([1, 0, 1, 0]);
  expect(bob.toJSON()).toStrictEqual(ana.toJSON());
});

test("a crdt() edit that only inserts letters has no turn", () => {
  const { replica } = orderedServer((doc) => paragraph(doc, "ab"), true);
  const doc = replica();
  const node = first(doc).id;
  const next = batch("q.3:9", `@${node},body|x`);
  expect(() => doc.applyOperations(next)).toThrow("is not the id of an edit");
});

test("a crdt() document says that a letter goes with the next one, which moved away and back", () => {
  const { replica, edit } = orderedServer((doc) => {
    for (const text of ["ab", "c"]) paragraph(doc, text);
  }, true);
  const [ana, bob] = [
    replica(),
    replica({ undoManager: { maxUndoSteps: 1, mergeInterval: 0 } }),
  ];
  const typed = edit(ana, (doc) => {
    first(doc).state.body.delete(0, 1);
    first(doc).state.body.insert(0, "x");
  });
  const move = (doc: Doc) => {
    const [ab, c] = paragraphs(doc);
    ab!.state.body.moveTo(1, 1, c!.state.body, 1);
  };
  const moved = [
    ...edit(bob, move),
    ...edit(bob, (doc) => doc.undoManager.undo()),
  ];
  exchange([ana, moved]);
  const loaded = reloaded(ana);
  // Bob moves it again, without the "x", which goes with it.
  const again = edit(bob, move);
  for (const doc of [ana, loaded]) {
    exchange([doc, again]);
    expect(texts(doc)).toStrictEqual(["", "cxb"]);
  }
  exchange([bob, typed]);
  expect(loaded.toJSON()).toStrictEqual(ana.toJSON());
  expect(bob.toJSON()).toStrictEqual(ana.toJSON());
});

test("a crdt() document with letters moved in the root saves the same after a load", () => {
  const doc = rootTextDoc(true);
  if (!doc.root.is(RootWithText)) throw new Error("not the root with a text");
  const { title } = doc.root.state;
  title.insert(0, "abcd");
  doc.forceCommit();
  title.moveTo(0, 1, title, 2);
  doc.forceCommit();
  const json = doc.toJSON();
  const loaded = Doc.fromJSON(
    {
      type: "root",
      mode: crdt(),
      id: doc.root.id,
      extensions: [{ nodes: [RootWithText] }],
    },
    json,
  );
  loaded.forceCommit();
  expect(loaded.toJSON()).toStrictEqual(json);
});

describe("a stored document of crdt() that is not valid", () => {
  /** Columns of numbers, as a stored document writes them. */
  const read = (text: string) => text.split(",").map(readSignedColumn);
  const write = (columns: number[][]) => columns.map(signedColumn).join(",");

  /**
   * A document with what `crdt()` stores: marks, moves of letters and a
   * deleted node with letters that another typed in it, hidden.
   */
  function stored() {
    const { replica, edit } = orderedServer((doc) => {
      paragraph(doc, "abcd");
      paragraph(doc, "xy");
    }, true);
    const [a, b] = [replica(), replica()];
    const [left, right] = paragraphs(a);
    left!.state.body.delete(1, 1);
    left!.state.body.moveTo(0, 1, right!.state.body, 1);
    left!.state.body.moveTo(1, 1, left!.state.body, 0);
    a.forceCommit();
    const typed = edit(b, (doc) =>
      paragraphs(doc)[1]!.state.body.insert(1, "Q"),
    );
    right!.delete();
    for (const batch of typed) a.applyOperations(batch);
    a.forceCommit();
    return { doc: a, json: a.toJSON() };
  }

  test("the columns are read as they are written", () => {
    const { json } = stored();
    if (json.length === 2) throw new Error("not stored long");
    const [, links] = json[12]!;
    expect(write(read(links!))).toBe(links);
    expect(write(read(json[11]!))).toBe(json[11]);
  });

  /** Changes the letters column: sessions, clocks and lengths of runs. */
  const runs = (edit: (columns: number[][]) => void) => (json: unknown[]) => {
    const columns = read(json[11] as string);
    edit(columns);
    json[11] = write(columns);
  };
  /** The last part (see `JsonNodeLinks`). */
  const partsOf = (json: unknown[]) => json[12] as unknown[];
  /** Changes a column of the last part. */
  const column =
    (at: number) =>
    (edit: (columns: number[][]) => void) =>
    (json: unknown[]) => {
      const parts = partsOf(json);
      const columns = read(parts[at] as string);
      edit(columns);
      parts[at] = write(columns);
    };
  /** One row per link (see `seqWriter`). */
  const links = column(1);
  /** Changes one of the parts stored past the nodes (see `JsonNodeLinks`). */
  const part = (at: number, value: unknown) => (json: unknown[]) => {
    partsOf(json)[at] = value;
  };

  test.each<[string, (json: unknown[]) => void]>([
    ["links that are not text", part(1, 5)],
    ["lives of one column", part(5, "2")],
    ["letters that are not columns", (json) => (json[11] = "2")],
    ["no letter runs", runs((c) => c.forEach((column) => (column.length = 0)))],
    ["one letter run", runs((c) => c.forEach((column) => (column.length = 1)))],
    ["a run of no session", runs(([sessions]) => (sessions![0]! -= 3))],
    ["a run past its text", runs(([, , lengths]) => (lengths![0]! += 50))],
    ["one more run", runs((c) => c.forEach((column) => column.push(0)))],
    ["a link to no session", links(([, , , session]) => (session![0]! -= 50))],
    [
      "a run before a next one it does not have",
      links(([, flags, , sessions, clocks]) => {
        flags!.splice(-1, 1, 4);
        sessions!.splice(-1, 1, 0);
        clocks!.splice(-1, 1, 0);
      }),
    ],
    [
      "a run before one, and after none that it says",
      (json) => {
        links(([, flags]) => (flags![flags!.length - 1]! += 4 + 64))(json);
        part(8, write([[0], [0]]))(json);
      },
    ],
    ["one more name", (json) => part(8, write([[1], [0]]))(json)],
    ["hidden texts without keys", part(4, "body")],
    ["a hidden text with a key that is not text", part(4, [5])],
    ["no hidden texts", part(7, [])],
    ["a hidden text of no session", column(6)(([s]) => (s![0]! += 50))],
    [
      "a deleted node without its type and values",
      column(6)(([, , codes]) => (codes![0] = -4)),
    ],
    ["a deleted node past the last one", column(2)(([at]) => (at![0]! += 50))],
  ])("%s throws", (_, edit) => {
    const { doc, json } = stored();
    const broken = structuredClone(json);
    edit(broken);
    expect(() =>
      Doc.fromJSON({ ...config, mode: crdt(), id: doc.root.id }, broken),
    ).toThrowError("Invalid stored document: its links are not valid.");
  });

  /** Changes the clock of what the first letter that no move put hangs from. */
  const parent = (by: number) =>
    links(([, flags, , sessions, clocks]) => {
      const at = flags!.findIndex(
        (flag, i) => !(flag & 1) && sessions![i]! > 0,
      );
      clocks![at]! += by;
    });

  /** With a batch that waits, `batch`. */
  const waits = (batch: unknown) => (json: unknown[]) => {
    const parts = partsOf(json);
    while (parts.length < 9) parts.push("");
    parts[9] = [batch];
  };

  // It throws where what it names is too, as where it is not.
  test.each<[string, string, (json: unknown[]) => void]>([
    [
      "a move next to no letter",
      "its links are not valid",
      (json) => {
        links(([, flags]) => {
          const at = flags!.findIndex((flag) => flag & 1);
          // Its row says where it is, and not that it is where it seems to be.
          flags![at] = (flags![at]! & ~2) + 128;
        })(json);
        part(8, write([[1], [50]]))(json);
      },
    ],
    ["a letter after a newer one", "its links are not valid", parent(50)],
    ["a letter after none", "is not a letter", parent(-1)],
    [
      "a letter after itself",
      "its links are not valid",
      links((columns) => (columns[4]![3]! += 1)),
    ],
    [
      "a move of letters that no one put anywhere",
      "its links are not valid",
      (json) => {
        // Only the five runs of the tree: the hidden ones stay as they were.
        runs(([sessions]) => {
          sessions![0]! -= 1;
          sessions![5]! += 1;
        })(json);
        column(6)(([, clocks]) => (clocks![0]! += 5))(json);
      },
    ],
    [
      "a move with an id that it does not cover",
      "its links are not valid",
      links((columns) => (columns[4]![0]! += 50)),
    ],
    ["items that it does not cover", "its links are not valid", part(0, "")],
    [
      "a clock past the last one that it can have",
      "its links are not valid",
      part(0, "-VVVVVVVVVF"),
    ],
    [
      "a waiting batch without operations",
      "is not an operation",
      waits(["z.9", [55]]),
    ],
    ["a waiting inverse", "its links are not valid", waits(["~z.9", "z.8|x"])],
    ["a waiting batch that is none", "its links are not valid", waits(5)],
    [
      "a waiting batch with a head that is no id",
      "'oops' is not the id of an edit",
      waits(["oops", [3, "z.8", "title", "x"]]),
    ],
  ])("with %s, from another replica, throws %s", (_, error, edit) => {
    const { doc, json } = stored();
    const broken = structuredClone(json);
    edit(broken);
    const other = textDoc({ id: doc.root.id }, true);
    paragraph(other, "own");
    other.forceCommit();
    const before = JSON.stringify(other.toJSON());
    expect(() => other.applyOperations(batch("=", 10, broken))).toThrow(error);
    expect(JSON.stringify(other.toJSON())).toBe(before);
    exchange([other, [batch("=", 10, json)]]);
    expect(texts(other)).toContain("own");
  });

  test("with two moves next to each other, from another replica, throws and changes nothing", () => {
    const { replica, edit } = orderedServer(
      (doc) => paragraph(doc, "abcdef"),
      true,
    );
    const [a, b, other] = [replica(), replica(), replica()];
    const moveIn =
      (...[from, to]: [number, number]) =>
      (doc: Doc) => {
        const { body } = first(doc).state;
        body.moveTo(from, 1, body, to);
      };
    edit(a, moveIn(0, 3));
    exchange([a, edit(b, moveIn(5, 1))]);
    expect(texts(a)).toStrictEqual(["bcdafe"]);
    const json = structuredClone(a.toJSON());
    // "a" is after the new place of "f", and that one after the one of "a".
    links(([, flags, , sessions, clocks]) => {
      expect([flags, sessions, clocks]).toStrictEqual([
        [3, 3, 0],
        [2, 3, 1],
        [6, -4, -1],
      ]);
      // Their rows say it, and not that they are where they seem to be.
      flags!.splice(0, 2, 1 + 128, 1 + 128);
    })(json);
    part(
      8,
      write([
        [3, 2],
        [2, 0],
      ]),
    )(json);
    const before = other.toJSON();
    expect(() => other.applyOperations(batch("=", 10, json))).toThrow(
      "its links are not valid",
    );
    expect(other.toJSON()).toStrictEqual(before);
  });

  test("a load with a waiting batch that nobody can apply opens, and the next batch drops it", () => {
    const { doc, json } = stored();
    const broken = structuredClone(json);
    waits(["zz.9,", 7, ["unknown"]])(broken);
    const own = { ...config, mode: crdt(), id: doc.root.id };
    const loaded = Doc.fromJSON(own, broken);
    expect(JSON.stringify(loaded.toJSON())).toContain(
      '["zz.9,",7,["unknown"]]',
    );
    const next = () => loaded.applyOperations([""]);
    expect(next).toThrow("that was not registered");
    expect(loaded.toJSON()).toStrictEqual(json);
    expect(next).not.toThrow();
  });

  // With the turn that it has already, and with one that is no number.
  test.each(["oops", "", "q.3,>r.3", "q.3:3", "q.3,:", "q.3:x.1"])(
    "a batch with the head '%s' throws",
    (head) => {
      const { doc } = stored();
      const before = doc.toJSON();
      const bad = batch(head, [3, doc.root.first!.id, "title", "bad"]);
      expect(() => doc.applyOperations(bad)).toThrow(
        "is not the id of an edit",
      );
      expect(doc.toJSON()).toStrictEqual(before);
    },
  );

  test.each<[string, (json: JsonDoc) => Operations]>([
    ["with a row more", (json) => batch("=", 10, json, [7, "box"])],
    ["with another head", (json) => batch("z.9", 10, json)],
    ["of a document without edits", () => batch("=", 10, ["root", {}])],
  ])("a load %s throws and changes nothing", (_, of) => {
    const { doc, json } = stored();
    const before = doc.toJSON();
    expect(() => doc.applyOperations(of(json))).toThrow("is not an operation");
    expect(doc.toJSON()).toStrictEqual(before);
  });

  // As 9caf1fe1 stored them: with another part before the last one. Read as now,
  // the move of the first one would be lost: "ac", not "ca".
  test.each<[string, unknown]>([
    ["the links of its letters", ["-7,7sB,51,-3,-7,-3,-F,3-,7-,3-,2-"]],
    ["nothing", 0],
  ])("of before the format changed, with %s, throws", (_, before) => {
    const json: JsonDoc = [
      "root",
      {},
      [["p", "body"]],
      "-",
      "1-",
      "1",
      ["ca"],
      "H.K05GN5u2u",
      "-,-,3",
      "",
      [],
      "13,7-A,23-",
    ];
    const doc = textDoc({}, true);
    Reflect.set(json, 12, before);
    Reflect.set(json, 13, ["-29"]);
    expect(() =>
      Doc.fromJSON({ ...config, mode: crdt(), id: doc.root.id }, json),
    ).toThrowError("Invalid stored document: its links are not valid.");
  });
});

describe("a crdt() insert of letters", () => {
  test("into a key that is not a text, or after a node, throws, and of a missing node waits", () => {
    const { replica } = orderedServer((doc) => paragraph(doc, "ab"), true);
    const doc = replica();
    const node = doc.root.first!.id;
    const insert = (row: string) => () => doc.applyOperations(["a.1,", row]);
    expect(insert(`@${node},title|x`)).toThrow("'title' is not a text");
    expect(insert("@0,body|x")).toThrow("'body' is not a text");
    expect(insert(`${node}|x`)).toThrow(`'${node}' is not a letter`);
    insert("@b.1,body|x")();
    doc.forceCommit();
    expect(paragraphs(doc).map((p) => p.state.body.get())).toStrictEqual([
      "ab",
    ]);
    expect(paragraphs(doc)[0]!.state.title.get()).toBe("");
  });

  test("of which some are here already puts back only the others", () => {
    const { replica } = orderedServer((doc) => paragraph(doc), true);
    const doc = replica();
    const node = doc.root.first!.id;
    // Letters q.0 to q.3: the first and the last are new.
    const rows = [`q.1>@${node},body|bc`, `q.0>@${node},body|abcd`];
    doc.applyOperations(["q.0,", ...rows]);
    doc.forceCommit();
    // "a" and "b" hang from the start of the text: the newer goes first.
    expect(paragraphs(doc).map((p) => p.state.body.get())).toStrictEqual([
      "bcda",
    ]);
  });
});

describe("a crdt() insert from a replica that no one knows", () => {
  test("of nodes whose ids do not follow each other puts them as they come", () => {
    const { server } = orderedServer(() => undefined, true);
    server.applyOperations(
      batch("zz.9,", 7, [
        ["zz.F", "box"],
        ["zz.A", "p"],
        ["zz.B", "pair"],
      ]),
    );
    const types: string[] = [];
    server.root.children().forEach(({ type }) => types.push(type));
    expect(types).toStrictEqual(["box", "p", "pair"]);
  });

  test("of a node that is here already puts only the others", () => {
    const { replica } = orderedServer((doc) => paragraph(doc, "ab"), true);
    const doc = replica();
    const left = doc.root.first!.id;
    const insert = (...ids: string[]) => [7, ids.map((id) => [id, "p"]), left];
    const rows = [insert("q.2"), insert("q.2"), insert("q.0", "q.1", "q.2")];
    doc.applyOperations(batch("q.0,", ...rows));
    expect(texts(doc)).toStrictEqual(["ab", "", "", ""]);
  });

  test("of a letter that comes back with the id of an edit does nothing", () => {
    const { replica } = orderedServer((doc) => paragraph(doc, "ab"), true);
    const doc = replica();
    const node = doc.root.first!.id;
    doc.applyOperations(batch("q.1,", [3, node, "title", "t"]));
    doc.applyOperations(batch("zy.9,", "q.1+1>|x"));
    expect(texts(doc)).toStrictEqual(["ab"]);
    expect(texts(reloaded(doc))).toStrictEqual(["ab"]);
  });
});

describe("a crdt() move", () => {
  type Nodes = DocNode<typeof Paragraph>[];
  const setup = (doc: Doc) => {
    for (const text of ["ab", "cd", "ef"]) paragraph(doc, text);
  };

  const withX = ({ doc }: DocNode) => {
    const node = doc.createNode(Paragraph);
    node.state.body.insert(0, "x");
    return node;
  };

  // Each paragraph goes after the one before, and each letter too. The setup
  // made "s.-" (the first paragraph), "s.0" ("a"), "s.1" ("b"), "s.2" (the
  // second paragraph), and so on up to "s.7" ("f"). An undo puts it next to the
  // place that it left, and a redo next to the one that the undo made it leave.
  test.each<
    [string, (nodes: Nodes) => void, move: string, undo: string, redo: string]
  >([
    [
      "of a node after the next one, which stays",
      ([a, b]) => a!.move(b!, "after"),
      '-1,"s.-",".5",".2"',
      '-1,"s.-",".2"',
      '9,"s.-",-2',
    ],
    [
      "of a node to the end",
      ([a, , c]) => a!.move(c!, "after"),
      '9,"s.-",".5",".2"',
      '-1,"s.-",".2"',
      '9,"s.-",-2',
    ],
    [
      "of a node to the start",
      ([, , c]) => c!.move(c!.doc.root, "prepend"),
      '-1,"s.5",".-"',
      '9,"s.5",".5"',
      '9,"s.5",-7',
    ],
    [
      "of a node into another one",
      ([, b, c]) => b!.move(c!, "append"),
      '9,"s.2",[".5"],".5"',
      '-1,"s.2",".5"',
      '9,"s.2",-7',
    ],
    [
      "of a letter to another text",
      ([a, b]) => a!.state.body.moveTo(0, 1, b!.state.body, 1),
      '9,"s.0",".3",".1"',
      '9,"s.0",".0"',
      '9,"s.0",-2',
    ],
    [
      "of a whole text to the end of another one",
      ([a, b]) => b!.state.body.moveTo(0, 2, a!.state.body, 2),
      '-2,["s.3",2],".1"',
      '9,["s.3",2],".4"',
      '9,["s.3",2],-4',
    ],
  ])(
    "%s names what moves, where it goes and what stays",
    (_, move, ...expected) => {
      const { server, replica, edit } = orderedServer(setup, true);
      const doc = replica({
        undoManager: { maxUndoSteps: 1, mergeInterval: 0 },
      });
      const batches = [
        ...edit(doc, (doc) => move(paragraphs(doc))),
        ...edit(doc, (doc) => doc.undoManager.undo()),
        ...edit(doc, (doc) => doc.undoManager.redo()),
      ];
      const session = `"${server.root.first!.id.split(".")[0]}.`;
      const rows = batches.map(([, ...row]) =>
        JSON.stringify(row).slice(1, -1).replaceAll(session, '"s.'),
      );
      expect(rows).toStrictEqual(expected);
      const other = replica();
      exchange([other, batches]);
      expect(other.toJSON()).toStrictEqual(doc.toJSON());
    },
  );

  test("of two nodes in a row says how many", () => {
    const { replica, edit } = orderedServer(() => undefined, true);
    const doc = replica();
    const nodes = [0, 1, 2].map(() => doc.createNode(Paragraph));
    edit(doc, () => doc.root.append(...nodes));
    const batches = edit(doc, () =>
      nodes[1]!.to(nodes[2]!).move(doc.root, "prepend"),
    );
    expect(batches[0]!.slice(1)).toStrictEqual([-1, [-2, 2], -3]);
  });

  test("of a node leaves the one that was put after it", () => {
    const { replica, edit } = orderedServer(setup, true);
    const doc = replica();
    // "older" and "newer" were put after "ab", and "next" after "older".
    const [a] = paragraphs(doc);
    const [older, newer, next] = [withX(a!), withX(a!), withX(a!)];
    const batches = [
      ...edit(doc, () => {
        a!.insertAfter(older);
        a!.insertAfter(newer);
        older.insertAfter(next);
      }),
      ...edit(doc, () => older.move(doc.root, "prepend")),
    ];
    expect(batches.at(-1)!.slice(1)).toStrictEqual([-1, -6, a!.id, -2]);
    expect(texts(doc)).toStrictEqual(["x", "ab", "x", "x", "cd", "ef"]);
    const other = replica();
    exchange([other, batches]);
    expect(other.toJSON()).toStrictEqual(doc.toJSON());
  });

  test("of a node to the end names what stays, also what others made", () => {
    const { replica, edit } = orderedServer((doc) => {
      paragraph(doc, "a");
      paragraph(doc, "c");
    }, true);
    const [doc, other] = [replica(), replica()];
    const [a, c] = paragraphs(doc).map(({ id }) => id);
    exchange([
      doc,
      edit(other, (doc) =>
        byText(doc, "a").insertAfter(withX(byText(doc, "a"))),
      ),
    ]);
    const x = byText(doc, "x").id;
    const batches = edit(doc, (doc) =>
      byText(doc, "a").move(byText(doc, "c"), "after"),
    );
    // "x" and "c" were put after "a", and stay: "a" goes after "c".
    const [session, clock] = c!.split(".");
    expect(a!.split(".")[0]).toBe(session);
    const near = `.${clock}`;
    expect(batches[0]!.slice(1)).toStrictEqual([9, a, near, [near, 0, x, 0]]);
    exchange([other, batches]);
    expect(other.toJSON()).toStrictEqual(doc.toJSON());
    expect(texts(doc)).toStrictEqual(["x", "c", "a"]);
  });

  test("that is undone right after its node was made", () => {
    const { replica, edit } = orderedServer(setup, true);
    const doc = replica({ undoManager: { maxUndoSteps: 1, mergeInterval: 0 } });
    const node = doc.createNode(Paragraph);
    const batches = [
      ...edit(doc, () => doc.root.append(node)),
      ...edit(doc, () => node.move(doc.root, "prepend")),
      ...edit(doc, () => doc.undoManager.undo()),
    ];
    // It goes next to the place that it left.
    expect(batches.at(-1)!.slice(1)).toStrictEqual([9, -2, -2]);
    const other = replica();
    exchange([other, batches]);
    expect(other.toJSON()).toStrictEqual(doc.toJSON());
  });

  test.each<[string, (nodes: Nodes) => void, (nodes: Nodes) => void, string]>([
    [
      "of a node to the end takes nothing put after it",
      ([a, , c]) => a!.move(c!, "after"),
      ([a]) => a!.insertAfter(withX(a!)),
      "cd ef ab x",
    ],
    [
      "of a node to the end leaves what is put before the next one",
      ([a, , c]) => a!.move(c!, "after"),
      ([, b]) => b!.insertBefore(withX(b!)),
      "cd ef ab x",
    ],
    [
      "of a range takes what is put in it",
      ([a, b, c]) => a!.to(b!).move(c!, "after"),
      ([a]) => a!.insertAfter(withX(a!)),
      "ef ab x cd",
    ],
    [
      "of a node to the start takes what is put after it",
      ([a, b]) => b!.move(a!, "before"),
      ([, b]) => b!.insertAfter(withX(b!)),
      "cd x ab ef",
    ],
    [
      "that crosses another one ends in one order",
      ([a, , c]) => a!.move(c!, "after"),
      ([a, , c]) => c!.move(a!, "before"),
      "ef ab cd",
    ],
  ])("%s", (_, move, meanwhile, expected) => {
    const { replica, edit } = orderedServer(setup, true);
    const [a, b] = [replica(), replica()];
    const byA = edit(a, (doc) => move(paragraphs(doc)));
    const byB = edit(b, (doc) => meanwhile(paragraphs(doc)));
    exchange([a, byB], [b, byA]);
    expect(texts(a).join(" ")).toBe(expected);
    expect(b.toJSON()).toStrictEqual(a.toJSON());
  });
});

describe("a crdt() move of what others moved", () => {
  /** Of two bold paragraphs one after the other, only the first one stays so. */
  const noTwoBold = normalizing((doc) => {
    for (const { prev, state } of paragraphs(doc))
      if (prev?.is(Paragraph) && prev.state.bold.get() && state.bold.get())
        state.bold.set(false);
  });
  const shown = (doc: Doc) =>
    paragraphs(doc)
      .map(({ state }) => state.body.get() + (state.bold.get() ? "*" : ""))
      .join(" ");

  /** "a b* c d*", where Ana moved "a" after "c", and Bob has seen it. */
  const setup = () => {
    const { replica, edit } = orderedServer((doc) => {
      for (const text of ["a", "b", "c", "d"]) paragraph(doc, text);
      for (const text of ["b", "d"]) byText(doc, text).state.bold.set(true);
    }, true);
    const open = () =>
      replica({ ...noTwoBold, undoManager: { maxUndoSteps: 5 } });
    const [ana, bob, cleo] = [open(), open(), open()];
    const move =
      (name: string, target: string, place: "before" | "after" = "after") =>
      (doc: Doc) =>
        byText(doc, name).move(byText(doc, target), place);
    const byAna = edit(ana, move("a", "c"));
    exchange([bob, byAna]);
    expect(shown(bob)).toBe("b* c a d*");
    return { ana, bob, cleo, byAna, edit, move };
  };

  test.each([false, true])(
    "waits for that move, so nobody normalizes a tree that nobody had (saved: %s)",
    (isSaved) => {
      const { ana, bob, cleo, byAna, edit, move } = setup();
      // "a", which went after "c", stays.
      const byBob = edit(bob, move("c", "b", "before"));
      expect(batchesOf(cleo, () => exchange([cleo, byBob]))).toStrictEqual([]);
      expect(shown(cleo)).toBe("a b* c d*");
      const last = isSaved ? reloaded(cleo) : cleo;
      exchange([last, byAna], [ana, byBob]);
      for (const doc of [ana, bob, last]) expect(shown(doc)).toBe("c b* a d*");
      expect(last.toJSON()).toStrictEqual(bob.toJSON());
      expect(ana.toJSON()).toStrictEqual(bob.toJSON());
    },
  );

  // Bob's move puts "a" before the place that Ana's gave to "b", so it waits
  // for hers. Cleo's waits for none: where it comes before one of them, "d*" is
  // next to "a*", which no author had, and that takes a mark off.
  test.each<[order: number[], shown: string[]]>([
    [
      [0, 1, 2],
      ["a* c b d*", "c a* b d*", "d* c a* b"],
    ],
    [
      [0, 2, 1],
      ["a* c b d*", "d* a c b", "d* c a b"],
    ],
    [
      [1, 0, 2],
      ["a* b c d*", "c a* b d*", "d* c a* b"],
    ],
    [
      [1, 2, 0],
      ["a* b c d*", "d* a b c", "d* c a b"],
    ],
    [
      [2, 0, 1],
      ["d* a b c", "d* a c b", "d* c a b"],
    ],
    [
      [2, 1, 0],
      ["d* a b c", "d* a b c", "d* c a b"],
    ],
  ])(
    "waits for the one that put them there, in the order %j",
    (order, trees) => {
      const { replica, edit } = orderedServer((doc) => {
        for (const text of ["a", "b", "c", "d"]) paragraph(doc, text);
        for (const text of ["a", "d"]) byText(doc, text).state.bold.set(true);
      }, true);
      const [ana, bob, cleo, last] = [0, 1, 2, 3].map(() => replica(noTwoBold));
      const byAna = edit(ana!, (doc) =>
        byText(doc, "b").move(byText(doc, "c"), "after"),
      );
      exchange([bob!, byAna], [cleo!, byAna]);
      const byBob = edit(bob!, (doc) =>
        byText(doc, "a").move(byText(doc, "b"), "before"),
      );
      exchange([cleo!, byBob]);
      const byCleo = edit(cleo!, (doc) =>
        byText(doc, "d").move(doc.root, "prepend"),
      );
      const batches = [byAna, byBob, byCleo];
      const seen = order.map((at) => {
        exchange([last!, batches[at]!]);
        return shown(last!);
      });
      expect(seen).toStrictEqual(trees);
    },
  );
});

describe("a crdt() move of letters from a replica that no one knows", () => {
  // The ones that are not valid are in `batches/wrongItems.test.ts`.
  test("to the start of a text does it", () => {
    const { replica } = orderedServer((doc) => {
      paragraph(doc, "abc");
      paragraph(doc, "xy");
    }, true);
    const doc = replica();
    const [from, to] = paragraphs(doc);
    const letter = from!.state.body.idAt(0);
    doc.applyOperations(["zz.9,", 9, letter, [to!.id, "body"]]);
    // "b" and "c" go after "a": without saying that they stay, they go too.
    expect(texts(doc)).toStrictEqual(["", "abcxy"]);
  });
});

describe("a crdt() delete", () => {
  /** The texts after a delete that `row` says, of ids the replica saw. */
  const textsAfter = (row: (letter: string, node: string) => unknown[]) => {
    const { replica } = orderedServer((doc) => paragraph(doc, "abc"), true);
    const doc = replica();
    const letter = paragraphs(doc)[0]!.state.body.idAt(0);
    // A node of the replica's own session.
    const node = paragraph(doc).id;
    doc.forceCommit();
    doc.applyOperations(batch("zz.9", [8, ...row(letter, node)]));
    doc.forceCommit();
    return paragraphs(doc).map((node) => node.state.body.get());
  };

  test("of the id of a node deletes the node", () => {
    expect(textsAfter((_, node) => [node, 0, 0])).toStrictEqual(["abc"]);
  });

  test("to the id of an edit after the last letter deletes the ones there are", () => {
    const { replica } = orderedServer((doc) => paragraph(doc), true);
    const doc = replica();
    const node = doc.root.first!.id;
    doc.applyOperations(batch("q.1,", `@${node},body|xy`));
    doc.applyOperations(batch("q.3", [3, node, "title", "t"]));
    expect(texts(doc)).toStrictEqual(["xy"]);
    doc.applyOperations(batch("q.4", 8, "q.1", "q.3"));
    expect(texts(doc)).toStrictEqual([""]);
  });

  test("to a letter of another session does nothing", () => {
    expect(textsAfter((letter, node) => [letter, node, 0])).toStrictEqual([
      "abc",
      "",
    ]);
  });
});
