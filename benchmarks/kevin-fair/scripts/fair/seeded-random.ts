// The sizes pass (S, README rule 9) loads this with `node --import` before anything else, so that ids, and with them
// the sizes, are the same in every run. It replaces the sources the libraries draw their ids from, not the ids:
//  - crypto.getRandomValues (Yjs 13 and 14 client ids through lib0, DocNode's session characters): uniform bytes from a
//    seeded generator, so every library keeps its own id format and distribution;
//  - Math.random: the same, a second stream;
//  - Date.now (the time part of DocNode's sessions): starts at a fixed instant and moves 1 ms per call, so documents
//    made one after the other get different, growing times, as they do in a real run.
// env FAIR_SEED (default 1): the input. Several seeds = several predefined inputs (run.ts SEEDS), shown as a range.
const mulberry32 = (seed0: number) => {
  let seed = seed0 | 0;
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
};
const seed = Number(process.env.FAIR_SEED ?? 1);
const bytes = mulberry32(seed * 2654435761);
const floats = mulberry32(seed * 40503 + 1);
Object.defineProperty(globalThis.crypto, "getRandomValues", {
  configurable: true,
  writable: true,
  value: <T extends ArrayBufferView | undefined>(array: T): T => {
    if (array) {
      const view = new Uint8Array(
        array.buffer,
        array.byteOffset,
        array.byteLength,
      );
      for (let i = 0; i < view.length; i++) view[i] = Math.floor(bytes() * 256);
    }
    return array;
  },
});
Math.random = floats;
let now = Date.UTC(2026, 10, 1);
Date.now = () => now++;
