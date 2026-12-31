/** Letters that are in both texts: `length`, from `was` and from `now`. */
export type Kept = { was: number; now: number; length: number };

/** Letters `[was, wasEnd)` of a text, in whose place there are `[now, nowEnd)`. */
export type Edit = { was: number; wasEnd: number; now: number; nowEnd: number };

const isLow = (code: number) => code >= 0xdc00 && code < 0xe000;
/** Whether `index` is between the two halves of a letter (an emoji). */
const isCut = (text: string, index: number) =>
  isLow(text.charCodeAt(index)) && index > 0;

/** A pin without the letters that it cuts. */
function whole<T extends Kept>(pin: T, was: string, now: string): T {
  let { was: a, now: b, length } = pin;
  if (length > 0 && (isCut(was, a) || isCut(now, b))) {
    a++;
    b++;
    length--;
  }
  if (length > 0 && (isCut(was, a + length) || isCut(now, b + length)))
    length--;
  return { ...pin, was: a, now: b, length };
}

const isWord = (text: string, index: number) =>
  /[\p{L}\p{N}_]/u.test(text.charAt(index));
const isSpace = (text: string, index: number) => /\s/.test(text.charAt(index));
/** Whether `index` is inside a word. */
const isInWord = (text: string, index: number) =>
  index > 0 && isWord(text, index - 1) && isWord(text, index);

/**
 * What changed from one text to another one: `pins` are letters that are known
 * to be the same, and what is between them is compared. `caret` is where the
 * user is in the new one.
 *
 * The texts are lines, `START letters END`, where `isLine` says whether some
 * letters are whole lines.
 */
export function align(
  was: string,
  now: string,
  pins: readonly (Kept & { weight: number })[],
  caret: number | undefined,
  isLine: (text: string, from: number, to: number) => boolean,
) {
  const kept: Kept[] = [];
  const edits: Edit[] = [];
  const keep = (a: number, b: number, length: number) => {
    const last = kept.at(-1);
    if (length <= 0) return;
    if (last && last.was + last.length === a && last.now + last.length === b)
      last.length += length;
    else kept.push({ was: a, now: b, length });
  };
  const compare = (a: number, aEnd: number, b: number, bEnd: number) => {
    const most = Math.min(aEnd - a, bEnd - b);
    let start = 0;
    while (start < most && was[a + start] === now[b + start]) start++;
    while (start > 0 && (isCut(was, a + start) || isCut(now, b + start)))
      start--;
    let end = 0;
    while (end < most - start && was[aEnd - 1 - end] === now[bEnd - 1 - end])
      end++;
    while (end > 0 && (isCut(was, aEnd - end) || isCut(now, bEnd - end))) end--;
    const removed = aEnd - a - start - end;
    const added = bEnd - b - start - end;
    if (removed > 0 && added > 0) {
      // A word that changed is another word: two people who change it leave two
      // words, not a mix of both.
      while (
        start > 0 &&
        (isInWord(was, a + start) || isInWord(now, b + start))
      )
        start--;
      while (
        end > 0 &&
        (isInWord(was, aEnd - end) || isInWord(now, bEnd - end))
      )
        end--;
      keep(a, b, start);
      let [i, j] = [a + start, b + start];
      const matches = commonWords(
        was.slice(i, aEnd - end),
        now.slice(j, bEnd - end),
      );
      const [i0, j0] = [i, j];
      for (const match of [
        ...matches,
        { was: aEnd - end - i0, now: bEnd - end - j0, length: 0 },
      ]) {
        let [x, y] = [i0 + match.was, j0 + match.now];
        const next = [x + match.length, y + match.length] as const;
        // The space after a word that changed is the one of before: else what
        // another person types in that word would go to the next one.
        while (
          x > i &&
          y > j &&
          was[x - 1] === now[y - 1] &&
          isSpace(was, x - 1)
        )
          [x, y] = [x - 1, y - 1];
        if (x > i || y > j)
          edits.push({ was: i, wasEnd: x, now: j, nowEnd: y });
        keep(x, y, next[0] - x);
        [i, j] = next;
      }
      keep(aEnd - end, bEnd - end, end);
      return;
    }
    if (removed === 0 && added === 0) return keep(a, b, start + end);
    // Only letters that came, or went. If they repeat the ones around them they
    // can be in more than one place.
    const [text, size, from, to] =
      removed > 0 ? [was, removed, a, aEnd] : [now, added, b, bEnd];
    let low = from + start;
    let high = low;
    while (low > from && text[low - 1] === text[low - 1 + size]) low--;
    while (high + size < to && text[high] === text[high + size]) high++;
    const isPlace = (at: number) =>
      at >= low && at <= high && !isCut(text, at) && !isCut(text, at + size);
    // Whole lines, rather than the end of one and the start of the next: another
    // person can be typing at the end of the first one.
    let at = removed > 0 ? low : high;
    while (at >= low && at <= high && !isLine(text, at, at + size))
      at += removed > 0 ? 1 : -1;
    const typed =
      caret === undefined ? -1 : removed > 0 ? caret - b + a : caret - size;
    if (!isPlace(at)) at = isPlace(typed) ? typed : from + start;
    const before = at - from;
    keep(a, b, before);
    edits.push(
      removed > 0
        ? { was: at, wasEnd: at + size, now: b + before, nowEnd: b + before }
        : { was: a + before, wasEnd: a + before, now: at, nowEnd: at + size },
    );
    if (removed > 0) keep(at + size, b + before, bEnd - b - before);
    else keep(a + before, at + size, aEnd - a - before);
  };

  const inOrder = pins
    .map((pin) => whole(pin, was, now))
    .sort((x, y) => x.now - y.now);
  const stay = longestUp(
    inOrder.map((pin) => pin.was),
    inOrder.map((pin) => pin.weight),
  );
  let [a, b] = [0, 0];
  for (const index of stay) {
    const pin = inOrder[index]!;
    compare(a, pin.was, b, pin.now);
    keep(pin.was, pin.now, pin.length);
    [a, b] = [pin.was + pin.length, pin.now + pin.length];
  }
  compare(a, was.length, b, now.length);
  return { kept, edits };
}

