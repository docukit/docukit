import { describe, test } from "vitest";
import { seedTimeout } from "../../utils/seeds.js";
import { edits, halfOf, ofSeeds, seedStarts } from "./crdtTrees.js";

// CI runs 500 seeds, half of them in `crdtTreesValuesOdd.test.ts`.
describe("three people set values too, with a normalize listener", () => {
  test.each(halfOf(seedStarts(500), "even"))(
    "they save the same document, 50 seeds from %i",
    { timeout: seedTimeout(6000) },
    ofSeeds((seed) => edits(seed, true)),
  );
});
