import type { Doc, DocNode, Json } from "@docukit/docnode";
import {
  _INTERNAL_lettersIn as lettersIn,
  _INTERNAL_nextLetter as nextLetter,
} from "@docukit/docnode/internal";
import type { ElementNode, NodeKey } from "lexical";

import {
  $isTextLetter,
  runsOf,
  STARTS,
  type Attrs,
  type Run,
} from "./letters.js";
import { letterAt } from "./letterSelection.js";
import type { LexicalDocNode } from "./lexicalDocNode.js";
import type { LineChange, Lost, Segment } from "./matchLetters.js";
import { equalJson, isJsonObject } from "./props.js";
import type { Range, Say } from "./says.js";
import {
  $lettersOf,
  $lineOfDoc,
  type Binding,
  type TextRange,
} from "./show.js";
import { $textsOf } from "./view.js";

/** A line of the editor that an update changed. */
export type Line = LineChange & {
  key: NodeKey;
  /** None if it left the editor. */
  element: ElementNode | undefined;
  /** None for a new one, until it is in the document. */
  docNode: LexicalDocNode | undefined;
  /** The letters that it had. */
  letters: TextRange[];
  /** What the editor shows in it now. */
  runs: Run[];
  /** The block whose letters stay where they are: it goes in this line. */
  joined?: Line;
};

/** Puts in each line the letters that `segments` say, and deletes the lost ones. */
export function writeLetters(
  doc: Doc,
  segments: Map<Line, Segment<Line>[]>,
  lost: Lost<Line>[],
) {
  type Text = LexicalDocNode["state"]["t"];
  // `state.t` is another object each time.
  const texts = new Map<DocNode, Text>();
  const placeOf = (id: string | undefined) => {
    const letter = id === undefined ? undefined : doc.getLetterById(id);
    if (!letter) return undefined;
    let text = texts.get(letter.node);
    if (!text) {
      text = (letter.node as LexicalDocNode).state.t;
      texts.set(letter.node, text);
    }
    return { text, index: letter.index };
  };
  /** The letters of a line from `start` to `end`, by where they are now. */
  const placesOf = ({ letters }: Line, start: number, end: number) => {
    const places: { text: Text; index: number; length: number }[] = [];
    for (let i = start; i < end; i++) {
      const place = placeOf(letterAt(letters, i));
      if (!place) continue;
      const last = places.at(-1);
      if (last?.text === place.text && last.index + last.length === place.index)
        last.length++;
      else places.push({ ...place, length: 1 });
    }
    return places;
  };

  for (const [line, parts] of segments) {
    const { docNode, joined } = line;
    if (!docNode) continue;
    let prev: string | undefined;
    for (const part of parts) {
      const last =
        "line" in part
          ? letterAt(part.line.letters, part.start + part.length - 1)
          : undefined;
      if ("line" in part && (part.line === line || part.line === joined)) {
        prev = last;
        continue;
      }
      const place = placeOf(prev);
      const text = place?.text ?? docNode.state.t;
      let index = place ? place.index + 1 : 0;
      if ("text" in part) {
        text.insert(index, part.text);
        prev = text.idAt(index + part.text.length - 1);
        continue;
      }
      const { line: from, start, length } = part;
      for (const each of placesOf(from, start, start + length)) {
        each.text.moveTo(each.index, each.length, text, index);
        index += each.length;
      }
      prev = last;
    }
  }
  // The ones of a line that left the editor go with it.
  for (const { line, start, end } of lost)
    if (line.element || [...segments.keys()].some((to) => to.joined === line))
      for (const { text, index, length } of placesOf(
        line,
        start,
        end,
      ).reverse())
        text.delete(index, length);
}

/**
 * Writes how the letters of `lines` look, by says (see `says.ts`): what the
 * editor shows and the document does not. `clock` is the one of the first
 * letter of this update.
 */
