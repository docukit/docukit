import { Doc, type Operations, crdt } from "@docukit/docnode";
import { _INTERNAL_decodeCrdtOperations as decode } from "@docukit/docnode/internal";
import { describe, expect, test } from "vitest";
import { readSignedColumn, signedColumn } from "../utils.js";
import {
  RootWithText,
  config,
  orderedServer,
  paragraph,
  paragraphs,
  rootTextDoc,
  textDoc,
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
    [batch([], "a.1|x"), "These operations are in the previous format"],
    [batch("s.0", "a.1"), "its row 1 is not an operation"],
    [batch("s.0", "1+x>|a"), "its row 1 is not an operation"],
    [batch("s.0", "1+-1>|a"), "its row 1 is not an operation"],
    [batch("s.0", "a.1|"), "its row 1 does not insert letters of a session"],
    [batch("s.0", "a.|x"), "its row 1 names a letter that is not valid"],
    [batch("s.0", "1+1>a.1^a.2|x"), "its row 1 is not an operation"],
    // Letters that come back are never after a letter (see `insertsOf`).
    [batch("s.0", "a.1+2>b.3|x"), "its row 1 is not an operation"],
    [batch("s.0", "a.1^a.2@|x"), "its row 1 is not an operation"],
    [batch("s.0", [0, []], [1, 1]), "its row 1 is not an operation"],
    [batch("s.0", [5, 1, 0, -1], [1, 1]), "its row 1 is not an operation"],
    [batch("s.0", [5, 1, 0, 0.5], [1, 1]), "its row 1 is not an operation"],
    [batch("s.0", [2, [1], 0, 0, 0], [1, 1]), "its row 1 is not an operation"],
    [batch("s.0", [6, [[[1, "body"], 1], 5]]), "its row 1 is not an operation"],
    [
      batch("s.0", [6, [[[1, "body"], 1, 0, 0.5]]]),
      "its row 1 is not an operation",
    ],
    [batch("s.0", [6, 5], [1, 1]), "its row 1 is not an operation"],
    [batch("", [6, [[["n.1", "body"], "a.1"]], "x"]), "its row 1 has no stamp"],
    [batch("s.0", [7], [1, 1]), "its row 1 is not an operation"],
    [batch("s.0", [1, 1, 0, 0, 0], [1, 1]), "its row 1 has items after"],
    // The life of a node: which one it gets, ends, or was given a value in.
    [batch("s.0", [0, 0, [[1, "p"]]], [1, 1]), "its row 1 is not an operation"],
    [batch("s.0", [0, 1, []], [1, 1]), "its row 1 is not an operation"],
    [batch("s.0", [0, 1, "p"], [1, 1]), "its row 1 is not an operation"],
    [batch("s.0", [0, 0.5, [[1, "p"]]]), "its row 1 is not an operation"],
    [batch("s.0", [0, 1, [[1, "p"]], 0]), "its row 1 has items after"],
    [batch("s.0", [1, 1, 0, -1], [1, 1]), "its row 1 is not an operation"],
    [batch("s.0", [3, 1], [3, 1, "title", "x"]), "its row 1 is not an"],
    [batch("s.0", [3, "x", 1], [3, 1, "title", "x"]), "its row 1 is not an"],
    [batch("s.0", "a.1|x", 5), "its row 2 is not an operation"],
    // Its links name nodes by session and clock (see `modes/crdt/nodes.ts`).
    [batch("", [0, [["a,b|c", "p"]]]), "inserts 'a,b|c', not a session.clock"],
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
});

