import { describe, expect, test } from "vitest";
import { crdt, ordered } from "@docukit/docnode";
import { docNode, docNodeCrdt } from "./crdts.js";
import { docNodeExplorer } from "./explorer.js";
import { TREE_ROWS } from "./rows.js";
import { withSeededIds } from "./seeded.js";
import { measureRow, snapshotOf, storedSizes } from "./sizes.js";

/**
 * DocNode's sizes in the list and tree rows of Kevin's
 * crdt-benchmarks and in a real-shaped document, in each mode. Sizes do not
 * depend on the machine, so any change fails here: when it is on purpose,
 * update the snapshots in the same PR (`vitest -u`). Yjs's sizes are in
 * `__snapshots__/yjs-tree.json` (see `yjs.test.ts`). None of these rows
 * decides a goal (all have low relevance), so there is no "beats Yjs" check.
 * G1.8 and G1.9 only change how Yjs stores the numbers: DocNode's sizes there
 * are the ones of B1.8 and B1.9.
 */
describe.each([
  ["DocNode", docNode, ordered],
  ["DocNode crdt()", docNodeCrdt, crdt],
] as const)("tree rows, %s", (_, factory, mode) => {
  test.each(TREE_ROWS.map((row) => [row.id, row] as const))(
    "%s",
    { timeout: 8000 },
    (_, row) => {
      expect(snapshotOf(measureRow(row, factory))).toMatchSnapshot();
    },
  );

  test("file explorer like Fluski's, 2,000 nodes", () => {
    expect(
      withSeededIds(() => storedSizes(docNodeExplorer(mode))),
    ).toMatchSnapshot();
  });
});
