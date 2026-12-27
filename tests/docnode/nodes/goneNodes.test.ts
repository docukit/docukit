import { Doc } from "@docukit/docnode";
import { describe, expect, test } from "vitest";
import {
  assertDoc,
  assertError,
  checkUndoManager,
  createTextDocWithUndo,
  text,
  textDoc,
  textDocConfig,
} from "../utils.js";
import { isCrdt, only } from "../../utils/mode.js";

// A deleted node still names the parent and siblings it had. A change next to
// them used to break the tree (`toJSON` then never ended), or to send the peers
// something else than what the document did.

const notInDoc = "This node is not in the document";

describe("a deleted node", () => {
  test("cannot be moved, deleted, replaced, nor be a target", () => {
    const doc = textDoc();
    checkUndoManager(2, doc, () => {
      const [a, b] = text(doc, "a", "b");
      doc.root.append(a!, b!);
      doc.forceCommit();
      a!.delete();
      doc.forceCommit();
      const fails = (change: () => void) => assertError(doc, change, notInDoc);
      fails(() => b!.move(a!, "before"));
      fails(() => b!.move(a!, "append"));
      fails(() => a!.move(b!, "after"));
      fails(() => a!.delete());
      fails(() => a!.replace(...text(doc, "c")));
      fails(() => a!.insertBefore(...text(doc, "c")));
      fails(() => a!.insertAfter(...text(doc, "c")));
      assertDoc(doc, ["b"]);
    });
  });

  test("can still be filled, apart from the document", () => {
    const doc = textDoc();
    const [a, b] = text(doc, "a", "b");
    doc.root.append(a!, b!);
    a!.delete();
    const [c] = text(doc, "c");
    a!.append(c!);
    expect(a!.first).toBe(c);
    assertDoc(doc, ["b"]);
  });
});

test("a node that was never inserted is not a target of a move", () => {
  const doc = textDoc();
  checkUndoManager(1, doc, () => {
    const [a, b] = text(doc, "a", "b");
    doc.root.append(a!, b!);
    doc.forceCommit();
    assertError(doc, () => a!.move(text(doc, "c")[0]!, "append"), notInDoc);
    expect(doc.getNodeById(a!.id)).toBe(a);
    assertDoc(doc, ["a", "b"]);
  });
});

test("a node of another replica, with the same ids, is not a target", () => {
  const doc = textDoc();
  const [a, b] = text(doc, "a", "b");
  doc.root.append(a!, b!);
  doc.forceCommit();
  const replica = Doc.fromJSON(
    { ...textDocConfig, id: doc.root.id },
    doc.toJSON(),
  );
  const theirs = replica.getNodeById(b!.id)!;
  const fails = (change: () => void) =>
    assertError(
      doc,
      change,
      isCrdt() ? "The target is from a different doc" : notInDoc,
    );
  fails(() => a!.copy(theirs, "after"));
  fails(() => a!.move(theirs, "after"));
  fails(() => a!.move(replica.root, "append"));
  assertError(
    doc,
    () => a!.to(theirs).delete(),
    isCrdt() ? "is not a later sibling of" : notInDoc,
  );
  assertDoc(doc, ["a", "b"]);
  assertDoc(replica, ["a", "b"]);
});

// crdt() refuses the old object: see `crdt/nodes/goneNodes.test.ts`.
const oldObjects = only("ordered", "crdt() refuses the object from before");
describe.runIf(oldObjects)("a node that an undo put back", () => {
  /**
   * `a` and `b` in a document and its peer. `a` is deleted and put back by
   * the undo: the document has a new object of it.
   */
  function putBack() {
    const doc = createTextDocWithUndo();
    const peer = Doc.fromJSON(
      { ...textDocConfig, id: doc.root.id },
      doc.toJSON(),
    );
    doc.onChange(({ operations }) => peer.applyOperations(operations));
    const [a, b] = text(doc, "a", "b");
    doc.root.append(a!, b!);
    doc.forceCommit();
    a!.delete();
    doc.forceCommit();
    doc.undoManager.undo();
    expect(doc.getNodeById(a!.id)).not.toBe(a);
    /** Changes the document and checks it and its peer. */
    const check = (change: () => void, expected: string[]) => {
      change();
      doc.forceCommit();
      assertDoc(doc, expected);
      assertDoc(peer, expected);
    };
    return { doc, a: a!, b: b!, check };
  }

  test("is the node the document has", () => {
    const { a, b, check } = putBack();
    check(() => b.move(a, "before"), ["b", "a"]);
    check(() => a.move(b, "before"), ["a", "b"]);
    check(() => a.state.value.set("x"), ["x", "b"]);
    check(() => b.insertAfter(...text(b.doc, "c")), ["x", "b", "c"]);
    check(() => a.insertAfter(...text(b.doc, "d")), ["x", "d", "b", "c"]);
  });

  test("can be deleted and replaced", () => {
    const deleted = putBack();
    deleted.check(() => deleted.a.delete(), ["b"]);
    const replaced = putBack();
    const [c] = text(replaced.doc, "c");
    replaced.check(() => replaced.a.replace(c!), ["c", "b"]);
    const range = putBack();
    range.check(() => range.a.to(range.b).delete(), []);
  });
});
