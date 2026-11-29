import { Doc, type Operations, defineNode, text } from "@docukit/docnode";
import { describe, expect, test } from "vitest";
import {
  Paragraph,
  batchOf,
  batchesOf,
  bodies,
  config,
  docWithParagraph,
  first,
  paragraph,
  textDoc,
} from "./utils.js";

/** "👍" is one letter of two UTF-16 code units. */
const THUMB = "👍";

describe("text()", () => {
  test("a text never edited is empty", () => {
    const node = textDoc().createNode(Paragraph);
    expect([node.state.body.get(), node.state.body.length]).toStrictEqual([
      "",
      0,
    ]);
  });

  test("starts empty, and get, length, insert and delete edit it", () => {
    const { body } = docWithParagraph();
    expect([body.get(), body.length]).toStrictEqual(["", 0]);
    body.insert(0, "Hola mundo");
    body.delete(4, 6);
    body.insert(0, "¡");
    body.insert(5, "!");
    expect([body.get(), body.length]).toStrictEqual(["¡Hola!", 6]);
  });

  test("the methods can be called on their own", () => {
    const { node } = docWithParagraph();
    const { insert, get } = node.state.body;
    insert(0, "ab");
    expect(get()).toBe("ab");
  });

  test("set replaces the text with the smallest edit", () => {
    const { doc, body } = docWithParagraph();
    body.insert(0, "Hola");
    doc.forceCommit();
    body.set((prev) => `${prev}!`);
    expect(body.changes()).toStrictEqual([
      { index: 4, deleted: 0, inserted: "!" },
    ]);
    doc.forceCommit();
    body.set("Hello!");
    expect(body.changes()).toStrictEqual([
      { index: 1, deleted: 0, inserted: "ello" },
      { index: 5, deleted: 3, inserted: "" },
    ]);
    expect(body.get()).toBe("Hello!");
  });

  test("set to the same text changes nothing", () => {
    const { doc, body } = docWithParagraph();
    body.insert(0, "abc");
    doc.forceCommit();
    body.set("abc");
    expect(body.changes()).toStrictEqual([]);
  });

  test("set puts an edit in repeated letters after the common prefix", () => {
    const { doc, body } = docWithParagraph();
    body.insert(0, "aaa");
    doc.forceCommit();
    body.set("aaaa");
    expect(body.changes()).toStrictEqual([
      { index: 3, deleted: 0, inserted: "a" },
    ]);
  });

  test("set never splits a surrogate pair", () => {
    const { doc, body } = docWithParagraph();
    body.insert(0, `a${THUMB}`);
    doc.forceCommit();
    // "👍" and "👎" share their first code unit.
    body.set("a👎");
    expect(body.changes()).toStrictEqual([
      { index: 1, deleted: 0, inserted: "👎" },
      { index: 3, deleted: 2, inserted: "" },
    ]);
    doc.forceCommit();
    // "🁍" and "👍" share their last code unit.
    body.set("a🁍");
    doc.forceCommit();
    body.set(`a${THUMB}`);
    expect(body.changes()).toStrictEqual([
      { index: 1, deleted: 0, inserted: THUMB },
      { index: 3, deleted: 2, inserted: "" },
    ]);
    doc.forceCommit();
    body.set("a🔎");
    expect(body.get()).toBe("a🔎");
    doc.forceCommit();
  });

  test("a text of a node not inserted yet is inserted with the node", () => {
    const doc = textDoc();
    const node = doc.createNode(Paragraph);
    node.state.body.insert(0, "Hoa");
    node.state.body.insert(2, "l");
    node.state.body.delete(0, 1);
    expect(node.state.body.get()).toBe("ola");
    expect(node.state.body.changes()).toStrictEqual([]);
    const [, ...rows] = batchOf(doc, () => doc.root.append(node));
    // The node takes its id when inserted, and then its letters, in order:
    // both are counted from the head, which is the node.
    expect(rows).toStrictEqual([[4, "p"], "@1,body|ola"]);
  });

  test("set on a text of a node not inserted yet", () => {
    const doc = textDoc();
    const node = doc.createNode(Paragraph);
    const { body } = node.state;
    body.set("ab");
    body.set((prev) => `${prev}c`);
    body.set("abc");
    expect([body.get(), body.length]).toStrictEqual(["abc", 3]);
    expect(() => body.getPrev()).toThrowError("getPrev cannot be used");
    const [, ...rows] = batchOf(doc, () => doc.root.append(node));
    expect(rows).toStrictEqual([[4, "p"], "@1,body|abc"]);
  });

  test("a subtree takes the ids of each node and then of its letters, in the order of the rows", () => {
    const doc = textDoc();
    const [parent, child] = [
      doc.createNode(Paragraph),
      doc.createNode(Paragraph),
    ];
    child.state.body.insert(0, "cd");
    parent.state.body.insert(0, "ab");
    parent.append(child);
    const [head, ...rows] = batchOf(doc, () => doc.root.append(parent));
    // No row writes an id: the parent is 1, its letters 2 and 3, the child
    // 4 and its letters 5 and 6.
    expect(rows).toStrictEqual([
      [4, "p"],
      "@1,body|ab",
      [4, "p", 1],
      "@4,body|cd",
    ]);
    expect(head).toBe(parent.id);
  });

  test("a copy of a node copies its text, with new ids", () => {
    const doc = textDoc();
    const node = paragraph(doc, "ab");
    doc.forceCommit();
    const [, ...rows] = batchOf(doc, () => node.copy(node, "after"));
    expect(rows).toStrictEqual([[4, "p", 0, -3], "@1,body|ab"]);
    expect(bodies(doc)).toStrictEqual(["ab", "ab"]);
  });

  test("a stored document keeps a text as a string, and its letters get new ids", () => {
    const doc = textDoc();
    paragraph(doc, "Hola");
    doc.forceCommit();
    const json = doc.toJSON();
    expect(json[7]).toStrictEqual(["Hola"]);
    const loaded = Doc.fromJSON(config, json);
    loaded.forceCommit();
    expect(bodies(loaded)).toStrictEqual(["Hola"]);
    expect(first(loaded).state.body.length).toBe(4);
    const [head, ...rows] = batchOf(loaded, () =>
      first(loaded).state.body.insert(4, "!"),
    );
    expect(rows).toStrictEqual(["-1,0|!"]);
    expect(head.split(".")[0]).not.toBe(doc.root.first!.id.split(".")[0]);
    expect(loaded.toJSON()[7]).toStrictEqual(["Hola!"]);
  });

  test("loading a document records its texts for its listeners", () => {
    const doc = textDoc();
    paragraph(doc, "Hola");
    doc.forceCommit();
    const loaded = Doc.fromJSON(
      { ...config, undoManager: { maxUndoSteps: 10 } },
      doc.toJSON(),
    );
    const batches: Operations[] = [];
    loaded.onChange(({ operations }) => batches.push(operations));
    loaded.forceCommit();
    const [head, ...rows] = batches[0]!;
    expect(head).toBe(loaded.root.first!.id);
    // The node is the head. Its letters took new ids of the replica's own
    // session on load, so their row says where they start.
    expect(rows).toStrictEqual([
      [4, "p"],
      expect.stringMatching(/^[^,>|.]+\.[^,>|.]+>@1,body\|Hola$/),
    ]);
  });

  test("the root can have a text", () => {
    const Root = defineNode({ type: "root", state: { title: text() } });
    const doc = new Doc({ type: "root", extensions: [{ nodes: [Root] }] });
    doc.forceCommit();
    const root = doc.root;
    if (!root.is(Root)) throw new Error("The root is not a Root");
    const [, ...rows] = batchOf(doc, () => root.state.title.insert(0, "T"));
    expect(rows).toStrictEqual(["@0,title|T"]);
  });
});

