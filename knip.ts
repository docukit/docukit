import type { KnipConfig } from "knip";

const config: KnipConfig = {
  compilers: { mdx: true },
  ignore: [
    "packages/docnode-editor/src/**",
    "docs/source.config.ts",
    "docs/src/components/ui/**",
  ],
  // TODO: maybe I should ignore specifically for each package instead of the whole monorepo
  // Dependencies that are used in the package.json scripts
  ignoreDependencies: [
    "bun",
    "lint-staged",
    "mitata",
    "concurrently",
    "postcss",
    // Required by ESLint for TypeScript-config syntax highlighting in Node.
    "shiki",
  ],
  ignoreBinaries: ["lsof"], // used in the package.json scripts
  workspaces: {
    ".": {
      // Commands of the skills. The recorder loads the last ones in the browser by their path.
      entry: [
        ".agents/skills/*/scripts/{prepare-demo,record-demo,serve-stage}.ts",
        ".agents/skills/*/scripts/{accessibility-demo,WindowChrome/index,WindowChrome/sidebar}.ts",
      ],
      project: ["scripts/**/*.ts", ".agents/skills/*/scripts/**/*.ts"],
    },
    // `serve-stage.ts` of the `record-pr-demo` skill serves the stage.
    tests: { entry: ["stage/stage.ts", "**/*.{test,bench}.{ts,tsx}"] },
    // The benchmarks run as `node <script>.ts` (or are bundled by one), so every command is an entry.
    benchmarks: {
      entry: [
        "kevin-fair/scripts/{build,build-lib,docnodeAdapter}.ts",
        "kevin-fair/scripts/fair/{all,build-docs,child,compare,docnode-compare,docs,docs-all,docs-compare,docs-entry,docs-yjs,gc-onoff,heap-preload,ic-compare,prototype,quick-compare,quick-table,report,run,seeded-random,summary-table,warm-pilot}.ts",
        "lexical-fair/run.ts",
        "lexical-fair/src/child.ts",
        // `#subject` of child.ts: the bundler picks one adapter per subject.
        "lexical-fair/src/adapters/{docnode,yjs}.ts",
        "speed/{run,child}.ts",
      ],
      project: ["**/*.ts"],
    },
  },
  rules: {
    // Optional peer deps (e.g. react in @docukit/docnode-lexical) are
    // legitimately referenced from optional bindings.
    optionalPeerDependencies: "off",
  },
};

export default config;
