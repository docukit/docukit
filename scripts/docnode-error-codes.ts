// Error codes, as React has them: the published build keeps each message for
// development only, and production gets its code. Apps' bundlers replace
// `process.env.NODE_ENV`, so the messages are not in their production bundles.
//
// `pnpm --filter @docukit/docnode build` codes the files in `dist`, after
// `tsc`. `pnpm --filter @docukit/docnode errors` gives the new messages of `src` their
// codes, in `errors.json`, and writes the docs page that lists them.
import ts from "typescript";
import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";

/** What production says instead of the message of code `code`. */
export const productionMessage = (code: number) =>
  `DocNode error ${code}: https://docukit.dev/docnode/errors#${code}`;

/**
 * Functions that make an error out of what they are given: in production,
 * they are given `""`.
 */
const MAKERS = new Set(["invalidStored", "invalid"]);

/** The error classes that DocNode throws, and which argument is the message. */
const ERRORS = new Map([
  ["Error", 0],
  ["TypeError", 0],
  ["RangeError", 0],
  ["AggregateError", 1],
]);

/** `isDev` is false where there is no `process` (see `dev.ts`). */
const DEV = 'isDev && process.env.NODE_ENV !== "production"';

/** A message as the docs show it: its text, with `${…}` where it varies. */
function messageOf(node: ts.Expression, file: ts.SourceFile) {
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node))
    return node.text;
  if (ts.isTemplateExpression(node))
    return node.templateSpans.reduce(
      (text, span) =>
        `${text}\${${codeOf(span.expression, file)}}${span.literal.text}`,
      node.head.text,
    );
  return undefined;
}

/** The code of `node` as JavaScript writes it: without `!`, as `tsc` emits. */
function codeOf(node: ts.Expression, file: ts.SourceFile) {
  const start = node.getStart(file);
  const marks: number[] = [];
  const visit = (child: ts.Node) => {
    if (ts.isNonNullExpression(child)) marks.push(child.getEnd() - 1 - start);
    ts.forEachChild(child, visit);
  };
  visit(node);
  const text = node.getText(file);
  return [...text].filter((_, i) => !marks.includes(i)).join("");
}

/** Whether a message is already for development only (a file built before). */
const isCoded = (node: ts.Expression) => ts.isConditionalExpression(node);

/** The messages of `text` (a module), and where each one is. */
function messagesIn(text: string, fileName: string) {
  const file = ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest);
  const found: {
    node: ts.Expression;
    message?: string | undefined;
    isMaker: boolean;
  }[] = [];
  const visit = (node: ts.Node) => {
    if (ts.isNewExpression(node) && ts.isIdentifier(node.expression)) {
      const name = node.expression.text;
      const index = ERRORS.get(name);
      const arg = index === undefined ? undefined : node.arguments?.[index];
      if (arg && !isCoded(arg))
        found.push({
          node: arg,
          message: messageOf(arg, file),
          isMaker: false,
        });
    }
    if (
      ts.isCallExpression(node) &&
      ts.isIdentifier(node.expression) &&
      MAKERS.has(node.expression.text) &&
      node.arguments[0] &&
      !isCoded(node.arguments[0])
    )
      found.push({ node: node.arguments[0], isMaker: true });
    ts.forEachChild(node, visit);
  };
  visit(file);
  return { file, found };
}

/**
 * `text` (a module of `dist`), with each message kept for development only.
 * `dev` is where `dev.js` is from there. It throws on a message without a code
 * in `codes`.
 */
