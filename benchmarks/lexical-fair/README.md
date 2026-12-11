# Lexical fair benchmark: timings

This folder times DocNode's Lexical binding (`packages/docnode` + `packages/docnode-lexical` of any DocuKit checkout)
next to [`@lexical/y`](https://github.com/facebook/lexical/tree/main/packages/lexical-y) (Yjs 14), with the same
Lexical and the same machine: keystrokes, load and save. Two DocNode checkouts can also be timed against each other
(BASE / NEW).

The rest of the benchmark (the races, the battery, the Peritext cases, Gerard's sessions, our random histories and
every size) does not depend on the machine, so it runs in CI:
[`tests/docnode-lexical/benchmarks`](../../tests/docnode-lexical/benchmarks/README.md). This folder never runs in CI
(time changes by ±10–20 % on shared runners), but it is part of the workspace package `benchmarks/`, so Prettier,
ESLint, tsc and Knip check it.

## What is timed

Lower is better.

| Row                                              | Definition                                                                                                                                                                                              |
| ------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Keystroke p50, 1,000 / 10,000 paragraphs         | 300 seeded keystrokes (one letter at a seeded paragraph and offset) in an editor built with the document, median. The 10,000 row has a † (see [Known measurement effects](#known-measurement-effects)). |
| The same, editor opened from the stored document | The keystrokes in an editor that loaded its own stored document (`loadReplica`, the same for both subjects), as in production.                                                                          |
| Load 10,000 paragraphs                           | Document + editor, from the stored document.                                                                                                                                                            |
| Load the March doc                               | Mean of 20 loads of the anonymized March document (`tests/docnode-lexical/benchmarks/march.json.gz`).                                                                                                   |
| Save after the session                           | Mean of 10 saves of the 1,000-paragraph document after its keystrokes and the seeded 10,000-edit session.                                                                                               |

Each round runs every subject in a fresh process per group (`doc1000`, `doc10000`, `stored1000`, `stored10000`,
`march`); each process runs the group twice without recording (warm-up, as kevin-fair's `FAIR_WARM=2`) and then once
measured. The subject order alternates between rounds. The report gives the mean ± 95 % t interval over rounds and the
paired ratio (geometric mean of the per-round ratios, with its interval; "better" / "worse" only when the whole
interval is on one side of 1).

DocNode's stored document is `doc.toJSON()` as JSON. `@lexical/y`'s is its update as a server stores it: reloaded into
a new document with `gc` on, without a live client's undo manager. DocNode's undo manager runs with
`maxUndoSteps: 100, mergeInterval: 0`; `@lexical/y`'s with `stopCapturing()` before each edit. `@lexical/y` uses client
id 1 and `selfCheck: false`.

## What changed from `bench/kevin-fair`

| Change                                                                                                                                                                     | Why                                                                                                                                                                                                         |
| -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| The correctness and sizes stages, the case catalog, `classification.ts`, the cases, the server and the bundle size are removed. `run.ts` has no `--only` and no `--seeds`. | They are the CI tests now. For BASE / NEW, run the tests on both checkouts: a case or a size that changes shows in the snapshots.                                                                           |
| Part of the workspace, with Lexical 0.54.0 and `@lexical/y` 0.54.0 (`@y/y` 14.0.0-rc.29) like the repo, instead of its own `package.json` with 0.53.1-nightly.20261030.0.  | One Lexical for the repo, its tests and this benchmark, and the repo tools check the code. A tree's own imports of Lexical, `@y/y` and `ulid` resolve to the workspace's copy of the same package.          |
| The documents, the seeded session, the editor helpers and the March document come from `tests/docnode-lexical/benchmarks` (`documents.ts`, `editing.ts`, `march.json.gz`). | One copy. The documents and the random draws are the same; the session is the corrected one (a typed letter takes the format of the text where it is typed), and the March document is the anonymized copy. |
| The adapters (`src/adapters/`) stay apart from the CI ones.                                                                                                                | The CI adapters encode every batch inside `onChange` and copy documents with `structuredClone`: that work would land inside the keystroke and load windows.                                                 |

With Lexical 0.54.0 the keystrokes are much faster for both subjects. The same `child.ts`, bundled once with each
Lexical, on the same checkout (2026-12-10, one process each, Node 26.15.0): keystroke p50 with 1,000 paragraphs 0.38 ms
(nightly) and 0.07 ms (0.54.0) for DocNode, 0.63 and 0.09 ms for `@lexical/y`; with 10,000 paragraphs 4.3 and 0.70 ms
for DocNode, 4.6 and 0.58 ms for `@lexical/y`. So times before this change are not comparable with times after it.

## Commands

Requirements: Node 26 (the scripts run as `.ts` with Node's type stripping) and `pnpm install` at the repository root.

```sh
node benchmarks/lexical-fair/run.ts .                                         # this checkout vs @lexical/y, 5 rounds
git worktree add --detach benchmarks/kevin-fair/trees/lexmain origin/main     # any ref; the folder name is the label
node benchmarks/lexical-fair/run.ts trees/lexmain --rounds 3                  # fewer timing rounds
node benchmarks/lexical-fair/run.ts --base trees/lexmain --new trees/mybranch # BASE / NEW, without @lexical/y
node benchmarks/lexical-fair/run.ts trees/lexmain --report                    # only rewrite results.md from results.json
```

A tree path is looked up from the current folder, then from `benchmarks/kevin-fair` (so `trees/<name>` works from the
repo root). A tree is not built: its `packages/docnode*/src` is bundled directly (`src/build.ts`, esbuild).

Every run takes kevin-fair's machine-wide lock (`/tmp/docukit-kevin-fair.lock`, its rule 10) for its whole length,
so it never runs next to another benchmark; a run that has to wait prints who holds the lock. Every measured process
runs with `--max-old-space-size=2048`, one at a time. One round takes about 25 s on an Apple M3 Pro with Lexical
0.54.0.

**BASE / NEW** (`--base`, `--new`) runs both trees in paired rounds (BASE and NEW one after the other in fresh
processes, alternating which goes first) and reports the ratio NEW / BASE with its 95 % interval.

### Output (`out/`, git-ignored)

| File                                              | What it is                                                                                                 |
| ------------------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| `out/<tree>/results.json`                         | Everything: meta (trees, commits, source hashes, machine state, versions), raw timing samples, per process |
| `out/<tree>/results.md`                           | The timing table and the paired ratios                                                                     |
| `out/compare-<base>-vs-<new>/results.md`, `.json` | The BASE / NEW report                                                                                      |
| `out/<tree>/raw/`                                 | The JSON of every measured process                                                                         |

## Known measurement effects

**Keystroke p50, 10,000 paragraphs, editor built in place (†).** The upstream rows build the document inside the
editor and then type into it. `@lexical/y`'s `binding.initialize()` loads by recreating every Lexical node with a
new key, so Lexical's node Map receives about 60,000 keys for 20,000 live nodes and V8 grows its hash table to
twice the size it needs. Lookups in a bigger table are shorter. Both subjects do the same number of lookups (about
160,000 per keystroke with the nightly Lexical); only the table differs. This is a measurement effect, not code. The
upstream rows stay as they are; the rows "editor opened from the stored document" add the real case.

Cross-check with the nightly Lexical (keystroke p50 in ms, 3 runs each, 10,000 paragraphs):

| Editor                                          | DocNode   | `@lexical/y` |
| ----------------------------------------------- | --------- | ------------ |
| Built in place (as the upstream row)            | 4.08–4.19 | 3.80–3.94    |
| Node Map copied to its normal size              | 4.12–4.32 | 4.27–4.36    |
| Opened from the stored document (`loadReplica`) | 4.14–4.23 | 4.31–4.36    |

With the table at its normal size DocNode was not slower; the 6.5 % gap of the built-in-place row was the table.

## Folder layout

| Path                                            | What it is                                                                            |
| ----------------------------------------------- | ------------------------------------------------------------------------------------- |
| `run.ts`                                        | The command: lock, bundles, fresh processes, paired timing rounds, report             |
| `src/child.ts`                                  | The measured process: one timing group for one subject                                |
| `src/adapters/docnode.ts`, `yjs.ts`, `types.ts` | The two subjects behind one interface (`#subject`: the bundler picks one per subject) |
| `src/build.ts`, `src/report.ts`, `src/stats.ts` | Bundling; `results.json` (its checked shape) and the Markdown reports; the statistics |

`src/adapters/docnode.ts` reads its stored JSON back with `JSON.parse` straight into `Doc.fromJSON`, inside the load
windows, with no check: an ESLint exception, pending a decision (see "Typing" in the
[kevin-fair README](../kevin-fair/README.md#typing)).
