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
  normalizing,
  orderedServer,
  paragraph,
  paragraphs,
  rootTextDoc,
  textDoc,
  texts,
} from "./utils.js";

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
    [batch("s.0", [7, []], [8, 1]), "its row 1 is not an operation"],
    [batch("s.0", [8, 1, 0, 0.5], [8, 1]), "its row 1 is not an operation"],
    // A move of nothing, and two with a stamp that no edit has.
    [batch("s.0", 9), "names '', not a session.clock"],
    [batch("s.0", -20, 0, 1), "names '', not a session.clock"],
    [batch("s.0", -20, "x", 1), "names 'x', not a session.clock"],
    [batch("s.0", -3, [], 0), "its row 1 is not an operation"],
    [batch("s.0", -3, 1, 0, [0], [2, 3], 0), "its row 1 is not an operation"],
    // Numbers that are not of a move.
    [batch("s.0", -11, 1, 2), "its row 1 is not an operation"],
    [batch("s.0", -19, 1, 2), "its row 1 is not an operation"],
    [batch("s.0", -31, 1, 1, 2), "its row 1 is not an operation"],
    [batch("s.0", -0.5, 1), "its row 1 is not an operation"],
    // A chain of one link, and a move again whose first one has no clocks.
    [batch("s.0", -7, 1), "its row 1 is not an operation"],
    [batch("s.0", -2, 1), "its row 1 is not an operation"],
    // One to a list without its node, and one with no session before it to take.
    [batch("s.0", 9, 1, 0, []), "its row 1 is not an operation"],
    [batch("s.0", 9, ".1"), "names '.1', not a session.clock"],
    [batch("s.0", [9, 1, 0, 1, "body", 0.5]), "its row 1 is not an operation"],
    // A link with one part too many.
    [batch("s.0", [9, 1, 0, 0, 0, 0, 0, 0]), "its row 1 is not an operation"],
    [
      batch("s.0", [-3, 1, 0, [0, 0, 0, 0, 0]]),
      "its row 1 is not an operation",
    ],
    [batch("s.0", [-3, 1, 0, "x", 0]), "names 'x', not a session.clock"],
    // A slot of what is the newest there, and what a link that is no repair
    // hung from.
    [batch("s.0", 9, 1, 0, 0, -9, 2), "its row 1 is not an operation"],
    [batch("s.0", 9, 1, 0, 0, 0, 0, 2), "its row 1 is not an operation"],
    // Parts that are no ids, and several items in a place for one.
    [batch("s.0", 9, 1, 0, 0, 0, false), "false is not a node of the head's"],
    [batch("s.0", 9, 1, 0, 0, 0, 0, false), "false is not a node of the"],
    [batch("s.0", 9, 1, 0, "", "unused"), "names '', not a session.clock"],
    [batch("s.0", 9, [1, 2]), "its row 1 is not an operation"],
    [batch("s.0", -3, 1), "its row 1 is not an operation"],
    [batch("s.0", -3, 1, 0, [0], [[2], false]), "its row 1 is not an"],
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
    const move = [9, b, 0, 0, 0, false];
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
    expect(insert).toStrictEqual([7, "s.0", "x", 0, [0, "title"], false]);
  });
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
   * A document with what `crdt()` stores: marks, a move of letters and a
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
      "a link to a text it does not have",
      links(([, flags]) => (flags![0]! += 8)),
    ],
    [
      "a run before a next one it does not have",
      links(([, flags]) => (flags![0]! -= 1)),
    ],
    ["hidden texts without keys", part(4, "body")],
    ["a hidden text with a key that is not text", part(4, [5])],
    ["no hidden texts", part(8, "")],
    ["a hidden text of no session", column(6)(([s]) => (s![0]! += 50))],
    [
      "one more run of a hidden text",
      column(7)((c) => c.forEach((column) => column.push(0))),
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

  /** Changes the clock of what the first of its links that `is` hangs from. */
  const parent = (is: (flags: number) => boolean, by: number) =>
    links(([, flags, , sessions, clocks]) => {
      const at = flags!.findIndex((flag, i) => is(flag) && sessions![i]! > 0);
      clocks![at]! += by;
    });
  const isMove = (flags: number) => (flags & 2) > 0;

  /** With a batch that waits, `batch`. */
  const waits = (batch: unknown) => (json: unknown[]) => {
    const parts = partsOf(json);
    while (parts.length < 11) parts.push("");
    parts[11] = [batch];
  };

  // It throws where what it names is too, as where it is not.
  test.each<[string, string, (json: unknown[]) => void]>([
    ["a move after no letter", "is not a letter", parent(isMove, 50)],
    [
      "a letter after a newer one",
      "its links are not valid",
      parent((flags) => !isMove(flags), 50),
    ],
    [
      "a letter after none",
      "is not a letter",
      parent((flags) => !isMove(flags), -1),
    ],
    [
      "a move of letters it does not have",
      "is not a letter",
      links(([, , lengths]) => (lengths![0]! += 50)),
    ],
    [
      "a move with an id that it does not cover",
      "its links are not valid",
      links((columns) => (columns[8]![0]! += 50)),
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

  test.each(["oops", "", "q.3,>r.3"])(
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

  // Each paragraph hangs from the one before, and each letter too. The setup
  // made "s.-" (the first paragraph), "s.0" ("a"), "s.1" ("b"), "s.2" (the
  // second paragraph), and so on up to "s.7" ("f").
  test.each<
    [string, (nodes: Nodes) => void, move: string, undo: string, redo: string]
  >([
    [
      "of a node after the next one, which stays",
      ([a, b]) => a!.move(b!, "after"),
      '-7,"s.-",".2"',
      '-8,"s.2",".-"',
      '-9,"s.-",".2"',
    ],
    [
      "of a node to the end",
      ([a, , c]) => a!.move(c!, "after"),
      '-3,"s.-",".5",".2"',
      '-8,"s.2",".-"',
      '-5,"s.-",".5",".2"',
    ],
    [
      "of a node to the start",
      ([, , c]) => c!.move(c!.doc.root, "prepend"),
      '9,"s.5"',
      '-1,"s.5",".2"',
      '-2,"s.5"',
    ],
    [
      "of a node into another one",
      ([, b, c]) => b!.move(c!, "append"),
      '-3,"s.2",0,[".5"],".5",".-",[]',
      '-8,"s.5",".2",".-"',
      '-5,"s.2",0,[".5"],".5",".-",[]',
    ],
    [
      "of a letter to another text",
      ([a, b]) => a!.state.body.moveTo(0, 1, b!.state.body, 1),
      '-3,"s.0",".3",[".2","body",-3],".1",0,[".-"]',
      '-8,"s.1",".0",0,[".-","body"]',
      '-5,"s.0",".3",[".2","body",-3],".1",0,[".-"]',
    ],
    [
      "of a whole text to the end of another one",
      ([a, b]) => b!.state.body.moveTo(0, 2, a!.state.body, 2),
      '9,"s.3",".1",".-","body",2',
      '-1,"s.3",0,".2","body",2',
      '-2,"s.3",".1",".-","body",2',
    ],
  ])("%s names what moves and where it hangs", (_, move, ...expected) => {
    const { server, replica, edit } = orderedServer(setup, true);
    const doc = replica({ undoManager: { maxUndoSteps: 1, mergeInterval: 0 } });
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
  });

  test("of two nodes in a row says how many in one digit", () => {
    const { replica, edit } = orderedServer(() => undefined, true);
    const doc = replica();
    const nodes = [0, 1, 2].map(() => doc.createNode(Paragraph));
    edit(doc, () => doc.root.append(...nodes));
    const batches = edit(doc, () =>
      nodes[1]!.to(nodes[2]!).move(doc.root, "prepend"),
    );
    expect(batches[0]!.slice(1)).toStrictEqual([9, -2, 0, 0, 2]);
  });

  test("of a node that is not right after the one it hangs from says it for what stays", () => {
    const { replica, edit } = orderedServer(setup, true);
    const doc = replica();
    // "older" and "newer" hang from "ab", and "next" from "older".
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
    expect(batches.at(-1)!.slice(1)).toStrictEqual([
      ...[-3, -6, 0, -2, -4, [0, -9]],
    ]);
    const other = replica();
    exchange([other, batches]);
    expect(other.toJSON()).toStrictEqual(doc.toJSON());
  });

  test("of a node to the end names once what stays, also what others made", () => {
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
    // "x" and "c" hung from "a", and stay: "a" goes after "c".
    expect(batches[0]!.slice(1)).toStrictEqual([-7, a, [x, c]]);
    exchange([other, batches]);
    expect(other.toJSON()).toStrictEqual(doc.toJSON());
    expect(texts(doc)).toStrictEqual(["x", "c", "a"]);
  });

  test("that is undone right after its node was made is not a move again", () => {
    const { replica, edit } = orderedServer(setup, true);
    const doc = replica({ undoManager: { maxUndoSteps: 1, mergeInterval: 0 } });
    const node = doc.createNode(Paragraph);
    const batches = [
      ...edit(doc, () => doc.root.append(node)),
      ...edit(doc, () => node.move(doc.root, "prepend")),
      ...edit(doc, () => doc.undoManager.undo()),
    ];
    // The node has the id that the move would have if it was two edits ago.
    expect(batches.at(-1)!.slice(1, 3)).toStrictEqual([-1, -2]);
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

describe("a crdt() move that hangs again what others moved", () => {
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
      // "a", which hung from "c", stays.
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

  // Bob's move only leaves "c" where Ana's left it, so it does not wait for hers.
  // If it did, Cleo's, which came later and waits for none, would go before it:
  // "d*" next to "a*", which no author had, takes a mark off.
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
      ["c a* b d*", "c a* b d*", "d* c a* b"],
    ],
    [
      [1, 2, 0],
      ["c a* b d*", "d* c a* b", "d* c a* b"],
    ],
    [
      [2, 0, 1],
      ["d* a b c", "d* a c b", "d* c a b"],
    ],
    [
      [2, 1, 0],
      ["d* a b c", "d* c a b", "d* c a b"],
    ],
  ])(
    "does not wait for one that left them there, in the order %j",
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
  // The ones that are not valid are in `crdtCases.test.ts`.
  test("to the start of a text does it", () => {
    const { replica } = orderedServer((doc) => {
      paragraph(doc, "abc");
      paragraph(doc, "xy");
    }, true);
    const doc = replica();
    const [from, to] = paragraphs(doc);
    const letter = from!.state.body.idAt(0);
    doc.applyOperations(["zz.9,", 9, letter, 0, to!.id, "body"]);
    // "b" and "c" hang from "a": with no link that keeps them, they go too.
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
