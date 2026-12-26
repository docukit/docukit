import { describe, test } from "vitest";
import { seedTimeout } from "../../utils/seeds.js";
import { halfOf, loads, ofSeeds, seedStarts } from "./crdtTrees.js";

// CI runs 200 seeds, half of them in `crdtTreesLoadsEven.test.ts`.
describe("three people load the document too, at any time", () => {
  test.each(halfOf(seedStarts(200), "odd"))(
    "they save the same document, 50 seeds from %i",
    { timeout: seedTimeout(6000) },
    ofSeeds(loads),
  );
});
