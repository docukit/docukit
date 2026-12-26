import { describe, test } from "vitest";
import { seedTimeout } from "../../utils/seeds.js";
import { edits, heldNodes, ofSeeds, seedStarts } from "./crdtTrees.js";

// CI runs 100 seeds of three people and 200 of one (see `crdtTrees.test.ts`).
describe("three people edit with nodes that they had before too", () => {
  test.each(seedStarts(100))(
    "they save the same document, 50 seeds from %i",
    { timeout: seedTimeout(6000) },
    ofSeeds((seed) => edits(seed, true, undefined, true)),
  );
});

describe("one person edits with nodes that they had before", () => {
  test.each(seedStarts(200))(
    "aborts, undoes, redoes and sends right, 50 seeds from %i",
    { timeout: seedTimeout(6000) },
    ofSeeds(heldNodes),
  );
});
