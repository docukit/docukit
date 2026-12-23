import { DIGITS, base64Alphabet } from "./idGenerator.js";
import { invalidStored } from "./utils.js";

// The columns of numbers of a stored document (see `JsonDoc`). Like the
// columns of Yjs's update format (lib0's `UintOptRleEncoder` and
// `IntDiffOptRleEncoder`), a value repeated is written once with how many
// more times it comes, and each number is a varint: digits of 5 bits, the
// smallest first, with a sixth bit that says more digits follow. Unlike
// lib0's bytes, each digit is a character of the alphabet of ids, so a
// column is one JSON string: a small number takes one character, and the
// JSON has no commas between numbers. Before its digits, a number is turned
// into a non-negative one, as lib0 and Protocol Buffers' zigzag do: `n` is
// `2n`, `-n` is `2n - 1`.

const CODES = new Uint8Array(64);
for (let i = 0; i < 64; i++) CODES[i] = base64Alphabet.charCodeAt(i);

/**
 * The most nodes a stored document loads. A repeat is a few characters, so
 * without a bound a stored document of a few characters could ask for more
 * nodes than memory holds. A loaded node takes about 215 bytes: 4 million
 * are about 860 MB, and 400 times a document of 10,000 nodes.
 */
export const MAX_STORED_NODES = 4_000_000;

/**
 * The largest scale of a digit: a number has at most 11 digits, 55 bits. A
 * clock has up to 48 bits (see `MAX_CLOCK`), times 2 twice in an id run.
 */
const MAX_SCALE = 32 ** 10;

/**
 * Bytes of the alphabet as text. Faster than `String.fromCharCode` of the
 * bytes: 0.5 µs against 35 µs for a column of 17,500 characters.
 */
const ascii = new TextDecoder();

const invalid = () => invalidStored("it has a column that is not valid");

const tooLong = (max: number) =>
  invalidStored(`a column has more than ${max} numbers`);

// The column being written: one buffer for all, since a document writes its
// columns one after the other.
let bytes = new Uint8Array(4096);
let length = 0;

/** Makes room for `count` more bytes. */
function reserve(count: number) {
  if (length + count <= bytes.length) return;
  const more = new Uint8Array(2 * (length + count));
  more.set(bytes);
  bytes = more;
}

/**
 * The largest number that `put` writes with operations on bits: 2^30 - 1, as
 * a literal, which a bundler drops where `put` is not used.
 */
const MAX_SMALL = 0x3fffffff;

/** Writes `value`, not negative (already zigzag), as digits. */
function put(value: number) {
  reserve(11);
  // Not on bits: a clock can take more than 32 bits.
  while (value > MAX_SMALL) {
    const digit = value % 32;
    bytes[length++] = CODES[32 + digit]!;
    value = (value - digit) / 32;
  }
  // On bits: twice as fast for a long column.
  let rest = value | 0;
  while (rest > 31) {
    bytes[length++] = CODES[32 | (rest & 31)]!;
    rest >>>= 5;
  }
  bytes[length++] = CODES[rest]!;
}

/** The column written, as text. */
function written() {
  const text = ascii.decode(bytes.subarray(0, length));
  length = 0;
  return text;
}

/**
 * A column of non-negative numbers. Each one is written as it is, and a
 * negative number after it says how many more times it comes: `[3, 3, 3, 0]`
 * is `3, -2, 0`.
 */
export function writeColumn(numbers: readonly number[]) {
  // One loop over the numbers, not a call per number: the save of a
  // document runs it a few times, and V8 optimizes a long loop while it
  // runs.
  for (let at = 0; at < numbers.length; ) {
    const value = numbers[at]!;
    let end = at + 1;
    while (end < numbers.length && numbers[end] === value) end++;
    put(2 * value);
    // -n in zigzag.
    if (end > at + 1) put(2 * (end - at - 1) - 1);
    at = end;
  }
  return written();
}

/**
 * The numbers of `writeColumn`, or with `isSigned` of a column of
 * `writeColumns`, at most `max`: it throws before a repeat goes past it, so a
 * column of a few characters cannot fill the memory.
 *
 * @internal `@docukit/compat` reads the sessions of 0.5 with it.
 */
