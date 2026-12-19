import { Doc, type Operations, ordered } from "@docukit/docnode";
import { _INTERNAL_decodeOperations as decode } from "@docukit/docnode/internal";
import { describe, expect, test } from "vitest";
import {
  Paragraph,
  batchOf,
  batchesOf,
  bodies,
  concurrent,
  config,
  docWithParagraph,
  first,
  orderedServer,
  paragraph,
  paragraphs,
  textDoc,
} from "./utils.js";

describe("applying letter rows", () => {
  test("a remote insert lands where it was made", () => {
    const { replica, edit } = orderedServer((doc) =>
      paragraph(doc, "Hola mundo"),
    );
    const [docA, docB] = [replica(), replica()];
    const batches = edit(docA, () => {
      first(docA).state.body.insert(4, ",");
      first(docA).state.body.insert(5, "!");
      first(docA).state.body.insert(0, "¡");
    });
    for (const batch of batches) docB.applyOperations(batch);
    expect(bodies(docB)).toStrictEqual(["¡Hola,! mundo"]);
    expect(docB.toJSON()).toStrictEqual(docA.toJSON());
  });

  test("concurrent inserts at the same place: the later one goes first", () => {
    const result = concurrent(
      (doc) => paragraph(doc, "ab"),
      (body) => body.insert(1, "X"),
      (body) => body.insert(1, "Y"),
    );
    expect(result).toStrictEqual([["aYXb"], ["aYXb"], ["aYXb"]]);
  });

  test("if prev is gone, the letters go before next", () => {
    const setup = (doc: Doc) => {
      const node = paragraph(doc, "ac");
      node.state.body.insert(1, "b");
    };
    // "b" and "c" were not made one after the other: next is written.
    expect(
      concurrent(
        setup,
        (body) => body.delete(1, 1),
        (body) => body.insert(2, "X"),
      ),
    ).toStrictEqual([["aXc"], ["aXc"], ["aXc"]]);
    // In a run, next is the letter made after prev.
    expect(
      concurrent(
        (doc) => paragraph(doc, "abc"),
        (body) => body.delete(1, 1),
        (body) => body.insert(2, "X"),
      ),
    ).toStrictEqual([["aXc"], ["aXc"], ["aXc"]]);
  });

  test("if prev and next are gone, the letters are dropped", () => {
    expect(
      concurrent(
        (doc) => paragraph(doc, "abc"),
        (body) => body.delete(1, 2),
        (body) => body.insert(2, "X"),
      ),
    ).toStrictEqual([["a"], ["a"], ["a"]]);
    // At the end of the text, there is no next.
    expect(
      concurrent(
        (doc) => paragraph(doc, "abc"),
        (body) => body.delete(2, 1),
        (body) => body.insert(3, "X"),
      ),
    ).toStrictEqual([["ab"], ["ab"], ["ab"]]);
  });

  test("an insert into an empty text goes first if the text has letters", () => {
    expect(
      concurrent(
        (doc) => paragraph(doc),
        (body) => body.insert(0, "x"),
        (body) => body.insert(0, "y"),
      ),
    ).toStrictEqual([["yx"], ["yx"], ["yx"]]);
  });

  test("an insert into the text of a deleted node is dropped", () => {
    expect(
      concurrent(
        (doc) => paragraph(doc),
        (_, doc) => doc.root.first!.delete(),
        (body) => body.insert(0, "y"),
      ),
    ).toStrictEqual([[], [], []]);
  });

  test("a delete whose first or last letter is gone is dropped", () => {
    expect(
      concurrent(
        (doc) => paragraph(doc, "abcd"),
        (body) => body.delete(2, 1),
        (body) => body.delete(1, 2),
      ),
    ).toStrictEqual([["abd"], ["abd"], ["abd"]]);
  });

  test("an insert inside a range deleted concurrently is lost (accepted)", () => {
    expect(
      concurrent(
        (doc) => paragraph(doc, "abcd"),
        (body) => body.insert(2, "X"),
        (body) => body.delete(0, 4),
      ),
    ).toStrictEqual([[""], [""], [""]]);
  });

  test("a rebase of pending edits over the server's converges", () => {
    expect(
      concurrent(
        (doc) => paragraph(doc, "Hola"),
        (body) => {
          body.insert(4, " mundo");
          body.delete(0, 1);
        },
        (body) => {
          body.set("Hola!");
          body.insert(0, "¡");
        },
      ),
      // "¡" went at the start of the text: A's delete of "H" does not take it.
    ).toStrictEqual([["¡ola! mundo"], ["¡ola! mundo"], ["¡ola! mundo"]]);
  });

  test("letters that are here already are left as they are", () => {
    const { replica, edit } = orderedServer((doc) => paragraph(doc, "ab"));
    const [docA, docB] = [replica(), replica()];
    const batches = edit(docA, () => first(docA).state.body.insert(1, "X"));
    let changes = 0;
    docB.onChange(() => changes++);
    for (let i = 0; i < 2; i++) {
      docB.applyOperations(batches[0]!);
      docB.forceCommit();
    }
    expect([bodies(docB), changes]).toStrictEqual([["aXb"], 1]);
  });

  test("letters that are here already, in several runs, are left as they are", () => {
    const { log, replica, edit } = orderedServer((doc) =>
      paragraph(doc, "abcd"),
    );
    const doc = replica();
    // "X" splits the letters of the first batch into two runs.
    edit(doc, () => first(doc).state.body.insert(2, "X"));
    let changes = 0;
    doc.onChange(() => changes++);
    for (const batch of log) doc.applyOperations(batch);
    doc.forceCommit();
    expect([bodies(doc), changes]).toStrictEqual([["abXcd"], 0]);
  });

  test.each([
    ["only the letters that are not here", false, ["abdc"]],
    ["nothing if its anchors are gone too", true, ["c"]],
  ])(
    "an insert puts back %s, as the tree does nodes",
    (_, deleteA, expected) => {
      const a = textDoc({
        undoManager: { maxUndoSteps: 10, mergeInterval: 0 },
      });
      const server = textDoc({ id: a.root.id });
      const send = (batches: Operations[]) => {
        for (const batch of batches) server.applyOperations(batch);
        server.forceCommit();
      };
      send(batchesOf(a, () => paragraph(a, "abcd")));
      // Another replica deleted "b" and "d": the delete of A, from "b" to "d",
      // finds no first letter and is dropped, so "c" stays.
      first(server).state.body.delete(3, 1);
      first(server).state.body.delete(1, 1);
      if (deleteA) first(server).state.body.delete(0, 1);
      server.forceCommit();
      send(batchesOf(a, () => first(a).state.body.delete(1, 3)));
      expect(bodies(server)).toStrictEqual([deleteA ? "c" : "ac"]);
      // The undo puts back "b", "c" and "d" with their ids: "c" is here, so
      // only "b" and "d" go, together after "a" (if "a" is there).
      send(batchesOf(a, () => a.undoManager.undo()));
      expect(bodies(server)).toStrictEqual(expected);
    },
  );

  test("a delete backwards, or of letters it does not have, is dropped", () => {
    const { log, replica } = orderedServer((doc) => {
      paragraph(doc, "ab");
      paragraph(doc, "cd");
    });
    const [ab, cd] = decode(log[0]!)[0].filter((op) => op[0] === 4);
    const a = ab![1];
    const c = cd![1];
    const b = `${a.slice(0, -1)}${String.fromCharCode(a.charCodeAt(a.length - 1) + 1)}`;
    const doc = replica();
    doc.applyOperations(["", 5, b, a]);
    doc.applyOperations(["", 5, c, a]);
    doc.applyOperations(["", 5, "custom"]);
    doc.applyOperations(["", 5, a, "custom"]);
    expect(bodies(doc)).toStrictEqual(["ab", "cd"]);
    doc.applyOperations(["", 5, a, b]);
    expect(bodies(doc)).toStrictEqual(["", "cd"]);
  });

  test("a row names nodes or letters, also when a node has the id of a letter", () => {
    const { doc, body } = docWithParagraph();
    body.insert(0, "ab");
    doc.forceCommit();
    // The head of a batch that only deletes is the first letter it names.
    const [a] = batchOf(doc, () => body.delete(0, 1));
    doc.undoManager.undo();
    // A node of another replica whose custom id is the id of letter "a".
    doc.applyOperations(["", 0, [[a, "p"]]]);
    doc.applyOperations(["", 5, a]);
    expect(bodies(doc)).toStrictEqual(["b", ""]);
    doc.applyOperations(["", 1, a]);
    expect(bodies(doc)).toStrictEqual(["b"]);
  });

  test("an insert into a key that is not a text, or of a missing node, is dropped", () => {
    const { replica } = orderedServer((doc) => paragraph(doc, "ab"));
    const doc = replica();
    const node = doc.root.first!.id;
    doc.applyOperations(["a.1", `@${node},title|x`]);
    doc.applyOperations(["a.1", "@0,body|x"]);
    doc.applyOperations(["a.1", "@b.1,body|x"]);
    doc.applyOperations(["a.1", "c.1,c.2|x"]);
    doc.applyOperations(["", 1, "custom"]);
    expect(bodies(doc)).toStrictEqual(["ab"]);
    expect(first(doc).state.title.get()).toBe("");
  });

  test("a state patch does not set a text", () => {
    const { replica } = orderedServer((doc) => paragraph(doc, "ab"));
    const doc = replica();
    const node = doc.root.first!.id;
    doc.applyOperations([node, [3, node, "body", "x", node, "title", "t"]]);
    expect(bodies(doc)).toStrictEqual(["ab"]);
    expect(first(doc).state.title.get()).toBe("t");
  });

  test("a document without texts drops letter rows", () => {
    const { doc: source, body } = docWithParagraph();
    body.insert(0, "abc");
    const deleteAndMove = [
      batchOf(source, () => body.delete(0, 1)),
      batchOf(source, () => body.moveTo(0, 1, body, 1)),
    ];
    const doc = new Doc({ type: "root", mode: ordered(), extensions: [] });
    doc.applyOperations(["a.1", "@0,body|x"]);
    doc.applyOperations(["a.1", 1, 1]);
    for (const batch of deleteAndMove) doc.applyOperations(batch);
    expect(doc.root.first).toBeUndefined();
  });

  test("a letter of this session that it did not make starts a new session", () => {
    const { doc, node } = docWithParagraph();
    const session = node.id.split(".")[0]!;
    doc.applyOperations([`${session}.z`, `@${node.id},body|q`]);
    expect(node.state.body.get()).toBe("q");
    const fresh = doc.createNode(Paragraph);
    doc.root.append(fresh);
    expect(fresh.id.split(".")[0]).not.toBe(session);
  });

  test("the letters of a deleted node leave the document, and an undo brings them back", () => {
    const { replica, edit } = orderedServer((doc) => paragraph(doc, "ab"));
    const docA = replica();
    const docB = replica({
      undoManager: { maxUndoSteps: 10, mergeInterval: 0 },
    });
    const [insertX] = edit(docA, () => first(docA).state.body.insert(1, "X"));
    const [insertY] = edit(docA, () => first(docA).state.body.insert(0, "Y"));
    // A row that names a letter: B finds letters by id from now on.
    docB.applyOperations(insertY!);
    docB.forceCommit();
    docB.root.first!.delete();
    docB.forceCommit();
    docB.applyOperations(insertX!);
    expect(bodies(docB)).toStrictEqual([]);
    docB.undoManager.undo();
    expect(bodies(docB)).toStrictEqual(["Yab"]);
    docB.applyOperations(insertX!);
    expect(bodies(docB)).toStrictEqual(["YaXb"]);
  });

  test("a document loaded from a snapshot finds the letters that rows name", () => {
    const { server, replica, edit, send } = orderedServer((doc) =>
      paragraph(doc, "Hola mundo"),
    );
    const docA = replica();
    send(edit(docA, () => first(docA).state.body.insert(4, ",")));
    // B loads the server's snapshot, as DocSync does, then both edit.
    const docB = Doc.fromJSON(
      { ...config, id: server.root.id },
      server.toJSON(),
    );
    docB.forceCommit();
    const batchesA = edit(docA, () => first(docA).state.body.insert(5, "!"));
    const batchesB = edit(docB, () => first(docB).state.body.delete(0, 1));
    for (const batch of batchesB) docA.applyOperations(batch);
    for (const batch of batchesA) docB.applyOperations(batch);
    expect([bodies(docA), bodies(docB)]).toStrictEqual([
      ["ola,! mundo"],
      ["ola,! mundo"],
    ]);
  });

  test("a copy of a loaded text takes new ids, which rows then find", () => {
    const { replica, edit } = orderedServer((doc) => paragraph(doc, "ab"));
    const [loaded, other] = [replica(), replica()];
    const [insertX] = edit(other, () => first(other).state.body.insert(1, "X"));
    // A row that names a letter: `loaded` finds letters by id from now on.
    loaded.applyOperations(insertX!);
    const [copy] = edit(loaded, () =>
      first(loaded).copy(loaded.root, "append"),
    );
    // As a copy in the same document: the new node and its letters are of
    // the batch's session, the loaded document's.
    const original = loaded.root.first!.id;
    expect(copy!.slice(1)).toStrictEqual([
      [0, "p", 0, original],
      "@1,body|aXb",
    ]);
    // A row of another replica that names a letter of the copy finds it.
    other.applyOperations(copy!);
    const [insertY] = edit(other, () => {
      const node = other.root.last!;
      if (node.is(Paragraph)) node.state.body.insert(3, "Y");
    });
    loaded.applyOperations(insertY!);
    expect(bodies(loaded)).toStrictEqual(["aXb", "aXbY"]);
  });
});

