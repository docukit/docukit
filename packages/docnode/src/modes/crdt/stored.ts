import type { Doc } from "../../main.js";
import { MAX_STORED_NODES, readColumns, writeColumns } from "../../columns.js";
import { invalidStored } from "../../utils.js";

// What `crdt()` adds to a stored document (see `JsonNodeLinks` and
// `StoredLinks`) are rows of numbers, written by columns (see
// `writeColumns`). An id or a stamp is two of them: the index of its session
// in `sessions` plus 1, and its clock from another one, which its row says.
// Two zeros are none.

/** An id, or a stamp: the index of its session in `NodeIds`, and its clock. */
export type Name = { s: number; c: number };

/** Adds `name` to the numbers `rows`, its clock from the clock `from`. */
export const nameWriter =
  (sessionIndex: (session: number) => number) =>
  (rows: number[], name: Name | undefined, from: number) => {
    if (name && name.s >= 0) rows.push(sessionIndex(name.s) + 1, name.c - from);
    else rows.push(0, 0);
  };

export const invalidLinks = () => invalidStored("its links are not valid");

/** `value`, which a valid stored document has. */
export function must<T>(value: T | undefined): T {
  if (value === undefined) throw invalidLinks();
  return value;
}

/**
 * The name in the columns `at` and `at + 1` of the row `row`, if any (see
 * `nameWriter`). New ids and stamps come after it (see `CrdtIds`).
 */
export function readName(
  doc: Doc,
  sessions: number[],
  columns: number[][],
  row: number,
  at: number,
  from: number,
) {
  const index = columns[at]![row]!;
  if (index === 0) return undefined;
  const name = {
    s: must(sessions[index - 1]),
    c: columns[at + 1]![row]! + from,
  };
  doc["_crdt"]!.ids.saw(name.c + 1);
  return name;
}

/** The rows of `width` numbers in `numbers`, by columns, or "" without rows. */
export const writeRows = (numbers: readonly number[], width: number) =>
  numbers.length > 0 ? writeColumns(numbers, width) : "";

/**
 * The rows of `width` numbers that `writeRows` wrote as `text`, by columns: an
 * array for each row would take a fifth of the load of an edited text.
 */
export const readRows = (text: unknown, width: number) =>
  text === undefined || text === ""
    ? new Array<number[]>(width).fill([])
    : must(readColumns(text, width, MAX_STORED_NODES));

/** Takes out the parts at the end that are empty. */
export function trim(parts: ({ length: number } | undefined)[]) {
  while (parts.at(-1)?.length === 0) parts.pop();
}

/**
 * `items`, with the session and the clock of the id that `idOf` gives, in the
 * order of those: replicas with the same edits store the same document.
 */
export function byId<T>(
  doc: Doc,
  items: Iterable<T>,
  idOf: (item: T) => string,
) {
  const ids = doc["_crdt"]!.ids;
  return Array.from(items, (item) => {
    const s = ids.split(idOf(item));
    return { item, s, c: ids.splitClock, session: ids.session(s) };
  }).sort((a, b) =>
    a.session === b.session ? a.c - b.c : a.session < b.session ? -1 : 1,
  );
}
