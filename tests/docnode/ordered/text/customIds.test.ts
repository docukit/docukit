import type { Doc } from "@docukit/docnode";
import { describe, expect, test } from "vitest";
import {
  batchOf,
  batchesOf,
  bodies,
  first,
  paragraph,
  textDoc,
} from "../../text/utils.js";

// The rows of `ordered()` for letters. Those of `crdt()` are in `crdt/batches`
// and `crdt/load`, and what both do in `text`.

describe("text() in what is stored and sent", () => {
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
