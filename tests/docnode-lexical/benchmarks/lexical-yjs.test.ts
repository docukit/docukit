import { describe, expect, test } from "vitest";
import { BATTERY } from "./battery.js";
import { lexicalYBinding, lexicalYjsBinding } from "./bundle.js";
import {
  type CaseDefinition,
  failing,
  oneResult,
  playCase,
  shownOf,
  shownOnly,
} from "./cases.js";
import { docNode } from "./docnode.js";
import { lexicalY } from "./lexical-y.js";
import { lexicalYjs } from "./lexical-yjs.js";
import { PERITEXT_CASES } from "./peritext.js";
import { RACE_CASES } from "./races.js";
import { lexicalYjsFile } from "./sizes.js";
import type { Subject } from "./subject.js";
import { only } from "../../utils/mode.js";

/**
 * `@lexical/yjs` (Yjs 13), the binding most Lexical apps use, in the races
 * and the battery, and how many cases each binding passes: the ones with only
 * one reasonable result, and Peritext's. The 0.5 blog post is based on them. Only with `BENCH_YJS=1`, and saved in
 * files. Measure again when Lexical or Yjs changes.
 */
const CASES = [...RACE_CASES, ...BATTERY];
const json = (value: unknown) => `${JSON.stringify(value, null, 2)}\n`;

async function passed(subject: Subject, cases: CaseDefinition[]) {
  let count = 0;
  for (const definition of cases)
    if (failing(await playCase(subject, definition)).length === 0) count++;
  return count;
}

describe.runIf(
  process.env.BENCH_YJS &&
    only("ordered", "its numbers are the ones of the 0.5 blog post"),
)("@lexical/yjs", () => {
  test("cases", { timeout: 120_000 }, async () => {
    const results: Record<string, unknown> = {};
    const reference = new Set(shownOnly(CASES).map(([id]) => id));
    for (const definition of CASES) {
      const outcomes = await playCase(lexicalYjs, definition);
      results[definition.id] = {
        decides: !reference.has(definition.id),
        pass: failing(outcomes).length === 0,
        documents: shownOf(outcomes),
      };
    }
    await expect(json(results)).toMatchFileSnapshot(lexicalYjsFile("cases"));
  });

  test.each([
    {
      name: "one reasonable result",
      cases: oneResult(CASES),
      expected: { cases: 54, docnode: 45, lexicalYjs: 21, lexicalY: 48 },
    },
    {
      name: "Peritext",
      cases: PERITEXT_CASES,
      expected: { cases: 21, docnode: 9, lexicalYjs: 6, lexicalY: 16 },
    },
  ])(
    "cases that end as expected: $name",
    { timeout: 120_000 },
    async ({ cases, expected }) => {
      expect({
        cases: cases.length,
        docnode: await passed(docNode, cases),
        lexicalYjs: await passed(lexicalYjs, cases),
        lexicalY: await passed(lexicalY, cases),
      }).toStrictEqual(expected);
    },
  );

  test("only the binding", async () => {
    const sizes = {
      "@lexical/yjs": await lexicalYjsBinding(),
      "@lexical/y": await lexicalYBinding(),
    };
    await expect(json(sizes)).toMatchFileSnapshot(lexicalYjsFile("bindings"));
  });
});
