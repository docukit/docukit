import { describe, expect, test } from "vitest";
import { BATTERY } from "./battery.js";
import { lexicalYBundle } from "./bundle.js";
import { failing, playCase, shownOf } from "./cases.js";
import { CI_SEEDS as HISTORIES, playHistory } from "./histories.js";
import { lexicalY } from "./lexical-y.js";
import { PERITEXT_CASES } from "./peritext.js";
import { RACE_CASES } from "./races.js";
import { CI_SEEDS as SESSION_SEEDS, POINTS, playPoint } from "./sessions.js";
import {
  keystroke,
  lexicalYFile,
  march,
  move,
  rounded,
  session,
  stored10000,
} from "./sizes.js";

/**
 * `@lexical/y` in every case and size row, and in the random sessions and
 * histories that CI runs for DocNode (not more with `SEEDS`). It takes several seconds per row
 * when the whole suite runs, so it is measured only with `BENCH_YJS=1`, and
 * saved in files: the other tests read the sizes. Measure again when Lexical
 * or Yjs changes.
 */
const json = (value: unknown) => `${JSON.stringify(value, null, 2)}\n`;

describe.skipIf(!process.env.BENCH_YJS)("@lexical/y", () => {
  test("cases", { timeout: 120_000 }, async () => {
    const results: Record<string, unknown> = {};
    for (const definition of [...RACE_CASES, ...BATTERY, ...PERITEXT_CASES]) {
      const outcomes = await playCase(lexicalY, definition);
      results[definition.id] = {
        pass: failing(outcomes).length === 0,
        documents: shownOf(outcomes),
      };
    }
    await expect(json(results)).toMatchFileSnapshot(lexicalYFile("cases"));
  });

  test("sizes", { timeout: 120_000 }, async () => {
    const { stored1000, storedAfterSession, ...rest } = session(lexicalY);
    const { stored, afterFivePastes } = march(lexicalY);
    const sizes = {
      keystroke20: rounded(keystroke(lexicalY, 20)),
      keystroke200: rounded(keystroke(lexicalY, 200)),
      keystroke2000: rounded(keystroke(lexicalY, 2000)),
      move: rounded(move(lexicalY)),
      stored1000,
      session: rest.session,
      storedAfterSession,
      stored10000: stored10000(lexicalY),
      march: stored,
      marchAfterFivePastes: afterFivePastes,
      bundle: await lexicalYBundle(),
    };
    await expect(json(sizes)).toMatchFileSnapshot(lexicalYFile("sizes"));
  });

  test("Gerard's sessions", { timeout: 120_000 }, async () => {
    const results: Record<string, unknown> = {};
    for (const [name, point] of POINTS)
      results[name] = (await playPoint(lexicalY, point, SESSION_SEEDS)).total;
    await expect(json(results)).toMatchFileSnapshot(lexicalYFile("sessions"));
  });

  test("random histories", { timeout: 120_000 }, async () => {
    const results: Record<string, string> = {};
    for (let seed = 1; seed <= HISTORIES; seed++) {
      const { converged, intention } = await playHistory(lexicalY, seed);
      results[`seed ${seed}`] = converged
        ? intention
        : `does not converge; ${intention}`;
    }
    await expect(json(results)).toMatchFileSnapshot(lexicalYFile("histories"));
  });
});
