# Lexical fair benchmark

This folder runs DocNode's Lexical binding (`packages/docnode` + `packages/docnode-lexical` of any git ref) next to
[`@lexical/y`](https://github.com/facebook/lexical/tree/main/packages/lexical-y) (Yjs 14), with the same Lexical, the
same cases and the same machine. It answers two questions:

1. **Does the merge keep what people meant?** 26 races, 39 adversarial cases, 21 Peritext formatting cases and 40 seeded random histories, each with
   the final document of every subject in every server order.
2. **What does it cost?** Bytes on the wire and in storage (exact), and keystroke, load and save times.

It is a port of the research harness that produced the "Benchmark de Lexical de marzo" table (the race scoreboard and
`fair-comparison`), cut down to Base mode: one central server orders every batch. It is not part of the workspace, the
build, lint, typecheck or CI (see [Not checked by the repo tools](#not-checked-by-the-repo-tools)).

## What is measured

**Correctness** (`src/cases/`, one fresh process per subject):

| Suite                   | Cases | Pass rule                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| ----------------------- | ----- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Races (`races/*`)       | 26    | The races of the published comparison page (18 from Lexical's `Races.test.ts`, 8 extra). Page rule: a race counts only if peer A's document matches the page's expected result in **both** server orders; `delete paragraph ‖ type in it` counts for nobody.                                                                                                                                                                                       |
| Battery (`battery/*`)   | 39    | The research battery (the union of four research suites, expectations fixed before anything ran), without its 7 direct-delivery cases, and 4 rare conflicts added on 2026-12-06 (two Enters, a format against Enter or Backspace, two formats), which are subjective: shown, never counted. Pass = matches the expected result in **every** server order, every peer has the same document, no error.                                              |
| Peritext (`peritext/*`) | 21    | Concurrent formatting cases of the Peritext test suite, run as Lexical editor commands (see [Peritext cases](#peritext-cases)). Pass = matches the expected result in **every** server order, every peer has the same document, no error.                                                                                                                                                                                                          |
| Gerard's sessions       | 1,800 | The "Randomized sessions" of the published comparison page (`src/cases/sessions.ts`): 2 people make 6 seeded edits each offline, then sync once; 1 to 50 paragraphs, typing only or typing, Enter and bold, both server orders. Objective: every session converges and every typed word is kept (in the document exactly once). The page gives no seeds and no mix, so the edits are ours.                                                         |
| Random histories        | 40    | Seeds 1–40. 3 peers, 5 rounds; each round every peer goes offline, runs 1–3 seeded commands (type a unique word, delete, bold, Enter, Backspace, move a paragraph, undo), then all sync in a seeded order. Ours, not on the page. Converging is an objective; the rest is shown and not counted (owner rule, 2026-12-06): intention respected (every typed word that was not undone is there exactly once, every undone word is gone), words lost. |

Every case runs in every server order: A first and B first (all 6 orders for the 3-peer cases). The report keeps
peer A's final document for each order, so a human can judge it.

**Sizes** (exact; one process per subject, `--import` of kevin-fair's `seeded-random.ts`, so DocNode's ids are the
same in every run):

| Row                              | Definition                                                                                                                                                                           |
| -------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Bytes per keystroke              | 20 paragraphs of 20 / 200 / 2,000 letters, one letter typed in the middle of each: raw median, and gzip of the 20-keystroke stream ÷ 20                                              |
| Bytes of the 10,000-edit session | A seeded session (60 % type, 25 % delete, 10 % bold, 3 % Enter, 2 % Backspace) on a 1,000-paragraph document, after its 300 keystroke samples: raw sum, and gzip of the whole stream |
| Stored doc                       | 1,000 and 10,000 seeded paragraphs; the 1,000-paragraph document after the session                                                                                                   |
| March doc                        | The real 81-paragraph document of the March report, pasted; then after 5 paste-and-replace of the same content                                                                       |
| Bytes to move a paragraph        | 11 seeded moves in a 50-paragraph document: raw median, and gzip of the 11-move stream ÷ 11                                                                                          |
| Bundle                           | Binding + its library, minified and gzip 9, Lexical excluded                                                                                                                         |

DocNode's bytes are the JSON it stores (`doc.toJSON()`) and sends (the operations of one transaction). Yjs's bytes
are its binary update; its stored document is the document as a server stores it: reloaded into a new document with
`gc` on, without a live client's undo manager (which keeps deleted items while they are on its stack).

**Timings** (lower is better): keystroke p50 with 1,000 and 10,000 paragraphs (300 seeded keystrokes, median; the
10,000 row has a † for a Map-size effect, see [Known measurement effects](#known-measurement-effects)), the same
two rows with the editor opened from its own stored document (`loadReplica`, same for both subjects), load
of 10,000 paragraphs (document + editor), load of the March doc (mean of 20 loads), save after the session (mean of 10
saves). Each round runs every subject in a fresh process per group (`doc1000`, `doc10000`, `march`); each process
runs the group twice without recording (warm-up, as kevin-fair's `FAIR_WARM=2`) and then once measured. The subject
order alternates between rounds. The report gives the mean ± 95 % t interval over rounds and the paired ratio
(geometric mean of the per-round ratios, with its interval; "better" / "worse" only when the whole interval is on one
side of 1).

## How delivery works

There is no DocSync, no socket and no IndexedDB. `src/server.ts` is a minimal server in the same process, the same
for every subject; it stores batches and forwards them, and never looks inside one:

- Each client applies its own edits at once and queues the batches they produce (one batch per transaction).
- After every step, an online client sends its queue. The server numbers each batch (that is the **server order**)
  and forwards it to every online client.
- `offline` stops sending and receiving. `sync` connects the peers in the case's order: each one sends its queue
  first (so its batches get numbers after everything it missed), then reads what it missed in order; its own batches
  come back as acks.
- **DocNode**: a foreign batch is applied as is when the client has no own batch the server has not confirmed yet.
  Otherwise the client **rebases**: it rebuilds the document from its confirmed snapshot (the server's state), applies
  the server's batches up to the foreign one, keeps that as its new confirmed snapshot, applies its own pending batches
  again, moves the undo history to the new document and binds the editor to it. This is what DocSync does when a sync
  response brings server operations while local operations are pending (`replaceDoc`, with `exportHistory` /
  `importHistory`), and the model of kevin-fair's `scripts/docnodeAdapter.ts`.
- **@lexical/y**: every Yjs update is one batch; foreign updates are applied in server order (`Y.applyUpdate`). Yjs
  needs no rebase. Fixed client ids (A=1, B=2, C=3), `gc` off in the sessions (the default of Lexical's own lexical-y
  test harness, and what the research did), self-check off.

Same Lexical for everyone: `0.53.1-nightly.20261030.0` (all `@lexical/*` and `@lexical/y` too) with `@y/y`
`14.0.0-rc.29`, pinned in `package.json`. The bundler (`src/build.ts`) resolves every import of Lexical, `@lexical/*`,
`@y/y` and `ulid` to this folder, also from inside the DocNode tree (which may hold its own, older Lexical). DocNode's
undo manager runs with `maxUndoSteps: 100, mergeInterval: 0`; @lexical/y's with `stopCapturing()` before each edit, so
every edit is one undo step on both sides.

## What was dropped, and why

| Dropped                                                                                                                                                                                                                        | Why                                                                                                                                                                                                           |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| The research prototypes (base, Eg-walker, labels, hybrid) and ywasm / Loro / Automerge / diamond-types columns                                                                                                                 | Not DocNode trees; the last four have no Lexical binding.                                                                                                                                                     |
| The 7 direct-delivery battery cases (the same batch twice, own batches in reverse, shuffled and duplicated batches, a delete that arrives before its insert, two replicas that receive concurrent batches in different orders) | They test P2P delivery. In Base mode the server gives every client one order and no duplicates.                                                                                                               |
| The "random histories without a server" rows (shuffled and duplicated delivery)                                                                                                                                                | Same reason.                                                                                                                                                                                                  |
| DocSync's real client and server, `fake-indexeddb`, debounce                                                                                                                                                                   | Base mode needs only the order. The real stack added timing waits, a consolidation bug at 100+ operations (the research had to run its long offline case by direct delivery) and noise that is not the merge. |
| "Bytes per letter with DocSync batches" and the "worst-case leftovers" churn row                                                                                                                                               | Not in the requested list; the first one measured DocSync's batching, not the binding.                                                                                                                        |
| 10 of the 31 Peritext cases (2, 8–15, 24)                                                                                                                                                                                      | One user only: they test Lexical's own behavior, not merging. See [Peritext cases](#peritext-cases).                                                                                                          |

The long offline case (2,000 edits by A while B is offline) now runs through the same server as every other case, in
both orders. The research ran it by direct delivery, A first only.

## Peritext cases

21 of the 31 cases of the Peritext test suite ([inkandswitch/peritext](https://github.com/inkandswitch/peritext)) are in
`src/cases/peritext-cases.json` (the fields are unchanged: title, initial text, pre-ops, the two users' operations, the
expected spans, tie-break flag), so the run needs nothing outside this repo. `src/cases/peritext.ts` turns each one into
Lexical editor commands, as the research did: an insert keeps the format of the left TextNode (as typing after a
letter), `addMark` / `removeMark` become `formatText` (bold, italic), `$toggleLink` and `$wrapSelectionInMarkNode`
(comment). The expected results are the Peritext repo's, unchanged. Where Peritext itself decides only by a tie-break
between operation ids (bold against unbold, two inserts in the same place, two overlapping links), either winner is
accepted, for every subject.

Left out: cases 2, 8, 9, 10, 11, 12, 13, 14, 15 and 24 (1-based, in the order of the Peritext suite). They have one
user only (no concurrent edit), so they test Lexical's own formatting behavior, not merging.

Classification of the 21: 11 objective (1, 3, 5, 6, 7, 20, 23, 25, 26, 27, 28) and 10 subjective (4, 16, 17, 18, 19, 21,
22, 29, 30, 31). Case 22 is the accepted DocNode case (text typed inside a range another user deletes is lost); the
others are conventions of where text typed at a format boundary goes, or an arbitrary winner between two links.

## Commands

Requirements: Node 26 (the scripts run as `.ts` with Node's type stripping), pnpm, and kevin-fair's folder next to
this one (the machine lock and the seeded id sources are reused from `../kevin-fair/scripts/fair/`).

```sh
cd benchmarks/lexical-fair
pnpm install --ignore-workspace          # its own lockfile; never joins the repo's workspace
cd ../..
git fetch origin main
git worktree add --detach benchmarks/kevin-fair/trees/lexmain origin/main      # any ref; the folder name is the label
node benchmarks/lexical-fair/run.ts trees/lexmain                              # correctness + sizes + timings, vs @lexical/y
node benchmarks/lexical-fair/run.ts trees/lexmain --only correctness           # or sizes, timings, a comma list; the other saved stages are kept
node benchmarks/lexical-fair/run.ts trees/lexmain --seeds 10 --rounds 3        # fewer random seeds / timing rounds
node benchmarks/lexical-fair/run.ts --base trees/lexmain --new trees/mybranch  # BASE / NEW, without @lexical/y
node benchmarks/lexical-fair/run.ts trees/lexmain --report                     # only rewrite the reports (after editing classification.ts)
```

A tree path is looked up from the current folder, then from `benchmarks/kevin-fair` (so `trees/<name>` works from the
repo root). A tree is not built: its `packages/docnode*/src` is bundled directly. The March document is read by path,
never copied: `LEXICAL_FAIR_MARCH=<path to editorState-min.json>`, default
`~/Documents/git/DocuKit/docnode-yjs-bench/src/data/editorState-min.json`; without it the March rows say "fixture missing".

Every run takes kevin-fair's machine-wide lock (`/tmp/docukit-kevin-fair.lock`, its rule 10) for its whole length,
so it never runs next to another benchmark; a run that has to wait prints who holds the lock. Every measured process
runs with `--max-old-space-size=2048`, one at a time.

| Stage       | Time (Apple M3 Pro)                       |
| ----------- | ----------------------------------------- |
| Build       | < 1 s                                     |
| Correctness | ~1.5 s per subject (40 seeds)             |
| Sizes       | ~20 s per subject                         |
| Timings     | ~2 min 20 s per round (5 rounds: ~12 min) |

**BASE / NEW** (`--base`, `--new`) runs both trees and reports: the correctness totals of each, every case and order
that is newly passing or NEWLY FAILING (with both final documents), size deltas, and timings in paired rounds (BASE and
NEW one after the other in fresh processes, alternating which goes first; ratio NEW / BASE with its 95 % interval).

### Output (`out/`, git-ignored)

| File                                                            | What it is                                                                                                                                                         |
| --------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `out/<tree>/results.json`                                       | Everything: meta (trees, commits, source hashes, machine state, versions), per-case outcomes, random seeds, sizes, bundle, raw timing samples and per-process load |
| `out/<tree>/results.md`                                         | Summary table, classification totals, failing objective cases first, every case, random seeds                                                                      |
| `out/<tree>/lexical-cases.md`, copied to `out/lexical-cases.md` | The case catalog: per case its id, suite, what the peers do, the steps, the expected result, and each subject's final document in each order                       |
| `out/compare-<base>-vs-<new>/results.md`, `.json`               | The BASE / NEW report                                                                                                                                              |
| `out/<tree>/raw/`                                               | The JSON of every measured process                                                                                                                                 |

### Classification

`classification.ts` maps every case id to `{ kind, why }`:

- `objective`: the expected result is the only reasonable one. Counted as pass / fail.
- `subjective`: more than one result is reasonable. Shown, never counted.
- `not-base`: does not apply to Base mode. Shown, never counted.

The report prints "objective: X/Y pass" per subject and lists the failing objective cases first. A case id missing from
the file counts as objective, with a warning. The race page's own rule (X/26) is reported separately, unchanged.

## Baseline

`node benchmarks/lexical-fair/run.ts trees/lexmain` on 2026-12-02, main at `332bf6b1` (#165), Node 26.14.0, Apple
M3 Pro, load average ~4 (below the core count in every process), thermal state clean. 5 timing rounds. Whole run:
12 min (build 0.3 s, correctness 3 s, sizes 44 s, timings 11 min). Full output: `out/lexmain/results.md`.

| Row                                                                 | `@lexical/y`          | DocNode main                       |
| ------------------------------------------------------------------- | --------------------- | ---------------------------------- |
| Objective cases (`classification.ts`, of 61)                        | **53/61**             | 15/61                              |
| Races (page rule, of 26)                                            | **22/26**             | 6/26                               |
| Battery: pass in every order (of 35)                                | **26/35**             | 9/35                               |
| Battery: converge in every order                                    | 35/35                 | 35/35                              |
| Peritext: pass in every order (of 21)                               | **15/21**             | 3/21                               |
| Peritext: objective cases (of 11)                                   | **10/11**             | 3/11                               |
| Random histories: converge (of 40)                                  | 40/40                 | 40/40                              |
| Random histories: intention respected (of 40)                       | **38/40**             | 0/40                               |
| Random histories: words lost / duplicated (of 401 typed)            | **0 / 3**             | 101 / 13                           |
| Bytes per keystroke, 200 letters (raw median / gzip of stream ÷ 20) | **28 B / 11 B**       | 313 B / 83 B                       |
| Bytes of the 10,000-edit session (raw / gzip)                       | **543 KB / 153 KB**   | 6,458 KB / 1,189 KB                |
| Stored doc, 10,000 paragraphs (raw / gzip)                          | **2,582 KB** / 669 KB | 4,301 KB / **618 KB**              |
| Stored doc after the session (raw / gzip)                           | **894 KB** / 271 KB   | 1,380 KB / **121 KB**              |
| March doc, stored (raw / gzip)                                      | **11.8 KB** / 5,583 B | 26.7 KB / **4,797 B**              |
| March doc after 5 paste-and-replace (raw / gzip)                    | **14.3 KB** / 6,425 B | 26.7 KB / **4,799 B**              |
| Bytes to move a paragraph (raw median / gzip ÷ 11)                  | 303 B / 111 B         | **32 B / 21 B**                    |
| Bundle (minified / gzip)                                            | 342 KB / 109 KB       | **62 KB / 22 KB**                  |
| Keystroke p50, 1,000 paragraphs                                     | **0.42 ± 0.02 ms**    | 0.54 ± 0.04 ms (+30 %, worse)      |
| Keystroke p50, 10,000 paragraphs                                    | **4.06 ± 0.13 ms**    | 6.47 ± 0.24 ms (+60 %, worse)      |
| Load 10,000 paragraphs                                              | 62.3 ± 7.5 ms         | 53.6 ± 7.7 ms (−14 %, no verdict)  |
| Load the March doc                                                  | 0.69 ± 0.01 ms        | **0.52 ± 0.01 ms** (−24 %, better) |
| Save after the session                                              | 32.3 ± 1.6 ms         | **4.08 ± 0.46 ms** (−87 %, better) |

Peritext: DocNode main passes cases 5, 6 and 7 (bold against unbold on one range) and fails the other 18; every
case converges and none throws. `@lexical/y` fails five cases that are
subjective (16–19: text typed at a bold boundary that the other user changes; 30: two partly overlapping links) and one
objective: 28, where both comments survive but the overlapping text "Peritext" is duplicated ("The PeritextPeritext editor"). It gives the same pass or fail per kept case as
the research run (25/31 on all 31; the 10 left out all passed).

DocNode main is far behind in intention because the binding stores each Lexical node's whole `exportJSON()`, text
included, as one value: two concurrent edits of the same paragraph are two writes of one value, and the later one in
the server order wins. That is the baseline; the binding is not changed here.

**Against the research run (2026-11-11).** `@lexical/y` gives the same numbers in every row the research had: 22/26
races with the same four failing (move ‖ type, MarkNode ‖ type, both fix the same typo, and the policy case), 38/40
and 0 words lost, 28 B / 11 B per keystroke, 543 / 153 KB session, 2,581 / 669 KB, 894 / 271 KB, 303 B per move,
342 / 109 KB bundle, the March rows; its battery is 26/35 = the research's 32/42 minus the 6 delivery cases it passed.
DocNode (old main then, main now): the same 6 races pass in the raw page notation in both runs (the research summary
said 7/26; its own per-case data has 6 in the page's raw rule); the battery matches the research case by case except
the long offline case, which now also runs B first and fails there (A's rebased edits rewrite the whole paragraph and
B's "very " is lost); 0/40 intention as before, 101 words lost instead of 99 and 13 duplicated instead of 15 (main's
binding and this server's delivery: one rebase per sync instead of DocSync's batching); 313 B per keystroke instead of
338 B and a 6,458 KB session instead of 10,598 KB (main's smaller operation format, #162–#164).

## Known measurement effects

**Keystroke p50, 10,000 paragraphs, editor built in place (†).** The upstream rows build the document inside the
editor and then type into it. `@lexical/y`'s `binding.initialize()` loads by recreating every Lexical node with a
new key, so Lexical's node Map receives about 60,000 keys for 20,000 live nodes and V8 grows its hash table to
twice the size it needs. Lookups in a bigger table are shorter. Both subjects do the same number of lookups (about
160,000 per keystroke); only the table differs. This is a measurement effect, not code. The upstream rows stay as
they are; the rows "editor opened from the stored document" add the real case (an editor that loads a stored
document, with the same `loadReplica` for both subjects).

Cross-check (keystroke p50 in ms, 3 runs each, 10,000 paragraphs):

| Editor                                          | DocNode   | `@lexical/y` |
| ----------------------------------------------- | --------- | ------------ |
| Built in place (as the upstream row)            | 4.08–4.19 | 3.80–3.94    |
| Node Map copied to its normal size              | 4.12–4.32 | 4.27–4.36    |
| Opened from the stored document (`loadReplica`) | 4.14–4.23 | 4.31–4.36    |

With the table at its normal size DocNode is not slower; the 6.5 % gap of the built-in-place row is the table.

## Folder layout

| Path                                                                                                                                   | What it is                                                                                                           |
| -------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------- |
| `run.ts`                                                                                                                               | The command: lock, bundles, fresh processes, paired timing rounds, reports                                           |
| `classification.ts`                                                                                                                    | How each case counts (filled by hand)                                                                                |
| `src/child.ts`                                                                                                                         | The measured process: correctness, sizes or one timing round, for one subject                                        |
| `src/server.ts`                                                                                                                        | The emulated central server (Base mode)                                                                              |
| `src/adapters/docnode.ts`, `yjs.ts`, `types.ts`                                                                                        | The two subjects behind one interface                                                                                |
| `src/cases/races.ts`, `battery.ts`, `peritext.ts` (+ `peritext-cases.json`), `randomized.ts`, `documents.ts`, `editing.ts`, `score.ts` | The cases, the seeded documents and sessions, the editor helpers and document notation, the race page's scoring rule |
| `src/build.ts`, `src/report.ts`, `src/stats.ts`                                                                                        | Bundling and bundle size, the Markdown reports, the statistics                                                       |

### Not checked by the repo tools

The folder has its own `package.json`, lockfile and `tsconfig.json`; it is excluded from the root `tsc` (which skips
`benchmarks`), ESLint and Knip, like kevin-fair. Prettier still formats it. To typecheck it against a tree:
`./node_modules/.bin/tsc -p tsconfig.json` (the paths in `tsconfig.json` point at `../kevin-fair/trees/lexmain`).
