import { describe, expect, test } from "vitest";
import {
  type CrdtFactory,
  YJS13,
  YJS13_XML,
  YJS14,
  YJS14_NODE,
} from "./crdts.js";
import { yjs13Explorer, yjs14Explorer } from "./explorer.js";
import { B4, G_ROWS, type Row, TEXT_ROWS, TREE_ROWS } from "./rows.js";
import { withSeededIds } from "./seeded.js";
import { measureRow, snapshotOf, storedSizes, yjsFile } from "./sizes.js";

/**
 * The sizes of Yjs 13 and 14 in the rows of `tree.test.ts` and
 * `text.test.ts`. When the whole suite runs, Yjs 14 takes up to 11 s per row
 * and 9 s more in B4, so Yjs is measured only with `BENCH_YJS=1`, and saved in
 * files that those tests read. Measure again when a Yjs version changes.
 */
const sizesOf = (rows: Row[], libraries: Record<string, CrdtFactory>) =>
  Object.fromEntries(
    rows.map((row) => [
      row.id,
      Object.fromEntries(
        Object.entries(libraries).map(([name, factory]) => [
          name,
          snapshotOf(measureRow(row, () => factory)),
        ]),
      ),
    ]),
  );

const json = (value: unknown) => `${JSON.stringify(value, null, 2)}\n`;
const YJS = { yjs13: YJS13, yjs14: YJS14 };

describe.skipIf(!process.env.BENCH_YJS)("Yjs sizes", () => {
  test("tree rows", { timeout: 120_000 }, async () => {
    const g = sizesOf(G_ROWS, { yjs13xml: YJS13_XML, yjs14node: YJS14_NODE });
    const sizes = {
      ...sizesOf(TREE_ROWS, YJS),
      "G1.8": g["B1.8"],
      "G1.9": g["B1.9"],
      explorer: {
        yjs13: withSeededIds(() => storedSizes(yjs13Explorer())),
        yjs14: withSeededIds(() => storedSizes(yjs14Explorer())),
      },
    };
    await expect(json(sizes)).toMatchFileSnapshot(yjsFile("tree"));
  });

  test("text rows", { timeout: 300_000 }, async () => {
    const sizes = sizesOf([...TEXT_ROWS, B4], YJS);
    await expect(json(sizes)).toMatchFileSnapshot(yjsFile("text"));
  });
});
