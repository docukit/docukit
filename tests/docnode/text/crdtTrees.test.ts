import { describe, test } from "vitest";
import { seedTimeout } from "../../utils/seeds.js";
import { edits, heldNodes, ofSeeds, seedStarts } from "./crdtTrees.js";

// CI runs 500 seeds; a big run is `SEEDS=50000` (see `seedCount`).
describe("three people edit a tree at once, without a server", () => {
  test.each(seedStarts(500))(
    "they end with the same tree, 50 seeds from %i",
    { timeout: seedTimeout(6000) },
    ofSeeds((seed) => edits(seed)),
  );
});

describe("three people set values too, with a normalize listener", () => {
  test.each(seedStarts(500))(
    "they save the same document, 50 seeds from %i",
    { timeout: seedTimeout(6000) },
    ofSeeds((seed) => edits(seed, true)),
  );
});

// Seeds past the CI range that once ended apart, each by a cause of its own:
// hidden letters dropped for a node that was out only because its box was
// deleted (21505, 43071), an undo that moved a deleted node and the nodes
// that hang from it (2430), the link of a deleted node dropped while another
// hung from it (4236), an undo that put a node back out of the order of the
// links (6936), nodes kept in place in the order of the stamps (23156), and
// a stale box after a move of this replica (25926).
const apart = [
  2430, 4236, 6936, 17715, 19166, 19730, 21505, 23156, 24336, 25926, 29316,
  30980, 43071,
];
test.each(apart)("seed %i ends with the same tree", (seed) => edits(seed));

// A value that waited for a life of its node still waited after others deleted
// that life, where the node was deleted already.
test("seed 780 saves the same document", () => edits(780, true));

// A redo moved letters to a paragraph while its box was deleted: the event did
// not say that its text changed.
test("seed 3300152 has the right events", () => edits(3300152, true));

// An undo of several edits deleted a node, put it back and deleted it again:
// the redo had the values of the last delete.
test("seed 1030279 redoes the values", () => heldNodes(1030279));

// A box inserted again listed a node that others had moved into another one of
// its nodes: both had it.
test("seed 70345 has each node once", () =>
  edits(70345, true, undefined, true));