describe.each([
  ["in the document", () => docWithParagraph()],
  // A string until the node is inserted, checked the same.
  [
    "of a node not inserted",
    () => {
      const doc = textDoc();
      return { doc, body: doc.createNode(Paragraph).state.body };
    },
  ],
])("text() errors, %s", (_, emptyText) => {
  const emptyBody = () => emptyText().body;
  test.each([
    [-1, "The index -1 is out of the range of a text of length 2."],
    [3, "The index 3 is out of the range of a text of length 2."],
    [0.5, "The index 0.5 is out of the range of a text of length 2."],
  ])("insert at %d", (index, error) => {
    const body = emptyBody();
    body.insert(0, "ab");
    expect(() => body.insert(index, "x")).toThrowError(error);
  });

  test.each([
    [0, -1, "Cannot delete -1 letters."],
    [0, 0.5, "Cannot delete 0.5 letters."],
    [1, 2, "The end 3 is out of the range of a text of length 2."],
    [-1, 1, "The index -1 is out of the range of a text of length 2."],
  ])("delete at %d %d letters", (index, length, error) => {
    const body = emptyBody();
    body.insert(0, "ab");
    expect(() => body.delete(index, length)).toThrowError(error);
  });

  test("an edit cannot split a surrogate pair", () => {
    const { doc, body } = emptyText();
    body.insert(0, `a${THUMB}`);
    body.insert(3, THUMB);
    // An error rolls back its transaction: these edits are in their own.
    doc.forceCommit();
    const error = "splits a surrogate pair";
    expect(() => body.insert(2, "x")).toThrowError(error);
    expect(() => body.delete(2, 1)).toThrowError(error);
    expect(() => body.delete(0, 2)).toThrowError(error);
    expect(() => body.delete(4, 1)).toThrowError(error);
    // A pair across two runs.
    expect(() => body.insert(4, "x")).toThrowError(error);
    body.delete(1, 4);
    expect(body.get()).toBe("a");
  });
});

