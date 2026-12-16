import { describe, expect, test } from "vitest";
import { seedCount, seedTimeout } from "../../utils/seeds.js";
import { docNode } from "./docnode.js";
import { CI_SEEDS, POINTS, playPoint } from "./sessions.js";

/**
 * Gerard's sessions (see `sessions.ts`): every session must converge and
 * keep every typed word exactly once. CI runs seeds 1 to 10 of each point
 * (12 points, both server orders: 240 sessions); `SEEDS=75` runs the page's
 * 1,800 (see `tests/utils/seeds.ts`).
 */
describe("Gerard's sessions, DocNode", { timeout: seedTimeout(8000) }, () => {
  test.each(POINTS)("%s", async (_, point) => {
    const { problems } = await playPoint(docNode, point, seedCount(CI_SEEDS));
    expect(problems).toStrictEqual([]);
  });
});
