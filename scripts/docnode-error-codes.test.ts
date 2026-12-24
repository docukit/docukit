import { readFileSync } from "node:fs";
import { describe, expect, test } from "vitest";
import {
  addCodes,
  codeErrors,
  codesOfSource,
  docsFile,
  docsPage,
  filesIn,
  parseCodes,
  productionMessage,
  readCodes,
} from "./docnode-error-codes.ts";

describe("error codes", () => {
  test("every message of the source has a code, and the docs list them", () => {
    expect(codesOfSource()).toStrictEqual(readCodes());
    expect(readFileSync(docsFile, "utf8")).toBe(docsPage(readCodes()));
    // The build codes the `.js` files of `dist`, not its `.d.ts` or maps.
    expect(filesIn(import.meta.dirname, ".js")).toStrictEqual([]);
    expect(() => parseCodes('["a", 1]')).toThrow(
      "errors.json is not a list of messages.",
    );
  });

  test("the build keeps each message for development only", () => {
    const codes = ["a", "b ${x} c", "d", "e"];
    const built = [
      'throw new Error("a");',
      "throw new TypeError(`b ${x} c`);",
      'throw new AggregateError(errors, "d");',
      "throw new RangeError(`e`);",
      'throw invalidStored("why");',
      "new Map(); invalid(); f(new Error);",
    ].join("\n");
    const dev = 'process.env.NODE_ENV !== "production"';
    const coded = codeErrors(built, "a.js", codes);
    expect(coded).toBe(
      [
        `throw new Error(${dev} ? "a" : "${productionMessage(1)}");`,
        `throw new TypeError(${dev} ? \`b \${x} c\` : "${productionMessage(2)}");`,
        `throw new AggregateError(errors, ${dev} ? "d" : "${productionMessage(3)}");`,
        `throw new RangeError(${dev} ? \`e\` : "${productionMessage(4)}");`,
        `throw invalidStored(${dev} ? "why" : "");`,
        "new Map(); invalid(); f(new Error);",
      ].join("\n"),
    );
    // A file that was built before stays as it is.
    expect(codeErrors(coded, "a.js", codes)).toBe(coded);
    expect(() => codeErrors('new Error("z")', "a.js", codes)).toThrow(
      'a.js: "z" has no code.',
    );
  });

  test("a new message takes the next code, as the source writes it", () => {
    const source =
      'new Error("a"); new Error(`b ${node!.id}`); new Error("a");';
    expect(addCodes(source, "a.ts", ["z"])).toStrictEqual([
      "z",
      "a",
      "b ${node.id}",
    ]);
    expect(() => addCodes("new Error(message)", "a.ts", [])).toThrow(
      "a.ts: message is not a string: an error code needs one.",
    );
  });
});
