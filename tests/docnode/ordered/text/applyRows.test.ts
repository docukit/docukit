import { Doc } from "@docukit/docnode";
import { _INTERNAL_decodeOperations as decode } from "@docukit/docnode/internal";
import { describe, expect, test } from "vitest";
import {
  Paragraph,
  batchOf,
  bodies,
  docWithParagraph,
  first,
  orderedServer,
  paragraph,
} from "../../text/utils.js";
import { testMode } from "../../../utils/mode.js";

// The rows of `ordered()` for letters. Those of `crdt()` are in `crdt/batches`
// and `crdt/load`, and what both do in `text`.

describe("applying letter rows", () => {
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
    const doc = new Doc({ type: "root", mode: testMode(), extensions: [] });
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
});
