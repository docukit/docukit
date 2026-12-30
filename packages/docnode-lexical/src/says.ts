import type { DocNode, Json } from "@docukit/docnode";
import {
  _INTERNAL_letterId as letterId,
  _INTERNAL_letterOf as letterOf,
  _INTERNAL_valuesOf as valuesOf,
} from "@docukit/docnode/internal";

import { STARTS, type Attrs, type Run } from "./letters.js";
import { OWN_KEY, type LexicalDocNode } from "./lexicalDocNode.js";
import { isJsonObject, isList } from "./props.js";

// The attributes of the letters (see `letters.ts`) are in the root of the
// document, by the ids of the letters: a letter keeps them when it moves to
// another line. Each key of the root that starts with `~` is a say: an author
// said it of some letters, and nobody changes it. For each attribute, a letter
// has
// 1. what the newest say that names the letter has, or else
// 2. what a say has that names letters before it and after it in its line:
//    what others type in a bold text is bold too.

/**
 * A say in the document: `[n, attrs, isOpen, ...ranges]`.
 *
 * - `n`: the newest one has the largest.
 * - `attrs`: `null` is not to have the attribute.
 * - `isOpen`: 1 if its author goes on typing: its last range has all that its
 *   author types from its first letter on. So typing in bold writes nothing
 *   for each letter. Its author closes it to type something else.
 * - Each range is two values: its first letter (an id, or how many letters of
 *   the same author are between it and the end of the range before), and how
 *   many there are. The number is negative if what others type between this
 *   range and the one before it does not get the attributes.
 */
type StoredSay = readonly Json[];

/** Letters of one author, one after the other: `end` is not in it. */
export type Range = { session: string; start: number; end: number };

export type Say = {
  key: string;
  n: number;
  attrs: Attrs;
  isOpen: boolean;
  /** The ranges of each piece: what is typed in a piece gets the attributes. */
  pieces: Range[][];
};

/** A range in the list of the ones of its author. */
type Indexed = Range & {
  say: Say;
  piece: Range[];
  /** The largest end of the ones before it in the list, and of it. */
  max: number;
};

export type Says = ReturnType<typeof createSays>;

/** Reads the says of a document, and writes them. */
export function createSays(root: DocNode) {
  const says = new Map<string, { value: unknown; say: Say | undefined }>();
  /** The ranges that name letters of each author, by their start. */
  const bySession = new Map<string, Indexed[]>();
  const open = new Set<Say>();
  /** The largest number of a say. */
  let last = 0;
  /** How many keys this binding has written. */
  let made = 0;

  /** Reads a key again. Returns the ranges that it had, and has now. */
  function load(key: string, value: unknown) {
    const old = says.get(key)?.say;
    const say = parseSay(key, value);
    if (value === undefined) says.delete(key);
    else says.set(key, { value, say });
    if (old) open.delete(old);
    if (say?.isOpen) open.add(say);
    if (old)
      for (const piece of old.pieces) piece.forEach((r) => unindex(old, r));
    if (say) {
      last = Math.max(last, say.n);
      for (const piece of say.pieces)
        for (const r of piece) index(say, piece, r);
    }
    return [old, say].flatMap((each) => each?.pieces.flat() ?? []);
  }

  function index(say: Say, piece: Range[], range: Range) {
    let list = bySession.get(range.session);
    if (!list) bySession.set(range.session, (list = []));
    const at = firstFrom(list, range.start);
    list.splice(at, 0, { ...range, say, piece, max: 0 });
    updateMax(list, at);
  }

  function unindex(say: Say, range: Range) {
    const list = bySession.get(range.session) ?? [];
    let at = firstFrom(list, range.start);
    while (list[at] && list[at]?.say !== say) at++;
    list.splice(at, 1);
    updateMax(list, at);
  }

  /** The ranges that have letters of `range`. */
  function over({ session, start, end }: Range) {
    const list = bySession.get(session) ?? [];
    const found: Indexed[] = [];
    for (let i = firstFrom(list, end) - 1; i >= 0; i--) {
      const each = list[i]!;
      if (each.max <= start) break;
      if (each.end > start) found.push(each);
    }
    return found;
  }

  /** Finds what changed in the document. Returns the letters that it names. */
  function refresh() {
    const values = valuesOf(root);
    const changed: Range[] = [];
    for (const key of says.keys())
      if (!(key in values)) changed.push(...load(key, undefined));
    for (const key in values)
      if (key.startsWith(OWN_KEY) && says.get(key)?.value !== values[key])
        changed.push(...load(key, values[key]));
    return changed;
  }

  /** Writes a key, or removes it. */
  function write(key: string, stored?: StoredSay) {
    const state: LexicalDocNode["additionalState"] = root.additionalState;
    state.set(key, stored ?? null);
    load(key, valuesOf(root)[key]);
  }

  refresh();
  return {
    refresh,

    /** Writes a say of this author: it is the newest one. */
    add(say: Pick<Say, "attrs" | "isOpen" | "pieces">, session: string) {
      let key: string;
      do key = OWN_KEY + letterId(session, made++);
      while (key in valuesOf(root));
      write(key, storedSay({ ...say, n: last + 1 }));
    },

    /** The author of an open say types something else from `clock` on. */
    close(say: Say, clock: number) {
      const pieces = say.pieces.map((piece) =>
        piece.map((range) =>
          range.end === Infinity ? { ...range, end: clock } : range,
        ),
      );
      write(say.key, storedSay({ ...say, pieces, isOpen: false }));
    },

    remove: (say: Say) => write(say.key),

    openOf: (session: string) =>
      [...open].filter(
        ({ pieces }) => pieces.at(-1)?.at(-1)?.session === session,
      ),

    /** The says that name letters of any of `ranges`. */
    naming: (ranges: Iterable<Range>) =>
      new Set(
        [...ranges].flatMap((range) => over(range).map(({ say }) => say)),
      ),

    /** The letters of a line, given in order, with their attributes. */
    runsOf(line: (Range & { text: string })[]): Run[] {
      const text = line.map((run) => run.text).join("");
      const covers: Cover[] = [];
      const extents = new Map<Range[], Cover>();
      let at = 0;
      for (const run of line) {
        for (const { start, end, say, piece } of over(run)) {
          const cover = {
            say,
            from: at + Math.max(start - run.start, 0),
            to: at + Math.min(end, run.end) - run.start,
            isNamed: true,
          };
          covers.push(cover);
          const extent = extents.get(piece);
          if (!extent) extents.set(piece, { ...cover, isNamed: false });
          else {
            extent.from = Math.min(extent.from, cover.from);
            extent.to = Math.max(extent.to, cover.to);
          }
        }
        at += run.text.length;
      }
      if (covers.length === 0) return text ? [{ text, attrs: {} }] : [];
      // A node that is not a plain text is only of the letters that say it.
      for (const extent of extents.values())
        if (extent.say.attrs.type === undefined) covers.push(extent);
      return coveredRuns(text, covers);
    },
  };
}

