import {
  _INTERNAL_keepsDeleted as keepsDeleted,
  _INTERNAL_letterCodeAt as letterCodeAt,
  _INTERNAL_letterId as letterId,
  _INTERNAL_nextStep as nextStep,
  _INTERNAL_parseLetterId as parseLetterId,
  _INTERNAL_runAt as runAt,
} from "@docukit/docnode/internal";
import type { Binding } from "./binding.js";
import { beforeCommit, type Holder } from "./config.js";
import { findLetter, holderIn, isEndAt, isInDocument } from "./docLines.js";
import { isRecord } from "./json.js";
import { isEnd, isStart } from "./marks.js";
import { Ranges, type Run } from "./ranges.js";

// The document undoes what a step did, and leaves what other people wrote since
// then. But where that is depends on what the step did, so the binding puts it
// in its place, before the undo is committed: they are one change.

/** What a step did, for its undo. Its ids are of letters. */
export type Note = {
  /** The START and the END of each line that it moved. */
  moved: (readonly [start: string, end: string])[];
  /**
   * What it typed over some letters: the first and the last letter that it
   * typed, and the first and the last ones that it deleted, which were right
   * after them.
   */
  over: (readonly [
    typed: string,
    lastTyped: string,
    first: string,
    last: string,
  ])[];
  /**
   * The containers that it made or gave back, and the letters that each one had:
   * the id of the first one of each run, and how many they are.
   */
  held: (readonly [id: string, ...runs: (readonly [string, number])[]])[];
};

const NOTE = "note";

export const newNote = (): Note => ({ moved: [], over: [], held: [] });

/** Keeps what an edit did with the step that it is in, which can have more. */
export function addNote(meta: Map<string, unknown>, note: Note) {
  const { moved, over, held } = note;
  if (moved.length + over.length + held.length === 0) return;
  const had = noteIn(meta) ?? newNote();
  meta.set(NOTE, {
    moved: [...had.moved, ...moved],
    over: [...had.over, ...over],
    held: [...had.held, ...held],
  });
}

const isIds = (value: unknown, length: number): value is string[] =>
  Array.isArray(value) &&
  value.length === length &&
  value.every((id) => typeof id === "string");

const isHeld = (value: unknown) =>
  Array.isArray(value) &&
  value.every((part, i) =>
    i === 0
      ? typeof part === "string"
      : Array.isArray(part) &&
        typeof part[0] === "string" &&
        typeof part[1] === "number",
  );

/** An app can keep the steps of the undo, and load them. */
const isNote = (value: unknown): value is Note =>
  isRecord(value) &&
  Array.isArray(value.moved) &&
  value.moved.every((ids) => isIds(ids, 2)) &&
  Array.isArray(value.over) &&
  value.over.every((ids) => isIds(ids, 4)) &&
  Array.isArray(value.held) &&
  value.held.every(isHeld);

function noteIn(meta: ReadonlyMap<string, unknown> | undefined) {
  const note = meta?.get(NOTE);
  return isNote(note) ? note : undefined;
}

/**
 * Undoes the last step, or does the last one that was undone again. Returns
 * what the way back has to know, or `undefined` if the step cannot be undone:
 * the document stays as it is, and the step is forgotten. It would
 *
 * - take out a table (or another container) where somebody else wrote since
 *   then. `@lexical/y` keeps the table too;
 * - put a table in itself: somebody else moved it since then.
 */
export function goStep(binding: Binding, type: "undo" | "redo") {
  const { doc, containers } = binding;
  // An edit of the app that is not committed is a step too.
  doc.forceCommit();
  const { undoManager } = doc;
  const meta = nextStep(doc, type);
  const note = noteIn(meta) ?? newNote();
  const putBack = placesOf(binding, note);
  const before = [...containers.values()].flatMap(
    (id) => holderIn(binding, id) ?? [],
  );
  // Only a move can put a container in itself, and its line is there then.
  const isShown = (holder: Holder) =>
    note.moved.length > 0
      ? isInDocument(binding, holder)
      : findLetter(binding, holder.state.l.get()) !== undefined;
  const shown = before.filter(isShown);
  const others = writtenSince(binding, note);
  let isRefused = false;
  beforeCommit.set(doc, () => {
    // Once: the strict mode calls it again, to see that it changes nothing.
    beforeCommit.delete(doc);
    putBack();
    // The document deletes the containers that the step made, but not one that
    // has something of others: only its line went, and nobody would see it.
    isRefused =
      others.some((holder) => !binding.isIn(holder)) ||
      shown.some((holder) => binding.isIn(holder) && !isShown(holder));
    if (isRefused) doc.abort();
  });
  try {
    undoManager[type]();
  } finally {
    beforeCommit.delete(doc);
  }
  if (!isRefused) {
    const ids = new Set(before.map(({ id }) => id));
    const back = [...containers.values()].filter((id) => !ids.has(id));
    const held = back.flatMap((id) => holderIn(binding, id) ?? []).map(heldBy);
    return { ...note, held };
  }
  // `crdt()` puts back a step that was aborted.
  if (nextStep(doc, type) === meta) {
    const history = undoManager.exportHistory();
    history[type === "undo" ? "undoStack" : "redoStack"].pop();
    undoManager.importHistory(history);
  }
  return undefined;
}

