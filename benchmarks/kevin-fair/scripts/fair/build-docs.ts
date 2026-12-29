// Builds the app-shaped documents probe (docs-entry.ts) against one DocNode tree, with the same esbuild options as
// scripts/build.ts.
// usage: node build-docs.ts <tree> <out.mjs> [--crdt]
import { join, resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";

import { build } from "esbuild";

const here = dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const crdt = args.includes("--crdt");
const [tree = "", out = ""] = args.filter((a) => a !== "--crdt");
if (!out)
  throw new Error("usage: node build-docs.ts <tree> <out.mjs> [--crdt]");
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
  define: { "process.env.DOCNODE_MODE": crdt ? '"crdt"' : '"ordered"' },
  logLevel: "error",
});
console.log(out);
