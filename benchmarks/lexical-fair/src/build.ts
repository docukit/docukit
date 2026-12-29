// Bundles the measured process (child.ts) once per subject with esbuild.
// - DocNode: `@docukit/docnode` and `@docukit/docnode-lexical` resolve to the sources of the given tree (no build of the
//   tree needed), like kevin-fair's scripts/build.ts.
// - The tree's own imports of Lexical, @lexical/*, @y/y and ulid resolve as if they came from the workspace's copy of
//   the same package (packages/docnode, packages/docnode-lexical), so every subject runs the repo's Lexical, even when
//   the tree holds another one. Everything else resolves from where it is (this package, or the tests it reuses).
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";

import { build, type Plugin } from "esbuild";

export const folder = join(import.meta.dirname, "..");
const workspace = join(folder, "../..");
const SHARED = /^(lexical$|@lexical\/|@y\/y$|ulid$)/;

export type SubjectSpec =
  | { kind: "yjs"; name: "lexical-y"; label: string }
  | { kind: "yjs13"; name: "lexical-yjs"; label: string }
  | {
      kind: "docnode";
      name: string;
      label: string;
      tree: string;
      /** Documents of `mode: crdt()` (`adapters/docnode-crdt.ts`); the tree must export `crdt`. */
      crdt?: boolean;
    };

function resolvePlugin(spec: SubjectSpec): Plugin {
  return {
    name: "lexical-fair-resolve",
    setup(context) {
      context.onResolve({ filter: /^#subject$/ }, () => ({
        path: join(
          folder,
          "src/adapters",
          `${spec.kind === "docnode" && spec.crdt ? "docnode-crdt" : spec.kind}.ts`,
        ),
      }));
      context.onResolve({ filter: SHARED }, (args) => {
        if (spec.kind !== "docnode" || args.pluginData === "shared")
          return undefined;
        const inTree = relative(spec.tree, args.resolveDir).split(sep);
        if (inTree[0] !== "packages" || inTree[1] === undefined)
          return undefined;
        return context.resolve(args.path, {
          kind: args.kind,
          resolveDir: join(workspace, "packages", inTree[1]),
          pluginData: "shared",
        });
      });
      context.onResolve({ filter: /^@docukit\// }, (args) => {
        if (spec.kind !== "docnode")
          throw new Error(`${spec.name} does not use ${args.path}`);
        const match = /^@docukit\/([^/]+)(?:\/(.*))?$/.exec(args.path);
        if (match === null) throw new Error(`bad import ${args.path}`);
        const [, name, rest] = match;
        return {
          path: join(
            spec.tree,
            "packages",
            name ?? "",
            "src/exports",
            `${rest ?? "index"}.ts`,
          ),
        };
      });
    },
  };
}

/** Bundles child.ts for one subject; returns the path of the bundle. */
export async function buildSubject(spec: SubjectSpec): Promise<string> {
  const outdir = join(folder, "../node_modules/.lexical-fair", spec.name);
  mkdirSync(outdir, { recursive: true });
  await build({
    absWorkingDir: folder,
    entryPoints: { child: join(folder, "src/child.ts") },
    outdir,
    outExtension: { ".js": ".mjs" },
    bundle: true,
    format: "esm",
    platform: "node",
    target: "node22",
    logLevel: "warning",
    tsconfigRaw: "{}",
    define: { "process.env.NODE_ENV": '"production"' },
    plugins: [resolvePlugin(spec)],
    banner: {
      js: "import { createRequire as __createRequire } from 'node:module'; const require = __createRequire(import.meta.url);",
    },
  });
  return join(outdir, "child.mjs");
}

function walk(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir).sort()) {
    if (entry === "node_modules" || entry === "dist") continue;
    const path = join(dir, entry);
    if (statSync(path).isDirectory()) out.push(...walk(path));
    else out.push(path);
  }
  return out;
}

/** Hash of the measured sources of a tree (packages/docnode and packages/docnode-lexical), independent of git. */
export function hashTree(tree: string): string {
  const hash = createHash("sha256");
  for (const name of ["docnode", "docnode-lexical"]) {
    const src = join(tree, "packages", name, "src");
    for (const file of walk(src)) {
      hash.update(relative(tree, file));
      hash.update(readFileSync(file));
    }
  }
  return hash.digest("hex").slice(0, 16);
}