/** The letters that a container has now (see `Note`). */
export function heldBy({ id, state }: Holder): Note["held"][number] {
  const runs: [string, number][] = [];
  let at = 0;
  for (let run = runAt(state.t, at); run; run = runAt(state.t, at)) {
    const { session, clock, text } = run;
    runs.push([letterId(session, clock), text.length]);
    at += text.length;
  }
  return [id, ...runs];
}

/** The containers of a step (see `Note`) where somebody else wrote since then. */
function writtenSince(binding: Binding, { held }: Note) {
  return held.flatMap(([id, ...runs]) => {
    const holder = binding.doc.getNodeById(id) && holderIn(binding, id);
    if (!holder) return [];
    const had = runs.map(([first, length]) => {
      const [session, clock] = parseLetterId(first);
      return { session, clock, end: clock + length };
    });
    const [, ...now] = heldBy(holder);
    const isOld = ([first, length]: readonly [string, number]) => {
      const [session, clock] = parseLetterId(first);
      if (session === binding.typist.session) return true;
      let left = length;
      for (const run of had)
        if (run.session === session)
          left -= Math.max(
            0,
            Math.min(run.end, clock + length) - Math.max(run.clock, clock),
          );
      return left === 0;
    };
    return now.every(isOld) ? [] : [holder];
  });
}

/**
 * Where the letters that others wrote next to the ones of a step are now. Returns
 * what puts them in their place once the step is undone.
 */
function placesOf(binding: Binding, { moved, over }: Note) {
  const lines = moved.flatMap(([start, end]) => {
    const runs = runsBetween(binding, start, end);
    return runs ? [{ start, end, runs }] : [];
  });
  const words = over.flatMap(([, , first, last], i) => {
    const next = afterTyped(binding, over, i);
    return next === undefined ? [] : [{ next, first, last }];
  });
  return () => {
    for (const { start, end, runs } of lines) gather(binding, start, end, runs);
    if (lines.length > 0) outOfLines(binding, lines);
    // What others wrote after the new word goes after the old one too.
    for (const { next, first, last } of words) {
      const to = findLetter(binding, next);
      const part = partBetween(binding, first, last);
      if (!to || part?.holder !== to.holder || to.index >= part.from) continue;
      const { t } = to.holder.state;
      t.moveTo(part.from, part.to - part.from, t, to.index);
    }
  };
}

/**
 * Lines that went back between two ones that somebody joined since then: they
 * go after that line, which is one still.
 */
function outOfLines(
  binding: Binding,
  lines: readonly { start: string; end: string }[],
) {
  const { doc, root } = binding;
  // The ones of the binding are of before the undo.
  const ranges = keepsDeleted(doc)
    ? binding.ranges
    : new Ranges(root.additionalState);
  const isHidden = (id: string) => ranges.isHidden(id);
  const blocks: { holder: Holder; from: number; to: number }[] = [];
  const parts = lines
    .flatMap(({ start, end }) => partBetween(binding, start, end) ?? [])
    .sort((a, b) => a.from - b.from);
  // The ones side by side are one block, in each text.
  for (const part of parts) {
    const last = blocks.findLast(({ holder }) => holder === part.holder);
    if (last && part.from <= last.to) last.to = Math.max(last.to, part.to);
    else blocks.push(part);
  }
  for (const { holder, from, to } of blocks.reverse()) {
    const { t } = holder.state;
    const end = endOfSplit(isHidden, t, from, to);
    if (end !== undefined) t.moveTo(from, to - from, t, end - (to - from));
  }
}