describe("text() errors", () => {
  test("an error rolls back the whole transaction, as in the tree's methods", () => {
    const { doc, body } = docWithParagraph();
    body.insert(0, "abc");
    doc.forceCommit();
    const batches = batchesOf(doc, () => {
      body.insert(3, "x");
      expect(() => body.delete(5, 1)).toThrowError("out of the range");
    });
    expect([body.get(), batches.length]).toStrictEqual(["abc", 0]);
  });

  test("abort puts the text back, also from a normalize listener", () => {
    let abortInNormalize = false;
    const doc = textDoc({
      extensions: [
        {
          nodes: [Paragraph],
          register: (doc) =>
            doc.onNormalize(() => {
              if (!abortInNormalize) return;
              abortInNormalize = false;
              doc.abort();
            }),
        },
      ],
    });
    const { body } = paragraph(doc, "abc").state;
    doc.forceCommit();
    body.set("xyz");
    doc.abort();
    expect(body.get()).toBe("abc");
    abortInNormalize = true;
    body.set("xyz");
    doc.forceCommit();
    expect(body.get()).toBe("abc");
  });

  test("an empty insert or delete changes nothing", () => {
    const { doc, body } = docWithParagraph();
    expect(batchOf(doc, () => body.insert(0, "a")).length).toBe(2);
    let changes = 0;
    doc.onChange(() => changes++);
    body.insert(1, "");
    body.delete(0, 0);
    doc.forceCommit();
    expect(changes).toBe(0);
  });

  test.each([",", "|", ">"])("a text key cannot contain '%s'", (char) => {
    const Node = defineNode({ type: "n", state: { [`a${char}b`]: text() } });
    expect(
      () => new Doc({ type: "root", extensions: [{ nodes: [Node] }] }),
    ).toThrowError(
      `The text key 'a${char}b' of node type 'n' cannot contain ',', '|' or '>'.`,
    );
  });

  test("a node whose id is not session.clock writes its text with its id quoted", () => {
    const doc = textDoc();
    doc.applyOperations(["", [0, "a,b|c", "p"]]);
    doc.forceCommit();
    const batch = batchOf(doc, () => first(doc).state.body.insert(0, "x"));
    expect(batch.slice(1)).toStrictEqual(['@"a,b|c",body|x']);
    const other = textDoc({ id: doc.root.id });
    other.applyOperations(["", [0, "a,b|c", "p"]]);
    other.applyOperations(batch);
    expect(bodies(other)).toStrictEqual(["x"]);
  });

  test.each(["team|42.1", "a,b.1", "a>b.1", 'a"b.1'])(
    "a node whose id looks like session.clock but has '%s' is quoted too",
    (id) => {
      const doc = textDoc();
      doc.applyOperations(["", [0, id, "p"]]);
      doc.forceCommit();
      const batch = batchOf(doc, () => first(doc).state.body.insert(0, "x"));
      expect(batch.slice(1)).toStrictEqual([`@${JSON.stringify(id)},body|x`]);
      const other = textDoc({ id: doc.root.id });
      other.applyOperations(["", [0, id, "p"]]);
      other.applyOperations(batch);
      expect(bodies(other)).toStrictEqual(["x"]);
    },
  );

  test("with a generator without extractTime, nodes keep its ids and letters get session.clock", () => {
    // Ids without a time, as a database gives them.
    const nodeIdGenerator = () => {
      let count = 0;
      return { generate: () => `user ${count++}`, validate: () => true };
    };
    const a = textDoc({
      nodeIdGenerator: nodeIdGenerator(),
      undoManager: { maxUndoSteps: 10, mergeInterval: 0 },
    });
    const b = textDoc({ nodeIdGenerator: nodeIdGenerator(), id: a.root.id });
    const sync = (from: Doc, to: Doc, edit: () => void) => {
      for (const batch of batchesOf(from, edit)) to.applyOperations(batch);
      to.forceCommit();
    };
    sync(a, b, () => paragraph(a, "Hello"));
    expect(b.root.first!.id).toBe("user 1");
    const batch = batchOf(b, () => first(b).state.body.insert(0, "> "));
    // The head: the first new letter, `session.clock`.
    expect(batch[0]).toMatch(/^[\w-]+\.[\w-]+$/);
    a.applyOperations(batch);
    a.forceCommit();
    expect(bodies(a)).toStrictEqual(["> Hello"]);
    // An undo puts the letters back into the empty text of the node.
    first(a).state.body.delete(0, 7);
    a.forceCommit();
    a.undoManager.undo();
    expect(bodies(a)).toStrictEqual(["> Hello"]);
  });

  test("a text cannot change in a change event", () => {
    const { doc, body } = docWithParagraph();
    doc.onChange(() => body.insert(0, "x"));
    body.insert(0, "a");
    expect(() => doc.forceCommit()).toThrowError(
      "You can't trigger an update inside a change stage",
    );
  });
});
