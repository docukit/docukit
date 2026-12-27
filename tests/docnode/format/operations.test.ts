import { type Operations } from "@docukit/docnode";
import { describe, expect, test } from "vitest";
import { checkUndoManager, text, textDoc } from "../utils.js";
import { batchesOf, commits, maybeDocs } from "./utils.js";

describe("operations format", () => {
  test("a subtree inserted or moved at once is undone and redone", () => {
    const doc = textDoc();
    checkUndoManager(2, doc, () => {
      const [a, b, c] = text(doc, "a", "b", "c");
      a!.append(...text(doc, "a1", "a2"));
      b!.append(...text(doc, "b1"));
      doc.root.append(a!, b!, c!);
      doc.forceCommit();
      // a and b, with their children, into c.
      a!.to(b!).move(c!, "append");
    });
  });

  test("the change event writes each batch once, when it is read", () => {
    const doc = textDoc();
    const read: Operations[] = [];
    doc.onChange((event) => read.push(event.operations, event.operations));
    doc.root.append(...text(doc, "a"));
    doc.forceCommit();
    expect(read[0]).toBe(read[1]);
  });
});

describe("applying operations", () => {
  test("a value with an own `__proto__` key differs from one without it", () => {
    const { sender, node, receiver } = maybeDocs();
    const [first, second] = batchesOf(
      sender,
      commits(
        sender,
        () => node.state.value.set(Object.fromEntries([["__proto__", {}]])),
        () => node.state.value.set({ other: {} }),
      ),
    );
    receiver.applyOperations(first!);
    receiver.applyOperations(second!);
    receiver.forceCommit();
    expect(receiver.toJSON()).toStrictEqual(sender.toJSON());
  });
});
