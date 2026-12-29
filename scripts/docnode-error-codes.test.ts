import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import ts from "typescript";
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
      "//# sourceMappingURL=a.js.map",
    ].join("\n");
    const dev = 'isDev && process.env.NODE_ENV !== "production"';
    const coded = codeErrors(built, "a.js", codes);
    expect(coded).toBe(
      [
        `throw new Error(${dev} ? "a" : "${productionMessage(1)}");`,
        `throw new TypeError(${dev} ? \`b \${x} c\` : "${productionMessage(2)}");`,
        `throw new AggregateError(errors, ${dev} ? "d" : "${productionMessage(3)}");`,
        `throw new RangeError(${dev} ? \`e\` : "${productionMessage(4)}");`,
        `throw invalidStored(${dev} ? "why" : "");`,
        "new Map(); invalid(); f(new Error);",
        'import { isDev } from "./dev.js";',
        "//# sourceMappingURL=a.js.map",
      ].join("\n"),
    );
    // A file that was built before stays as it is.
    expect(codeErrors(coded, "a.js", codes)).toBe(coded);
    expect(() => codeErrors('new Error("z")', "a.js", codes)).toThrow(
      'a.js: "z" has no code.',
    );
  });

  // In a browser there is no `process`, and a bundler replaces only
  // `process.env.NODE_ENV`, all of it.
  test.each([
    ["a browser without a bundler", undefined, "code"],
    ["a browser, bundled for development", '"development"', "message"],
    ["a browser, bundled for production", '"production"', "code"],
  ])("in %s, an error is what it says there", (_, mode, expected) => {
    const read = (path: string) =>
      ts.transpile(readFileSync(new URL(path, import.meta.url), "utf8"), {
        target: ts.ScriptTarget.ES2022,
      });
    const flag = read("../packages/docnode/src/dev.ts");
    const thrower = codeErrors('new Error("a").message;\n', "a.js", ["a"]);
    const script = `${flag.replace("export ", "")}\n${thrower}`.replace(
      /^import .*$/m,
      "",
    );
    const bundled =
      mode === undefined
        ? script
        : script.replaceAll("process.env.NODE_ENV", mode);
    expect(runInNewContext(bundled)).toBe(
      expected === "message" ? "a" : productionMessage(1),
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
