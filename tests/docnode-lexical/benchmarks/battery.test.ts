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
import { BATTERY } from "./battery.js";

/**
 * The 39 cases of the research battery, in every server order and in each mode. DocNode must
 * give the expected result in each, except in the cases it fails today and
 * the 10 cases with no target (see `cases.ts`): those are a snapshot of
 * peer A's document in each order.
 *
 * A test takes up to 2 s when the whole suite runs with coverage.
 */
describe.each([
  ["DocNode", docNode, false],
  ["DocNode crdt()", docNodeCrdt, true],
] as const)("battery, %s", { timeout: 8000 }, (_, docNode, isCrdt) => {
  test.each(objective(BATTERY, isCrdt))("%s", async (_, definition) => {
    const outcomes = await playCase(docNode, definition);
    expect(failing(outcomes), definition.story).toStrictEqual([]);
  });

  test.each(failsToday(BATTERY, isCrdt))(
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

  test.each(shownOnly(BATTERY))("%s", async (_, definition) => {
    expect(shownOf(await playCase(docNode, definition))).toMatchSnapshot();
  });
});
