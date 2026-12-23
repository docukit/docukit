import {
  Doc,
  type Operations,
  defineNode,
  text,
  ordered,
} from "@docukit/docnode";
import { _INTERNAL_decodeOperations as decode } from "@docukit/docnode/internal";
import { describe, expect, test } from "vitest";
import {
  Paragraph,
  batchOf,
  batchesOf,
  bodies,
  exchange,
  first,
  inMode,
  modes,
  paragraph,
} from "./utils.js";
import { listening } from "../utils.js";

/** "👍" is one letter of two UTF-16 code units. */
const THUMB = "👍";

describe.each(modes)("text() in %s", (_, isCrdt) => {
  /** The number of an insert of nodes (see `modes/crdt/wire.ts`). */
  const insert = isCrdt ? 7 : 0;
  const { config, textDoc, docWithParagraph } = inMode(isCrdt);

  test("a load records a text of several runs: another replica gets it", () => {
    const doc = textDoc();
    const node = paragraph(doc, "ab");
    doc.forceCommit();
    node.state.body.insert(0, "x");
    doc.forceCommit();
    const batches: Operations[] = [];
    const listen = listening(config, ({ operations }) =>
      batches.push(operations),
    );
    Doc.fromJSON({ ...listen, id: doc.root.id }, doc.toJSON());
    const other = new Doc({ ...config, id: doc.root.id });
    for (const batch of batches) other.applyOperations(batch);
    other.forceCommit();
    expect(bodies(other)).toStrictEqual(["xab"]);
  });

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
    expect(body.changes()).toStrictEqual([{ retain: 4 }, { insert: "!" }]);
    doc.forceCommit();
    body.set("Hello!");
    expect(body.changes()).toStrictEqual([
      { retain: 1 },
      { insert: "ello" },
      { delete: 3 },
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
    expect(body.changes()).toStrictEqual([{ retain: 3 }, { insert: "a" }]);
  });

  test("set never splits a surrogate pair", () => {
    const { doc, body } = docWithParagraph();
    body.insert(0, `a${THUMB}`);
    doc.forceCommit();
    // "👍" and "👎" share their first code unit.
    body.set("a👎");
    expect(body.changes()).toStrictEqual([
      { retain: 1 },
      { insert: "👎" },
      { delete: 2 },
    ]);
    doc.forceCommit();
    // "🁍" and "👍" share their last code unit.
    body.set("a🁍");
    doc.forceCommit();
    body.set(`a${THUMB}`);
    expect(body.changes()).toStrictEqual([
      { retain: 1 },
      { insert: THUMB },
      { delete: 2 },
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
    expect(rows).toStrictEqual([[insert, "p"], "@1,body|ola"]);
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
    expect(rows).toStrictEqual([[insert, "p"], "@1,body|abc"]);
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
      [insert, "p"],
      "@1,body|ab",
      // `crdt()` writes the node before or the parent, and `ordered()` the
      // parent, the node before and the one after.
      isCrdt ? [insert, "p", 0, 1] : [insert, "p", 1],
      // The key is the last one the batch named.
      "@4|cd",
    ]);
    expect(head).toBe(parent.id);
  });

  test("a copy of a node copies its text, with new ids", () => {
    const doc = textDoc();
    const node = paragraph(doc, "ab");
    doc.forceCommit();
    const [, ...rows] = batchOf(doc, () => node.copy(node, "after"));
    expect(rows).toStrictEqual([
      isCrdt ? [insert, "p", -3] : [insert, "p", 0, -3],
      "@1,body|ab",
    ]);
    expect(bodies(doc)).toStrictEqual(["ab", "ab"]);
  });

  // In `crdt()` a load sends the stored document (see `modes/crdt/wire.ts`).
  test("loading a document records its texts as the batch that made them", () => {
    const doc = textDoc();
    const [made] = batchesOf(doc, () => paragraph(doc, "Hola"));
    const batches: Operations[] = [];
    Doc.fromJSON(
      {
        ...listening(config, ({ operations }) => batches.push(operations)),
        id: doc.root.id,
        undoManager: { maxUndoSteps: 10 },
      },
      doc.toJSON(),
    );
    expect(batches).toStrictEqual([isCrdt ? ["=", 10, doc.toJSON()] : made]);
  });

  test.each<[string, (reader: Doc, made: Operations) => void]>([
    ["empty", () => undefined],
    ["that has it already", (reader, made) => reader.applyOperations(made)],
    ["with a paragraph of its own", (reader) => paragraph(reader, "own")],
  ])("a load and the edits after it get to a replica %s", (_, setup) => {
    const doc = textDoc();
    const made = batchOf(doc, () => paragraph(doc, "Hola"));
    const sent: Operations[] = [];
    const listen = listening(config, ({ operations }) => sent.push(operations));
    const loaded = Doc.fromJSON({ ...listen, id: doc.root.id }, doc.toJSON());
    first(loaded).state.body.insert(4, "!");
    loaded.forceCommit();
    expect(sent).toHaveLength(2);
    // `ordered()` needs them in order.
    for (const order of isCrdt ? [sent, sent.toReversed()] : [sent]) {
      const reader = textDoc({ id: doc.root.id });
      setup(reader, made);
      exchange([reader, [...order, ...order]]);
      expect(bodies(reader).filter((body) => body !== "own")).toStrictEqual([
        "Hola!",
      ]);
    }
  });

  test("the root can have a text", () => {
    const Root = defineNode({ type: "root", state: { title: text() } });
    const doc = new Doc({
      type: "root",
      mode: ordered(),
      extensions: [{ nodes: [Root] }],
    });
    doc.forceCommit();
    const root = doc.root;
    if (!root.is(Root)) throw new Error("The root is not a Root");
    const [, ...rows] = batchOf(doc, () => root.state.title.insert(0, "T"));
    expect(rows).toStrictEqual(["@0,title|T"]);
  });
});

