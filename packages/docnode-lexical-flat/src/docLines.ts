import type { TextMethods } from "@docukit/docnode";
import {
  _INTERNAL_letterCodeAt as letterCodeAt,
  _INTERNAL_letterId as letterId,
  _INTERNAL_runAt as runAt,
} from "@docukit/docnode/internal";
import { align } from "./align.js";
import { NO_ATTRS, without, type Attrs } from "./attrs.js";
import type { Binding } from "./binding.js";
import { LexicalDocNode, type Holder } from "./config.js";
import {
  hasStart,
  isMark,
  isStart,
  nextMark,
  pieceEnd,
  pieceStart,
  runsIn,
} from "./marks.js";
import type { Ranges, Run } from "./ranges.js";

/** A line of the document. */
export type DocLine = {
  name: string;
  /** The ids of its marks, if nobody deleted them. */
  start: string | undefined;
  end: string | undefined;
  /** Where it is in the text of `holder`. */
  holder: Holder;
  from: number;
  to: number;
  attrs: Attrs;
  text: string;
  runs: Run[];
  /** The one that the line is (see `LexicalDocNode`). */
  container: Holder | undefined;
};

/** The place in `runs` of the first one that ends after `at`. */
function firstAfter(runs: readonly Run[], at: number) {
  let low = 0;
  let high = runs.length;
  while (low < high) {
    const mid = (low + high) >> 1;
    if (runs[mid]!.at + runs[mid]!.length <= at) low = mid + 1;
    else high = mid;
  }
  return low;
}

/** The id of the letter at `at` of some runs, if they have one there. */
export function idAt(runs: readonly Run[], at: number) {
  const run = runs[firstAfter(runs, at)];
  if (!run || run.at > at) return undefined;
  return letterId(run.session, run.clock + at - run.at);
}

/** The letters of `runs` from `from` to `to`, whose first one goes at `at`. */
export function sliceRuns(
  runs: readonly Run[],
  from: number,
  to: number,
  at: number,
) {
  const part: Run[] = [];
  for (let i = firstAfter(runs, from); i < runs.length; i++) {
    const run = runs[i]!;
    if (run.at >= to) break;
    const start = Math.max(from, run.at);
    part.push({
      at: at + start - from,
      session: run.session,
      clock: run.clock + start - run.at,
      length: Math.min(to, run.at + run.length) - start,
    });
  }
  return part;
}

/** The letters that a line of the document and a text of the editor have. */
export function common(
  own: { text: string; runs: readonly Run[] },
  text: string,
): readonly Run[] {
  if (own.text === text) return own.runs;
  const { kept } = align(own.text, text, [], undefined, () => false);
  return kept.flatMap(({ was, now, length }) =>
    sliceRuns(own.runs, was, was + length, now),
  );
}

type Draft = Pick<DocLine, "start" | "from" | "text" | "runs">;

/**
 * The lines of a part of the text of a holder, which starts and ends where a
 * piece does (see `marks.ts`). Two people can delete the marks of a line at the
 * same time, so any text is some lines:
 *
 * - A line goes from a START to the next mark, and it needs no END.
 * - Letters without a START are a line too.
 * - A START with nothing after it, or an END with nothing before it, is not one.
 *
 * In `ordered()`, a letter that is deleted takes with it what somebody else
 * types next to it at the same time. So nobody deletes the END of a line: it is
 * HIDDEN. It is one still if no letter goes after it (see `isEndAt`).
 */
export function readLines(
  binding: Binding,
  holder: Holder,
  from: number,
  to: number,
): DocLine[] {
  const { ranges } = binding;
  const text = holder.state.t;
  const isHidden = (id: string) => ranges.isHidden(id);
  const lines: DocLine[] = [];
  let line: Draft | undefined;
  // A long delete leaves many hidden ENDs side by side: they are all the same.
  let ends = { to: -1, isEnd: false };
  const isEnd = (at: number) => {
    if (at > ends.to) ends = endsAt(isHidden, text, at);
    return ends.isEnd;
  };
  const finish = (at: number, end?: string) => {
    if (line && (end !== undefined || line.text !== ""))
      for (const part of partsOf(line, end, ranges)) {
        const { start, runs } = part;
        const name = start ?? part.end ?? idAt(runs, 0);
        if (name === undefined) continue;
        const mark = start ?? part.end;
        const attrs =
          mark === undefined
            ? NO_ATTRS
            : without(ranges.ofMark(mark), (key) => key === "x");
        const container = binding.containerOf(name);
        // Somebody deleted the container.
        if (attrs.c && !container && !attrs.type) continue;
        lines.push({ ...part, name, holder, to: at, attrs, container });
      }
    line = undefined;
  };
  for (const { at: index, session, clock, text: letters } of runsIn(
    text,
    from,
    to,
  )) {
    ranges.see(session, clock + letters.length - 1);
    for (let at = 0; at < letters.length; ) {
      const next = nextMark(letters, at);
      if (next > at) {
        line ??= { start: undefined, from: index + at, text: "", runs: [] };
        const last = line.runs.at(-1);
        const length = next - at;
        if (
          last?.session === session &&
          last.clock + last.length === clock + at
        )
          last.length += length;
        else
          line.runs.push({
            at: line.text.length,
            session,
            clock: clock + at,
            length,
          });
        line.text += letters.slice(at, next);
      }
      if (next < letters.length) {
        const id = letterId(session, clock + next);
        if (isStart(letters.charCodeAt(next))) {
          finish(index + next);
          line = { start: id, from: index + next, text: "", runs: [] };
        } else if (!isHidden(id) || isEnd(index + next + 1))
          finish(index + next + 1, id);
      }
      at = next + 1;
    }
  }
  finish(to);
  return lines;
}

