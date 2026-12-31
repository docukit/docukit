import {
  _INTERNAL_letterId as letterId,
  _INTERNAL_nextStep as nextStep,
  _INTERNAL_parseLetterId as parseLetterId,
  _INTERNAL_runAt as runAt,
} from "@docukit/docnode/internal";
import type { Binding } from "./binding.js";
import { beforeCommit, type Holder } from "./config.js";
import { findLetter } from "./docLines.js";
import { isRecord } from "./json.js";
import type { Run } from "./ranges.js";

// The document undoes what a step did, and leaves what other people wrote since
// then. But where that is depends on what the step did, so the binding puts it
// in its place, before the undo is committed: they are one change.

/** What a step did, for its undo. Its ids are of letters. */
export type Note = {
  /** The first START and the last END of lines that it moved. */
  moved: (readonly [start: string, end: string])[];
  /**
   * What it typed over some letters: the first letter that it typed, and the
   * first and the last ones that it deleted, which were right after them.
   */
  over: (readonly [typed: string, first: string, last: string])[];
};

const NOTE = "note";

export const newNote = (): Note => ({ moved: [], over: [] });

/** Keeps what an edit did with the step that it is in, which can have more. */
export function addNote(meta: Map<string, unknown>, { moved, over }: Note) {
  if (moved.length + over.length === 0) return;
  const had = noteIn(meta) ?? newNote();
  meta.set(NOTE, {
    moved: [...had.moved, ...moved],
    over: [...had.over, ...over],
  });
}

const isIds = (value: unknown, length: number): value is string[] =>
  Array.isArray(value) &&
  value.length === length &&
  value.every((id) => typeof id === "string");

/** An app can keep the steps of the undo, and load them. */
const isNote = (value: unknown): value is Note =>
  isRecord(value) &&
  Array.isArray(value.moved) &&
  value.moved.every((ids) => isIds(ids, 2)) &&
  Array.isArray(value.over) &&
  value.over.every((ids) => isIds(ids, 3));

function noteIn(meta: ReadonlyMap<string, unknown> | undefined) {
  const note = meta?.get(NOTE);
  return isNote(note) ? note : undefined;
}

/**
 * Undoes the last step, or does the last one that was undone again. Returns
 * what the step had done, or `undefined` if to undo it would take out a table
 * (or another container) where somebody else wrote since then: the document
 * stays as it is, and the step is forgotten. `@lexical/y` keeps the table too.
 */
export function goStep(binding: Binding, type: "undo" | "redo") {
  const { doc } = binding;
  // An edit of the app that is not committed is a step too.
  doc.forceCommit();
  const { undoManager } = doc;
  const meta = nextStep(doc, type);
  const note = noteIn(meta) ?? newNote();
  const putBack = placesOf(binding, note);
  const hasLine = (holder: Holder) =>
    findLetter(binding, holder.state.l.get()) !== undefined;
  const containers = [...binding.containers.values()].filter(hasLine);
  let isRefused = false;
  beforeCommit.set(doc, () => {
    // Once: the strict mode calls it again, to see that it changes nothing.
    beforeCommit.delete(doc);
    // The document deletes the containers that the step made, but not one that
    // has something of others: only its line went, and nobody would see it.
    isRefused =
      type === "undo" &&
      containers.some((holder) => binding.isIn(holder) && !hasLine(holder));
    if (isRefused) doc.abort();
    else putBack();
  });
  try {
    undoManager[type]();
  } finally {
    beforeCommit.delete(doc);
  }
  if (!isRefused) return note;
  // `crdt()` puts back a step that was aborted.
  if (nextStep(doc, type) === meta) {
    const history = undoManager.exportHistory();
    history.undoStack.pop();
    undoManager.importHistory(history);
  }
  return undefined;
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
  const words = over.flatMap(([typed, first, last]) => {
    const next = afterTyped(binding, typed);
    return next === undefined ? [] : [{ next, first, last }];
  });
  return () => {
    for (const { start, end, runs } of lines) gather(binding, start, end, runs);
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
 * The id of what is after the letters that a step typed from `typed` on. A hidden
 * END was there before the step (see `readLines`).
 */
function afterTyped(binding: Binding, typed: string) {
  const place = findLetter(binding, typed);
  if (!place) return undefined;
  const [session, first] = parseLetterId(typed);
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
