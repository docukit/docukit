import type { ChangeEvent } from "@docukit/docnode";
import {
  _INTERNAL_changedKeys as changedKeys,
  _INTERNAL_letterId as letterId,
  _INTERNAL_parseLetterId as parseLetterId,
  _INTERNAL_runAt as runAt,
  _INTERNAL_textChanges as textChanges,
} from "@docukit/docnode/internal";
import type { NodeKey } from "lexical";
import type { Binding } from "../binding.js";
import { LexicalDocNode, type Holder } from "../config.js";
import { findLetter, holderIn } from "../docLines.js";
import { hasMarks as areLines } from "../marks.js";
import { isRangeKey } from "../ranges.js";

/** A part of a text that changed. */
export type Part = {
  from: number;
  to: number;
  /** Lines changed, not only what is in them. */
  hasMarks: boolean;
  /** Letters came or went, and not only what they have changed. */
  isEdited?: boolean;
};

/** With more changes than these in a text, all of it is shown again. */
const MAX_PARTS = 500;

/** What changed in the document and the editor does not show yet. */
export class Dirt {
  readonly parts = new Map<Holder, Part[]>();
  /** The holders whose own props changed. */
  readonly holders = new Set<Holder>();
  /** The ones that are shown again whole. */
  readonly whole = new Set<Holder>();

  /** The letter that the user composes, if all of this waits until it is done. */
  waitsFor: NodeKey | undefined;

  constructor(private readonly _binding: Binding) {}

  get isEmpty() {
    return !this.parts.size && !this.holders.size && !this.whole.size;
  }

  add(holder: Holder, part: Part) {
    const parts = this.parts.get(holder);
    if (parts) parts.push(part);
    else this.parts.set(holder, [part]);
  }

  /**
   * The line `name` changed, in some way that the document does not say. Without
   * `hasMarks`, only what is in it.
   */
  addLine(name: string, hasMarks = true) {
    this.waitsFor = undefined;
    const letter = findLetter(this._binding, name);
    if (!letter) return;
    const { holder, index } = letter;
    this.add(holder, { from: index, to: index + 1, hasMarks });
  }

  /** Adds what a transaction changed. */
  collect({ diff }: ChangeEvent) {
    const { _binding: binding } = this;
    const { doc, root, containers, ranges } = binding;
    const { texts, moved } = textChanges(doc);
    this.waitsFor = undefined;
    for (const { node, splices } of texts) {
      const holder = holderIn(binding, node.id);
      if (!holder) continue;
      if (splices) this._splice(holder, splices);
      else this.whole.add(holder);
    }
    for (const id of diff.inserted) {
      const node = doc.getNodeById(id);
      if (!node?.is(LexicalDocNode)) continue;
      containers.set(node.state.l.get(), id);
      this.addLine(node.state.l.get());
    }
    for (const node of diff.deleted.values()) {
      if (!node.is(LexicalDocNode)) continue;
      const line = node.state.l.get();
      if (containers.get(line) === node.id) containers.delete(line);
      this.addLine(line);
    }
    for (const id of diff.updated) {
      const node = holderIn(binding, id);
      if (node && node !== root) {
        this.holders.add(node);
        // Two people can type at the same time in one that was empty.
        if (changedKeys(node).has("i")) this.whole.add(node);
      }
    }
    // A move of `crdt()` that leaves the same text is not a change of it.
    for (const [start, length] of moved) {
      const [session, clock] = parseLetterId(start);
      this._addLetters(session, clock, clock + length, true);
    }
    for (const key of changedKeys(root))
      if (!isRangeKey(key)) this.holders.add(root);
      else
        for (const { session, clock, end, areMarks } of ranges.load(key))
          this._addLetters(session, clock, end, areMarks);
  }

  private _splice(
    holder: Holder,
    splices: readonly (readonly [number, string, string])[],
  ) {
    const parts = this.parts.get(holder) ?? [];
    this.parts.set(holder, parts);
    const { kept } = this._binding;
    const places = new Set([kept?.anchor.place, kept?.focus.place]);
    for (const [at, deleted, inserted] of splices) {
      const isStructure = areLines(deleted) || areLines(inserted);
      const end = at + inserted.length;
      /** Where a place is once the splice is done. */
      const place = (index: number, inIt: number) =>
        index < at
          ? index
          : index > at + deleted.length
            ? index - deleted.length + inserted.length
            : inIt;
      for (const part of parts) {
        part.from = place(part.from, at);
        part.to = place(part.to, end);
      }
      for (const own of places)
        if (own?.holder === holder) own.index = place(own.index, at);
      const last = parts.at(-1);
      if (last && last.from <= end && at <= last.to) {
        last.from = Math.min(last.from, at);
        last.to = Math.max(last.to, end);
        last.hasMarks ||= isStructure;
        last.isEdited = true;
      } else
        parts.push({
          from: at,
          to: end,
          hasMarks: isStructure,
          isEdited: true,
        });
    }
    if (parts.length > MAX_PARTS) this.whole.add(holder);
  }

  /** The letters of a session from `clock` to `end`, wherever they are. */
  private _addLetters(
    session: string,
    clock: number,
    end: number,
    areMarks: boolean,
  ) {
    const { _binding: binding } = this;
    for (let c = clock; c < end; ) {
      const letter = findLetter(binding, letterId(session, c));
      if (!letter) {
        c++;
        continue;
      }
      const { holder, index: from } = letter;
      const run = runAt(holder.state.t, from);
      const length = Math.min(end - c, run?.text.length ?? 1);
      this.add(holder, { from, to: from + length, hasMarks: areMarks });
      if ((this.parts.get(holder)?.length ?? 0) > MAX_PARTS)
        this.whole.add(holder);
      c += length;
    }
  }
}