/** The attributes of a say, or none, for the letters of a line. */
type Cover = { say: Say; from: number; to: number; isNamed: boolean };

function coveredRuns(text: string, covers: Cover[]) {
  const cuts = new Set([0, text.length]);
  for (const { from, to } of covers) cuts.add(from).add(to);
  covers.sort((a, b) => a.from - b.from);
  const runs: Run[] = [];
  let active: Cover[] = [];
  let next = 0;
  let from = 0;
  for (const to of [...cuts].sort((a, b) => a - b).slice(1)) {
    const now = from;
    active = active.filter((cover) => cover.to > now);
    for (; covers[next] && covers[next]!.from <= now; next++)
      active.push(covers[next]!);
    active.sort(
      (a, b) =>
        Number(a.isNamed) - Number(b.isNamed) ||
        a.say.n - b.say.n ||
        (a.say.key < b.say.key ? -1 : 1),
    );
    const attrs: Record<string, Json> = {};
    for (const { say, isNamed } of active)
      for (const [name, value] of Object.entries(say.attrs))
        if (isNamed || name !== STARTS) attrs[name] = value;
    for (const name in attrs) if (attrs[name] === null) delete attrs[name];
    runs.push({ text: text.slice(from, to), attrs });
    from = to;
  }
  return runs;
}

/** The place in the list of the first range that starts at `start` or after. */
function firstFrom(list: Indexed[], start: number) {
  let low = 0;
  let high = list.length;
  while (low < high) {
    const middle = (low + high) >> 1;
    if (list[middle]!.start < start) low = middle + 1;
    else high = middle;
  }
  return low;
}

function updateMax(list: Indexed[], from: number) {
  for (let i = from; i < list.length; i++) {
    const max = Math.max(list[i - 1]?.max ?? 0, list[i]!.end);
    // The ones after it have it already.
    if (list[i]!.max === max && i > from) break;
    list[i]!.max = max;
  }
}

function parseSay(key: string, value: unknown): Say | undefined {
  if (!isList(value)) return undefined;
  const [n, attrs, isOpen, ...stored] = value;
  if (typeof n !== "number" || !isJsonObject(attrs)) return undefined;
  const pieces: Range[][] = [];
  let session = "";
  let end = 0;
  for (let i = 0; i < stored.length; i += 2) {
    const first = stored[i];
    const length = Number(stored[i + 1]);
    let start = end + Number(first);
    if (typeof first === "string") [session, start] = letterOf(first);
    end = start + Math.abs(length);
    if (start < 0 || !Number.isSafeInteger(start + end)) return undefined;
    if (isOpen && i === stored.length - 2) end = Infinity;
    if (length < 0 || pieces.length === 0) pieces.push([]);
    pieces.at(-1)?.push({ session, start, end });
  }
  return { key, n, attrs: { ...attrs } as Attrs, isOpen: isOpen === 1, pieces };
}

/** Writes a say as the document has it (see `StoredSay`). */
export function storedSay({
  n,
  attrs,
  isOpen,
  pieces,
}: Omit<Say, "key">): StoredSay {
  const stored: Json[] = [n, attrs, isOpen ? 1 : 0];
  let session: string | undefined;
  let last = 0;
  pieces.forEach((piece, p) =>
    piece.forEach((range, i) => {
      const { start, end } = range;
      stored.push(
        range.session === session
          ? start - last
          : letterId(range.session, start),
        // An open one has no end: the length is not read.
        (end === Infinity ? 1 : end - start) * (p > 0 && i === 0 ? -1 : 1),
      );
      session = range.session;
      last = end;
    }),
  );
  return stored;
}
