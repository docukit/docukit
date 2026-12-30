import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { basename, dirname, join } from "node:path";
import type { Plugin } from "vite";
import { defineConfig, type TestProjectConfiguration } from "vitest/config";
import type { BrowserConfigOptions } from "vitest/node";
import { playwright } from "@vitest/browser-playwright";
import react from "@vitejs/plugin-react";
import type { ServerCommands } from "./tests/docsync/int/serverRegistry.js";
import type { ModeName } from "./tests/utils/modes.js";

// In development: resolve to source files for faster testing without building
// In CI: use dist files to test what actually gets published
// see https://nx.dev/docs/technologies/test-tools/vitest/guides/testing-without-building-dependencies
const resolveConfig = !process.env.CI ? { conditions: ["vitest"] } : {};

/**
 * The packages from npm that tests/compat converts from (the `-v041`
 * aliases) load their published files: their `vitest` condition points to
 * source files that npm does not have. Vitest runs them itself
 * (`server.deps.inline`), so that this also resolves the DocuKit packages
 * they import.
 */
const PUBLISHED = "/node_modules/.pnpm/@docukit+";
const publishedDocukit: Plugin = {
  name: "published-docukit",
  enforce: "pre",
  resolveId(source, importer) {
    if (!importer || !source.startsWith("@docukit/")) return null;
    const published = source.endsWith("-v041") || importer.includes(PUBLISHED);
    return published ? createRequire(importer).resolve(source) : null;
  },
  // Without their source maps, which point to the same missing files.
  load(id) {
    return id.includes(PUBLISHED) ? readFileSync(id, "utf8") : null;
  },
};

// Expose globalThis.gc() in node test workers.
process.env.NODE_OPTIONS = [process.env.NODE_OPTIONS, "--expose-gc"]
  .filter(Boolean)
  .join(" ");

// benchmarks/: timing scripts that never run as tests, and their work folders (DocuKit checkouts with tests of their own).
const browserExclude = [
  "**/.context/**",
  "**/node_modules/**",
  "**/dist/**",
  "benchmarks/**",
];

const nodeExclude = [
  "**/.context/**",
  "**/*.browser.test.ts",
  "**/*.browser.test.tsx",
  "**/*.ui.test.ts",
  "**/node_modules",
  "**/dist",
  "benchmarks/**",
];

// Tests that make no document of DocNode, or only of docsync2, which is not
// maintained: they run once, in the project `node`.
const WITHOUT_MODE = [
  "scripts/**/*.test.ts",
  ".agents/skills/**/*.test.ts",
  "tests/docnode/benchmarks/kevin/yjs.test.ts",
  "tests/docnode-lexical/benchmarks/lexical-y.test.ts",
  "tests/docsync/unit/client/queryResultReducer/**/*.test.ts",
  "tests/docsync/unit/client/reducer.test.ts",
  "tests/docsync2/**/*.test.ts",
];

/**
 * The other tests run in the two modes of DocNode, in a project each (see
 * `tests/utils/mode.ts`). A folder with the name of a mode is only of it.
 */
const inEachMode = (create: (mode: ModeName) => TestProjectConfiguration) => [
  create("ordered"),
  create("crdt"),
];
const ofTheOther = (mode: ModeName) =>
  `tests/**/${mode === "crdt" ? "ordered" : "crdt"}/**`;

const docSyncServer = (mode: ModeName) => {
  const server = globalThis.__DOCSYNC_SERVERS__?.get(mode);
  if (!server) throw new Error("DocSync test server is down");
  return server;
};