export function $writeLooks(
  all: Line[],
  lost: Lost<Line>[],
  clock: number,
  binding: Binding,
) {
  const { doc, says } = binding;
  const [session, end] = nextLetter(doc);
  const lines = all.flatMap((line) => {
    if (!line.docNode || !line.element) return [];
    const letters = $lettersOf(line.docNode);
    const text = letters.map((range) => range.text).join("");
    return text === line.next ? [{ ...line, letters }] : [];
  });
  const isFresh = (range: Range) =>
    range.session === session && range.end > clock;

  /** What this update typed: the first and the last letters. */
  const typed = lines.flatMap((line) =>
    partsIn(line.letters, 0, Infinity)
      .filter(({ part }) => isFresh(part))
      .map(({ part: range, at }) => {
        const skip = Math.max(clock - range.start, 0);
        return { line, from: at + skip, to: at + range.end - range.start };
      }),
  );
  const [first] = typed;
  const typedCount = typed.reduce((sum, { from, to }) => sum + to - from, 0);

  const isAlive = ({ session, start, end }: Range) =>
    !lettersIn(doc, session, start, end).next().done;
  const rangesOf = ({ pieces }: Say, end: number) =>
    pieces
      .flat()
      .map((range) => (range.end === Infinity ? { ...range, end } : range));

  // What this author types now goes on with an open say, or closes it.
  if (first)
    for (const say of says.openOf(session)) {
      const hasOld = rangesOf(say, clock).some(isAlive);
      const before = rangesIn(first.line.letters, first.from - 1, first.from);
      const goesOn =
        typed.length === 1 &&
        slice(first.line.runs, first.from, first.to).every(({ attrs }) =>
          Object.entries(say.attrs).every(([name, value]) =>
            equalJson(attrs[name] ?? null, value),
          ),
        ) &&
        (!hasOld || says.naming(before).has(say));
      if (goesOn) continue;
      if (hasOld) says.close(say, clock);
      else says.remove(say);
    }

  const $changes = () =>
    lines.flatMap((line) => {
      if (!line.docNode) return [];
      const now = runsOf($lineOfDoc(line.docNode, binding));
      return changesOf(now, line.runs).map((change) => ({ line, ...change }));
    });
  let changes = $changes();

  // The says that nothing is left of: their letters are gone, or have other
  // attributes now. Someone else's open one also names letters that are not
  // here yet.
  const touched = [
    ...lost.map(({ line, start, end }) => ({ line, from: start, to: end })),
    ...changes,
  ].flatMap(({ line, from, to }) => rangesIn(line.letters, from, to));
  /** The line of each node, and how many letters of it are before the node. */
  const places = new Map<DocNode, { line: Line; at: number }>();
  for (const line of lines) {
    let at = 0;
    for (const text of line.docNode ? $textsOf(line.docNode) : []) {
      places.set(text, { line, at });
      at += text.state.t.length;
    }
  }
  /** Whether no letter has now in the editor what `say` gives. */
  const isOver = (say: Say) => {
    const names = Object.entries(say.attrs);
    for (const { session, start, end: to } of rangesOf(say, end))
      for (const letter of lettersIn(doc, session, start, to)) {
        const place = places.get(letter.node);
        if (!place) return false;
        const from = place.at + letter.index;
        for (const { attrs } of slice(
          place.line.runs,
          from,
          from + letter.length,
        ))
          if (
            names.some(([name, value]) => equalJson(attrs[name] ?? null, value))
          )
            return false;
      }
    return true;
  };
  let isRemoved = false;
  for (const say of says.naming(touched)) {
    const isOwn = say.pieces.flat().at(-1)?.session === session;
    if (say.isOpen && (!isOwn || !changes.length)) continue;
    if (!isOver(say)) continue;
    says.remove(say);
    isRemoved = true;
  }
  if (isRemoved) changes = $changes();

  // One say for all the letters that get the same attributes.
  const byAttrs = new Map<string, { attrs: Attrs; pieces: Range[][] }>();
  for (const { line, from, to, attrs } of changes) {
    const full = $withIgnored(attrs, line, from, binding);
    const key = JSON.stringify(Object.entries(full).sort());
    let say = byAttrs.get(key);
    if (!say) byAttrs.set(key, (say = { attrs: full, pieces: [] }));
    say.pieces.push(rangesIn(line.letters, from, to));
  }
  let canOpen = typed.length === 1 && typedCount <= MAX_TYPED;
  for (const { attrs, pieces } of byAttrs.values()) {
    const last = pieces.at(-1)?.at(-1);
    // The author goes on typing with the same attributes.
    const isOpen =
      canOpen &&
      last?.session === session &&
      last.end === end &&
      !(STARTS in attrs) &&
      $isTextLetter(attrs.type);
    if (isOpen) {
      last.end = Infinity;
      canOpen = false;
    }
    says.add({ attrs, pieces, isOpen }, session);
  }
}

