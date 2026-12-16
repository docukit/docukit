import { describe, expect, test } from "vitest";
import { playCase, shownOf } from "./cases.js";
import { docNode } from "./docnode.js";
import { PERITEXT_CASES } from "./peritext.js";

/**
 * 21 cases of the Peritext suite, in both server orders. They are reference
 * only (they do not decide), so each is a snapshot of peer A's document in
 * each order.
 *
 * A test takes up to 2 s when the whole suite runs with coverage.
 */
describe("Peritext, DocNode", { timeout: 8000 }, () => {
  test.each(PERITEXT_CASES.map((definition) => [definition.id, definition]))(
    "%s",
    async (_, definition) => {
      expect(shownOf(await playCase(docNode, definition))).toMatchSnapshot();
    },
  );
});
