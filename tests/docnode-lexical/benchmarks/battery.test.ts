import { describe, expect, test } from "vitest";
import { failing, objective, playCase, shownOf, shownOnly } from "./cases.js";
import { docNode } from "./docnode.js";
import { BATTERY } from "./battery.js";

/**
 * The 39 cases of the research battery, in every server order. DocNode must
 * give the expected result in each, except in the 7 cases with no target
 * (see `cases.ts`): those are a snapshot of peer A's document in each order.
 *
 * A test takes up to 2 s when the whole suite runs with coverage.
 */
describe("battery", { timeout: 8000 }, () => {
  test.each(objective(BATTERY))("%s", async (_, definition) => {
    const outcomes = await playCase(docNode, definition);
    expect(failing(outcomes), definition.story).toStrictEqual([]);
  });

  test.each(shownOnly(BATTERY))("%s", async (_, definition) => {
    expect(shownOf(await playCase(docNode, definition))).toMatchSnapshot();
  });
});
