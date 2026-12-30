# Lexical benchmark: correctness and sizes

The deterministic part of the Lexical benchmark of `bench/kevin-fair`: DocNode's Lexical
binding next to [`@lexical/y`](https://github.com/facebook/lexical/tree/main/packages/lexical-y) (Yjs 14), in Base
mode: one central server (`server.ts`) orders every batch. DocNode runs in each mode: with `crdt()` a client applies
every batch as it arrives and never rebases. The cases, the seeded random sessions and the sizes do not
depend on the machine, so they run in CI. The timings are in
[`benchmarks/lexical-fair`](../../../benchmarks/lexical-fair/README.md), which never runs in CI.

| Test                  | What                                                                                                                                                                                                                                                                                                                                |
| --------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `races.test.ts`       | In each mode, as every test below with DocNode: the 26 races of the comparison page, in both server orders                                                                                                                                                                                                                          |
| `battery.test.ts`     | The 39 cases of the research battery, in every server order (6 orders for the 3-peer cases)                                                                                                                                                                                                                                         |
| `peritext.test.ts`    | 21 concurrent-formatting cases of the Peritext suite, in both orders. Reference only: they never decide                                                                                                                                                                                                                             |
| `sizes.test.ts`       | In each mode (`ordered()` and `crdt()`): bytes per keystroke and per move, stored documents, the 10,000-edit session, the March document, bundle                                                                                                                                                                                    |
| `sessions.test.ts`    | Gerard's random sessions: 240 of the page's 1,800 in CI, all of them with `SEEDS=75`                                                                                                                                                                                                                                                |
| `histories.test.ts`   | Our 40 random histories, all in CI; `SEEDS=n` runs 1 to n                                                                                                                                                                                                                                                                           |
| `lexical-y.test.ts`   | `@lexical/y` in every case and row, and the CI seeds. Only with `BENCH_YJS=1`, never in CI                                                                                                                                                                                                                                          |
| `lexical-yjs.test.ts` | `@lexical/yjs` (Yjs 13) in the races and the battery, the size of each binding, and how many cases each one passes: of the 54 with only one reasonable result (the 50 that decide and the 4 rare ones), DocNode 45, `@lexical/yjs` 21 and `@lexical/y` 48; of the 21 of Peritext, 9, 6 and 16. Only with `BENCH_YJS=1`, never in CI |

**Cases.** An objective case (the only reasonable result is the expected one) must give it in every server order,
with every peer on the same document and no error. The others are a snapshot of peer A's document in each order,
with no target, so that a change shows in review: the Peritext cases, and the cases of `SHOWN_ONLY` in `cases.ts` (5
races and 10 battery cases: undo against a peer's edit, a convention, an accepted DocNode case, and the 4 rare
conflicts added on 2026-12-06). The objective cases DocNode fails today (`FAILS_TODAY`: two people format
overlapping text at the same time) are snapshots too, and their test fails when DocNode passes one.

**Gerard's sessions** (`sessions.ts`) are the "Randomized sessions" of Gerard's comparison page: two people make 6
seeded edits each offline, then both sync once. Documents of 1 to 50 paragraphs, two mixes of edits (typing only;
typing, Enter and bold), 75 seeds per point, both server orders: 1,800 sessions. Every session must converge and
keep every typed word exactly once. CI runs seeds 1 to 10 of each point (240 sessions, every size, mix and order).

**Random histories** (`histories.ts`) are ours, not on the page: 3 peers, 5 rounds. In a round every peer goes
offline and runs 1 to 3 seeded commands (type a unique word, delete, bold, Enter, Backspace, move a paragraph,
undo), then all sync in a seeded order. Every history must converge. The intention is a snapshot with no target:
"ok" when every typed word that was not undone is there exactly once and every undone word is gone, else the words
lost, duplicated or undone but still there.

**Sizes.** DocNode's sizes are snapshots, for each mode. `@lexical/y`'s are saved in `__snapshots__/lexical-y-sizes.json` (its
cases in `lexical-y-cases.json`). The rows that decide check that DocNode is smaller in each column where it is today:
every row except the stored document of 1,000 paragraphs (it does not decide), and the bytes of the session in `crdt()`
before gzip (0.4% more). The bundle is not a snapshot, since any change to DocNode's code changes it: it only checks that DocNode's
is smaller with its library, and that the binding alone is smaller than `@lexical/y`'s and at most 20% bigger than
`@lexical/yjs`'s (`lexical-yjs-bindings.json`).

```sh
pnpm vitest --project "node*" tests/docnode-lexical/benchmarks         # check
pnpm vitest --project "node*" tests/docnode-lexical/benchmarks -u      # a result changed on purpose: update the snapshots
BENCH_YJS=1 pnpm vitest --project "node*" tests/docnode-lexical/benchmarks -u   # measure @lexical/y again
SEEDS=75 pnpm vitest --project "node*" tests/docnode-lexical/benchmarks/sessions.test.ts    # all 1,800 sessions
SEEDS=400 pnpm vitest --project "node*" tests/docnode-lexical/benchmarks/histories.test.ts  # histories 1 to 400
```

`SEEDS` (`tests/utils/seeds.ts`) works the same in every random test of the repo: it sets how many seeds run, and
lifts the timeout. The histories after 40 only check that the peers converge, so the snapshot does not grow.
`@lexical/y` always runs the CI seeds, saved in `lexical-y-sessions.json` and `lexical-y-histories.json`.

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
| 8   | Left out: every time and memory row, and the "jumbled texts".                                                                             | Times are in `benchmarks/lexical-fair`, never in CI. The code of the jumbled texts no longer exists.                                     |
| 9   | In the session, a typed letter takes the format of the text where it is typed (`$alignSelectionFormat`).                                  | Lexical's `select()` keeps the format of the previous selection, so about 4,400 letters typed after a bold edit came out bold.           |
| 10  | `@lexical/y`'s sizes use a client id drawn as Yjs 14 draws it (53 bits), not `1`.                                                         | A real editor has a random id; id `1` made each update a few bytes smaller (the session: 542.9 KB with `1`, 662.4 KB with a real one).   |
| 11  | Gerard's sessions: CI runs seeds 1 to 10 of the 75 of each point (240 of the 1,800 sessions). `SEEDS=75` runs all of them.                | All 1,800 take about 7 s, too long for CI when the whole suite runs. 10 seeds still cover every size, mix and server order.              |
| 12  | Random histories: the intention of each seed is a snapshot of its words, not a count.                                                     | It does not decide, and a change shows which words it touches.                                                                           |
| 13  | `@lexical/y` runs the sessions and histories that CI runs for DocNode, and only with `BENCH_YJS=1`.                                       | The same sessions for both. It is slower and never decides.                                                                              |

With Lexical 0.54.0, `@lexical/y` passes one more battery case and one more Peritext case than with the nightly,
stores the March document 3 bytes smaller and grows more on each paste-and-replace (17,904 bytes after 5, instead of
14,617), and its bundle (minified / gzip) is 492,161 / 160,615 bytes instead of 349,886 / 111,609.