const project = (
  name: string,
  browser: boolean,
  options?: {
    mode?: ModeName;
    include?: string[];
    exclude?: string[];
    globalSetup?: string[];
    commands?: BrowserConfigOptions["commands"];
  },
): TestProjectConfiguration => ({
  extends: true, // Extends root config to include resolve.conditions
  plugins: [react()],
  test: {
    // Needed for server logs (in globalSetup) to be visible in tests
    disableConsoleIntercept: true,
    // Browser tests need more time due to Playwright startup overhead
    // This prevents false failures from browser launch timeouts
    testTimeout: 2000, // (includes Playwright launch time?)
    hookTimeout: 2000,
    ...(browser
      ? {
          include: options?.include ?? [
            "**/*.browser.test.ts",
            "**/*.browser.test.tsx",
          ],
          exclude: options?.exclude ?? browserExclude,
        }
      : {
          ...(options?.include ? { include: options.include } : {}),
          exclude: options?.exclude ?? nodeExclude,
        }),
    ...(options?.mode ? { provide: { mode: options.mode } } : {}),
    ...(options?.globalSetup ? { globalSetup: options.globalSetup } : {}),
    benchmark: { include: ["**/*browser.bench.ts"] },
    name,
    browser: {
      screenshotFailures: false,
      headless: true,
      enabled: browser,
      provider: playwright({
        launchOptions: { args: ["--js-flags=--expose-gc"] },
      }),
      instances: [{ browser: "chromium" }],
      ...(options?.commands ? { commands: options.commands } : {}),
    },
  },
});

export default defineConfig({
  plugins: [publishedDocukit],
  resolve: resolveConfig,
  // SSR mode is used by Vitest for Node environment tests
  ssr: { resolve: resolveConfig },
  test: {
    server: { deps: { inline: [/\/node_modules\/\.pnpm\/@docukit\+/] } },
    // Global timeouts - prevent tests from hanging indefinitely
    // Node tests should be fast (2s max)
    testTimeout: 2000, // 2 seconds max per test
    hookTimeout: 2000, // 2 seconds max per hook (beforeAll, afterEach, etc)
    // Defaults for expect.poll() – interval ms between attempts, timeout ms total
    expect: { poll: { interval: 5, timeout: 1000 } },
    coverage: {
      reportsDirectory: ".test-results/vitest",
      reporter: ["text", "html"],
      exclude: [
        "**/.context/**",
        "**/node_modules/**",
        "**/tests/**",
        "**/*.d.ts",
        "**/*.test.ts",
        "**/*.spec.ts",
      ],
    },
    // Each mode has its own snapshots: the ones of `crdt()` in a folder.
    resolveSnapshotPath: (path, extension, context) =>
      join(
        dirname(path),
        "__snapshots__",
        context.config.name?.endsWith("-crdt") ? "crdt" : "",
        basename(path) + extension,
      ),
    projects: [
      project("node", false, { include: WITHOUT_MODE, exclude: nodeExclude }),
      ...inEachMode((mode) =>
        project(`node-${mode}`, false, {
          mode,
          exclude: [...nodeExclude, ...WITHOUT_MODE, ofTheOther(mode)],
        }),
      ),
      ...inEachMode((mode) =>
        project(`browser-${mode}`, true, {
          mode,
          exclude: [
            ...browserExclude,
            ofTheOther(mode),
            "tests/docsync2/**",
            "tests/docsync2-react/**",
          ],
          globalSetup: ["./tests/docsync/int/globalSetup.ts"],
          commands: {
            deleteServerDoc: (_context, docId: string) =>
              docSyncServer(mode).deleteDoc(docId),
            forgetServerDoc: (_context, docId: string) =>
              docSyncServer(mode).forgetDoc(docId),
            editServerDocDuringDeletion: (
              _context,
              ...edit: Parameters<ServerCommands["editDuringDeletion"]>
            ) => docSyncServer(mode).editDuringDeletion(...edit),
            // A server a single test owns, so restarting it disturbs no other.
            startDocSyncServer: (_context, storageOf?: number) =>
              docSyncServer(mode).ownServers.start(storageOf),
            restartDocSyncServer: (_context, port: number) =>
              docSyncServer(mode).ownServers.restart(port),
            revokeDocSyncUser: (_context, port: number, userId: string) =>
              docSyncServer(mode).ownServers.revoke(port, userId),
            stopDocSyncServer: (_context, port: number) =>
              docSyncServer(mode).ownServers.stop(port),
          },
        }),
      ),
      // `docsync2-react` takes a document of the tests of `docsync-react`.
      project("browser-docsync2", true, {
        mode: "ordered",
        include: [
          "tests/docsync2/**/*.browser.test.ts",
          "tests/docsync2/**/*.browser.test.tsx",
          "tests/docsync2-react/**/*.browser.test.ts",
          "tests/docsync2-react/**/*.browser.test.tsx",
        ],
        globalSetup: ["./tests/docsync2/int/globalSetup.ts"],
      }),
    ],
  },
});
