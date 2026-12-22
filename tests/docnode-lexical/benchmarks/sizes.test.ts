import { describe, expect, test } from "vitest";
import { docNodeBinding, docNodeBundle } from "./bundle.js";
import { docNode, docNodeCrdt } from "./docnode.js";
import {
  keystroke,
  march,
  move,
  rounded,
  savedBindings,
  savedLexicalY,
  sessionInSteps,
  stored10000,
} from "./sizes.js";

/**
 * DocNode's sizes in the rows of the Lexical benchmark, in each mode. Sizes do not depend
 * on the machine, so any change fails here: when it is on purpose, update
 * the snapshots in the same PR (`vitest -u`). `@lexical/y`'s sizes are in
 * `__snapshots__/lexical-y-sizes.json` (see `lexical-y.test.ts`). The rows
 * that decide also check that DocNode is smaller, in each column where it
 * is today. A test takes up to 2 s when the whole suite runs with
 * coverage.
 */
const lexicalY = savedLexicalY();

describe.each([
  ["DocNode", docNode, "ordered"],
  ["DocNode crdt()", docNodeCrdt, "crdt"],
] as const)("sizes, %s", { timeout: 8000 }, (_, docNode, mode) => {
  test.each([20, 200, 2000])("bytes per keystroke, %i letters", (length) => {
    const sizes = keystroke(docNode, length);
    expect(rounded(sizes)).toMatchSnapshot();
    const { raw, gzip } = {
      20: lexicalY.keystroke20,
      200: lexicalY.keystroke200,
      2000: lexicalY.keystroke2000,
    }[length]!;
    expect(sizes.raw).toBeLessThan(raw);
    expect(sizes.gzip).toBeLessThan(gzip);
  });

  test("bytes to move a paragraph", () => {
    const sizes = move(docNode);
    expect(rounded(sizes)).toMatchSnapshot();
    expect(sizes.raw).toBeLessThan(lexicalY.move.raw);
    expect(sizes.gzip).toBeLessThan(lexicalY.move.gzip);
  });

  test("stored doc, 10,000 paragraphs", () => {
    const sizes = stored10000(docNode);
    expect(sizes).toMatchSnapshot();
    expect(sizes.raw).toBeLessThan(lexicalY.stored10000.raw);
    expect(sizes.gzip).toBeLessThan(lexicalY.stored10000.gzip);
  });

  // In 10 steps of 1,000 edits, so that each test stays short.
  describe("the 10,000-edit session", () => {
    const steps = sessionInSteps(docNode);

    test("stored doc, 1,000 paragraphs (before the session)", () => {
      expect(steps.start()).toMatchSnapshot();
    });

    test.each(Array.from({ length: 10 }, (_, i) => i * 1000))(
      "edits from %i",
      (from) => steps.edit(from, from + 1000),
    );

    test("bytes of the session, and the stored doc after it", () => {
      const sizes = steps.end();
      expect(sizes).toMatchSnapshot();
      expect(sizes.session.raw).toBeLessThan(lexicalY.session.raw);
      expect(sizes.session.gzip).toBeLessThan(lexicalY.session.gzip);
      expect(sizes.storedAfterSession.raw).toBeLessThan(
        lexicalY.storedAfterSession.raw,
      );
      expect(sizes.storedAfterSession.gzip).toBeLessThan(
        lexicalY.storedAfterSession.gzip,
      );
    });
  });

  test("March document, and after 5 pastes", () => {
    const sizes = march(docNode);
    expect(sizes).toMatchSnapshot();
    expect(sizes.stored.raw).toBeLessThan(lexicalY.march.raw);
    expect(sizes.stored.gzip).toBeLessThan(lexicalY.march.gzip);
    expect(sizes.afterFivePastes.raw).toBeLessThan(
      lexicalY.marchAfterFivePastes.raw,
    );
    expect(sizes.afterFivePastes.gzip).toBeLessThan(
      lexicalY.marchAfterFivePastes.gzip,
    );
  });

  // Not a snapshot: any change to DocNode's code changes it.
  test("bundle, smaller than @lexical/y's", async () => {
    const sizes = await docNodeBundle(mode);
    expect(sizes.raw).toBeLessThan(lexicalY.bundle.raw);
    expect(sizes.gzip).toBeLessThan(lexicalY.bundle.gzip);
  });
});

// The binding alone, without DocNode: the same in both modes.
test("only the binding, smaller than the Yjs ones", async () => {
  const { gzip } = await docNodeBinding();
  for (const yjs of Object.values(savedBindings()))
    expect(gzip).toBeLessThan(yjs.gzip);
});
