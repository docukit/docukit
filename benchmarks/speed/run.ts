// The speed and memory of DocNode (this checkout) next to Yjs 13, in the two documents of the 0.5 blog post. See
// README.md.
//
//   node benchmarks/speed/run.ts [rounds]     default 5 rounds
import { execFileSync } from "node:child_process";
import { join } from "node:path";

import { build } from "esbuild";
import * as v from "valibot";

const LIBRARIES = ["docnode", "yjs"] as const;
const Run = v.record(v.string(), v.record(v.string(), v.number()));

const rounds = Number(process.argv[2] ?? 5);
if (!(rounds > 0)) throw new Error("the number of rounds is not valid");

const outfile = join(import.meta.dirname, "../node_modules/.speed/child.mjs");
await build({
  entryPoints: [join(import.meta.dirname, "child.ts")],
  outfile,
  bundle: true,
  format: "esm",
  platform: "node",
  target: "node22",
  logLevel: "warning",
  // `vitest`: DocNode's sources, so there is nothing to build first.
  conditions: ["vitest", "production"],
  define: { "process.env.NODE_ENV": '"production"' },
});

const trace = join(
  import.meta.dirname,
  "../../tests/docnode/benchmarks/kevin/automerge-paper.json.gz",
);
const measure = (library: (typeof LIBRARIES)[number]) =>
  v.parse(
    Run,
    JSON.parse(
      execFileSync(
        process.execPath,
        ["--no-warnings", "--expose-gc", outfile, library, trace],
        { encoding: "utf8" },
      ),
    ),
  );

const runs = LIBRARIES.map((library) => ({
  library,
  results: [measure(library)],
}));
for (let round = 1; round < rounds; round++)
  for (const { library, results } of runs) results.push(measure(library));

const median = (values: number[]) =>
  values.sort((a, b) => a - b)[Math.floor(values.length / 2)] ?? Number.NaN;

const [first] = runs[0]!.results;
for (const [name, columns] of Object.entries(first!)) {
  console.log(`\n${name} (median of ${rounds})`);
  console.table(
    Object.fromEntries(
      Object.keys(columns).map((column) => {
        const [docnode, yjs] = runs.map(({ results }) =>
          median(results.map((result) => result[name]?.[column] ?? Number.NaN)),
        );
        const round = (value: number) => Number(value.toPrecision(3));
        return [
          column,
          {
            docnode: round(docnode!),
            yjs: round(yjs!),
            "yjs / docnode": round(yjs! / docnode!),
          },
        ];
      }),
    ),
  );
}
