/**
 * The positions of the longest run of `order` that only goes up (its longest
 * increasing subsequence), without the negative values.
 */
export function longestIncreasing(order: number[]): Set<number> {
  // tails[k]: the position where the lowest run of length k + 1 ends.
  const tails: number[] = [];
  const before: number[] = [];
  order.forEach((value, i) => {
    if (value < 0) return;
    let low = 0;
    let high = tails.length;
    while (low < high) {
      const middle = (low + high) >> 1;
      if ((order[tails[middle] ?? 0] ?? 0) < value) low = middle + 1;
      else high = middle;
    }
    before[i] = low > 0 ? (tails[low - 1] ?? -1) : -1;
    tails[low] = i;
  });
  const positions = new Set<number>();
  for (let i = tails.at(-1) ?? -1; i >= 0; i = before[i] ?? -1) {
    positions.add(i);
  }
  return positions;
}