export function codeErrors(
  text: string,
  fileName: string,
  codes: string[],
  dev = "./dev.js",
) {
  const { file, found } = messagesIn(text, fileName);
  const edits = found.map(({ node, message, isMaker }) => {
    const code = message === undefined ? -1 : codes.indexOf(message) + 1;
    if (!isMaker && code < 1)
      throw new Error(
        `${fileName}: ${node.getText(file)} has no code. Run \`pnpm --filter @docukit/docnode errors\`.`,
      );
    const production = isMaker ? '""' : JSON.stringify(productionMessage(code));
    return {
      start: node.getStart(file),
      end: node.getEnd(),
      text: `${DEV} ? ${node.getText(file)} : ${production}`,
    };
  });
  let coded = text;
  for (const edit of edits.reverse())
    coded = coded.slice(0, edit.start) + edit.text + coded.slice(edit.end);
  if (edits.length === 0) return coded;
  // At the end: a line before the code would move it from where its source map
  // says.
  const end = coded.lastIndexOf("//# sourceMappingURL=");
  const at = end < 0 ? coded.length : end;
  const line = `import { isDev } from ${JSON.stringify(dev)};\n`;
  return coded.slice(0, at) + line + coded.slice(at);
}

/** `codes` with the messages of `text` (a module of `src`) that it lacks. */
export function addCodes(text: string, fileName: string, codes: string[]) {
  const { file, found } = messagesIn(text, fileName);
  const added = [...codes];
  for (const { node, message, isMaker } of found) {
    if (isMaker) continue;
    if (message === undefined)
      throw new Error(
        `${fileName}: ${node.getText(file)} is not a string: an error code needs one.`,
      );
    if (!added.includes(message)) added.push(message);
  }
  return added;
}

/** The docs page of `codes`. */
export function docsPage(codes: string[]) {
  const items = codes.map(
    (message, i) =>
      `- <a id="${i + 1}"></a>**${i + 1}**: \`${message.replaceAll("`", "'")}\``,
  );
  return `---
title: Error Codes
description: The messages of DocNode's errors in production
---

{/* Written by \`pnpm --filter @docukit/docnode errors\`. Do not edit. */}

In production builds, DocNode throws errors with a code instead of their message, to keep your bundle small. In development, you see the whole message. \`\${…}\` stands for a value that the message names.

${items.join("\n")}
`;
}

/** The files under `dir` whose names end with `extension`. */
export function filesIn(dir: string, extension: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return filesIn(path, extension);
    return entry.name.endsWith(extension) ? [path] : [];
  });
}

const root = join(import.meta.dirname, "../packages/docnode");
const codesFile = join(root, "errors.json");
export const docsFile = join(
  root,
  "../../docs/content/docs/docnode/errors.mdx",
);

/** The codes of `text`, as `errors.json` writes them. */
export function parseCodes(text: string) {
  const codes: unknown = JSON.parse(text);
  if (!isTexts(codes))
    throw new Error("errors.json is not a list of messages.");
  return codes;
}

const isTexts = (json: unknown): json is string[] =>
  Array.isArray(json) && json.every((item) => typeof item === "string");

/** The codes in `errors.json`. */
export const readCodes = () => parseCodes(readFileSync(codesFile, "utf8"));

/** The codes of the messages in `src`, with the ones it no longer has. */
export const codesOfSource = () =>
  filesIn(join(root, "src"), ".ts").reduce(
    (codes, path) => addCodes(readFileSync(path, "utf8"), path, codes),
    readCodes(),
  );

/* v8 ignore start -- @preserve: the command, run by the build */
const command = process.argv[1]?.endsWith("docnode-error-codes.ts")
  ? process.argv[2]
  : undefined;
if (command === "build") {
  const codes = readCodes();
  const flag = join(root, "dist/src/dev.js");
  for (const path of filesIn(join(root, "dist"), ".js")) {
    const text = readFileSync(path, "utf8");
    const dev = relative(dirname(path), flag);
    writeFileSync(
      path,
      codeErrors(text, path, codes, dev.startsWith(".") ? dev : `./${dev}`),
    );
  }
} else if (command === "update") {
  const codes = codesOfSource();
  writeFileSync(codesFile, `${JSON.stringify(codes, null, 2)}\n`);
  writeFileSync(docsFile, docsPage(codes));
}
/* v8 ignore stop */
