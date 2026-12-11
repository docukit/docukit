import { gzipSync } from "node:zlib";
import { build } from "esbuild";

/**
 * The bundle of a binding and its library, minified and gzip 9, without
 * Lexical (every app has it), as the benchmark measures it.
 */
async function bundleSize(contents: string) {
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
        name: "without-lexical",
        setup(context) {
          context.onResolve({ filter: /^lexical$|^@lexical\// }, (args) =>
            /^@lexical\/y(?:\/|$)/.test(args.path)
              ? undefined
              : { path: args.path, external: true },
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
    'export { createLexicalDocNodeConfig, syncLexicalWithDoc } from "@docukit/docnode-lexical"; export { Doc } from "@docukit/docnode";',
  );

export const lexicalYBundle = () =>
  bundleSize(
    'export { YBinding, createYDoc } from "@lexical/y"; export { Doc, applyUpdate, encodeStateAsUpdate } from "@y/y";',
  );
