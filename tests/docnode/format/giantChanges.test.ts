import { type Operations } from "@docukit/docnode";
import { _INTERNAL_mergeOperations as mergeOperations } from "@docukit/docnode/internal";
import { expect, test } from "vitest";
import { bodies, docWithParagraph } from "../text/utils.js";

// So many that JavaScript throws if they are the arguments of one call, as
// in `push(...list)`.
const GIANT = 150_000;

// More time than other tests: it is many inserts.
test(
  "a text with very many inserts is deleted, inserted again and undone",
  { timeout: 8000 },
  () => {
    const { doc, node, body } = docWithParagraph();
    // Each letter goes before the others, so it is an insert of its own.
    for (let i = 0; i < GIANT; i++) body.insert(0, "a");
    doc.forceCommit();
    node.delete();
    doc.forceCommit();
    expect(bodies(doc)).toStrictEqual([]);
    doc.root.append(node);
    doc.forceCommit();
    expect(bodies(doc)[0]).toHaveLength(GIANT);
    doc.undoManager.undo();
    expect(bodies(doc)).toStrictEqual([]);
  },
);

test("batches with very many rows are merged", () => {
  const rows = Array.from({ length: GIANT }, (_, i) => [1, i + 1] as const);
  const batch: Operations = ["s.0", ...rows];
  expect(mergeOperations(batch, ["s.0", 1, 1])).toHaveLength(GIANT + 2);
});
