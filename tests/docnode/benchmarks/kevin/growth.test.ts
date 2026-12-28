import { describe, expect, test } from "vitest";
import { docNode, docNodeCrdt, YJS13 } from "./crdts.js";
import {
  paperInSessions,
  replacedWords,
  replacedWordsInSteps,
} from "./growth.js";
import { yjsFile } from "./sizes.js";

/**
 * The documents that live long of the docs (the chart of the DocNode page)
 * and of the 0.5 blog post. If a number changes on purpose, change it there too.
 * Yjs runs only with `BENCH_YJS=1`, like in `yjs.test.ts`.
 */
const POINTS = [0, 10_000, 20_000, 30_000];
const json = (value: unknown) => `${JSON.stringify(value, null, 2)}\n`;

describe.each([
  ["DocNode", docNode],
  ["DocNode crdt()", docNodeCrdt],
] as const)("documents that live long, %s", { timeout: 8000 }, (_, factory) => {
  // One test every 5,000 words, so that each stays short.
  describe("a text whose words are replaced", () => {
    const steps = replacedWordsInSteps(factory());
    const points = [0, 5_000, 10_000, 15_000, 20_000, 25_000, 30_000];
    test.each(points)("%i words", (point) => {
      expect(steps.to(point)).toMatchSnapshot();
    });
  });

  test("the paper of B4 in many sessions", () => {
    expect(paperInSessions(factory())).toMatchSnapshot();
  });
});

test.skipIf(!process.env.BENCH_YJS)(
  "documents that live long, Yjs 13",
  { timeout: 120_000 },
  async () => {
    const sizes = {
      replacedWords: replacedWords(YJS13, POINTS),
      paper: paperInSessions(YJS13),
    };
    await expect(json(sizes)).toMatchFileSnapshot(yjsFile("growth"));
  },
);