describe("rows of letters of crdt()", () => {
  test("a text of the root is the node 0", () => {
    const [[insert]] = decode(["s.0", "@0,title|x"]);
    expect(insert).toStrictEqual([7, "s.0", "x", [0, "title"], 0, 0, 0]);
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
    const [links] = json[12] as [string];
    expect(write(read(links))).toBe(links);
    expect(write(read(json[11]!))).toBe(json[11]);
  });

  /** Changes the letters column: sessions, clocks and lengths of runs. */
  const runs = (edit: (columns: number[][]) => void) => (json: unknown[]) => {
    const columns = read(json[11] as string);
    edit(columns);
    json[11] = write(columns);
  };
  /** Changes the links column: one row per link (see `lettersWriter`). */
  const links = (edit: (columns: number[][]) => void) => (json: unknown[]) => {
    const letters = json[12] as unknown[];
    const columns = read(letters[0] as string);
    edit(columns);
    letters[0] = write(columns);
  };
  /** Changes one of the parts of the letters stored past the nodes. */
  const part = (at: number, value: unknown) => (json: unknown[]) => {
    (json[12] as unknown[])[at] = value;
  };

  test.each<[string, (json: unknown[]) => void, string]>([
    ["links that are not text", part(0, 5), "its links are not valid"],
    ["lives of one column", part(2, "2"), "its links are not valid"],
    [
      "letters that are not columns",
      (json) => (json[11] = "2"),
      "its letters are not valid",
    ],
    [
      "no letter runs",
      runs((c) => c.forEach((column) => (column.length = 0))),
      "it has fewer letter runs than texts",
    ],
    [
      "one letter run",
      runs((c) => c.forEach((column) => (column.length = 1))),
      "it has a letter run that is not valid",
    ],
    [
      "a run of no session",
      runs(([sessions]) => (sessions![0]! -= 3)),
      "it has a letter run that is not valid",
    ],
    [
      "one more run",
      runs((c) => c.forEach((column) => column.push(0))),
      "it has more letter runs than texts",
    ],
    [
      "a link to no session",
      links(([, , session]) => (session![0]! -= 50)),
      "its links are not valid",
    ],
    [
      "a link to a text it does not have",
      links(([, flags]) => (flags![0]! += 8)),
      "its links are not valid",
    ],
    [
      "a run before a next one it does not have",
      links(([, flags]) => (flags![0]! -= 1)),
      "its links are not valid",
    ],
    [
      "hidden texts without keys",
      part(3, ["3,J,3", "body", ["Q"]]),
      "its hidden texts are not valid",
    ],
    [
      "a hidden text with a key that is not text",
      part(3, ["3,J,3", [5], ["Q"]]),
      "its hidden texts are not valid",
    ],
    [
      "no hidden texts",
      part(3, undefined),
      "it has more letter runs than texts",
    ],
  ])("%s throws", (_, edit, message) => {
    const { doc, json } = stored();
    const broken = structuredClone(json);
    edit(broken);
    expect(() =>
      Doc.fromJSON({ ...config, mode: crdt(), id: doc.root.id }, broken),
    ).toThrowError(`Invalid stored document: ${message}`);
  });
});

describe("a crdt() insert of letters", () => {
  test("into a key that is not a text, or of a missing node, is dropped", () => {
    const { replica } = orderedServer((doc) => paragraph(doc, "ab"), true);
    const doc = replica();
    const node = doc.root.first!.id;
    doc.applyOperations(["a.1", `@${node},title|x`]);
    doc.applyOperations(["a.2", "@0,body|x"]);
    doc.applyOperations(["a.3", "@b.1,body|x"]);
    // After an id that is not of a letter.
    doc.applyOperations(["a.4", `${node}|x`]);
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
    doc.applyOperations(["q.1", `@${node},body|bc`]);
    // Letters q.0 to q.3: the first and the last are new.
    doc.applyOperations(["q.0", `@${node},body|abcd`]);
    doc.forceCommit();
    // "a" and "b" hang from the start of the text: the newer goes first.
    expect(paragraphs(doc).map((p) => p.state.body.get())).toStrictEqual([
      "bcda",
    ]);
  });
});

describe("a crdt() move of letters from a replica that no one knows", () => {
  /** The texts after a move of the first letter of "abc" that `link` says. */
  const textsAfter = (link: (to: string, letter: string) => unknown[]) => {
    const { replica } = orderedServer((doc) => {
      paragraph(doc, "abc");
      paragraph(doc, "xy");
    }, true);
    const doc = replica();
    const [from, to] = paragraphs(doc);
    const letter = from!.state.body.idAt(0);
    doc.applyOperations(batch("zz.9", [6, ...link(to!.id, letter)]));
    doc.forceCommit();
    return paragraphs(doc).map((node) => node.state.body.get());
  };

  // Ids that the replica saw, of nodes and letters: it does not wait for them.
  test("after a letter that is not there does nothing", () => {
    const texts = textsAfter((to, letter) => [[to, "body"], letter, to, 2]);
    expect(texts).toStrictEqual(["abc", "xy"]);
  });

  test("to the start of a key that is not a text does nothing", () => {
    const texts = textsAfter((to, letter) => [[to, "title"], letter, 0, 2]);
    expect(texts).toStrictEqual(["abc", "xy"]);
  });

  test("to the start of a text does it", () => {
    const texts = textsAfter((to, letter) => [[to, "body"], letter, 0, 2]);
    // "b" and "c" hang from "a": with no link that keeps them, they go too.
    expect(texts).toStrictEqual(["", "abcxy"]);
  });
});

describe("a crdt() delete of letters", () => {
  /** The texts after a delete that `row` says, of ids the replica saw. */
  const textsAfter = (row: (letter: string, node: string) => unknown[]) => {
    const { replica } = orderedServer((doc) => paragraph(doc, "abc"), true);
    const doc = replica();
    const letter = paragraphs(doc)[0]!.state.body.idAt(0);
    // A node of the replica's own session.
    const node = paragraph(doc).id;
    doc.forceCommit();
    doc.applyOperations(batch("zz.9", [5, ...row(letter, node)]));
    doc.forceCommit();
    return paragraphs(doc).map((node) => node.state.body.get());
  };

  test("of ids that are not letters does nothing", () => {
    expect(textsAfter((_, node) => [node, 0, 0])).toStrictEqual(["abc", ""]);
  });

  test("to a letter of another session does nothing", () => {
    expect(textsAfter((letter, node) => [letter, node, 0])).toStrictEqual([
      "abc",
      "",
    ]);
  });
});
