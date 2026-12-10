# Lexical benchmark: correctness and sizes

The deterministic part of the Lexical benchmark of `bench/kevin-fair` (`benchmarks/lexical-fair`): DocNode's Lexical
binding next to [`@lexical/y`](https://github.com/facebook/lexical/tree/main/packages/lexical-y) (Yjs 14), in Base
mode: one central server (`server.ts`) orders every batch. The cases and the sizes do not depend on the machine, so
they run in CI. Times, memory and the seeded random sessions are not here.

| Test                | What                                                                                                    |
| ------------------- | ------------------------------------------------------------------------------------------------------- |
| `races.test.ts`     | The 26 races of the comparison page, in both server orders                                              |
| `battery.test.ts`   | The 39 cases of the research battery, in every server order (6 orders for the 3-peer cases)             |
| `peritext.test.ts`  | 21 concurrent-formatting cases of the Peritext suite, in both orders. Reference only: they never decide |
| `sizes.test.ts`     | Bytes per keystroke and per move, stored documents, the 10,000-edit session, the March document, bundle |
| `lexical-y.test.ts` | `@lexical/y` in every case and row. Only with `BENCH_YJS=1`, never in CI                                |

**Cases.** An objective case (the only reasonable result is the expected one) must give it in every server order,
with every peer on the same document and no error. The others are a snapshot of peer A's document in each order,
with no target, so that a change shows in review: the Peritext cases, and the cases of `SHOWN_ONLY` in `cases.ts` (5
races and 10 battery cases: undo against a peer's edit, a convention, an accepted DocNode case, and the 4 rare
conflicts added on 2026-12-06). The objective cases DocNode fails today (`FAILS_TODAY`: two people format
overlapping text at the same time) are snapshots too, and their test fails when DocNode passes one.

**Sizes.** DocNode's sizes are snapshots. `@lexical/y`'s are saved in `__snapshots__/lexical-y-sizes.json` (its
cases in `lexical-y-cases.json`). The rows that decide check that DocNode is smaller in each column where it is today:
every row except the stored document of 1,000 paragraphs (it does not decide). The bundle is not a snapshot, since any change to DocNode's code changes it: it only checks that DocNode's
is smaller.

```sh
pnpm vitest --project node tests/docnode-lexical/benchmarks         # check
pnpm vitest --project node tests/docnode-lexical/benchmarks -u      # a result changed on purpose: update the snapshots
BENCH_YJS=1 pnpm vitest --project node tests/docnode-lexical/benchmarks -u   # measure @lexical/y again
```

`@lexical/y` takes about 7 s for the sizes, so it runs only on demand: measure it again when Lexical or Yjs changes.
Vitest writes the files at the end of the run, so when they are new, run it twice.

## What changed from the benchmark

The cases, their expectations, the documents and the edits are the benchmark's. What changed, and why:

| #   | Change                                                                                                                                    | Why                                                                                                                                      |
| --- | ----------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | Lexical 0.54.0 and `@lexical/y` 0.54.0 (with `@y/y` 14.0.0-rc.29), instead of 0.53.1-nightly.20261030.0.                                  | The versions the repo uses. `@lexical/y` 0.54.0 needs `onStatus` (here `null`), and gives a few different bytes and results (see below). |
| 2   | Peritext decides nothing: all 21 cases are snapshots.                                                                                     | The milestone page lists them as reference. The benchmark's `classification.ts` counted 11 of them as objective.                         |
| 3   | Objective cases that DocNode fails today are snapshots (`FAILS_TODAY`).                                                                   | So CI passes and a change still shows. Their test fails when DocNode passes one.                                                         |
| 4   | Seeded ids with `withSeededIds` (`tests/docnode/benchmarks/kevin/seeded.ts`) around each measurement, instead of a seeded process.        | The same bytes in every run. Raw bytes are the benchmark's; gzip differs by a few bytes, since the ids have other letters.               |
| 5   | The 10,000-edit session runs in 10 tests of 1,000 edits.                                                                                  | It takes 2.5 s, 6 s with coverage: one test would pass 8 s when the whole suite runs.                                                    |
| 6   | The March document is an anonymized copy of a real 81-paragraph document: same structure and text lengths, other words (`march.json.gz`). | The real one is private. DocNode's raw bytes are the same as with the real one; gzip is smaller, since the words differ.                 |
| 7   | The bundle uses the esbuild of the workspace (0.27.2), with Lexical left out but `@lexical/y`, as the benchmark.                          | No other bundler is needed.                                                                                                              |
| 8   | Left out: Gerard's 1,800 random sessions, the 40 random histories, every time and memory row.                                             | Random sessions and times come in later PRs.                                                                                             |
| 9   | In the session, a typed letter takes the format of the text where it is typed (`$alignSelectionFormat`).                                  | Lexical's `select()` keeps the format of the previous selection, so about 4,400 letters typed after a bold edit came out bold.           |
| 10  | `@lexical/y`'s sizes use a client id drawn as Yjs 14 draws it (53 bits), not `1`.                                                         | A real editor has a random id; id `1` made each update a few bytes smaller (the session: 542.9 KB with `1`, 662.4 KB with a real one).   |

With Lexical 0.54.0, `@lexical/y` passes one more battery case and one more Peritext case than with the nightly,
stores the March document 3 bytes smaller and grows more on each paste-and-replace (17,904 bytes after 5, instead of
14,617), and its bundle (minified / gzip) is 492,161 / 160,615 bytes instead of 349,886 / 111,609.
