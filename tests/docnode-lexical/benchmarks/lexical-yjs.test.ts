import { describe, expect, test } from "vitest";
import { BATTERY } from "./battery.js";
import { lexicalYBinding, lexicalYjsBinding } from "./bundle.js";
import {
  failing,
  failsToday,
  objective,
  playCase,
  shownOf,
  shownOnly,
} from "./cases.js";
import { docNode } from "./docnode.js";
import { lexicalY } from "./lexical-y.js";
import { lexicalYjs } from "./lexical-yjs.js";
import { RACE_CASES } from "./races.js";
import { lexicalYjsFile } from "./sizes.js";
import type { Subject } from "./subject.js";

/**
 * `@lexical/yjs` (Yjs 13), the binding most Lexical apps use, in the races
 * and the battery, and how many of the cases that decide each binding passes:
 * the numbers of the 0.5 blog post. Only with `BENCH_YJS=1`, and saved in
 * files. Measure again when Lexical or Yjs changes.
 */
const CASES = [...RACE_CASES, ...BATTERY];
const DECIDE = [...objective(CASES), ...failsToday(CASES)];
const json = (value: unknown) => `${JSON.stringify(value, null, 2)}\n`;

async function passed(subject: Subject) {
  let count = 0;
  for (const [, definition] of DECIDE)
    if (failing(await playCase(subject, definition)).length === 0) count++;
  return count;
}

describe.skipIf(!process.env.BENCH_YJS)("@lexical/yjs", () => {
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

  test("cases that end as expected", { timeout: 120_000 }, async () => {
    expect({
      cases: DECIDE.length,
      docnode: await passed(docNode),
      lexicalYjs: await passed(lexicalYjs),
      lexicalY: await passed(lexicalY),
    }).toStrictEqual({ cases: 50, docnode: 45, lexicalYjs: 21, lexicalY: 44 });
  });

  test("only the binding", async () => {
    const sizes = {
      "@lexical/yjs": await lexicalYjsBinding(),
      "@lexical/y": await lexicalYBinding(),
    };
    await expect(json(sizes)).toMatchFileSnapshot(lexicalYjsFile("bindings"));
  });
});
