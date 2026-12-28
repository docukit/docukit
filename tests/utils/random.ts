/** Seeded random whole numbers below `n`: the same ones for the same seed. */
export function randomBelow(seed: number) {
  let state = seed;
  return (n: number) => {
    state = (Math.imul(state, 1103515245) + 12345) >>> 0;
    return (state >>> 8) % n;
  };
}
