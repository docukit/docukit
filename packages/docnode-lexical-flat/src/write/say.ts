import {
  _INTERNAL_letterCodeAt as letterCodeAt,
  _INTERNAL_letterId as letterId,
} from "@docukit/docnode/internal";
import {
  difference,
  isLook,
  isOfNode,
  sameAttrs,
  without,
  type Attrs,
} from "../attrs.js";
import type { Binding } from "../binding.js";
import { findLetter, sliceRuns } from "../docLines.js";
import type { Leaf } from "../editorLines.js";
import { sameJson } from "../json.js";
import { isMark } from "../marks.js";
import {
  LETTERS,
  MARKS,
  OPEN,
  partsOf,
  rangeValue,
  type Range,
  type Run,
} from "../ranges.js";

type Letters = Omit<Run, "at">;

/** What some letters, or marks, have to get: `null` for what they must lose. */
type Need = { attrs: Attrs; runs: Letters[]; kind: number };

/** Letters that the user typed, and what the editor shows that they have. */
export type Typed = Letters & {
  attrs: Attrs;
  text: string;
  /** The session and the clock of the letter before them in the line. */
  before: readonly [string, number] | undefined;
};

/** The letters of a line, and what the editor shows that they have. */
export type Said = {
  text: string;
  runs: readonly Run[];
  leaves: readonly Leaf[];
};

/** Writes the ranges (see `ranges.ts`) of what an update of the editor did. */
export class Say {
  /** The keys of the ranges that are gone, by what they said (see `_add`). */
  private readonly _free = new Map<string, string>();

  constructor(private readonly _binding: Binding) {}

  /**
   * Ends the open ranges of the user that do not go on with what was typed: it
   * goes in another place, or it does not have the same.
   */
  close(typed: readonly Typed[]) {
    const { ranges, typist } = this._binding;
    if (typed.length === 0) return;
    for (const range of [...ranges.open]) {
      const last = range.runs.at(-1)!;
      if (last.session !== typist.session) continue;
      const goesOn = ({ before, attrs, text }: Typed) =>
        before?.[0] === last.session &&
        before[1] >= last.clock &&
        Object.keys(range.attrs).every(
          (name) =>
            sameJson(attrs[name], range.attrs[name]) ||
            (text === "\n" && isLook(name)),
        );
      if (typed.every(goesOn)) continue;
      const end = Math.min(...typed.map(({ clock }) => clock));
      ranges.set(range.key, this._ended(range, Math.max(end, last.clock + 1)));
    }
  }

  /** The value of an open range, once its author ends its last run at `end`. */
  private _ended({ order, attrs, runs }: Range, end: number) {
    const pieces: Letters[][] = [];
    for (const [i, run] of runs.entries()) {
      const { session, clock } = run;
      const isLast = i === runs.length - 1;
      const letters = {
        session,
        clock,
        length: (isLast ? end : run.end) - clock,
      };
      if (run.piece === runs[i - 1]?.piece) pieces.at(-1)!.push(letters);
      else pieces.push([letters]);
    }
    return rangeValue(order, attrs, LETTERS, pieces);
  }

  /** Takes out the ranges of which no letter is left. */
  forget(removed: readonly Letters[]) {
    const { ranges } = this._binding;
    if (ranges.isEmpty) return;
    const seen = new Set<Range>();
    for (const { session, clock, length } of removed)
      for (const { range } of ranges.over(session, clock, clock + length)) {
        if (seen.has(range)) continue;
        seen.add(range);
        if (!this._isOthers(range) && !this._some(range, () => true))
          this._delete(range);
      }
  }

  /** Gives the letters of some lines what the editor shows that they have. */
  write(lines: readonly Said[], needs: Need[]) {
    const { _binding: binding } = this;
    const said = binding.knowsAll
      ? lines
      : lines.map((line) => ({ ...line, leaves: this._withUnknown(line) }));
    let found = this._missing(said);
    if (found.length + needs.length === 0) return;
    if (this._replace([...found, ...needs])) found = this._missing(said);
    this._add([...found, ...needs]);
  }

  /**
   * The leaves of a line, with what this app does not know of their letters. A
   * letter that is new in a node gets what the node has, from the letters next
   * to it. Two inline elements side by side never have the same (`apart`).
   */
  private _withUnknown({ text, runs, leaves }: Said): Leaf[] {
    const { _binding: binding } = this;
    const chunks = binding.ranges.chunksOf(text, runs);
    const parts = partsOf(chunks, leaves).map(({ from, to, has, leaf }) => {
      const { type } = leaf.attrs;
      const isOld = typeof type === "string" && has.type === type;
      return {
        text: text.slice(from, to),
        has,
        leaf,
        attrs: binding.withUnknown(leaf.attrs, has),
        unknown: isOld ? binding.unknown(has, type) : undefined,
      };
    });
    type Part = (typeof parts)[number];
    const pass = (from: Part, to: Part) => {
      const isNew = (name: string) =>
        name.startsWith("w:") &&
        !(name in to.has) &&
        sameJson(from.leaf.attrs[name], to.leaf.attrs[name]);
      if (Object.keys(to.leaf.attrs).some(isNew))
        to.attrs = binding.withUnknown(
          to.attrs,
          without(from.attrs, (name) => !isNew(name)),
        );
      if (from.leaf.key !== to.leaf.key || !from.unknown || to.unknown) return;
      to.unknown = from.unknown;
      to.attrs = { ...from.unknown, ...to.attrs };
    };
    for (let i = 1; i < parts.length; i++) pass(parts[i - 1]!, parts[i]!);
    for (let i = parts.length - 1; i > 0; i--) pass(parts[i]!, parts[i - 1]!);
    return parts.map(({ text, leaf, attrs }) => ({ ...leaf, text, attrs }));
  }

