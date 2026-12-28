import {
  crdt,
  defineNode,
  defineState,
  Doc,
  type Json,
  number,
  type Operations,
} from "@docukit/docnode";
import { describe, expect, test } from "vitest";
import { undoManager } from "../utils.js";
import {
  config,
  exchange,
  first,
  inEveryOrder,
  loading,
  orderedServer,
  paragraph,
  Paragraph,
  paragraphs,
  texts,
} from "../../text/utils.js";
import { reloaded } from "../../utils.js";

describe("crdt(), an operation that names an item as what it is not", () => {
  // Written by hand: the API never makes one. "a" is deleted and comes back
  // meanwhile, and "e" is empty, and the id after its own is of an edit.
  type Ids = { a: string; b: string; e: string; inA: string; inB: string };
  const setup = () => {
    const base = orderedServer((doc) => {
      for (const text of ["a", "b", ""]) paragraph(doc, text);
    }, true);
    const [a, b, e] = paragraphs(base.server);
    e!.state.bold.set(true);
    base.server.forceCommit();
    const doc = base.replica({ undoManager });
    const meanwhile = [
      ...base.edit(doc, (doc) => first(doc).delete()),
      ...base.edit(doc, (doc) => doc.undoManager.undo()),
    ];
    const ids: Ids = {
      ...{ a: a!.id, b: b!.id, e: e!.id },
      ...{ inA: a!.state.body.idAt(0), inB: b!.state.body.idAt(0) },
    };
    return { ...base, doc, meanwhile, ids };
  };

  test.each<[string, (ids: Ids) => [error: string, ...row: Json[]]]>([
    [
      "a letter as the box of a node that moves",
      ({ b, inA }) => [`'${inA}' is not a node`, 9, b, [inA]],
    ],
    [
      "a letter as the box of a new node",
      ({ inA }) => [`'${inA}' is not a node`, 7, "p", 0, inA],
    ],
    [
      "a letter as the node of a text",
      ({ inA, inB }) => [`'${inA}' is not a node`, 9, inB, [inA, "body"]],
    ],
    [
      "a letter as the one before a node that moves",
      ({ b, inA }) => [`'${inA}' is not a node`, 9, b, inA],
    ],
    [
      "a letter as the one before a new node",
      ({ inA }) => [`'${inA}' is not a node`, 7, "p", inA],
    ],
    [
      "an id of another batch as a new node",
      ({ inA }) => [`'${inA}' is not an id of its batch`, 7, [[inA, "p"]]],
    ],
    [
      "an id of another batch as a new letter",
      ({ b }) => ["'s.9' is not an id of its batch", `s.9>@${b},body|x`],
    ],
    [
      "an id of another batch as a new place",
      ({ b, inA }) => [`'${inA}' is not an id of its batch`, 9, b, [0], 0, inA],
    ],
    [
      "a letter as the node of a value",
      ({ inA }) => [
        `'${inA}' is not a node`,
        [3, inA, 1],
        [3, inA, "title", "x"],
      ],
    ],
    [
      "a node as a letter that comes back",
      ({ a }) => [`'${a}' is not a letter`, `${a}+2>|x`],
    ],
    [
      "a node as the one before a new letter",
      ({ a }) => [`'${a}' is not a letter`, `${a}|x`],
    ],
    [
      "a node as the one before a letter that moves",
      ({ a, inB }) => [`'${a}' is not a letter`, 9, inB, a],
    ],
    [
      "a letter that moves next to nodes",
      ({ a, inB }) => [`'${inB}' is not a node`, 9, inB, [a]],
    ],
    [
      "a node that moves into a text",
      ({ a, b }) => [`'${b}' is not a letter`, 9, b, [a, "body"]],
    ],
    [
      "a value as a text",
      ({ a, inB }) => ["'title' is not a text", 9, inB, [a, "title"]],
    ],
    [
      "a text that the root does not have",
      ({ inB }) => ["'body' is not a text", 9, inB, [0, "body"]],
    ],
    [
      "an edit as a node, after one in a range",
      ({ e }) => [`'${e}' is not a node`, 9, [e, 2], [0]],
    ],
  ])("%s, throws and changes nothing in any order", (_, of) => {
    const { server, doc, meanwhile, ids } = setup();
    const [error, ...row] = of(ids);
    const bad: Operations = ["zz.9,"];
    row.forEach((part, at) => Reflect.set(bad, at + 1, part));
    expect(
      inEveryOrder(
        server,
        [...meanwhile, bad],
        `Invalid operations: ${error}.`,
      ),
    ).toStrictEqual([doc.toJSON()]);
  });

  test.each<[string, (ids: Ids) => Json[]]>([
    ["a node as another type", ({ a }) => [7, 1, [[a, "box"]]]],
    ["a node as another type later", ({ a }) => [7, 2, [[a, "box"]]]],
    ["a letter as a greater one", ({ inA }) => [`${inA}+1>|x`]],
    ["a letter as a smaller one", ({ inA }) => [`${inA}+1>|A`]],
    ["a letter as another one later", ({ inA }) => [`${inA}+2>|A`]],
  ])("%s ends the same in any order", (_, of) => {
    const { server, meanwhile, ids } = setup();
    const bad: Operations = ["zz.9,"];
    of(ids).forEach((part, at) => Reflect.set(bad, at + 1, part));
    expect(inEveryOrder(server, [...meanwhile, bad])).toHaveLength(1);
  });

  test.each(["-----.0,", "-----.zz,", "zz.0,", "zz.zz,"])(
    "a node as another type while others set its values ends the same in any order, from %s",
    (head) => {
      // The type and the values of the newest one win, and a value set after
      // them comes back if its type does, also after a load.
      const { server, edit, doc, meanwhile, ids } = setup();
      const title = edit(doc, (doc) => first(doc).state.title.set("T"));
      const bad: Operations = [head, 7, 1, [[ids.a, "box"]]];
      expect(inEveryOrder(server, [...meanwhile, ...title, bad])).toHaveLength(
        1,
      );
    },
  );

  test("a node as another type is not what an undo here has values for", () => {
    const { doc, ids } = setup();
    first(doc).state.title.set("t");
    doc.forceCommit();
    doc.applyOperations(["zz.9,", 7, 2, [[ids.a, "box"]]]);
    const before = doc.toJSON();
    doc.undoManager.undo();
    expect(doc.root.first!.type).toBe("box");
    expect(doc.toJSON()).toStrictEqual(before);
  });

  // "a" is in its second life, as a type of its own.
  const Count = defineNode({ type: "count", state: { title: number(0) } });
  const Strict = defineNode({
    type: "strict",
    state: {
      title: defineState({
        fromJSON: (json) => {
          if (json === "bad") throw new Error("a title cannot be bad");
          return typeof json === "string" ? json : "";
        },
      }),
    },
  });
  const extensions = [...config.extensions, { nodes: [Count, Strict] }];
  const titledAs = (
    head: string,
    a: string,
    title: Json,
    ...rows: [7, string][]
  ) => {
    const batch: Operations = [
      head,
      ...rows,
      [3, a, 2],
      [3, a, "title", title],
    ];
    return batch;
  };

  test.each<[string, string, string, Json]>([
    ["reads it as another one", "count", "p", "hi"],
    ["does not have it", "p", "box", 7],
    ["cannot read it", "strict", "p", "bad"],
  ])(
    "a value for a type of the same life that %s is the one that came, in any order",
    (_, before, after, title) => {
      const { server, meanwhile, ids } = setup();
      const batches: Operations[] = [
        ...meanwhile,
        ["zz.9,", 7, 2, [[ids.a, before]]],
        ["zz.A", 7, 2, [[ids.a, after]]],
        titledAs("yy.B,", ids.a, title),
      ];
      const ends = inEveryOrder(server, batches, undefined, extensions);
      expect(ends).toHaveLength(1);
      expect(JSON.stringify(ends)).toContain(JSON.stringify(title));
    },
  );

  test("a node in a deleted one, letters typed in another, and a value that its type does not have are each read as what they are", () => {
    const { replica, edit, meanwhile, ids } = setup();
    const [ana, bob, end] = [replica(), replica(), replica()];
    const byAna = edit(ana, (doc) => {
      const [, b, empty] = paragraphs(doc);
      b!.state.body.insert(1, "typed");
      const node = doc.createNode(Paragraph);
      node.state.title.set("in it");
      empty!.append(node);
    });
    const byBob = edit(bob, (doc) => {
      for (const node of paragraphs(doc).slice(1)) node.delete();
    });
    const asBox: Operations = ["zz.9,", 7, 2, [[ids.a, "box"]]];
    const titled = titledAs("yy.B,", ids.a, 7);
    exchange([end, [...meanwhile, ...byAna, ...byBob, asBox, titled]]);
    const json = end.toJSON();
    expect(json[12]?.[7]).toStrictEqual([
      ["p", { title: "in it" }],
      // The letters of the paragraph that is a box now.
      "a",
      "typed",
      7,
    ]);
    const loaded = reloaded(end);
    expect(loaded.toJSON()).toStrictEqual(json);
    // As a paragraph again, with its letters.
    const back: Operations[] = [["zz.C,", 7, 3, [[ids.a, "p"]]]];
    exchange([end, back], [loaded, back]);
    expect(texts(loaded)).toStrictEqual(["a"]);
    expect(loaded.toJSON()).toStrictEqual(end.toJSON());
  });

  test("a value that its type cannot read stops nothing else, deleted meanwhile or not", () => {
    const { server, meanwhile, ids } = setup();
    const batches: Operations[] = [
      ...meanwhile,
      ["zz.9,", 7, 2, [[ids.a, "strict"]]],
      titledAs("zz.A", ids.a, "bad", [7, "box"]),
      [ids.a, 8, ids.a, 0, 2],
    ];
    const ends = inEveryOrder(server, batches, undefined, extensions);
    expect(ends).toHaveLength(1);
    expect(JSON.stringify(ends)).toContain("box");
  });

  const bad: [3, string, string, Json] = [3, "zz.9", "title", "bad"];
  test.each<[string, Operations[]]>([
    ["with its insert", [["zz.9,", [7, ["strict"]], bad]]],
    [
      "after its insert",
      [
        ["zz.9,", 7, ["strict"]],
        ["zz.A", bad],
      ],
    ],
    [
      "as it comes back",
      [
        ["zz.9,", 7, ["strict"]],
        ["zz.9"],
        ["zz.A", [7, 1, [["zz.9", "strict"]]], bad],
      ],
    ],
  ])("a value that its type cannot read, %s, is kept", (_, batches) => {
    const { server } = setup();
    const ends = inEveryOrder(server, batches, undefined, extensions);
    expect(ends).toHaveLength(1);
    expect(JSON.stringify(ends)).toContain('"bad"');
    const { own, sent } = loading(
      Doc.fromJSON(
        { ...config, extensions, mode: crdt(), id: server.root.id },
        ends[0]!,
      ),
      { extensions },
    );
    const other = new Doc(own);
    exchange([other, sent]);
    expect(JSON.stringify(other.toJSON())).toBe(JSON.stringify(ends[0]));
  });

  test("a value that its type does not have is left out", () => {
    // It does not throw: where the node is deleted, nobody knows its type.
    const { replica, ids } = setup();
    const doc = replica();
    doc.applyOperations(["zz.9,", [3, ids.a, "b", "x"]]);
    expect(() => {
      first(doc).delete();
      doc.forceCommit();
    }).not.toThrow();
    expect(texts(doc)).toStrictEqual(["b", ""]);
  });

  test("a node that comes back as a type that no one registered throws in any order", () => {
    const { server, doc, meanwhile, ids } = setup();
    expect(
      inEveryOrder(
        server,
        [...meanwhile, ["zz.9,", 7, 1, [[ids.a, "unknown"]]]],
        "Attempted to create a node of type 'unknown' that was not registered.",
      ),
    ).toStrictEqual([doc.toJSON()]);
  });

  test("a text of another type hides its letters, as in a deleted node, until they move", () => {
    const { server, replica, meanwhile, ids } = setup();
    // "a" is a `p`, and only a `pair` has a text `b`.
    const bad: Operations = ["zz.9,", 9, ids.inB, [ids.a, "b"]];
    expect(inEveryOrder(server, [...meanwhile, bad])).toHaveLength(1);
    const doc = replica();
    exchange([doc, [bad]]);
    expect(texts(reloaded(doc))).toStrictEqual(["a", "", ""]);
    exchange([doc, [["zz.A", 9, ids.inB, [ids.b, "body"]]]]);
    expect(texts(doc)).toStrictEqual(["a", "b", ""]);
  });
});
