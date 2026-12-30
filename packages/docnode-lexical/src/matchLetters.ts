// An update of the editor can take letters from a line to another one (Enter,
// Backspace at the start of a line, drag and drop). Writing them again would
// give them new ids: what other people do to them at the same time would be
// lost. So the letters that lines lost are looked for in the ones that got
// some.

/** A line whose letters can have changed in an update. */
export type LineChange = {
  /** Its text before the update: empty for a new line. */
  old: string;
  /** Its text now. None if it left the editor. */
  next: string | undefined;
  /** How many letters are before the cursor, if it is in this line. */
  cursor: number | undefined;
};

/** What the text of a line is made of: letters of an old one, or new ones. */
export type Segment<Line> =
  | { text: string }
  | { line: Line; start: number; length: number };

/**
 * Lines that are one now: `line` stayed, and what is after its cursor is the
 * end of `last`, which left the editor.
 */
export type Join<Line> = { line: Line; last: Line };

/** Old letters of a line that are not in any line now. */
export type Lost<Line> = { line: Line; start: number; end: number };

/** With more pairs of old and new texts than these, only equal ones match. */
const MAX_PAIRS = 10_000;

/** With more pairs of letters than these, only starts and ends match. */
const MAX_LETTERS = 1_000_000;

/** The fewest letters in the middle of two lines that make them the same. */
const MIN_SHARED = 8;

/** Finds where the letters of each line come from, and which ones are gone. */
export function matchLetters<Line extends LineChange>(
  lines: Line[],
  join?: Join<Line>,
) {
  const segments = new Map<Line, Segment<Line>[]>();
  const lost: Lost<Line>[] = [];
  const whole = (line: Line) => ({ line, start: 0, end: line.old.length });

  // Not by the letters: the ones that were deleted can be the same as the ones
  // that stay ("Pack [light" and "Bring ]light").
  if (join) {
    for (const each of lines) {
      if (each === join.line) segments.set(each, joinLines(join, lost));
      else if (each.next !== undefined)
        segments.set(each, [segmentOf(whole(each))]);
      else if (each !== join.last) lost.push(whole(each));
    }
    return { segments, lost };
  }

  const changed: Line[] = [];
  for (const line of lines)
    if (line.next !== line.old) changed.push(line);
    else segments.set(line, line.old ? [segmentOf(whole(line))] : []);
  const byText = new Map<string, Line[]>();
  for (const line of changed) {
    if (!line.old) continue;
    const same = byText.get(line.old);
    if (same) same.push(line);
    else byText.set(line.old, [line]);
  }
  const used = new Set<Line>();
  const texts: Line[] = [];
  for (const line of changed) {
    const { next, cursor } = line;
    if (next === undefined) continue;
    if (changed.length === 1) {
      segments.set(line, matchLine(line, next, lost));
      used.add(line);
      texts.push(line);
      continue;
    }
    const from = next ? byText.get(next)?.shift() : undefined;
    if (from) used.add(from);
    else texts.push(line);
    segments.set(
      line,
      from
        ? [segmentOf(whole(from))]
        : // What is before the cursor and after it came from two places.
          [next.slice(0, cursor ?? 0), next.slice(cursor ?? 0)]
            .filter((text) => text !== "")
            .map((text) => ({ text })),
    );
  }
  for (const line of changed)
    if (line.old && !used.has(line)) lost.push(whole(line));

  const isFew = texts.length * lost.length <= MAX_PAIRS;
  const isShort =
    texts.reduce((sum, { next }) => sum + (next?.length ?? 0), 0) *
      lost.reduce((sum, { start, end }) => sum + end - start, 0) <=
    MAX_LETTERS;
  for (;;) {
    const best = longestMatch(texts, segments, lost, isFew, isShort);
    if (!best) return { segments, lost };
    const { line, index, from, to, length } = best;
    const { line: source, start, end } = lost[best.lostIndex]!;
    const at = start + from;
    lost.splice(
      best.lostIndex,
      1,
      ...[
        { line: source, start, end: at },
        { line: source, start: at + length, end },
      ].filter((rest) => rest.start < rest.end),
    );
    segments
      .get(line)
      ?.splice(
        index,
        1,
        ...textSegment(best.text.slice(0, to)),
        { line: source, start: at, length },
        ...textSegment(best.text.slice(to + length)),
      );
  }
}

const segmentOf = <Line>({ line, start, end }: Lost<Line>) => ({
  line,
  start,
  length: end - start,
});

const textSegment = (text: string) => (text ? [{ text }] : []);

/** A run of lost letters that is in a new text. */
type Match<Line> = {
  line: Line;
  /** The segment with the text. */
  index: number;
  text: string;
  lostIndex: number;
  /** Where it is in the lost letters. */
  from: number;
  /** Where it is in the text. */
  to: number;
  length: number;
};