  /** What the letters of some lines do not have, or should not. */
  private _missing(lines: readonly Said[]) {
    const { _binding: binding } = this;
    const needs: Need[] = [];
    for (const { text, runs, leaves } of lines) {
      const chunks = binding.ranges.chunksOf(text, runs);
      let need: { attrs: Attrs; from: number; to: number } | undefined;
      const finish = () => {
        if (!need) return;
        const { attrs, from, to } = need;
        need = undefined;
        const named = sliceRuns(runs, from, to, 0);
        const last = named.at(-1);
        if (!last) return;
        const { typist } = binding;
        // What its author types after them has it too.
        const isOpen =
          last.session === typist.session &&
          last.clock + last.length - 1 === typist.clock &&
          !Object.keys(attrs).some(isOfNode);
        needs.push({ attrs, runs: named, kind: isOpen ? OPEN : LETTERS });
      };
      for (const { from, to, has, leaf } of partsOf(chunks, leaves)) {
        const { attrs: wanted, text: letters, theirs = [] } = leaf;
        // What this app does not know of a node stays while it is that node.
        const change = difference(
          has.type === wanted.type
            ? binding.known(
                has,
                typeof has.type === "string" ? has.type : "text",
              )
            : has,
          wanted,
        );
        const attrs =
          change && without(change, (name) => theirs.includes(name));
        if (!attrs || Object.keys(attrs).length === 0) {
          // A line break inside a bold text does not end it.
          if (
            !(need && letters === "\n" && Object.keys(need.attrs).every(isLook))
          )
            finish();
        } else if (need && sameAttrs(need.attrs, attrs)) need.to = to;
        else {
          finish();
          need = { attrs, from, to };
        }
      }
      finish();
    }
    return needs;
  }

  /**
   * Takes out the ranges that name only letters of `needs`, for names that all
   * of them get again. Returns whether there were some.
   */
  private _replace(needs: readonly Need[]) {
    const { ranges } = this._binding;
    if (ranges.isEmpty) return false;
    const changed = new Map<string, Attrs>();
    const near = new Set<Range>();
    for (const { attrs, runs } of needs)
      for (const { session, clock, length } of runs) {
        for (let i = 0; i < length; i++)
          changed.set(letterId(session, clock + i), attrs);
        for (const { range } of ranges.over(session, clock, clock + length))
          near.add(range);
      }
    let isAny = false;
    for (const range of near) {
      const names = Object.keys(range.attrs);
      const isKept = (id: string) => {
        const attrs = changed.get(id);
        return !attrs || !names.every((name) => name in attrs);
      };
      if (this._isOthers(range) || this._some(range, isKept)) continue;
      this._delete(range);
      isAny = true;
    }
    return isAny;
  }

  /**
   * One range for each thing to say, with all the letters that get it.
   *
   * It takes the key of the one that it replaces if it says the same names of the
   * same letters: a text that changes color a hundred times has one range. Any
   * other one has a new key: another person can write the old one at the same
   * time, and only one of both values stays.
   */
  private _add(needs: readonly Need[]) {
    const { _binding: binding } = this;
    const { ranges } = binding;
    const all: (Omit<Need, "runs"> & { pieces: Letters[][] })[] = [];
    const byKey = new Map<string, (typeof all)[number]>();
    for (const { attrs, runs, kind } of needs) {
      const names = Object.keys(attrs).sort();
      const key = JSON.stringify([kind, names, names.map((x) => attrs[x])]);
      const same = byKey.get(key);
      if (same) same.pieces.push(runs);
      else {
        const range = { attrs, kind, pieces: [runs] };
        byKey.set(key, range);
        all.push(range);
      }
    }
    const order = ranges.last + 1;
    for (const { attrs, kind, pieces } of all) {
      const said = saidOf(attrs, pieces.flat());
      const key = this._free.get(said) ?? binding.newKey();
      this._free.delete(said);
      ranges.set(key, rangeValue(order, attrs, kind, pieces));
    }
  }

  private _delete({ key, attrs, runs }: Range) {
    this._binding.ranges.set(key);
    const letters = runs.map(({ session, clock, end }) => {
      return { session, clock, length: end - clock };
    });
    this._free.set(saidOf(attrs, letters), key);
  }

  /** An open range of another person: only its author writes it. */
  private _isOthers({ kind, runs }: Range) {
    return (
      kind === OPEN && runs.at(-1)?.session !== this._binding.typist.session
    );
  }

  /** Whether `test` is so for a letter of the document that a range names. */
  private _some({ kind, runs }: Range, test: (id: string) => boolean) {
    const { typist } = this._binding;
    return runs.some(({ session, clock, end }) => {
      const stop = end === Infinity ? typist.clock + 1 : end;
      for (let c = clock; c < stop; c++) {
        const id = letterId(session, c);
        const letter = findLetter(this._binding, id);
        if (!letter) continue;
        const code = letterCodeAt(letter.holder.state.t, letter.index);
        if (isMark(code) === (kind === MARKS) && test(id)) return true;
      }
      return false;
    });
  }
}

/** The names and the letters of a range. */
const saidOf = (attrs: Attrs, letters: readonly Letters[]) =>
  JSON.stringify([
    Object.keys(attrs).sort(),
    letters.map(({ session, clock, length }) => [session, clock, length]),
  ]);
