import { describe, expect, test } from "vitest";
import {
  failing,
  failsToday,
  objective,
  playCase,
  shownOf,
  shownOnly,
} from "./cases.js";
import { docNode, docNodeCrdt } from "./docnode.js";
import { RACE_CASES } from "./races.js";

/**
 * The 26 races of the comparison page, in both server orders and in each mode. DocNode must
 * give the expected result in both, except in the races it fails today and
 * the 5 races with no target (see `cases.ts`): those are a snapshot of peer
 * A's document in each order.
 *
 * A test takes up to 2 s when the whole suite runs with coverage.
 */
describe.each([
  ["DocNode", docNode],
  ["DocNode crdt()", docNodeCrdt],
] as const)("races, %s", { timeout: 8000 }, (_, docNode) => {
  test.each(objective(RACE_CASES))("%s", async (_, definition) => {
    const outcomes = await playCase(docNode, definition);
    expect(failing(outcomes), definition.story).toStrictEqual([]);
  });

  test.each(failsToday(RACE_CASES))(
    "%s, fails today",
    async (_, definition) => {
      const outcomes = await playCase(docNode, definition);
      expect(shownOf(outcomes)).toMatchSnapshot();
      expect(
        failing(outcomes),
        "passes now: move it out of FAILS_TODAY",
      ).not.toStrictEqual([]);
    },
  );

  test.each(shownOnly(RACE_CASES))("%s", async (_, definition) => {
    expect(shownOf(await playCase(docNode, definition))).toMatchSnapshot();
  });
});
