import { describe, expect, test } from "vitest";
import { seedCount, seedTimeout } from "../../../../utils/seeds.js";
import { failuresOf } from "./engine.js";
import { everyHistory, randomHistory } from "./histories.js";

// DocNode in `crdt()` against its reference model: small histories of
// up to three people on the document ["ab", "c"]. Both must show the same
// document to each author before each edit and, in the end, to replicas
// that get the edits in every order, each one twice. DocNode's replicas must
// hold the same full state, and letters are lost only in the accepted cases:
// an insert into a paragraph deleted at the same time, and a move into one
// (Backspace into a deleted paragraph).

// All the histories of three edits (459,131) run on demand, in minutes:
//
// ```sh
// HISTORIES=all pnpm vitest --project node-crdt tests/docnode/crdt/fuzz/model
// ```
const isAll = process.env.HISTORIES === "all";

describe("DocNode in crdt(), against the model", () => {
  test("every history of one or two edits", { timeout: 20_000 }, async () => {
    const histories = [...everyHistory(1), ...everyHistory(2)];
    expect(histories).toHaveLength(2554);
    const { failed, lost } = await failuresOf(histories);
    expect(failed).toStrictEqual([]);
    expect(lost).toStrictEqual(
      new Map([
        ["insert-into-deleted", 20],
        ["moved-into-deleted", 17],
      ]),
    );
  });

  test(
    "random histories of three edits",
    { timeout: seedTimeout(20_000) },
    async () => {
      const seeds = Array.from({ length: seedCount(1000) }, (_, i) => i);
      const histories = seeds.map((seed) => randomHistory(seed));
      const { failed } = await failuresOf(histories);
      expect(failed).toStrictEqual([]);
    },
  );

  test.runIf(isAll)(
    "every history of three edits",
    { timeout: 0 },
    async () => {
      let count = 0;
      const counted = function* () {
        for (const history of everyHistory(3)) {
          count++;
          yield history;
        }
      };
      const { failed, lost } = await failuresOf(counted());
      expect(failed.slice(0, 5)).toStrictEqual([]);
      expect(count).toBe(459_131);
      console.log("losses of every history of three edits:", lost);
    },
  );
});
