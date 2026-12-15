import { describe, expect, test } from "vitest";
import { docNode, YJS13 } from "./crdts.js";
import { paperInSessions, replacedWords } from "./growth.js";
import { yjsFile } from "./sizes.js";

/**
 * The documents that live long of the docs (the chart of the DocNode page)
 * and of the 0.5 blog post. If a number changes on purpose, change it there too.
 * Yjs runs only with `BENCH_YJS=1`, like in `yjs.test.ts`.
 */
const POINTS = [0, 10_000, 20_000, 30_000];
const json = (value: unknown) => `${JSON.stringify(value, null, 2)}\n`;

describe("documents that live long, DocNode", { timeout: 8000 }, () => {
  test("a text whose words are replaced", () => {
    expect(replacedWords(docNode(), POINTS)).toMatchSnapshot();
  });

  test("the paper of B4 in many sessions", () => {
    expect(paperInSessions(docNode())).toMatchSnapshot();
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