describe("an insert at the start of a text", () => {
  const ab_cd = (doc: Doc) => {
    paragraph(doc, "ab");
    paragraph(doc, "cd");
  };
  /** Types "X" at the start of the second paragraph. */
  const typeX = (_: unknown, doc: Doc) =>
    paragraphs(doc)[1]!.state.body.insert(0, "X");
  /**
   * Backspace at the start of the second paragraph: its letters go to the
   * end of the first one, and it is deleted.
   */
  const join = (_: unknown, doc: Doc) => {
    const [above, below] = paragraphs(doc);
    below!.state.body.moveTo(0, 2, above!.state.body, 2);
    below!.delete();
  };

  test("follows the letter that was first when another replica joins its text to the one above", () => {
    expect(concurrent(ab_cd, join, typeX)).toStrictEqual([
      ["abXcd"],
      ["abXcd"],
      ["abXcd"],
    ]);
  });

  test("that the server gets before the join goes with the letters of the join", () => {
    // A move of a whole text also takes what others type at its start.
    expect(concurrent(ab_cd, typeX, join)).toStrictEqual([
      ["abXcd"],
      ["abXcd"],
      ["abXcd"],
    ]);
  });

  test("follows the letters of its text when another replica moves them all to another node", () => {
    const setup = (doc: Doc) => {
      ab_cd(doc);
      paragraph(doc);
    };
    const moveAll = (_: unknown, doc: Doc) => {
      const [, below, last] = paragraphs(doc);
      below!.state.body.moveTo(0, 2, last!.state.body, 0);
    };
    expect(concurrent(setup, moveAll, typeX)).toStrictEqual([
      ["ab", "", "Xcd"],
      ["ab", "", "Xcd"],
      ["ab", "", "Xcd"],
    ]);
    // The server got "X" first: a move of a whole text also takes it.
    expect(concurrent(setup, typeX, moveAll)).toStrictEqual([
      ["ab", "", "Xcd"],
      ["ab", "", "Xcd"],
      ["ab", "", "Xcd"],
    ]);
  });

  test("goes at the start of its text if the letter that was first is deleted", () => {
    expect(
      concurrent(
        (doc) => paragraph(doc, "cd"),
        (body) => body.delete(0, 1),
        (body) => body.insert(0, "X"),
      ),
    ).toStrictEqual([["Xd"], ["Xd"], ["Xd"]]);
  });

  test("is dropped if the letter that was first and its text are gone", () => {
    const joinAndDelete = (body: unknown, doc: Doc) => {
      join(body, doc);
      paragraphs(doc)[0]!.state.body.delete(2, 1);
    };
    expect(concurrent(ab_cd, joinAndDelete, typeX)).toStrictEqual([
      ["abd"],
      ["abd"],
      ["abd"],
    ]);
  });

  test("of two replicas at once: each goes right before the letter that was first", () => {
    // The one the server gets first stays first.
    expect(
      concurrent(
        (doc) => paragraph(doc, "cd"),
        (body) => body.insert(0, "X"),
        (body) => body.insert(0, "Y"),
      ),
    ).toStrictEqual([["XYcd"], ["XYcd"], ["XYcd"]]);
  });
});