/**
 * Keeps the props of a link that this app does not know, when it changes
 * another one: all of them are one attribute.
 */
function $withIgnored(
  attrs: Attrs,
  { letters }: Line,
  at: number,
  { says, ignored }: Binding,
): Attrs {
  if (ignored.size === 0) return attrs;
  const [now] = slice(says.runsOf(letters), at, at + 1);
  return Object.fromEntries(
    Object.entries(attrs).map(([name, value]) => {
      const old = now?.attrs[name];
      if (!name.startsWith("<") || !isJsonObject(value) || !isJsonObject(old))
        return [name, value];
      const kept = Object.entries(old).filter(([key]) =>
        ignored.has(`${name.slice(1)}|${key}`),
      );
      return [name, { ...value, ...Object.fromEntries(kept) }];
    }),
  );
}

/** The most letters that a key types: an emoji has two. */
const MAX_TYPED = 2;

/** Where each part of a line ends. A line does not change. */
const ends = new WeakMap<object, number[]>();

/**
 * The parts of a line that have letters from `from` to `to`, each one with how
 * many letters are before it. It does not go through the others: a line can
 * have thousands, and somebody can ask for each of them.
 */
function partsIn<Part extends { text: string }>(
  line: Part[],
  from: number,
  to: number,
) {
  let own = ends.get(line);
  if (!own) {
    let end = 0;
    own = line.map(({ text }) => (end += text.length));
    ends.set(line, own);
  }
  let low = 0;
  for (let high = line.length; low < high; ) {
    const middle = (low + high) >> 1;
    if (own[middle]! <= from) low = middle + 1;
    else high = middle;
  }
  const parts: { part: Part; at: number }[] = [];
  for (; low < line.length; low++) {
    const at = own[low - 1] ?? 0;
    if (at >= to) break;
    parts.push({ part: line[low]!, at });
  }
  return parts;
}

/** The ranges of the letters of a line from `from` to `to`. */
const rangesIn = (letters: TextRange[], from: number, to: number): Range[] =>
  partsIn(letters, from, to).map(({ part: { session, start, end }, at }) => ({
    session,
    start: start + Math.max(from - at, 0),
    end: Math.min(end, start + to - at),
  }));

/** The runs of a line from `from` to `to`. */
const slice = (runs: Run[], from: number, to: number) =>
  partsIn(runs, from, to).map(({ part }) => part);

/** Where two lines with the same letters differ, and what they have to get. */
function changesOf(now: Run[], wanted: Run[]) {
  const changes: { from: number; to: number; attrs: Attrs }[] = [];
  let from = 0;
  let [i, j] = [0, 0];
  let [endNow, endWanted] = [
    now[0]?.text.length ?? 0,
    wanted[0]?.text.length ?? 0,
  ];
  while (now[i] && wanted[j]) {
    const to = Math.min(endNow, endWanted);
    const attrs = differenceOf(now[i]!.attrs, wanted[j]!.attrs);
    if (Object.keys(attrs).length > 0) {
      const last = changes.at(-1);
      if (last?.to === from && equalJson(last.attrs, attrs)) last.to = to;
      else changes.push({ from, to, attrs });
    }
    from = to;
    if (endNow === to) endNow += now[++i]?.text.length ?? 0;
    if (endWanted === to) endWanted += wanted[++j]?.text.length ?? 0;
  }
  return changes;
}

function differenceOf(now: Attrs, wanted: Attrs) {
  const attrs: Record<string, Json> = {};
  for (const [name, value] of Object.entries(wanted))
    if (!equalJson(now[name], value)) attrs[name] = value;
  for (const name of Object.keys(now))
    if (!(name in wanted)) attrs[name] = null;
  return attrs;
}
