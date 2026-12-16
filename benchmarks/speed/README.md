# Speed of the 0.5 blog post

The speed and memory of DocNode (the sources of this checkout) next to Yjs 13, in the two documents of the
[0.5 blog post](../../docs/content/blog/docukit-0-5.mdx). It is the short version, easy to run and to read. To decide
about a change of DocNode, use [`kevin-fair`](../kevin-fair/README.md), which has more rows, Yjs 14 and statistics.
It never runs in CI, because times depend on the machine.

```sh
node benchmarks/speed/run.ts      # 5 rounds, about 20 s
node benchmarks/speed/run.ts 15
```

It needs Node 26 and `pnpm install`. Each round runs each library in a process of its own, and the tables show the
median.

| Document   | What                                                                                                                                    |
| ---------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| `paper`    | One person writes [a real paper](https://github.com/automerge/automerge-perf) with 260,000 edits, each one its own change               |
| `explorer` | [A file explorer](../../tests/docnode/benchmarks/kevin/explorer.ts) with 2,000 files and folders, one node (Yjs: one `XmlElement`) each |

| Column             | What                                                                                  |
| ------------------ | ------------------------------------------------------------------------------------- |
| `editsMs`          | Make all the edits, and create the update to send for each one (Yjs: V1, its default) |
| `sentPerEditBytes` | The size of those updates, uncompressed                                               |
| `firstOpenMs`      | Open the saved document and read its whole content, the first time in the process     |
| `warmOpenMs`       | The same, the mean of 100 times after 21                                              |
| `memoryKB`         | What the open document keeps in memory                                                |
| `savedKB`          | The saved document, uncompressed: JSON in DocNode, V2 (its smallest format) in Yjs    |

One person writes, without conflicts. When two people type at the same moment, Yjs is faster and sends less in some
rows of `kevin-fair` (B2.2 to B2.4).
