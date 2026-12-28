import { describe, expect, test } from "vitest";
import { seedCount } from "../../utils/seeds.js";
import { docNode, docNodeCrdt } from "./docnode.js";
import { CI_SEEDS, playHistory } from "./histories.js";

/**
 * Our random histories (see `histories.ts`), in each mode: every peer must end with the
 * same document. The intention is a snapshot with no target: "ok", or the
 * typed words lost, duplicated, or undone but still there. CI runs seeds 1
 * to 40; `SEEDS=n` runs 1 to n, and the seeds after 40 only check that the
 * peers converge (see `tests/utils/seeds.ts`).
 */
const seeds = Array.from({ length: seedCount(CI_SEEDS) }, (_, i) => i + 1);

describe.each([
  ["DocNode", docNode],
  ["DocNode crdt()", docNodeCrdt],
] as const)("random histories, %s", { timeout: 8000 }, (_, docNode) => {
  test.each(seeds.filter((seed) => seed <= CI_SEEDS))(
    "seed %i",
    async (seed) => {
      const { converged, documents, intention } = await playHistory(
        docNode,
        seed,
      );
      expect(converged, documents.join("\n---\n")).toBe(true);
      expect(intention).toMatchSnapshot();
    },
  );

  test.each(seeds.filter((seed) => seed > CI_SEEDS))(
    "seed %i converges",
    async (seed) => {
      const { converged, documents } = await playHistory(docNode, seed);
      expect(converged, documents.join("\n---\n")).toBe(true);
    },
  );
});
