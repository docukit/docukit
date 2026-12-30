import { describe, expect, test } from "vitest";
import { docNodeBinding, docNodeBundle } from "./bundle.js";
import { docNode } from "./docnode.js";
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
import { byMode, isCrdt, only } from "../../utils/mode.js";

/**
 * DocNode's sizes in the rows of the Lexical benchmark. Sizes do not depend
 * on the machine, so any change fails here: when it is on purpose, update
 * the snapshots in the same PR (`vitest -u`). `@lexical/y`'s sizes are in
 * `__snapshots__/lexical-y-sizes.json` (see `lexical-y.test.ts`). The rows
 * that decide also check that DocNode is smaller, in each column where it
 * is today. A test takes up to 2 s when the whole suite runs with
 * coverage.
 */
const lexicalY = savedLexicalY();

describe("sizes", { timeout: 8000 }, () => {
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
      // A line that is joined to another one stays in it, for what others type
      // there: in crdt(), that is 0.4% more than @lexical/y before gzip.
      expect(sizes.session.raw).toBeLessThan(
        lexicalY.session.raw * byMode({ ordered: 1, crdt: 1.005 }),
      );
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
    const sizes = await docNodeBundle(isCrdt() ? "crdt" : "ordered");
    expect(sizes.raw).toBeLessThan(lexicalY.bundle.raw);
    expect(sizes.gzip).toBeLessThan(lexicalY.bundle.gzip);
  });
});

test.runIf(only("ordered", "the binding is the same in both modes"))(
  "only the binding, smaller than @lexical/y's and close to @lexical/yjs's",
  async () => {
    const { gzip } = await docNodeBinding();
    const yjs = savedBindings();
    expect(gzip).toBeLessThan(yjs["@lexical/y"].gzip);
    // What keeps the text of lines that people join or split at once (see
    // `view.ts`) is 2.4 kB, and the binding of Yjs 13 loses that text.
    expect(gzip).toBeLessThan(yjs["@lexical/yjs"].gzip * 1.2);
  },
);
