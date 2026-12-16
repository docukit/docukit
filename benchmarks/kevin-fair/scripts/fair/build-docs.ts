// Builds the app-shaped documents probe (docs-entry.ts) against one DocNode tree, with the same esbuild options as
// scripts/build.ts.
// usage: node build-docs.ts <tree> <out.mjs>
import { join, resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";

import { build } from "esbuild";

const here = dirname(fileURLToPath(import.meta.url));
const [tree = "", out = ""] = process.argv.slice(2);
if (!out) throw new Error("usage: node build-docs.ts <tree> <out.mjs>");
await build({
  entryPoints: [resolve(here, "docs-entry.ts")],
  outfile: out,
  bundle: true,
  format: "esm",
  platform: "node",
  target: "node22",
  alias: {
    "@docukit/docnode": join(tree, "packages/docnode/src/exports/index.ts"),
  },
  // DocNode's runtime dependency (ulid) for a tree with no node_modules: the workspace's copy.
  nodePaths: [resolve(here, "../../../../packages/docnode/node_modules")],
  tsconfigRaw: "{}",
  logLevel: "error",
});
console.log(out);
