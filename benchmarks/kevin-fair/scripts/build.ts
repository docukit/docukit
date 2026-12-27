// Bundles one DocNode tree with an entry (usually the crdt-benchmarks adapter) into a single ESM file.
// usage: node scripts/build.ts <tree> <entry> <out.mjs> [--crdt]
//   <tree>: a DocuKit checkout (for example a git worktree in trees/<name>); "@docukit/docnode" resolves to its
//   packages/docnode/src/exports/index.ts, so no build of the tree is needed.
//   --crdt: the documents use `mode: crdt()` instead of `ordered()`; the tree must export `crdt`.
import { join, resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";

import { build } from "esbuild";

const here = dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const crdt = args.includes("--crdt");
const [tree = "", entry = "", out = ""] = args.filter((a) => a !== "--crdt");
if (!out)
  throw new Error(
    "usage: node scripts/build.ts <tree> <entry> <out.mjs> [--crdt]",
  );
await build({
  entryPoints: [entry],
  outfile: out,
  bundle: true,
  format: "esm",
  platform: "node",
  target: "node22",
  alias: {
    "@docukit/docnode": join(
      resolve(tree),
      "packages/docnode/src/exports/index.ts",
    ),
  },
  // DocNode's runtime dependency (ulid) for a tree with no node_modules: the workspace's copy.
  nodePaths: [resolve(here, "../../../packages/docnode/node_modules")],
  define: { "process.env.DOCNODE_MODE": crdt ? '"crdt"' : '"ordered"' },
  logLevel: "error",
  tsconfigRaw: "{}",
  minify: false,
});
console.log(out);
