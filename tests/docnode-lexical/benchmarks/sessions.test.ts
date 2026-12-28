import { describe, expect, test } from "vitest";
import { seedCount, seedTimeout } from "../../utils/seeds.js";
import { docNode, docNodeCrdt } from "./docnode.js";
import { CI_SEEDS, POINTS, playPoint } from "./sessions.js";

/**
 * Gerard's sessions (see `sessions.ts`), in each mode: every session must converge and
 * keep every typed word exactly once. CI runs seeds 1 to 10 of each point
 * (12 points, both server orders: 240 sessions per mode); `SEEDS=75` runs the page's
 * 1,800 (see `tests/utils/seeds.ts`).
 */
describe.each([
  ["DocNode", docNode],
  ["DocNode crdt()", docNodeCrdt],
] as const)(
  "Gerard's sessions, %s",
  { timeout: seedTimeout(8000) },
  (_, docNode) => {
    test.each(POINTS)("%s", async (_, point) => {
      const { problems } = await playPoint(docNode, point, seedCount(CI_SEEDS));
      expect(problems).toStrictEqual([]);
    });
  },
);