/** The longest run of lost letters that is in a new text. */
function longestMatch<Line extends LineChange>(
  lines: Line[],
  segments: Map<Line, Segment<Line>[]>,
  lost: Lost<Line>[],
  isFew: boolean,
  isShort: boolean,
) {
  let best: Match<Line> | undefined;
  for (const line of lines) {
    const own = segments.get(line) ?? [];
    own.forEach((segment, index) => {
      if (!("text" in segment)) return;
      const { text } = segment;
      const isLast = index === own.length - 1;
      const before = endOf(own[index - 1], line);
      const after = startOf(own[index + 1], line);
      lost.forEach((piece, lostIndex) => {
        const isOwn = piece.line === line;
        if (!isOwn && !isFew) return;
        // The letters of the line itself stay in their order.
        const isPast = (each: Segment<Line>, i: number) =>
          "line" in each &&
          each.line === line &&
          each.start > piece.start !== i > index;
        if (isOwn && own.some(isPast)) return;
        const letters = piece.line.old.slice(piece.start, piece.end);
        const consider = (from: number, to: number, length: number) => {
          const longest = best?.length ?? 0;
          if (length === 0 || length < longest) return;
          // Any few letters are also in what someone types in their place.
          const isAtStart = from + to === 0 && piece.start === before;
          const isAtEnd =
            from + length === letters.length &&
            to + length === text.length &&
            piece.end === after;
          if (isOwn && !isAtStart && !isAtEnd && length < 4) return;
          // The same letters of the line itself stay in it.
          if (length === longest && !isOwn) return;
          if (splitsPair(letters, from) || splitsPair(letters, from + length))
            return;
          best = { line, index, text, lostIndex, from, to, length };
        };
        const end = () => {
          const length = sharedEnd(letters, text);
          consider(letters.length - length, text.length - length, length);
        };
        // The rest of a line goes to the end of another one.
        if (isLast && piece.end === piece.line.old.length) end();
        consider(0, 0, sharedStart(letters, text));
        end();
        const inText = text.indexOf(letters);
        if (inText >= 0) consider(0, inText, letters.length);
        const inLetters = letters.indexOf(text);
        if (inLetters >= 0) consider(inLetters, 0, text.length);
        // Someone wrote the line again, with several changes.
        if (!isShort) return;
        const shared = longestShared(letters, text);
        if (shared[2] >= MIN_SHARED) consider(...shared);
      });
    });
  }
  return best;
}

/** Where the letters of `line` before a segment end, if they are right there. */
const endOf = <Line>(before: Segment<Line> | undefined, line: Line) => {
  if (!before) return 0;
  return "line" in before && before.line === line
    ? before.start + before.length
    : undefined;
};

const startOf = <Line extends LineChange>(
  after: Segment<Line> | undefined,
  line: Line,
) => {
  if (!after) return line.old.length;
  return "line" in after && after.line === line ? after.start : undefined;
};

/**
 * The smallest edit of the only line that changed. When the text repeats
 * letters, the same new text can come from edits in different places, so the
 * cursor decides where the edit was, as in `@lexical/y` (lib0's
 * `simpleDiffStringWithCursor`): typing or pasting ends at the cursor, and a
 * delete leaves the cursor where it starts.
 */
function matchLine<Line extends LineChange>(
  line: Line,
  next: string,
  lost: Lost<Line>[],
): Segment<Line>[] {
  const { old, cursor } = line;
  const grown = next.length - old.length;
  let start = sharedStart(old, next);
  let end = Infinity;
  if (cursor !== undefined) {
    start = Math.min(start, Math.max(0, cursor - Math.max(grown, 0)));
    end = next.length - cursor;
  }
  // An edit cannot cut an emoji in half.
  if (splitsPair(old, start)) start--;
  end = Math.min(end, sharedEnd(old.slice(start), next.slice(start)));
  if (splitsPair(old, old.length - end)) end--;
  while (
    start < Math.min(old.length, next.length) - end &&
    old[start] === next[start]
  )
    start++;
  if (splitsPair(old, start)) start--;
  if (start < old.length - end)
    lost.push({ line, start, end: old.length - end });
  const typed = Math.max(start, Math.min(cursor ?? 0, next.length - end));
  return [
    { line, start: 0, length: start },
    ...textSegment(next.slice(start, typed)),
    ...textSegment(next.slice(typed, next.length - end)),
    { line, start: old.length - end, length: end },
  ].filter((segment) => !("length" in segment) || segment.length > 0);
}

/** What the line of a join is made of. */
function joinLines<Line extends LineChange>(
  { line, last }: Join<Line>,
  lost: Lost<Line>[],
): Segment<Line>[] {
  const { old, next = "", cursor = 0 } = line;
  let start = sharedStart(old, next.slice(0, cursor));
  if (splitsPair(old, start) || splitsPair(next, start)) start--;
  const from = last.old.length - (next.length - cursor);
  if (start < old.length) lost.push({ line, start, end: old.length });
  if (from > 0) lost.push({ line: last, start: 0, end: from });
  return [
    ...(start > 0 ? [{ line, start: 0, length: start }] : []),
    ...textSegment(next.slice(start, cursor)),
    { line: last, start: from, length: last.old.length - from },
  ];
}

/** How many letters `a` and `b` share at their start. */
function sharedStart(a: string, b: string) {
  let count = 0;
  while (count < a.length && count < b.length && a[count] === b[count]) count++;
  return count;
}

/** How many letters `a` and `b` share at their end. */
function sharedEnd(a: string, b: string) {
  let count = 0;
  while (
    count < a.length &&
    count < b.length &&
    a[a.length - 1 - count] === b[b.length - 1 - count]
  )
    count++;
  return count;
}

/** The longest run of letters that is in both: where it is in each one. */
function longestShared(a: string, b: string) {
  let best: [from: number, to: number, length: number] = [0, 0, 0];
  /** How many letters `a` and `b` share before each letter of `b`. */
  const shared: number[] = [0];
  for (let i = 1; i <= a.length; i++)
    for (let j = b.length; j > 0; j--) {
      const length = a[i - 1] === b[j - 1] ? (shared[j - 1] ?? 0) + 1 : 0;
      shared[j] = length;
      if (length > best[2]) best = [i - length, j - length, length];
    }
  return best;
}

/** Whether `index` is between the two halves of an emoji. */
export const splitsPair = (text: string, index: number) =>
  /^[\uD800-\uDBFF][\uDC00-\uDFFF]/.test(
    text.slice(Math.max(index - 1, 0), index + 1),
  );
