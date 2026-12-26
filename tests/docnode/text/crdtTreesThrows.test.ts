import { describe, test } from "vitest";
import { seedTimeout } from "../../utils/seeds.js";
import { edits, ofSeeds, refusing, seedStarts } from "./crdtTrees.js";

// CI runs 100 seeds (see `crdtTrees.test.ts`).
describe("three people set values too, with normalize listeners that throw, abort and write", () => {
  test.each(seedStarts(100))(
    "they save the same document, 50 seeds from %i",
    { timeout: seedTimeout(6000) },
    ofSeeds((seed) => edits(seed, true, refusing[seed % refusing.length])),
  );
});
