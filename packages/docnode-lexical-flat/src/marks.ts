import type { TextMethods } from "@docukit/docnode";
import {
  _INTERNAL_letterCodeAt as letterCodeAt,
  _INTERNAL_runAt as runAt,
} from "@docukit/docnode/internal";

/**
 * All the lines of a zone (the root, or a table cell) are in one text, each one
 * between a letter where it starts and a letter where it ends:
 * `START letters END`. Unicode keeps both for the inside of a program: no text
 * has them.
 */
export const START = "\uFDD0";
export const END = "\uFDD1";

/** The letter of a node without text in a line: an image, a mention. */
export const OBJECT = "\uFFFC";

const START_CODE = START.charCodeAt(0);
const END_CODE = END.charCodeAt(0);
const MARKS = /[\uFDD0\uFDD1]/g;
/** Also the ones that only `write.ts` has, to compare lines. */
const OURS = /[\uFDD0-\uFDD4]/g;

export const isMark = (code: number) =>
  code === START_CODE || code === END_CODE;
export const isStart = (code: number) => code === START_CODE;
export const isEnd = (code: number) => code === END_CODE;

/** The first mark of a string from `from` on, or its end. */
export function nextMark(text: string, from: number) {
  for (let i = from; i < text.length; i++)
    if (isMark(text.charCodeAt(i))) return i;
  return text.length;
}

export const hasMarks = (text: string) => nextMark(text, 0) < text.length;

/** A text of the user, which cannot have our letters. */
export const withoutMarks = (text: string) => text.replace(OURS, "\uFFFD");

// A PIECE of a text is a START and all that is after it until the next one:
// a line, nearly always. It is more or less than that when somebody deleted a
// mark (see `readLines`).

/** Where the piece of the letter at `index` starts. */
export function pieceStart(text: TextMethods, index: number) {
  let i = index;
  while (i > 0 && !isStart(letterCodeAt(text, i))) i--;
  return i;
}

/** Where the piece of the letter at `index` ends. */
export function pieceEnd(text: TextMethods, index: number) {
  for (const run of runsIn(text, index + 1)) {
    const at = run.text.indexOf(START);
    if (at >= 0) return run.at + at;
  }
  return text.length;
}

/** The letters of a text from `from` to `to`, as runs: each one at `at` in it. */
export function* runsIn(text: TextMethods, from = 0, to = text.length) {
  for (let at = from; at < to; ) {
    const run = runAt(text, at);
    if (!run) return;
    const letters = run.text.slice(0, to - at);
    yield { at, session: run.session, clock: run.clock, text: letters };
    at += letters.length;
  }
}

/** Whether a line starts in a text. */
export const hasStart = (text: TextMethods) => pieceEnd(text, -1) < text.length;

/** How many letters are from `from` to `to`, without the marks. */
export function countLetters(text: TextMethods, from: number, to: number) {
  let count = 0;
  for (const run of runsIn(text, from, to))
    count += run.text.replace(MARKS, "").length;
  return count;
}

/**
 * Whether letters that came or went from `from` to `to` can make a line, end one
 * or join two (see `readLines`), as the letters of a line without marks do. The
 * ones between a START and an END cannot.
 */
export function changesLines(text: TextMethods, from: number, to: number) {
  for (let i = from; i <= to; i++) {
    const before = i > 0 ? letterCodeAt(text, i - 1) : END_CODE;
    const after = i < text.length ? letterCodeAt(text, i) : START_CODE;
    if (before === END_CODE) return true;
    if (before === START_CODE && after === START_CODE) return true;
  }
  return false;
}
