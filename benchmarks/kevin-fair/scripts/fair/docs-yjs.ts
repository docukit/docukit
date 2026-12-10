// App-shaped documents probe for Yjs (same content as the DocNode probe: docs-yjs-tree.ts, the same seeded tree).
// node --max-old-space-size=2048 --import <seeded-random.ts> docs-yjs.ts make <yjs13|yjs14> <kind> <file>
// node --max-old-space-size=2048 docs-yjs.ts measure <yjs13|yjs14> <kind> <file> <out.json>
// node --expose-gc --max-old-space-size=2048 docs-yjs.ts memory <yjs13|yjs14> <kind> <file> <out.json>
// env FAIR_WARM (default 2): warm-up loads and saves before the measured ones.
// `measure` (T pass, never forces a GC) has the same windows as the DocNode probe, in a fresh process: load the stored
// doc (applyUpdateV2), then save (encodeStateAsUpdateV2 of the loaded doc), gzip. `memory` (M pass, its own process,
// forced GC): the heap of a first load and of a second one.
import { readFileSync, writeFileSync } from "node:fs";
import { gzipSync } from "node:zlib";
import { resolve } from "node:path";
import { pathToFileURL, fileURLToPath } from "node:url";

// What this probe uses of Yjs 13 (`yjs`) and Yjs 14 (`@y/y`), loaded by path from the crdt-benchmarks checkout. A
// guard checks the module once, before any window.
type YType = {
  insert(index: number, content: YType[]): void;
  setAttribute?: (key: string, value: unknown) => void;
  setAttr?: (key: string, value: unknown) => void;
};
type YDoc = {
  transact(f: () => void): void;
  getXmlFragment?: (name: string) => YType;
  get(name: string): YType;
};
type Yjs = {
  Doc: new () => YDoc;
  XmlElement?: new (name: string) => YType;
  Node?: new (name: string) => YType;
  applyUpdateV2(doc: YDoc, update: Uint8Array): void;
  encodeStateAsUpdateV2(doc: YDoc): Uint8Array;
};
const isYjs = (x: unknown): x is Yjs =>
  typeof x === "object" &&
  x !== null &&
  "Doc" in x &&
  typeof x.Doc === "function" &&
  "applyUpdateV2" in x &&
  typeof x.applyUpdateV2 === "function" &&
  "encodeStateAsUpdateV2" in x &&
  typeof x.encodeStateAsUpdateV2 === "function";
/** A method of a Yjs type that exists only in one version. */
const method = <T>(f: T | undefined, name: string): T => {
  if (f === undefined) throw new Error(`this Yjs has no ${name}`);
  return f;
};

const W =
  process.env.W ?? resolve(fileURLToPath(new URL("../..", import.meta.url)));
const [mode = "", lib = "", kind = "", file = "", out = ""] =
  process.argv.slice(2);
if (lib !== "yjs13" && lib !== "yjs14") throw new Error(`unknown Yjs ${lib}`);
const Y: unknown = await import(
  pathToFileURL(
    lib === "yjs13"
      ? `${W}/cb/benchmarks/yjs/node_modules/yjs/dist/yjs.mjs`
      : `${W}/cb/benchmarks/yjs14/node_modules/@y/y/src/index.js`,
  ).href
);
if (!isYjs(Y)) throw new Error(`${lib}: not a Yjs module`);
const api =
  lib === "yjs13"
    ? {
        root: (d: YDoc) =>
          method(d.getXmlFragment, "getXmlFragment").call(d, "root"),
        el: (t: string) => new (method(Y.XmlElement, "XmlElement"))(t),
        setAttr: (e: YType, k: string, v: unknown) =>
          method(e.setAttribute, "setAttribute").call(e, k, v),
      }
    : {
        root: (d: YDoc) => d.get("root"),
        el: (t: string) => new (method(Y.Node, "Node"))(t),
        setAttr: (e: YType, k: string, v: unknown) =>
          method(e.setAttr, "setAttr").call(e, k, v),
      };
if (mode === "make") {
  // Loaded only here, so the measure process does not hold the generator.
  const { tree } = await import("./docs-yjs-tree.ts");
  const doc = new Y.Doc();
  const root = api.root(doc);
  let nodes = 0;
  const add = (parent: YType, items: ReturnType<typeof tree>) => {
    const els = items.map((it) => {
      const e = api.el(it.type);
      nodes++;
      return e;
    });
    parent.insert(0, els);
    items.forEach((it, i) => {
      const el = els[i]!;
      for (const k in it.attrs) api.setAttr(el, k, it.attrs[k]);
      if (it.children.length) add(el, it.children);
    });
  };
  doc.transact(() => add(root, tree(kind)));
  writeFileSync(file, Y.encodeStateAsUpdateV2(doc));
  writeFileSync(file + ".nodes", String(nodes));
} else {
  const bytes = new Uint8Array(readFileSync(file));
  const nodes = Number(readFileSync(file + ".nodes", "utf8"));
  // Warm-up (FAIR_WARM, default 2): load and save the same document first, so the code is already optimized.
  for (let w = 0; w < Number(process.env.FAIR_WARM ?? 2); w++) {
    const warm = new Y.Doc();
    Y.applyUpdateV2(warm, bytes);
    Y.encodeStateAsUpdateV2(warm);
  }
  if (mode === "memory") {
    const g = globalThis.gc;
    if (!g) throw new Error("memory mode needs --expose-gc");
    g();
    g();
    const h0 = process.memoryUsage().heapUsed;
    const doc = new Y.Doc();
    Y.applyUpdateV2(doc, bytes);
    g();
    g();
    const memFair = process.memoryUsage().heapUsed - h0;
    g();
    g();
    const h2 = process.memoryUsage().heapUsed;
    const doc2 = new Y.Doc();
    Y.applyUpdateV2(doc2, bytes);
    g();
    g();
    const memWarm = process.memoryUsage().heapUsed - h2;
    Object.assign(globalThis, { keep: doc, keep2: doc2 });
    writeFileSync(out, JSON.stringify({ kind, memFair, memWarm }));
  } else {
    // Timing: no forced GC anywhere.
    const t0 = performance.now();
    const doc = new Y.Doc();
    Y.applyUpdateV2(doc, bytes);
    const t1 = performance.now();
    const t2 = performance.now();
    const saved = Y.encodeStateAsUpdateV2(doc);
    const t3 = performance.now();
    const gz = gzipSync(saved, { level: 9 }).length;
    Object.assign(globalThis, { keep: doc });
    writeFileSync(
      out,
      JSON.stringify({
        kind,
        nodes,
        raw: saved.length,
        gzip: gz,
        load: t1 - t0,
        save: t3 - t2,
      }),
    );
  }
}
process.exit(0);
