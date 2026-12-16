import { gzipSync } from "node:zlib";
import { build } from "esbuild";

/** The packages of the bindings. Every other `@lexical/*` is Lexical. */
const BINDING =
  /^@docukit\/docnode-lexical(?:\/|$)|^@lexical\/yjs$|^@lexical\/y(?:\/|$)|^@lexical\/react\/LexicalCollaborationPlugin$/;
const LEXICAL = /^(?:lexical|react|react-dom)(?:\/|$)|^@lexical\//;
const LIBRARY = /^(?:@docukit\/docnode|ulid|yjs|lib0|@y\/y)(?:\/|$)/;

/**
 * A bundle, minified and gzip 9, without the packages of `without`: Lexical
 * and React (every app has them), and also the library of the binding when
 * only the binding counts.
 */
async function bundleSize(contents: string, without = [LEXICAL]) {
  const result = await build({
    stdin: { contents, resolveDir: import.meta.dirname, loader: "ts" },
    write: false,
    bundle: true,
    format: "esm",
    minify: true,
    platform: "browser",
    target: "es2022",
    // `vitest`: DocNode's sources, as the tests use them.
    conditions: ["vitest", "production"],
    logLevel: "error",
    define: { "process.env.NODE_ENV": '"production"' },
    plugins: [
      {
        name: "without",
        setup(context) {
          context.onResolve({ filter: /^[^./]/ }, ({ path }) =>
            !BINDING.test(path) && without.some((names) => names.test(path))
              ? { path, external: true }
              : undefined,
          );
        },
      },
    ],
  });
  const bytes = result.outputFiles[0]!.contents;
  return { raw: bytes.length, gzip: gzipSync(bytes, { level: 9 }).length };
}

export const docNodeBundle = () =>
  bundleSize(
    'export { createLexicalDocNodeConfig } from "@docukit/docnode-lexical"; export { DocNodePlugin } from "@docukit/docnode-lexical/react"; export { Doc } from "@docukit/docnode";',
  );

export const lexicalYjsBundle = () =>
  bundleSize(
    'export { CollaborationPlugin } from "@lexical/react/LexicalCollaborationPlugin"; export { Doc, applyUpdate, encodeStateAsUpdate } from "yjs";',
  );

export const lexicalYBundle = () =>
  bundleSize(
    'export { YBinding, createYDoc } from "@lexical/y"; export { Doc, applyUpdate, encodeStateAsUpdate } from "@y/y";',
  );

/**
 * Only the binding, as an app imports it: what it adds on top of its library
 * (DocNode or Yjs), Lexical and React. For
 * `@lexical/y`, the least it needs: with its extension it is 2 KB bigger.
 */
const bindingSize = (contents: string) =>
  bundleSize(contents, [LEXICAL, LIBRARY]);

export const docNodeBinding = () =>
  bindingSize(
    'export { createLexicalDocNodeConfig } from "@docukit/docnode-lexical"; export { DocNodePlugin } from "@docukit/docnode-lexical/react";',
  );

export const lexicalYjsBinding = () =>
  bindingSize(
    'export { CollaborationPlugin } from "@lexical/react/LexicalCollaborationPlugin";',
  );

export const lexicalYBinding = () =>
  bindingSize('export { YBinding, createYDoc } from "@lexical/y";');
