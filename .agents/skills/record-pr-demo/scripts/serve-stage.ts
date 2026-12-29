import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { createServer, type Plugin } from "vite";

const HELP = `Serves two or more people who edit one Lexical document, to record a PR demo.

  node .agents/skills/record-pr-demo/scripts/serve-stage.ts --demo /tmp/demo.ts [--ref origin/main] [--port 4501]

  --demo PATH   Module with the people and the document (see references/stage.md)
  --ref REF     Git ref whose packages run. The working tree without it
  --port PORT   Default 4501`;

const repo = fileURLToPath(new URL("../../../../", import.meta.url));

const { values } = parseArgs({
  options: {
    demo: { type: "string" },
    ref: { type: "string" },
    port: { type: "string", default: "4501" },
    help: { type: "boolean" },
  },
});
if (values.help || !values.demo) {
  console.log(HELP);
  process.exit(values.help ? 0 : 1);
}
const demo = path.resolve(values.demo);
const root = values.ref === undefined ? repo : checkout(values.ref);

/** The folder with the source of the packages at `ref`. Nothing to install. */
function checkout(ref: string) {
  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd: repo, maxBuffer: 2 ** 30 });
  const commit = git("rev-parse", "--verify", `${ref}^{commit}`)
    .toString()
    .trim();
  const folder = path.join(repo, ".test-results/pr-demo", commit);
  if (!existsSync(folder)) {
    const source = git("archive", commit, "packages");
    mkdirSync(folder, { recursive: true });
    execFileSync("tar", ["-x", "-C", folder], { input: source });
  }
  return folder;
}

/**
 * `@docukit/*` is the source of the packages at `--ref`. The packages that it
 * imports are the installed ones: its own copy has no `node_modules`.
 */
const packages: Plugin = {
  name: "docukit-stage",
  enforce: "pre",
  resolveId(source, importer) {
    if (source === "virtual:demo") return demo;
    const own = /^@docukit\/([\w-]+)(?:\/([\w-]+))?$/.exec(source);
    if (own) {
      const [, name = "", entry = "index"] = own;
      return path.join(root, "packages", name, "src/exports", `${entry}.ts`);
    }
    if (!importer || /^[./\0]|^virtual:/.test(source)) return null;
    const from = importer.startsWith(`${root}/packages/`)
      ? importer.replace(root, repo)
      : importer.includes("/node_modules/")
        ? importer
        : // The stage and the demo: `tests` has every package of Lexical.
          path.join(repo, "tests/package.json");
    return this.resolve(source, from, { skipSelf: true });
  },
};

const server = await createServer({
  configFile: false,
  root: path.join(repo, "tests/stage"),
  cacheDir: path.join(repo, ".test-results/pr-demo/vite"),
  plugins: [packages],
  // One copy of Lexical for the stage, the demo and the packages.
  optimizeDeps: { noDiscovery: true },
  server: {
    host: "localhost",
    port: Number(values.port),
    strictPort: true,
    hmr: false,
    fs: { allow: [repo, path.dirname(demo)] },
  },
});
await server.listen();
console.log(
  `http://localhost:${values.port} runs ${values.ref ?? "the working tree"}`,
);
