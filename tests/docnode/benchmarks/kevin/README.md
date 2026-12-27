# Kevin's benchmark: sizes

The size columns of [crdt-benchmarks](https://github.com/dmonad/crdt-benchmarks/tree/796f70250c8c003dfb3a50369d0b2733a760e54d)
(Kevin Jahns, MIT, pinned at `796f7025`) for the rows DocNode supports, against Yjs 13 and Yjs 14, plus a
document shaped like a real one. Sizes do not depend on the machine, so they run in CI with their exact values.
Time and memory do, so they are in [`benchmarks/kevin-fair`](../../../../benchmarks/kevin-fair/README.md), which
never runs in CI; its README also lists every change to Kevin's harness.

| Test             | What                                                                                                                                                                |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `tree.test.ts`   | DocNode in each mode, tree rows: B1.8–B1.11, B3.1–B3.4 and a file explorer of 2,000 nodes                                                                           |
| `text.test.ts`   | DocNode in each mode, text rows: B1.1–B1.7, B2.1–B2.4, B3.5 and B4                                                                                                  |
| `growth.test.ts` | Documents that live long, closed and opened many times: a text whose words are replaced (the chart of the docs) and the paper of B4. Yjs 13 only with `BENCH_YJS=1` |
| `yjs.test.ts`    | Yjs 13 and 14 in the same rows, plus G1.8 and G1.9. Only with `BENCH_YJS=1`, never in CI                                                                            |

Each row keeps the bytes of the update stream and their number (bytes per update, uncompressed), and the stored
document with gzip and uncompressed. DocNode's sizes are snapshots. Yjs's are saved in
`__snapshots__/yjs-tree.json` and `yjs-text.json`. Only B4 has high relevance, so only B4 also checks that
DocNode is smaller than the better Yjs in each of its three columns.

```sh
pnpm vitest --project "node*" tests/docnode/benchmarks/kevin         # check
pnpm vitest --project "node*" tests/docnode/benchmarks/kevin -u      # a size changed on purpose: update the snapshots
BENCH_YJS=1 pnpm vitest --project "node*" tests/docnode/benchmarks/kevin -u   # measure Yjs again
```

When the whole suite runs, Yjs 14 takes up to 11 s per text row and B4 takes Yjs 5 to 9 s, while DocNode stays
under 1 s. So Yjs runs only on demand: measure it again when a Yjs version changes. Vitest writes the files at the
end of the run, so when they are new, run it twice.

## What changed from upstream

The rows keep upstream's inputs, operations and checks. What changed, and why:

| #   | Change                                                                                                                                                                                                                                       | Why                                                                                                                                                                          |
| --- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | The rows are in TypeScript (`rows.ts`). Each row draws from a new `prng.create(42)`, after upstream's module-level draw (`initText` of `b2.js`).                                                                                             | The repo has no JavaScript. A new generator per row is what a fresh upstream process gets, so every row has the same input as upstream.                                      |
| 2   | Only the size columns.                                                                                                                                                                                                                       | Time and memory change with the machine.                                                                                                                                     |
| 3   | **Bytes per update** = the bytes of the update stream / its number of updates, uncompressed, with 2 decimals. The stream is each distinct update delivered with `applyUpdate`. B4 delivers nothing, so its stream is what its replica emits. | Upstream divides by the number of inputs and rounds (B1), divides by 2 (B2) or gives the total (B3), and B4 has no update column.                                            |
| 4   | **Stored document** with gzip (level 9) and uncompressed.                                                                                                                                                                                    | Upstream gives only the uncompressed size. Stored documents are usually compressed.                                                                                          |
| 5   | **Seeded ids** (`seeded.ts`): `crypto.getRandomValues`, `Math.random` and `Date.now` are seeded for each measurement. Yjs client ids are set from the seeded source, as `random.uint32()` (Yjs 13) and `random.uint53()` (Yjs 14) do.        | So the same input gives the same bytes in every run. Each library keeps its own id format. lib0 keeps its own reference to `getRandomValues`, so Yjs ids are set explicitly. |
| 6   | **Yjs 14** (`@y/y`): the Yjs 13 factory with the new API.                                                                                                                                                                                    | Upstream has no Yjs 14.                                                                                                                                                      |
| 7   | **G1.8 and G1.9**: B1.8 and B1.9 with Yjs storing one `XmlElement` (Yjs 13) or `Node` (Yjs 14) per number.                                                                                                                                   | DocNode stores one node per number. G compares the same shape.                                                                                                               |
| 8   | **DocNode `ordered()`**: a central server orders the updates. The adapter numbers each update when it is emitted; a replica that receives a foreign update before the server's answer to its own rebases.                                    | `ordered()` is not a CRDT: it needs that order. Without it, B3 fails its check.                                                                                              |
| 9   | **DocNode `crdt()`** (`docNodeCrdt`): no server. A replica applies each update of another one as it arrives.                                                                                                                                 | A CRDT needs no order.                                                                                                                                                       |
| 10  | B3.5 compares the text of the replicas.                                                                                                                                                                                                      | Upstream compares `toString()` of the replica objects, which is always equal.                                                                                                |
| 11  | The B4 trace (Martin Kleppmann's edits of a paper, [automerge-perf](https://github.com/automerge/automerge-perf), CC BY 4.0) is stored as gzipped columns (`automerge-paper.json.gz`, 142 KB).                                               | Upstream's JavaScript module is 4.5 MB.                                                                                                                                      |
| 12  | Yjs 13.6.29 instead of upstream's 13.6.11.                                                                                                                                                                                                   | The version the repo already uses. Sizes differ by a few bytes from `benchmarks/kevin-fair`, which uses upstream's 13.6.11.                                                  |

The file explorer (`explorer.ts`) is a tree like Fluski's: 2,000 folders and files with seeded titles, the same
tree for each library. DocNode stores it as its JSON; Yjs as one `XmlElement` (Yjs 13) or `Node` (Yjs 14) per
node, with the title as an attribute.
