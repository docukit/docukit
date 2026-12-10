import { describe, expect, test } from "vitest";
import { docNode } from "./crdts.js";
import { B4, TEXT_ROWS } from "./rows.js";
import { measureRow, savedYjs, snapshotOf } from "./sizes.js";

/**
 * Hito 2: DocNode's sizes in the text rows of Kevin's crdt-benchmarks. Sizes
 * do not depend on the machine, so any change fails here: when it is on
 * purpose, update the snapshots in the same PR (`vitest -u`). Yjs's sizes are
 * in `__snapshots__/yjs-hito2.json` (see `yjs.test.ts`).
 */
describe("hito 2, DocNode", () => {
  test.each(TEXT_ROWS.map((row) => [row.id, row] as const))(
    "%s",
    { timeout: 8000 },
    (_, row) => {
      expect(snapshotOf(measureRow(row, docNode))).toMatchSnapshot();
    },
  );

  // B4 is the only row with high relevance: its three size columns decide.
  test("B4, smaller than Yjs 13 and 14", { timeout: 8000 }, () => {
    const docnode = measureRow(B4, docNode);
    expect(snapshotOf(docnode)).toMatchSnapshot();
    const yjs = Object.values(savedYjs("hito2").B4 ?? {});
    expect(yjs).toHaveLength(2);
    const best = (column: "docGzip" | "docRaw") =>
      Math.min(...yjs.map((sizes) => sizes[column]));
    const bestPerUpdate = Math.min(
      ...yjs.map(({ bytes = NaN, updates = NaN }) => bytes / updates),
    );
    expect(docnode.bytesPerUpdate).toBeLessThan(bestPerUpdate);
    expect(docnode.docGzip).toBeLessThan(best("docGzip"));
    expect(docnode.docRaw).toBeLessThan(best("docRaw"));
  });
});
