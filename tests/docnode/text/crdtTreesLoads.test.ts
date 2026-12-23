import { describe, test } from "vitest";
import { seedTimeout } from "../../utils/seeds.js";
import {
  edits,
  heldNodes,
  loads,
  ofSeeds,
  refusing,
  seedStarts,
} from "./crdtTrees.js";

// CI runs 200 seeds with loads and 100 of the others (see `crdtTrees.test.ts`).
describe("three people set values too, with normalize listeners that throw, abort and write", () => {
  test.each(seedStarts(100))(
    "they save the same document, 50 seeds from %i",
    { timeout: seedTimeout(6000) },
    ofSeeds((seed) => edits(seed, true, refusing[seed % refusing.length])),
  );
});

describe("three people load the document too, at any time", () => {
  test.each(seedStarts(200))(
    "they save the same document, 50 seeds from %i",
    { timeout: seedTimeout(6000) },
    ofSeeds(loads),
  );
});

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
