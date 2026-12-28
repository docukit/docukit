import { crdt, Doc, type JsonDoc, type Operations } from "@docukit/docnode";
import { describe, expect, test } from "vitest";
import { batch } from "../utils.js";
import {
  config,
  exchange,
  first,
  orderedServer,
  paragraph,
  paragraphs,
  textDoc,
  texts,
} from "../../text/utils.js";
import { readSignedColumn, signedColumn } from "../../utils.js";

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
