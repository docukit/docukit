import { base64Alphabet } from "./idGenerator.js";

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
const DIGITS = new Int8Array(128).fill(-1);
for (let i = 0; i < 64; i++) {
  CODES[i] = base64Alphabet.charCodeAt(i);
  DIGITS[base64Alphabet.charCodeAt(i)] = i;
}

/** In `ONE_DIGIT`: a code that is not a digit, or the first of a longer number. */
const INVALID = 100;
const MORE = 101;
/** The number of each one-digit code, after zigzag (see `readColumn`). */
const ONE_DIGIT = new Int8Array(128).fill(INVALID);
for (let i = 0; i < 64; i++)
  ONE_DIGIT[base64Alphabet.charCodeAt(i)] =
    i >= 32 ? MORE : i % 2 === 0 ? i / 2 : -(i + 1) / 2;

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

const invalid = () =>
  new Error("Invalid stored document: it has a column that is not valid.");

const tooLong = (max: number) =>
  new Error(`Invalid stored document: a column has more than ${max} numbers.`);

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

/** Writes `value`, not negative (already zigzag), as digits. */
function put(value: number) {
  reserve(11);
  // Not `& 31` and `>>> 5`: a clock can take more than 32 bits.
  while (value >= 32) {
    const digit = value % 32;
    bytes[length++] = CODES[32 + digit]!;
    value = (value - digit) / 32;
  }
  bytes[length++] = CODES[value]!;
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
 * A column of numbers of any sign: the numbers of `numbers` from `from`,
 * every `step`. A number that comes once is written times 2; one that comes
 * more times, times 2 plus 1, then how many more times it comes:
 * `[-1, 4, 4, 4]` is `-2, 9, 2`.
 */
function putSignedColumn(
  numbers: readonly number[],
  from: number,
  step: number,
) {
  for (let at = from; at < numbers.length; ) {
    const value = numbers[at]!;
    let end = at + step;
    while (end < numbers.length && numbers[end] === value) end += step;
    const twice = 2 * value;
    if (end === at + step) put(twice < 0 ? -2 * twice - 1 : 2 * twice);
    else {
      put(twice < 0 ? -2 * twice - 3 : 2 * twice + 2);
      put(2 * ((end - at) / step - 1));
    }
    at = end;
  }
}

/**
 * The three columns of id runs (see `IdsWriter`), `runs` being a session,
 * a clock and a length for each run, in one string with a comma between
 * them. One string made at once, not joined from three: V8 keeps a joined
 * string as its parts, and one such string in a stored document takes
 * `JSON.stringify` off its fast path for the whole document (2.4 ms against
 * 0.9 ms for a document of 10,000 nodes).
 */
export function writeIdColumns(runs: readonly number[]) {
  putSignedColumn(runs, 0, 3);
  reserve(1);
  bytes[length++] = COMMA;
  putSignedColumn(runs, 1, 3);
  reserve(1);
  bytes[length++] = COMMA;
  putSignedColumn(runs, 2, 3);
  return written();
}

/**
 * The numbers of `writeColumn`, at most `max`: it throws before a repeat
 * goes past it, so a column of a few characters cannot fill the memory.
 */
export function readColumn(column: unknown, max: number) {
  if (typeof column !== "string") throw invalid();
  const numbers: number[] = [];
  let last = -1;
  for (let i = 0; i < column.length; i++) {
    const code = column.charCodeAt(i);
    // Most numbers are one digit: its number is in a table.
    let number = code < 128 ? ONE_DIGIT[code]! : INVALID;
    if (number === INVALID) throw invalid();
    if (number === MORE) {
      let value = 0;
      let scale = 1;
      for (;;) {
        const digit = DIGITS[column.charCodeAt(i++)] ?? -1;
        if (digit < 0) throw invalid();
        if (digit < 32) {
          value += digit * scale;
          break;
        }
        value += (digit - 32) * scale;
        if (scale === MAX_SCALE) throw invalid();
        scale *= 32;
      }
      i--;
      number = value % 2 === 0 ? value / 2 : -(value + 1) / 2;
    }
    if (number >= 0) {
      if (numbers.length === max) throw tooLong(max);
      numbers.push(number);
      last = number;
    } else {
      if (last < 0) throw invalid();
      if (numbers.length - number > max) throw tooLong(max);
      for (let k = number; k < 0; k++) numbers.push(last);
    }
  }
  return numbers;
}

/**
 * The numbers of `writeSignedColumn`: `text` from `from` up to `to`, at most
 * `max` (see `readColumn`).
 */
export function readSignedColumn(
  text: string,
  from: number,
  to: number,
  max: number,
) {
  const numbers: number[] = [];
  let value = 0;
  let scale = 1;
  /** The number that comes more times, or NaN if the next one is a number. */
  let repeated = NaN;
  for (let i = from; i < to; i++) {
    const code = text.charCodeAt(i);
    const digit = code < 128 ? DIGITS[code]! : -1;
    if (digit < 0) throw invalid();
    if (digit >= 32) {
      value += (digit - 32) * scale;
      if (scale === MAX_SCALE) throw invalid();
      scale *= 32;
      continue;
    }
    value += digit * scale;
    const number = value % 2 === 0 ? value / 2 : -(value + 1) / 2;
    value = 0;
    scale = 1;
    if (repeated === repeated) {
      if (number < 1) throw invalid();
      if (numbers.length + number >= max) throw tooLong(max);
      for (let k = 0; k <= number; k++) numbers.push(repeated);
      repeated = NaN;
    } else if (number % 2 === 0) {
      if (numbers.length === max) throw tooLong(max);
      numbers.push(number / 2);
    } else repeated = (number - 1) / 2;
  }
  if (scale !== 1 || repeated === repeated) throw invalid();
  return numbers;
}

/**
 * The three columns of `writeIdColumns`, at most `max` runs, or `undefined`
 * if `text` is not three columns of the same length.
 */
export function readIdColumns(text: unknown, max: number) {
  if (typeof text !== "string") return undefined;
  const first = text.indexOf(",");
  const second = text.indexOf(",", first + 1);
  if (first < 0 || second < 0 || text.includes(",", second + 1))
    return undefined;
  const sessions = readSignedColumn(text, 0, first, max);
  const clocks = readSignedColumn(text, first + 1, second, max);
  const lengths = readSignedColumn(text, second + 1, text.length, max);
  if (sessions.length !== lengths.length || clocks.length !== lengths.length)
    return undefined;
  return { sessions, clocks, lengths };
}

/**
 * The sessions of a stored document, as one string: first the column of
 * their lengths (see `writeColumn`), where most sessions take one repeat
 * since they have the same length, then a comma. Then, like the front coding
 * of sorted keys in an index, each session says how many characters it
 * shares with the one before, without zigzag, then the ones it adds:
 * sessions of `NodeIds` made close in time share their first characters.
 */
export function writeSessions(sessions: readonly string[]) {
  if (sessions.length === 0) return "";
  for (let at = 0; at < sessions.length; ) {
    const value = sessions[at]!.length;
    let end = at + 1;
    while (end < sessions.length && sessions[end]!.length === value) end++;
    put(2 * value);
    if (end > at + 1) put(2 * (end - at - 1) - 1);
    at = end;
  }
  reserve(1);
  bytes[length++] = COMMA;
  let previous = "";
  /** The characters the last session shared with the one before it. */
  let prefix = "";
  for (const session of sessions) {
    // Sessions made close in time share the same first characters: a
    // native `startsWith` checks those, and the loop only the rest.
    let shared = 0;
    if (prefix !== "" && session.startsWith(prefix)) shared = prefix.length;
    while (
      shared < session.length &&
      shared < previous.length &&
      session.charCodeAt(shared) === previous.charCodeAt(shared)
    )
      shared++;
    if (shared !== prefix.length) prefix = session.slice(0, shared);
    // Most sessions share fewer than 32: one digit (see `readVarint`).
    reserve(session.length + 2);
    if (shared < 32) bytes[length++] = CODES[shared]!;
    else put(shared);
    for (let at = shared; at < session.length; at++) {
      const code = session.charCodeAt(at);
      // Not one byte: the sessions are written as text instead.
      if (code >= 128) {
        length = 0;
        return sessionsAsText(sessions);
      }
      bytes[length++] = code;
    }
    previous = session;
  }
  return written();
}

const COMMA = ",".charCodeAt(0);

/** `writeSessions` of sessions with a character that is not ASCII. */
function sessionsAsText(sessions: readonly string[]) {
  // Parts joined once, not added one by one (see `writeIdColumns`).
  const parts = [writeColumn(sessions.map((session) => session.length)), ","];
  let previous = "";
  for (const session of sessions) {
    let shared = 0;
    while (
      shared < session.length &&
      shared < previous.length &&
      session.charCodeAt(shared) === previous.charCodeAt(shared)
    )
      shared++;
    put(shared);
    parts.push(written(), session.slice(shared));
    previous = session;
  }
  return parts.join("");
}

/** The sessions of `writeSessions`, or `undefined` if the text is not valid. */
export function readSessions(text: unknown) {
  if (typeof text !== "string") return undefined;
  if (text === "") return [];
  const comma = text.indexOf(",");
  if (comma < 1) return undefined;
  // Each session takes at least one character after the comma.
  const lengths = readColumn(text.slice(0, comma), text.length - comma - 1);
  const sessions: string[] = [];
  let previous = "";
  let at = comma + 1;
  for (const total of lengths) {
    const shared = readVarint(text, at);
    at = nextAt;
    if (shared < 0 || shared > previous.length || shared > total)
      return undefined;
    const end = at + total - shared;
    if (end > text.length) return undefined;
    previous = previous.slice(0, shared) + text.slice(at, end);
    at = end;
    sessions.push(previous);
  }
  return at === text.length ? sessions : undefined;
}

/** Where `readVarint` stopped. */
let nextAt = 0;

/**
 * The non-negative varint of `text` at `at`, or -1 if there is none: the
 * characters a session shares, which `writeSessions` writes with at most 2
 * digits.
 */
function readVarint(text: string, at: number) {
  let value = 0;
  for (let scale = 1; scale <= 32; scale *= 32) {
    const code = text.charCodeAt(at++);
    const digit = code < 128 ? DIGITS[code]! : -1;
    if (digit < 0) break;
    if (digit < 32) {
      nextAt = at;
      return value + digit * scale;
    }
    value += (digit - 32) * scale;
  }
  nextAt = at;
  return -1;
}

/**
 * The largest number that `putSmall` writes with operations on bits: 2^30 - 1,
 * as a literal, which a bundler drops where `putSmall` is not used.
 */
const MAX_SMALL = 0x3fffffff;

/**
 * `put`, by operations on bits for a number of up to 30 bits: twice as fast
 * for a long column. Only `writeColumns` uses it, which `crdt()` writes with.
 */
function putSmall(value: number) {
  if (value > MAX_SMALL) return put(value);
  reserve(7);
  let rest = value | 0;
  while (rest > 31) {
    bytes[length++] = CODES[32 | (rest & 31)]!;
    rest >>>= 5;
  }
  bytes[length++] = CODES[rest]!;
}

/**
 * `width` columns of numbers of any sign, as `writeIdColumns` writes three
 * (see `putSignedColumn`).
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
      if (end === at + width) putSmall(twice < 0 ? -2 * twice - 1 : 2 * twice);
      else {
        putSmall(twice < 0 ? -2 * twice - 3 : 2 * twice + 2);
        putSmall(2 * ((end - at) / width - 1));
      }
      at = end;
    }
  }
  return written();
}

/** The columns of `writeColumns`, at most `max` numbers each, or `undefined`. */
export function readColumns(text: unknown, width: number, max: number) {
  if (typeof text !== "string") return undefined;
  const parts = text.split(",", width + 1);
  const columns = parts.map((part) =>
    readSignedColumn(part, 0, part.length, max),
  );
  const size = columns[0]!.length;
  return columns.length === width && columns.every((c) => c.length === size)
    ? columns
    : undefined;
}
