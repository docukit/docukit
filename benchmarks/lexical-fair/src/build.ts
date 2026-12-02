// Bundles the measured process (child.ts) once per subject with esbuild, and measures the bundle size of each subject.
// - DocNode: `@docukit/docnode` and `@docukit/docnode-lexical` resolve to the sources of the given tree (no build of the
//   tree needed), like kevin-fair's scripts/build.ts.
// - Every import of Lexical, @lexical/*, @y/y and ulid resolves to this folder's node_modules, also from inside the
//   tree, so every subject runs the same pinned Lexical (the tree may hold its own, older one).
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { gzipSync } from "node:zlib";

import { build, type Plugin } from "esbuild";

export const folder = join(import.meta.dirname, "..");
const SHARED = /^(lexical$|@lexical\/|@y\/y$|ulid$)/;

export type SubjectSpec =
  | { kind: "yjs"; name: "lexical-y"; label: string }
  | { kind: "docnode"; name: string; label: string; tree: string };

function resolvePlugin(spec: SubjectSpec): Plugin {
  return {
    name: "lexical-fair-resolve",
    setup(context) {
      context.onResolve({ filter: /^#subject$/ }, () => ({
        path: join(folder, "src/adapters", `${spec.kind}.ts`),
      }));
      context.onResolve({ filter: SHARED }, (args) => {
        // Imports from this folder (its sources and its node_modules, where pnpm keeps transitive @lexical/*
        // packages next to their importers) already resolve to the pinned versions.
        if (args.pluginData === "shared" || args.resolveDir.startsWith(folder))
          return undefined;
        return context.resolve(args.path, {
          kind: args.kind,
          resolveDir: folder,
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
  const outdir = join(folder, "node_modules/.lexical-fair", spec.name);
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

/** Binding + its library, minified and gzip 9, Lexical excluded (as the research measured it). */
export async function bundleSize(spec: SubjectSpec) {
  const contents =
    spec.kind === "yjs"
      ? 'export { YBinding, createYDoc } from "@lexical/y"; export { Doc, applyUpdate, encodeStateAsUpdate } from "@y/y";'
      : 'export { createLexicalDocNodeConfig, syncLexicalWithDoc } from "@docukit/docnode-lexical"; export { Doc } from "@docukit/docnode";';
  const excludeLexical: Plugin = {
    name: "exclude-lexical",
    setup(context) {
      context.onResolve({ filter: /^lexical$|^@lexical\// }, (args) =>
        args.path === "@lexical/y" || args.path.startsWith("@lexical/y/")
          ? undefined
          : { path: args.path, external: true },
      );
    },
  };
  const result = await build({
    stdin: { contents, resolveDir: folder, loader: "js" },
    write: false,
    bundle: true,
    format: "esm",
    minify: true,
    platform: "browser",
    target: "es2022",
    conditions: ["production"],
    logLevel: "error",
    tsconfigRaw: "{}",
    define: { "process.env.NODE_ENV": '"production"' },
    plugins: [excludeLexical, resolvePlugin(spec)],
  });
  const bytes = result.outputFiles[0]?.contents ?? new Uint8Array();
  return { minified: bytes.length, gzip: gzipSync(bytes, { level: 9 }).length };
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