/** Where the line ends that goes on at both sides of a part of a text. */
function endOfSplit(
  isHidden: (id: string) => boolean,
  t: Holder["state"]["t"],
  from: number,
  to: number,
) {
  const isHiddenAt = (i: number) => {
    const id = t.idAt(i);
    return isEnd(letterCodeAt(t, i)) && id !== undefined && isHidden(id);
  };
  if (to >= t.length || isStart(letterCodeAt(t, to))) return undefined;
  let before = from - 1;
  while (before >= 0 && isHiddenAt(before)) before--;
  if (before < 0 || isEnd(letterCodeAt(t, before))) return undefined;
  // A hidden END is one if no letter goes after it.
  if (before < from - 1 && isEnd(letterCodeAt(t, to))) return undefined;
  for (let i = to; i < t.length; i++) {
    const code = letterCodeAt(t, i);
    if (isStart(code)) return i;
    if (isEnd(code) && (!isHiddenAt(i) || isEndAt(isHidden, t, i + 1)))
      return i + 1;
  }
  return t.length;
}

/** The part of a text from a letter to another one. */
function partBetween(binding: Binding, first: string, last: string) {
  const from = findLetter(binding, first);
  const to = findLetter(binding, last);
  if (!from || from.holder !== to?.holder || to.index < from.index)
    return undefined;
  return { holder: from.holder, from: from.index, to: to.index + 1 };
}

function runsBetween(binding: Binding, first: string, last: string) {
  const part = partBetween(binding, first, last);
  if (!part) return undefined;
  const { holder, from, to } = part;
  const runs: Run[] = [];
  for (let at = from; at < to; ) {
    const run = runAt(holder.state.t, at);
    if (!run) break;
    const { session, clock } = run;
    const length = Math.min(run.text.length, to - at);
    runs.push({ at, session, clock, length });
    at += length;
  }
  return runs;
}

/**
 * The id of what is after the letters that a step typed over the ones of
 * `over[i]`. A hidden END was there before the step (see `readLines`).
 */
function afterTyped(
  binding: Binding,
  over: Note["over"],
  i: number,
): string | undefined {
  const [typed, lastTyped] = over[i]!;
  const [session, first] = parseLetterId(typed);
  const [, last] = parseLetterId(lastTyped);
  // Somebody can have deleted the first ones.
  let place: ReturnType<typeof findLetter>;
  for (let c = first; c <= last && !place; c++)
    place = findLetter(binding, letterId(session, c));
  if (!place) {
    // The same step typed over them again.
    const isTyped = (id: string) => {
      const [own, clock] = parseLetterId(id);
      return own === session && clock >= first && clock <= last;
    };
    const next = over.findIndex(
      ([, , from, to], k) => k > i && (isTyped(from) || isTyped(to)),
    );
    return next < 0 ? undefined : afterTyped(binding, over, next);
  }
  const { t } = place.holder.state;
  let at = place.index;
  // What the user typed later was undone before this step.
  for (let run = runAt(t, at); run; run = runAt(t, at)) {
    if (run.session !== session || run.clock < first) {
      const id = letterId(run.session, run.clock);
      return binding.ranges.isHidden(id) ? undefined : id;
    }
    at += run.text.length;
  }
  return undefined;
}

/**
 * The lines from `start` to `end` moved, and `runs` are the letters that they
 * had before: the ones that stayed behind go with them.
 */
function gather(
  binding: Binding,
  start: string,
  end: string,
  runs: readonly Run[],
) {
  let last: string | undefined;
  for (const { session, clock, length } of runs)
    for (let k = 0; k < length; ) {
      const id = letterId(session, clock + k);
      const letter = findLetter(binding, id);
      if (!letter) {
        k++;
        continue;
      }
      const { holder, index } = letter;
      const { t } = holder.state;
      const size = Math.min(length - k, runAt(t, index)?.text.length ?? 1);
      const part = partBetween(binding, start, end);
      if (!part) return;
      const isIn =
        holder === part.holder && index >= part.from && index < part.to;
      const before = last === undefined ? undefined : findLetter(binding, last);
      if (!isIn && before) {
        const isAfter = holder === before.holder && index < before.index;
        const to = before.index + 1 - (isAfter ? size : 0);
        t.moveTo(index, size, before.holder.state.t, to);
      }
      last = letterId(session, clock + k + size - 1);
      k += size;
    }
}