export function readColumn(
  column: unknown,
  max: number,
  isSigned = false,
  from = 0,
  to = Infinity,
) {
  if (typeof column !== "string") throw invalid();
  const numbers: number[] = [];
  let value = 0;
  let scale = 1;
  let last = -1;
  /** Whether the next number says how many more times `last` comes. */
  let isRepeat = false;
  const shift = isSigned ? 2 : 1;
  const end = Math.min(to, column.length);
  for (let i = from; i < end; i++) {
    const digit = DIGITS[column.charCodeAt(i)] ?? -1;
    // Most numbers are one digit, from 0 on, and come once: a fast path, 1.5 ns
    // less for each.
    if (
      digit >= 0 &&
      digit < 32 &&
      (digit & (2 * shift - 1)) === 0 &&
      scale === 1 &&
      !isRepeat &&
      numbers.length < max
    ) {
      last = digit >> shift;
      numbers.push(last);
      continue;
    }
    if (digit < 0) throw invalid();
    if (digit > 31) {
      value += (digit - 32) * scale;
      if (scale === MAX_SCALE) throw invalid();
      scale *= 32;
      continue;
    }
    value += digit * scale;
    let number = value % 2 === 0 ? value / 2 : -(value + 1) / 2;
    value = 0;
    scale = 1;
    let count = 1;
    if (isSigned ? isRepeat : number < 0) {
      count = isSigned ? number : -number;
      if (count < 1 || (!isSigned && last < 0)) throw invalid();
      isRepeat = false;
    } else {
      isRepeat = isSigned && number % 2 !== 0;
      if (isSigned) number = Math.floor(number / 2);
      last = number;
    }
    if (numbers.length + count > max) throw tooLong(max);
    for (; count > 0; count--) numbers.push(last);
  }
  if (scale !== 1 || isRepeat) throw invalid();
  return numbers;
}

/**
 * The sessions of a stored document, as one string: first the column of
 * their lengths (see `writeColumn`), where most sessions take one repeat
 * since they have the same length, then a dot, then the sessions one after
 * the other. A session is random (see `NodeIds`), so two of them share
 * nothing worth writing once. The dot is not a digit of the column: a
 * document of 0.5, which wrote a comma there, does not load.
 */
export function writeSessions(sessions: readonly string[]) {
  if (sessions.length === 0) return "";
  const lengths = writeColumn(sessions.map((session) => session.length));
  return `${lengths}.${sessions.join("")}`;
}

/** The sessions of `writeSessions`, or `undefined` if the text is not valid. */
export function readSessions(text: unknown) {
  if (typeof text !== "string") return undefined;
  if (text === "") return [];
  const dot = text.indexOf(".");
  if (dot < 1) return undefined;
  // Each session takes at least one character after the dot. One more: an
  // empty session throws as a session that is not valid.
  const lengths = readColumn(text.slice(0, dot), text.length - dot);
  const sessions: string[] = [];
  let at = dot + 1;
  for (const total of lengths) {
    const end = at + total;
    if (end > text.length) return undefined;
    sessions.push(text.slice(at, end));
    at = end;
  }
  return at === text.length ? sessions : undefined;
}

const COMMA = ",".charCodeAt(0);

/**
 * `width` columns of numbers of any sign, the numbers of `numbers` taking
 * turns, in one string with a comma between them. A number that comes once
 * is written times 2; one that comes more times, times 2 plus 1, then how
 * many more times it comes: `[-1, 4, 4, 4]` is `-2, 9, 2`.
 *
 * One string made at once, not joined from its parts: V8 keeps a joined
 * string as its parts, and one such string in a stored document takes
 * `JSON.stringify` off its fast path for the whole document (2.4 ms against
 * 0.9 ms for a document of 10,000 nodes).
 */
export function writeColumns(numbers: readonly number[], width: number) {
  for (let column = 0; column < width; column++) {
    if (column > 0) {
      reserve(1);
      bytes[length++] = COMMA;
    }
    for (let at = column; at < numbers.length; ) {
      const value = numbers[at]!;
      let end = at + width;
      while (end < numbers.length && numbers[end] === value) end += width;
      const twice = 2 * value;
      if (end === at + width) put(twice < 0 ? -2 * twice - 1 : 2 * twice);
      else {
        put(twice < 0 ? -2 * twice - 3 : 2 * twice + 2);
        put(2 * ((end - at) / width - 1));
      }
      at = end;
    }
  }
  return written();
}

/** The columns of `writeColumns`, at most `max` numbers each, or `undefined`. */
export function readColumns(text: unknown, width: number, max: number) {
  if (typeof text !== "string") return undefined;
  const columns: number[][] = [];
  // Read where they are: not `split`, which a small document notices.
  for (let to = -1; to < text.length && columns.length <= width; ) {
    const from = to + 1;
    to = text.indexOf(",", from);
    if (to < 0) to = text.length;
    columns.push(readColumn(text, max, true, from, to));
  }
  if (columns.length !== width) return undefined;
  for (const { length } of columns)
    if (length !== columns[0]!.length) return undefined;
  return columns;
}

/**
 * The three columns of id runs (see `IdsWriter`), `runs` being a session, a
 * clock and a length for each run.
 */
export const writeIdColumns = (runs: readonly number[]) =>
  writeColumns(runs, 3);

/**
 * The three columns of `writeIdColumns`, at most `max` runs, or `undefined`
 * if `text` is not three columns of the same length.
 */
export function readIdColumns(text: unknown, max: number) {
  const columns = readColumns(text, 3, max);
  return (
    columns && {
      sessions: columns[0]!,
      clocks: columns[1]!,
      lengths: columns[2]!,
    }
  );
}