/**
 * Whether no letter goes after a place until the next mark, without the ENDs
 * that are hidden.
 */
export const isEndAt = (...place: Parameters<typeof endsAt>) =>
  endsAt(...place).isEnd;

/** Also where that mark is, or that letter: until there it is the same. */
function endsAt(
  isHidden: (id: string) => boolean,
  text: TextMethods,
  index: number,
) {
  let i = index;
  while (i < text.length && isMark(letterCodeAt(text, i))) {
    const id = text.idAt(i);
    if (id === undefined || !isHidden(id)) return { to: i, isEnd: true };
    i++;
  }
  return { to: i, isEnd: i >= text.length };
}

/**
 * A line without letters (see `Attrs`) that has some, which somebody typed when
 * it was another thing: they are a line after it.
 */
function partsOf(line: Draft, end: string | undefined, ranges: Ranges) {
  const { start, from, text } = line;
  if (text === "" || start === undefined || !ranges.ofMark(start).c)
    return [{ ...line, end }];
  return [
    { start, end: undefined, from, text: "", runs: [] },
    { ...line, start: undefined, end },
  ];
}

/** All the letters of a holder that has no lines (see `LexicalDocNode`). */
export function readLetters({ ranges }: Binding, { state }: Holder) {
  let text = "";
  const runs: Run[] = [];
  for (const { session, clock, text: letters } of runsIn(state.t)) {
    ranges.see(session, clock + letters.length - 1);
    for (let at = 0; at < letters.length; ) {
      const next = nextMark(letters, at);
      const length = next - at;
      if (length > 0)
        runs.push({ at: text.length, session, clock: clock + at, length });
      text += letters.slice(at, next);
      at = next + 1;
    }
  }
  return { text, runs };
}

/**
 * Whether a holder has only letters, without lines. Of two people who put
 * something in an empty one, one can type and the other can add a table: then
 * the letters are a line too.
 */
export function isBareIn(binding: Binding, holder: Holder) {
  const { i, t } = holder.state;
  return (
    i.get() &&
    (!hasStart(t) ||
      readLines(binding, holder, 0, t.length).every((line) => !line.start))
  );
}

/** Where the letter of an id is, if it is in the document. */
export function findLetter(binding: Binding, id: string) {
  const letter = binding.doc.getLetterById(id);
  const holder = letter && holderIn(binding, letter.node.id);
  return holder && { holder, index: letter.index };
}

/**
 * The letters of some runs that the document has, wherever they are, in pieces
 * side by side.
 */
export function* piecesOf(
  binding: Binding,
  runs: Iterable<Pick<Run, "session" | "clock" | "length">>,
) {
  for (const { session, clock: first, length: all } of runs)
    for (let clock = first; clock < first + all; ) {
      const letter = findLetter(binding, letterId(session, clock));
      const text = letter && runAt(letter.holder.state.t, letter.index)?.text;
      const length = Math.min(first + all - clock, text?.length ?? 1);
      if (letter) yield { ...letter, session, clock, length };
      clock += length;
    }
}

/**
 * Whether the text of a holder is in the document. Two people can put two
 * tables one in the other at the same time: then none of them is in it.
 */
export function isInDocument(binding: Binding, holder: Holder) {
  const seen = new Set<Holder>();
  let at: Holder | undefined = holder;
  while (at && at !== binding.root) {
    if (seen.has(at)) return false;
    seen.add(at);
    at = findLetter(binding, at.state.l.get())?.holder;
  }
  return at !== undefined;
}

export function holderIn({ root, doc }: Binding, id: string) {
  if (id === root.id) return root;
  const node = doc.getNodeById(id);
  return node?.is(LexicalDocNode) ? node : undefined;
}

/** The line that the letter at `index` of a holder is in, or the one before. */
export function lineAt(binding: Binding, holder: Holder, index: number) {
  const text = holder.state.t;
  return readLines(
    binding,
    holder,
    pieceStart(text, index),
    pieceEnd(text, index),
  ).findLast(({ from }) => from <= index);
}
