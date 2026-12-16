/** Random numbers from 0 to 1, the same ones for a `seed` (mulberry32). */
export function randomOf(seed0: number) {
  let seed = seed0 | 0;
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Runs `measure` with the sources the libraries draw their ids from replaced
 * by seeded ones, so the same input gives the same bytes in every run. It
 * replaces the sources, not the ids, so each library keeps its own id format:
 * - `crypto.getRandomValues` (Yjs client ids, DocNode sessions): uniform
 *   bytes from a seeded generator;
 * - `Math.random`: a second stream;
 * - `Date.now`: starts at a fixed instant and moves 1 ms per call.
 */
export function withSeededIds<T>(measure: () => T, seed = 1): T {
  const { crypto } = globalThis;
  const getRandomValues = Object.getOwnPropertyDescriptor(
    crypto,
    "getRandomValues",
  );
  const { random } = Math;
  const { now } = Date;
  const bytes = randomOf(seed * 2654435761);
  let time = Date.UTC(2026, 10, 1);
  Object.defineProperty(crypto, "getRandomValues", {
    configurable: true,
    writable: true,
    value: <A extends ArrayBufferView>(array: A): A => {
      const view = new Uint8Array(
        array.buffer,
        array.byteOffset,
        array.byteLength,
      );
      for (let i = 0; i < view.length; i++) view[i] = Math.floor(bytes() * 256);
      return array;
    },
  });
  Math.random = randomOf(seed * 40503 + 1);
  Date.now = () => time++;
  try {
    return measure();
  } finally {
    if (getRandomValues)
      Object.defineProperty(crypto, "getRandomValues", getRandomValues);
    else Reflect.deleteProperty(crypto, "getRandomValues");
    Math.random = random;
    Date.now = now;
  }
}

// Yjs client ids, drawn like lib0's `random.uint32()` (Yjs 13) and
// `random.uint53()` (Yjs 14), but from the global `crypto` at each call: lib0
// keeps its own reference to `getRandomValues` from when it loads, so
// `withSeededIds` could not make its ids the same in every run.
export const clientId13 = () => crypto.getRandomValues(new Uint32Array(1))[0]!;
export const clientId14 = () => {
  const [high, low] = crypto.getRandomValues(new Uint32Array(8));
  return (high! & 0x1fffff) * 2 ** 32 + (low! >>> 0);
};