/** The places of the values that go up and weigh the most, in order. */
export function longestUp(
  values: readonly number[],
  weights: readonly number[],
) {
  /** The best ones that end in each value: both `value` and `sum` go up. */
  const best: { value: number; sum: number; index: number }[] = [];
  const before: (number | undefined)[] = [];
  for (const [index, value] of values.entries()) {
    let low = 0;
    let high = best.length;
    while (low < high) {
      const mid = (low + high) >> 1;
      if (best[mid]!.value < value) low = mid + 1;
      else high = mid;
    }
    const last = best[low - 1];
    before[index] = last?.index;
    const sum = (last?.sum ?? 0) + weights[index]!;
    let end = low;
    while (end < best.length && best[end]!.sum <= sum) end++;
    if (end > low || low === best.length || best[low]!.value > value)
      best.splice(low, end - low, { value, sum, index });
  }
  const places: number[] = [];
  for (let at = best.at(-1)?.index; at !== undefined; at = before[at])
    places.push(at);
  return places.reverse();
}

/** The most words that changed for which two texts are still compared. */
const MAX_CHANGES = 1000;

/**
 * The words that two texts have in common, in order (the algorithm of Myers). A
 * word goes with the spaces after it: two texts have most of their spaces in
 * common, and that says nothing.
 */
function commonWords(was: string, now: string): Kept[] {
  const [a, b] = [wordsOf(was), wordsOf(now)];
  const [n, m] = [a.length, b.length];
  const steps: Map<number, number>[] = [];
  let ends = new Map<number, number>([[1, 0]]);
  for (let d = 0; d <= Math.min(n + m, MAX_CHANGES); d++) {
    steps.push(ends);
    ends = new Map(ends);
    for (let k = -d; k <= d; k += 2) {
      const isDown =
        k === -d ||
        (k !== d && (ends.get(k - 1) ?? -1) < (ends.get(k + 1) ?? -1));
      let x = isDown ? (ends.get(k + 1) ?? 0) : (ends.get(k - 1) ?? 0) + 1;
      while (x < n && x - k < m && a[x]!.word === b[x - k]!.word) x++;
      ends.set(k, x);
      if (x >= n && x - k >= m) return matchesOf(a, b, steps);
    }
  }
  return [];
}

type Word = { at: number; word: string };

const wordsOf = (text: string): Word[] =>
  Array.from(
    text.matchAll(/[\p{L}\p{N}_]+[^\S\n]*|[^\p{L}\p{N}_]/gu),
    ({ 0: word, index: at }) => ({ at, word }),
  );

/** Goes back over the steps of `commonWords`, from the end of both texts. */
function matchesOf(
  a: readonly Word[],
  b: readonly Word[],
  steps: readonly ReadonlyMap<number, number>[],
) {
  const matches: Kept[] = [];
  let [x, y] = [a.length, b.length];
  for (let d = steps.length - 1; d >= 0; d--) {
    const ends = steps[d]!;
    const k = x - y;
    const isDown =
      k === -d ||
      (k !== d && (ends.get(k - 1) ?? -1) < (ends.get(k + 1) ?? -1));
    const from = isDown ? k + 1 : k - 1;
    const start = d === 0 ? 0 : (ends.get(from) ?? 0);
    const stop = d === 0 ? 0 : start - from;
    while (x > start && y > stop) {
      x--;
      y--;
      matches.push({ was: a[x]!.at, now: b[y]!.at, length: a[x]!.word.length });
    }
    [x, y] = [start, stop];
  }
  return matches.reverse();
}