describe.each(modes)("text() errors in %s", (_, isCrdt) => {
  const { textDoc, docWithParagraph } = inMode(isCrdt);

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
});

describe.each(modes)("more text() errors in %s", (_, isCrdt) => {
  const { mode, textDoc, docWithParagraph } = inMode(isCrdt);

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
      mode: mode(),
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
      () =>
        new Doc({
          type: "root",
          mode: ordered(),
          extensions: [{ nodes: [Node] }],
        }),
    ).toThrowError(
      `The text key 'a${char}b' of node type 'n' cannot contain ',', '|' or '>'.`,
    );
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

// The stored form and the rows of `ordered()` (see `crdt.test.ts` for
// `crdt()`).
describe("text() in ordered()", () => {
  const { config, textDoc } = inMode(false);

  test("a stored document keeps a text as its string, and its letters keep their ids", () => {
    const doc = textDoc();
    paragraph(doc, "Hola");
    doc.forceCommit();
    const json = doc.toJSON();
    expect(json[6]).toStrictEqual(["Hola"]);
    const loaded = Doc.fromJSON({ ...config, id: doc.root.id }, json);
    loaded.forceCommit();
    expect([bodies(loaded), first(loaded).state.body.length]).toStrictEqual([
      ["Hola"],
      4,
    ]);
    // An edit names the same letters in both: its prev and next.
    const edit = (doc: Doc) =>
      decode(batchOf(doc, () => first(doc).state.body.insert(4, "!")))[0][0];
    expect(edit(loaded)?.slice(2)).toStrictEqual(edit(doc)?.slice(2));
    expect(loaded.toJSON()[6]).toStrictEqual(["Hola!"]);
  });

  test("a node whose id is not session.clock writes its text with its id quoted", () => {
    const doc = textDoc();
    doc.applyOperations(["", [0, [["a,b|c", "p"]]]]);
    doc.forceCommit();
    const batch = batchOf(doc, () => first(doc).state.body.insert(0, "x"));
    expect(batch.slice(1)).toStrictEqual(['@"a,b|c",body|x']);
    const other = textDoc({ id: doc.root.id });
    other.applyOperations(["", [0, [["a,b|c", "p"]]]]);
    other.applyOperations(batch);
    expect(bodies(other)).toStrictEqual(["x"]);
  });

  test.each(["team|42.1", "a,b.1", "a>b.1", 'a"b.1'])(
    "a node whose id looks like session.clock but has '%s' is quoted too",
    (id) => {
      const doc = textDoc();
      doc.applyOperations(["", [0, [[id, "p"]]]]);
      doc.forceCommit();
      const batch = batchOf(doc, () => first(doc).state.body.insert(0, "x"));
      expect(batch.slice(1)).toStrictEqual([`@${JSON.stringify(id)},body|x`]);
      const other = textDoc({ id: doc.root.id });
      other.applyOperations(["", [0, [[id, "p"]]]]);
      other.applyOperations(batch);
      expect(bodies(other)).toStrictEqual(["x"]);
    },
  );

  test("with a generator with allNodes, nodes keep its ids and letters get session.clock", () => {
    // Ids without a time, as a database gives them.
    const nodeIdGenerator = () => {
      let count = 0;
      return {
        generate: () => `user ${count++}`,
        validate: () => true,
        allNodes: true,
      };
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
});
