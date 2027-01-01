import {
  _INTERNAL_keepsDeleted as keepsDeleted,
  _INTERNAL_letterCodeAt as letterCodeAt,
  _INTERNAL_letterId as letterId,
  _INTERNAL_parseLetterId as parseLetterId,
  _INTERNAL_runAt as runAt,
} from "@docukit/docnode/internal";
import {
  $getNodeByKey,
  $getRoot,
  $getSelection,
  $isElementNode,
  $isRangeSelection,
  type LexicalNode,
  type NodeKey,
} from "lexical";
import {
  $attrsOf,
  difference,
  isFormat,
  merge,
  NO_ATTRS,
  sameAttrs,
  without,
  type Attrs,
} from "../attrs.js";
import type { Binding } from "../binding.js";
import { LexicalDocNode, type Holder } from "../config.js";
import {
  common,
  findLetter,
  idAt,
  isEndAt,
  lineNamed,
  linesAt,
  readLetters,
  sliceRuns,
} from "../docLines.js";
import {
  $isZone,
  $lastLineIn,
  LOOK_OF_EMPTY,
  type EditorLine,
  type Leaf,
  type MaybeNode,
} from "../editorLines.js";
import { sameJson } from "../json.js";
import { END, isEnd, isStart, START } from "../marks.js";
import { MARKS, partsOf, type Run } from "../ranges.js";
import { $spansIn, ROW_SPAN } from "../spans.js";
import { $isBare, $kindOf } from "../structure.js";
import { align, longestUp, type Edit } from "../align.js";
import { heldBy, newNote } from "../undoStep.js";
import { originsOf } from "./origins.js";
import { Say, type Said, type Typed } from "./say.js";
import { $changesOf, type EditorUpdate, type Segment } from "./segments.js";

/** A line of the editor with the ids of its letters in the document. */
type Line = {
  line: EditorLine;
  start: string | undefined;
  end: string | undefined;
  runs: readonly Run[];
};

/** A place of a text. */
type Place = { holder: Holder; index: number };

/**
 * Lines as one text, to compare them: `START letters END` for each one. The
 * START of a line without letters is another letter: only one of the same kind
 * can take its place, and none can take the one of a container.
 */
type Side = {
  text: string;
  /** The ids of its letters. `at` is the place in `text`. */
  runs: Run[];
  /** Where each line starts, by its key. */
  lines: Map<NodeKey, number>;
  /** Where the letters of each node start, and where its line does. */
  leaves: Map<NodeKey, { at: number; line: number }>;
};

const LEAF_START = "\uFDD2";
const CONTAINER_STARTS = { was: "\uFDD3", now: "\uFDD4" };
const STARTS = START + LEAF_START + CONTAINER_STARTS.was + CONTAINER_STARTS.now;

const isStartAt = (text: string, at: number) =>
  at < text.length && STARTS.includes(text.charAt(at));

const isLines = (text: string, from: number, to: number) =>
  isStartAt(text, from) && text[to - 1] === END;

/**
 * How many ENDs an update hides, and how many updates that hid some the document
 * keeps (see `readLines`). Each one takes some bytes.
 */
const MAX_HIDDEN = 50;

/**
 * With more lines than these, a delete of all the document is one range (see
 * `deleteLines`).
 */
const MANY_LINES = MAX_HIDDEN;

/** The most that a line weighs when some of them moved (see `align`). */
const LINE_WEIGHT = 1e9;

/**
 * Writes in the document what an update of the editor changed. `isBehind`: the
 * document has changes of other people that the editor did not show yet.
 */
export function $write(
  binding: Binding,
  update: EditorUpdate,
  isBehind: boolean,
) {
  const changes = $changesOf(update, binding.sets);
  const writer = new Writer(binding, update, isBehind);
  return writer.$write(changes);
}

class Writer {
  private readonly _say: Say;
  /** The containers that this update made. */
  private readonly _made = new Map<NodeKey, Holder>();
  /** The clock of the first letter that it typed. */
  private _firstClock: number | undefined;
  /** The letters that go. */
  private readonly _removed: Run[] = [];
  /** The ENDs that are hidden instead (see `readLines`). */
  private readonly _hidden = new Set<string>();
  /** The user deleted all the lines of the document (see `deleteLines`). */
  private _isAllGone = false;

  constructor(
    private readonly _binding: Binding,
    private readonly _update: EditorUpdate,
    private readonly _isBehind: boolean,
  ) {
    this._say = new Say(_binding);
  }

  /**
   * Returns the names of the lines that it wrote, and whether more than what is
   * in them changed.
   */
  $write({ segments, holders }: ReturnType<typeof $changesOf>) {
    const { _binding: binding } = this;
    binding.note = newNote();
    this._$makeContainers(holders);
    const before = new Map<Segment, Line[]>();
    for (const segment of segments)
      before.set(
        segment,
        segment.was.flatMap((line) => this._known(line) ?? []),
      );
    /** What the lines had in the editor, by their marks. */
    const old = new Map<string | undefined, Attrs>();
    for (const { line, start, end } of [...before.values()].flat())
      old.set(start ?? end, line.attrs);
    const unseen = unseenOf([...before.values()].flat(), binding);
    this._moveLines(segments, before);

    const origins = originsOf(
      this._update.state,
      this._update.prevState._nodeMap,
    );
    const written: Line[] = [];
    for (const segment of segments) {
      const holder = this._holderOf(segment.zone);
      if (!holder) continue;
      const was = sideOf(before.get(segment) ?? [], "was");
      const now = sideOf(
        segment.now.map((line) => ({
          line,
          start: undefined,
          end: undefined,
          runs: [],
        })),
        "now",
      );
      const pins = pinsOf(segment.now, was, now, origins);
      const caret = $caretIn(now);
      const { kept, edits } = align(was.text, now.text, pins, caret, isLines);
      for (const { was: from, now: at, length } of kept)
        now.runs.push(...sliceRuns(was.runs, from, from + length, at));
      this._isAllGone ||= this._isAll(segment);
      // From the last one: what is before an edit is where it was.
      for (const edit of edits.reverse()) {
        const run = this._insert(edit, segment, was, now, holder);
        if (run) now.runs.push(run);
        this._remove(was, edit);
      }
      now.runs.sort((a, b) => a.at - b.at);
      let last: Line | undefined;
      for (const own of segment.now) {
        const line = lineOf(own, now.lines.get(own.key) ?? 0, now.runs);
        const isLost = own.text === "" && !line.start && !line.end;
        const place = last
          ? this._after(runsOf(last), Infinity)
          : this._placeAt(was.runs, 0, segment, holder);
        // It had no marks, and its letters go now.
        if (isLost && !own.isBare && place) {
          const end = { ...place, index: place.index + 1 };
          line.start = this._mark(place, START);
          line.end = this._mark(end, END);
        }
        written.push((last = line));
      }
    }
    this._delete();
    for (const line of written) this._close(line);
    this._bind(written);
    this._$deleteContainers(segments);
    this._sayAll(old, written, unseen);
    for (const line of written) this._note(line);
    this._deleteOldEnds();
    for (const key of holders) this._$setProps(key);
    if (!this._isBehind) for (const { zone } of segments) this._$setSpans(zone);
    for (const holder of this._made.values())
      binding.note.held.push(heldBy(holder));
    return segments.flatMap(({ isInPlace, was, now }) =>
      now.flatMap(({ key, attrs }) => {
        const name = binding.names.get(key);
        const isMoved =
          !isInPlace || !sameAttrs(was[0]?.attrs ?? NO_ATTRS, attrs);
        return name === undefined ? [] : { name, isMoved };
      }),
    );
  }

  /** The holder of the text of a zone, if the editor has it still. */
  private _holderOf(zone: NodeKey) {
    if (!this._update.state._nodeMap.has(zone)) return undefined;
    return this._made.get(zone) ?? this._binding.holderOf(zone);
  }

  private _$makeContainers(holders: ReadonlySet<NodeKey>) {
    const { root, doc } = this._binding;
    for (const key of holders) {
      if (key === "root" || this._update.prevState._nodeMap.has(key)) continue;
      const holder = doc.createNode(LexicalDocNode);
      root.append(holder);
      this._made.set(key, holder);
    }
  }

  /**
   * A line that the editor had, with the ids of its letters: the ones that it
   * showed. The document can have them in another place now, or not have them.
   */
  private _known(line: EditorLine): Line | undefined {
    const { shown, bare } = this._binding;
    const own = (line.isBare ? bare : shown).get(line.key);
    if (!own) return undefined;
    const { start, end } = own;
    return { line, start, end, runs: common(own, line.text) };
  }

  /** Keeps what a line of the editor has now (see `Binding.shown`). */
  private _note({ line, start, end, runs }: Line) {
    const { shown, bare } = this._binding;
    const { key, text, isBare } = line;
    const isContainer = line.container !== undefined;
    (isBare ? bare : shown).set(key, { start, end, text, runs, isContainer });
    if (!isBare && !isContainer) bare.delete(key);
  }

  /**
   * Moves the lines that went to another place: their letters are the same ones
   * there. The rest of the lines stay where they are.
   */
  private _moveLines(
    segments: readonly Segment[],
    before: ReadonlyMap<Segment, Line[]>,
  ) {
    const places = new Map<NodeKey, { segment: Segment; index: number }>();
    for (const [segment, lines] of before)
      for (const [index, { line }] of lines.entries())
        if (!line.isBare) places.set(line.key, { segment, index });
    for (const segment of segments) {
      const holder = this._holderOf(segment.zone);
      const into = before.get(segment);
      if (!holder || !into) continue;
      const keys = segment.now.map(({ key }) => key);
      const own = keys.filter((key) => places.get(key)?.segment === segment);
      const stay = new Set(
        longestUp(
          own.map((key) => places.get(key)?.index ?? 0),
          own.map(() => 1),
        ).map((index) => own[index]),
      );
      let last: Line | undefined;
      for (let i = 0; i < keys.length; i++) {
        const key = keys[i]!;
        const from = places.get(key);
        const lines = from && before.get(from.segment);
        const at = lines?.findIndex(({ line }) => line.key === key) ?? -1;
        if (!lines || at < 0) continue;
        if (stay.has(key)) {
          last = lines[at];
          continue;
        }
        // The ones after it that were after it go with it.
        let count = 1;
        while (
          keys[i + count] !== undefined &&
          !stay.has(keys[i + count]) &&
          lines[at + count]?.line.key === keys[i + count]
        )
          count++;
        const moved = lines.slice(at, at + count);
        if (this._move(moved, last, segment, holder)) {
          lines.splice(at, count);
          into.splice(last ? into.indexOf(last) + 1 : 0, 0, ...moved);
          last = moved.at(-1);
        }
        i += count - 1;
      }
    }
  }

  /** Moves some lines side by side to after `last`. Returns whether it did. */
  private _move(
    lines: readonly Line[],
    last: Line | undefined,
    segment: Segment,
    holder: Holder,
  ) {
    const { _binding: binding } = this;
    for (const line of lines) {
      // Another person joined it: the user wants it to be a line.
      if (line.start && !findLetter(binding, line.start))
        line.start = undefined;
      if (line.end && !findLetter(binding, line.end)) line.end = undefined;
      this._addMarks(line);
    }
    const { start } = lines[0]!;
    const { end } = lines.at(-1)!;
    const from = start && findLetter(binding, start);
    const to = end && findLetter(binding, end);
    if (!from || !to || from.holder !== to.holder || to.index < from.index)
      return false;
    const length = to.index + 1 - from.index;
    const target =
      (last && this._after(runsOf(last), Infinity)) ??
      this._startOf(segment, holder);
    let { index } = target;
    if (target.holder === from.holder && index > from.index) index -= length;
    from.holder.state.t.moveTo(
      from.index,
      length,
      target.holder.state.t,
      index,
    );
    for (const { start: first, end: last } of lines)
      if (first && last) binding.note.moved.push([first, last]);
    return true;
  }

  /** The place after the last letter before `at` that the document has. */
  private _after(runs: readonly Run[], at: number): Place | undefined {
    for (let i = runs.length - 1; i >= 0; i--) {
      const run = runs[i]!;
      const length = Math.min(run.length, at - run.at);
      for (let k = length - 1; k >= 0; k--) {
        const id = letterId(run.session, run.clock + k);
        const letter = findLetter(this._binding, id);
        if (letter) return pastEnds(letter.holder, letter.index + 1);
      }
    }
    return undefined;
  }

  /** The place before the first letter from `at` on that the document has. */
  private _before(runs: readonly Run[], at: number): Place | undefined {
    for (const run of runs)
      for (let k = Math.max(0, at - run.at); k < run.length; k++) {
        const id = letterId(run.session, run.clock + k);
        const letter = findLetter(this._binding, id);
        if (letter) return letter;
      }
    return undefined;
  }

  /** Where the lines of a segment start. */
  private _startOf({ left }: Segment, holder: Holder): Place {
    const { _binding: binding } = this;
    if (left === undefined) return pastEnds(holder, 0);
    // Somebody can have joined that line, or deleted it.
    for (
      let key: NodeKey | undefined = left;
      key !== undefined;
      key = $lineBefore(key)
    ) {
      const name = binding.names.get(key);
      const own = name === undefined ? undefined : lineNamed(binding, name);
      const line = own ?? this._lineOfShown(key);
      if (line) return pastEnds(line.holder, line.to);
    }
    return pastEnds(holder, 0);
  }

  /** The line of the document that has the last letters of one of the editor. */
  private _lineOfShown(key: NodeKey) {
    const own = this._binding.shown.get(key);
    const place = own && this._after(own.runs, Infinity);
    if (!place) return undefined;
    const at = place.index - 1;
    return linesAt(this._binding, place.holder, at).find(
      ({ from, to }) => from <= at && at < to,
    );
  }

  /** The place of what goes at `at` of the letters of a segment. */
  private _placeAt(
    runs: readonly Run[],
    at: number,
    segment: Segment,
    holder: Holder,
  ) {
    return (
      this._after(runs, at) ??
      (segment.isInPlace
        ? this._before(runs, at)
        : this._startOf(segment, holder))
    );
  }

  /** Inserts what an edit says. Returns the ids of the letters. */
  private _insert(
    { was: at, wasEnd, now: from, nowEnd }: Edit,
    segment: Segment,
    was: Side,
    now: Side,
    holder: Holder,
  ) {
    if (from === nowEnd) return undefined;
    // What is typed over a word goes before it: what somebody else types after
    // that word at the same time stays after the new one. An undo puts the old
    // one before what somebody typed after the new one (see `goStep`).
    const place = this._placeAt(was.runs, at, segment, holder);
    // Somebody deleted the line that these letters are in.
    if (!place) return undefined;
    const { holder: into, index } = place;
    const letters = now.text
      .slice(from, nowEnd)
      .replace(/[\uFDD2-\uFDD4]/g, START);
    const run = this._type(into, index, letters);
    const [first, last] = [idAt(was.runs, at), idAt(was.runs, wasEnd - 1)];
    if (wasEnd > at && first !== undefined && last !== undefined) {
      const { session, clock, length } = run;
      const typed = letterId(session, clock);
      const lastTyped = letterId(session, clock + length - 1);
      this._binding.note.over.push([typed, lastTyped, first, last]);
    }
    return { at: from, ...run };
  }

  private _type({ state }: Holder, index: number, text: string) {
    state.t.insert(index, text);
    const [session, clock] = parseLetterId(state.t.idAt(index));
    const { length } = text;
    Object.assign(this._binding.typist, { session, clock: clock + length - 1 });
    this._firstClock ??= clock;
    return { session, clock, length };
  }

  /** Whether many lines go, and they were all the ones of the document. */
  private _isAll({ zone, was, now }: Segment) {
    return (
      zone === "root" &&
      was.length > MANY_LINES &&
      now.length <= 1 &&
      now.every(({ text, container }) => text === "" && !container) &&
      $getRoot().getChildrenSize() === now.length &&
      !this._isBehind &&
      !keepsDeleted(this._binding.doc)
    );
  }

  /** Notes the letters that an edit deletes: they go once all have been typed. */
  private _remove(side: Side, { was, wasEnd }: Edit) {
    if (this._isAllGone || keepsDeleted(this._binding.doc)) {
      this._removed.push(...sliceRuns(side.runs, was, wasEnd, was));
      return;
    }
    for (let from = was; from < wasEnd; ) {
      const next = side.text.indexOf(END, from);
      const to = next < 0 ? wasEnd : Math.min(next, wasEnd);
      this._removed.push(...sliceRuns(side.runs, from, to, from));
      const end = to < wasEnd ? idAt(side.runs, to) : undefined;
      if (end !== undefined) this._hidden.add(end);
      from = to + 1;
    }
  }

  /** Deletes the letters that go. */
  private _delete() {
    for (const id of [...this._hidden].slice(MAX_HIDDEN)) {
      this._hidden.delete(id);
      this._removed.push(runOf(id));
    }
    const parts = new Map<Holder, { from: number; to: number }[]>();
    for (const { session, clock, length } of this._removed)
      for (let k = 0; k < length; ) {
        const letter = findLetter(this._binding, letterId(session, clock + k));
        if (!letter) {
          k++;
          continue;
        }
        const { holder, index } = letter;
        const text = runAt(holder.state.t, index)?.text ?? "";
        const size = Math.min(length - k, text.length);
        // Each line apart: another person can have moved one of them.
        const next = text.indexOf(START, 1);
        const count = next > 0 ? Math.min(size, next) : size;
        const part = this._withUnused(holder.state.t, index, index + count);
        const all = parts.get(holder);
        if (all) all.push(part);
        else parts.set(holder, [part]);
        k += count;
      }
    for (const id of this._hidden) {
      const end = findLetter(this._binding, id);
      if (!end) continue;
      const { t } = end.holder.state;
      const { to } = this._withUnused(t, end.index, end.index + 1);
      for (let i = end.index + 1; i < to; i++) {
        const other = t.idAt(i);
        if (other !== undefined && !this._isHidden(other))
          this._hidden.add(other);
      }
    }
    for (const [{ state }, all] of parts) {
      all.sort((a, b) => b.from - a.from);
      for (let i = 0; i < all.length; ) {
        const { to } = all[i]!;
        let { from } = all[i]!;
        while (
          all[++i]?.to === from &&
          (this._isAllGone || !isStart(letterCodeAt(state.t, from)))
        )
          from = all[i]!.from;
        if (this._isAllGone) deleteLines(state.t, from, to);
        else state.t.delete(from, to - from);
      }
    }
    this._say.forget(this._removed);
  }

  /**
   * Some letters that go, with the marks next to them that are of no line: the
   * STARTs before a START, and the ENDs after an END. Two people who change the
   * same lines leave them, and they would be of the line that is there next.
   */
  private _withUnused(text: Holder["state"]["t"], from: number, to: number) {
    const part = { from, to };
    const isOther = (index: number, isKind: boolean) =>
      isKind && !this._isTyped(text.idAt(index));
    if (isStart(letterCodeAt(text, from)))
      while (
        part.from > 0 &&
        isOther(part.from - 1, isStart(letterCodeAt(text, part.from - 1)))
      )
        part.from--;
    if (isEnd(letterCodeAt(text, to - 1)))
      while (
        part.to < text.length &&
        isOther(part.to, isEnd(letterCodeAt(text, part.to)))
      )
        part.to++;
    return part;
  }

  /**
   * Deletes the ENDs that were hidden long ago. A letter that is deleted alone
   * takes nothing with it, unless somebody deletes what is next to it too: by
   * now, nobody types there without having seen that. The ones that still end a
   * line stay.
   */
  private _deleteOldEnds() {
    const { _binding: binding } = this;
    const { ranges } = binding;
    if (this._hidden.size === 0 || ranges.hidingCount <= MAX_HIDDEN) return;
    const deleted: Run[] = [];
    for (const { runs } of ranges.hiding().slice(0, -MAX_HIDDEN))
      for (const { session, clock, end } of runs)
        for (let c = clock; c < end; c++) {
          const id = letterId(session, c);
          const letter = findLetter(binding, id);
          if (!letter) continue;
          const { holder, index } = letter;
          if (linesAt(binding, holder, index).some((line) => line.end === id))
            continue;
          holder.state.t.delete(index, 1);
          deleted.push({ at: 0, session, clock: c, length: 1 });
        }
    this._say.forget(deleted);
  }

  /** Whether this update typed a letter. */
  private _isTyped(id: string | undefined) {
    if (id === undefined || this._firstClock === undefined) return false;
    const [session, clock] = parseLetterId(id);
    return (
      session === this._binding.typist.session && clock >= this._firstClock
    );
  }

  private _isHidden(id: string) {
    return this._hidden.has(id) || this._binding.ranges.isHidden(id);
  }

  /** Types a mark. Returns its id. */
  private _mark({ holder, index }: Place, mark: string) {
    const { session, clock } = this._type(holder, index, mark);
    return letterId(session, clock);
  }

  /** Types the START of a line that does not have one. */
  private _addStart(line: Line) {
    if (line.start) return;
    const before =
      this._before(line.runs, 0) ??
      (line.end && findLetter(this._binding, line.end));
    if (before) line.start = this._mark(before, START);
  }

  /** Types the marks that a line does not have. */
  private _addMarks(line: Line) {
    this._addStart(line);
    const after = this._after(runsOf(line), Infinity);
    if (!line.end && after) line.end = this._mark(after, END);
  }

  /**
   * Types a mark that somebody deleted, only if the line needs it now. The
   * document knows where a line without one is, and two people who type the same
   * mark again make two.
   */
  private _close(line: Line) {
    const { _binding: binding } = this;
    const { isBare, text } = line.line;
    if (isBare) return;
    if (line.end && this._isHidden(line.end)) {
      const end = findLetter(binding, line.end);
      const after = end && { ...end, index: end.index + 1 };
      if (after && !this._isEnd(after)) line.end = this._mark(after, END);
    }
    if (line.start && line.end) return;
    if (text === "") return this._addMarks(line);
    const first = idAt(line.runs, 0);
    const from = first && findLetter(binding, first);
    if (from && !this._isStart(from)) this._addStart(line);
    const to = this._after(line.runs, Infinity);
    if (!to) return;
    const { t } = to.holder.state;
    const after = to.index < t.length ? t.idAt(to.index) : undefined;
    // Its name is the one of the END after it (see `readLines`), and one that
    // was hidden is that END now.
    if (line.end) {
      if (!line.start && after !== line.end) this._addStart(line);
    } else if (!this._isEnd(to)) line.end = this._mark(to, END);
    // The END there is the one of another line, which says what that one was.
    else if (after !== undefined && !isStartIn(to)) this._addStart(line);
  }

  /** Whether what is after a place starts a line without a START there. */
  private _isStart({ holder, index }: Place) {
    const { t } = holder.state;
    for (let i = index - 1; i >= 0; i--) {
      if (!isEnd(letterCodeAt(t, i))) return false;
      const id = t.idAt(i);
      if (id === undefined || !this._isHidden(id)) return true;
    }
    return true;
  }

  /** Whether what is before a place ends a line without an END there. */
  private _isEnd({ holder, index }: Place) {
    return isEndAt((id) => this._isHidden(id), holder.state.t, index);
  }

  /** Names the lines after their marks (see `Binding`). */
  private _bind(lines: readonly Line[]) {
    const { _binding: binding } = this;
    for (const { line, start, end, runs } of lines) {
      const name = start ?? end ?? idAt(runs, 0);
      if (line.isBare || name === undefined) continue;
      const holder = line.container && this._holderOf(line.key);
      binding.bind(name, line.key);
      if (!holder) continue;
      const { l } = holder.state;
      if (l.get() !== name) {
        binding.containers.delete(l.get());
        l.set(name);
      }
      binding.containers.set(name, holder.id);
    }
  }

  /** Deletes the containers that are not in the editor now. */
  private _$deleteContainers(segments: readonly Segment[]) {
    const { _binding: binding } = this;
    const { editor, prevState, state } = this._update;
    const isGone = (key: NodeKey) => !state._nodeMap.has(key);
    const gone: NodeKey[] = [];
    const $find = (node: LexicalNode) => {
      if (!$isElementNode(node)) return;
      if (isGone(node.getKey()) && $kindOf(node) === "container")
        gone.push(node.getKey());
      node.getChildren().forEach($find);
    };
    prevState.read(
      () => {
        for (const { was } of segments)
          for (const { key, container } of was)
            if (container && isGone(key)) $find(container);
      },
      { editor },
    );
    const letters: Run[] = [];
    for (const key of gone) {
      const holder = binding.holderOf(key);
      if (!holder) continue;
      letters.push(...readLetters(binding, holder).runs);
      binding.containers.delete(holder.state.l.get());
      holder.delete();
    }
    this._say.forget(letters);
  }

  /** Writes what the lines and their letters have, once they are in place. */
  private _sayAll(
    old: ReadonlyMap<string | undefined, Attrs>,
    lines: readonly Line[],
    unseen: Unseen,
  ) {
    const { _binding: binding, _say: say } = this;
    say.close(this._typedIn(lines));
    const needs = [...this._hidden].map((id) => markNeed(id, { x: true }));
    for (const line of lines) {
      const { attrs, isBare } = line.line;
      if (isBare) continue;
      const mark = line.start ?? line.end;
      // The END that named it, if it has a START only since now.
      const isNamed =
        line.end !== undefined &&
        old.has(line.end) &&
        this._isTyped(line.start);
      const was = isNamed ? line.end : mark;
      const had = was === undefined ? NO_ATTRS : binding.ranges.ofMark(was);
      const change = {
        ...(was === mark ? NO_ATTRS : without(had, (name) => name === "x")),
        ...difference(old.get(was) ?? had, attrs),
        ...hidden(had, line.line),
      };
      // Another node: also the props that this app did not know of the old one.
      if ("type" in change && old.get(was)?.type !== attrs.type)
        for (const name in had)
          if (name.startsWith("p:") && !(name in attrs)) change[name] = null;
      const has = was === mark ? had : NO_ATTRS;
      const need = Object.fromEntries(
        Object.entries(change).filter(
          ([name, value]) => !sameJson(has[name] ?? null, value),
        ),
      );
      if (Object.keys(need).length === 0) continue;
      // Without an END: somebody can be typing at the end of the line.
      if (mark === undefined) this._addStart(line);
      const id = line.start ?? line.end;
      // Somebody else can have deleted it.
      if (id !== undefined && findLetter(binding, id))
        needs.push(markNeed(id, need));
    }
    const said = lines.map(({ line: { text, leaves }, runs }): Said => {
      const isTyped = (id: string | undefined) => this._isTyped(id);
      const all = unseen.size ? seenIn(leaves, runs, unseen, isTyped) : leaves;
      return { text, runs, leaves: all };
    });
    say.write(said, needs);
  }

  /** The letters that this update typed. */
  private _typedIn(lines: readonly Line[]) {
    const { typist, ranges } = this._binding;
    const typed: Typed[] = [];
    if (this._firstClock === undefined || ranges.open.size === 0) return typed;
    for (const { line, runs } of lines) {
      let at = 0;
      for (const { text, attrs } of line.leaves) {
        for (const run of sliceRuns(runs, at, at + text.length, at)) {
          if (run.session !== typist.session || run.clock < this._firstClock)
            continue;
          const id = run.at > 0 ? idAt(runs, run.at - 1) : undefined;
          const before = id === undefined ? undefined : parseLetterId(id);
          typed.push({ ...run, attrs, text, before });
        }
        at += text.length;
      }
    }
    return typed;
  }

  /**
   * The rows of a table changed: a cell that the editor showed over fewer rows
   * than the document says goes over those ones (see `spans.ts`).
   */
  private _$setSpans(zone: NodeKey) {
    const { _binding: binding } = this;
    const table = zone === "root" ? null : $getNodeByKey(zone);
    if (!$isElementNode(table)) return;
    for (const { node, holder } of $spansIn(table, binding)) {
      const span = $attrsOf(node, binding.sets)[ROW_SPAN] ?? null;
      if (!sameJson(holder.additionalState.get(ROW_SPAN), span))
        holder.additionalState.set(ROW_SPAN, span);
    }
  }

  /** Writes the props of a container, or of the root. */
  private _$setProps(key: NodeKey) {
    const { _binding: binding } = this;
    const { editor, prevState } = this._update;
    const node = $getNodeByKey(key);
    const holder = this._holderOf(key);
    if (!holder || !$isElementNode(node)) return;
    const $props = () => {
      const now = $getNodeByKey(key);
      return now ? $attrsOf(now, binding.sets) : NO_ATTRS;
    };
    const before = prevState.read($props, { editor });
    const change = difference(before, $props()) ?? {};
    for (const [name, value] of Object.entries(change))
      if (!sameJson(holder.additionalState.get(name) ?? null, value))
        holder.additionalState.set(name, value);
    const { i } = holder.state;
    if (key !== "root" && i.get() !== $isBare(node)) i.set($isBare(node));
  }
}

/**
 * What a line has and the editor did not show, and would now: two people wrote
 * parts of it at the same time. A line that is no item can have a level.
 */
function hidden(has: Attrs, { attrs, text, shared }: EditorLine): Attrs {
  const change: Record<string, unknown> = {};
  const hide = (name: string) => {
    if (name in has && !(name in attrs)) change[name] = null;
  };
  if ("g" in attrs) hide("l");
  if (typeof has.s === "number" && has.s < shared) hide("s");
  if (text === "") LOOK_OF_EMPTY.forEach(hide);
  return change;
}

/**
 * The letters, by id, of which the editor did not show all that the document
 * has: somebody else changed it since then, or this app does not know it.
 */
type Unseen = Map<string, { was: Attrs; has: Attrs }>;

function unseenOf(lines: readonly Line[], { ranges }: Binding): Unseen {
  const unseen: Unseen = new Map();
  for (const { line, runs } of lines) {
    const chunks = ranges.chunksOf(line.text, runs);
    for (const { from, to, has, leaf } of partsOf(chunks, line.leaves)) {
      // Whether it is another node than the one before is as the editor says.
      const isOther = (name: string) => name === "+";
      const own = {
        was: without(leaf.attrs, isOther),
        has: without(has, isOther),
      };
      if (sameAttrs(own.was, own.has)) continue;
      for (let i = from; i < to; i++) {
        const id = idAt(runs, i);
        if (id !== undefined) unseen.set(id, own);
      }
    }
  }
  return unseen;
}

/**
 * The letters of a line with what the editor did not show of them: the user only
 * changed the rest. A letter that the user typed has what the one next to it in
 * its node has, or else the one before it. Not the format that somebody else
 * gave to that one: it has it only if it is between two that have it.
 */
function seenIn(
  leaves: readonly Leaf[],
  runs: readonly Run[],
  unseen: Unseen,
  isTyped: (id: string | undefined) => boolean,
) {
  const all: Leaf[] = [];
  let at = 0;
  let own: ReturnType<Unseen["get"]>;
  for (const leaf of leaves) {
    const { attrs } = leaf;
    const ids = leaf.text.split("").map(() => idAt(runs, at++));
    const first = ids.find((id) => !isTyped(id));
    if (first !== undefined) own = unseen.get(first);
    for (const [i, id] of ids.entries()) {
      const isNew = isTyped(id);
      if (!isNew) own = id === undefined ? undefined : unseen.get(id);
      const { was, has } = own ?? { was: attrs, has: attrs };
      const isSame = was.type === attrs.type;
      const free = Object.keys(isNew ? (difference(was, has) ?? {}) : {});
      all.push({
        ...leaf,
        text: leaf.text.charAt(i),
        attrs: isSame ? merge(attrs, was, has) : attrs,
        free: free.filter(isFormat),
      });
    }
  }
  return all;
}

/** The line before another one of the same zone of the editor. */
function $lineBefore(key: NodeKey) {
  let block = $getNodeByKey(key);
  while (block) {
    const before = block.getPreviousSibling();
    if (before) return $lastLineIn(before);
    const parent: MaybeNode = block.getParent();
    if (!parent || $isZone(parent)) return undefined;
    block = parent;
  }
  return undefined;
}

/**
 * Deletes some lines of `ordered()` at once. A delete of a range does nothing if
 * somebody else deleted its first or its last letter at the same time, and nobody
 * deletes an END: so the one of all the lines goes from an END to another one.
 * What is at its sides goes apart, and a START too: a join deletes it.
 */
function deleteLines(text: Holder["state"]["t"], from: number, to: number) {
  let first = from;
  while (first < to && !isEnd(letterCodeAt(text, first))) first++;
  let last = to;
  while (last > first && !isEnd(letterCodeAt(text, last - 1))) last--;
  const letters =
    last < to && isStart(letterCodeAt(text, last)) ? last + 1 : to;
  const cuts = [from, first, last, letters, to];
  for (let i = cuts.length - 1; i > 0; i--) {
    const [start, end] = [cuts[i - 1]!, cuts[i]!];
    if (start < end) text.delete(start, end - start);
  }
}

const isStartIn = ({ holder, index }: Place) =>
  isStart(letterCodeAt(holder.state.t, index));

/**
 * A place, or if a line can start there, the one after all the ENDs that are
 * there: they would end what goes before them (see `_withUnused`).
 */
function pastEnds(holder: Holder, index: number): Place {
  const { t } = holder.state;
  let at = index;
  if (index === 0 || isEnd(letterCodeAt(t, index - 1)))
    while (at < t.length && isEnd(letterCodeAt(t, at))) at++;
  return { holder, index: at };
}

const markNeed = (id: string, attrs: Attrs) => ({
  attrs,
  kind: MARKS,
  runs: [runOf(id)],
});

const runOf = (id: string): Run => {
  const [session, clock] = parseLetterId(id);
  return { at: 0, session, clock, length: 1 };
};

/** The ids of a line in the text of a `Side`. */
function runsOf({ line, start, end, runs }: Line): readonly Run[] {
  if (line.isBare) return runs;
  const all = runs.map((run) => ({ ...run, at: run.at + 1 }));
  const add = (id: string | undefined, at: number) =>
    id === undefined ? [] : [{ ...runOf(id), at }];
  return [...add(start, 0), ...all, ...add(end, line.text.length + 1)];
}

/** A line of a `Side`, which starts at `at`. */
function lineOf(line: EditorLine, at: number, runs: readonly Run[]): Line {
  const { length } = line.text;
  if (line.isBare)
    return {
      line,
      start: undefined,
      end: undefined,
      runs: sliceRuns(runs, at, at + length, 0),
    };
  return {
    line,
    start: idAt(runs, at),
    end: idAt(runs, at + 1 + length),
    runs: sliceRuns(runs, at + 1, at + 1 + length, 0),
  };
}

function sideOf(lines: readonly Line[], kind: "was" | "now"): Side {
  const side: Side = {
    text: "",
    runs: [],
    lines: new Map(),
    leaves: new Map(),
  };
  for (const own of lines) {
    const { key, isBare, isClosed, container, leaves, text } = own.line;
    const at = side.text.length;
    side.lines.set(key, at);
    let leafAt = isBare ? at : at + 1;
    for (const leaf of leaves) {
      side.leaves.set(leaf.key, { at: leafAt, line: at });
      leafAt += leaf.text.length;
    }
    for (const run of runsOf(own)) side.runs.push({ ...run, at: run.at + at });
    const start = container
      ? CONTAINER_STARTS[kind]
      : isClosed
        ? LEAF_START
        : START;
    side.text += isBare ? text : start + text + END;
  }
  return side;
}

/**
 * The letters that are known to be the same: see `align`.
 *
 * The START of a line goes with the first one of its letters that stays: Enter
 * at the start of a line leaves its node in the empty line before it, and
 * somebody else can be typing next to that START. If no letter stays, it goes
 * with the node.
 */
function pinsOf(
  lines: readonly EditorLine[],
  was: Side,
  now: Side,
  origins: ReturnType<typeof originsOf>,
) {
  const pins: Parameters<typeof align>[2][number][] = [];
  /** The first letter that stays of each old line, and the line it starts. */
  const firsts = new Map<number, { letter: number; start?: number }>();
  for (const { key, leaves } of lines) {
    let start = now.lines.get(key);
    for (const leaf of leaves) {
      let at = now.leaves.get(leaf.key)?.at ?? 0;
      for (const { key: oldKey, from, length } of origins(
        leaf.key,
        leaf.text,
      )) {
        const old = oldKey === undefined ? undefined : was.leaves.get(oldKey);
        const letter = (old?.at ?? 0) + from;
        if (
          old &&
          was.text.slice(letter, letter + length) ===
            now.text.slice(at, at + length)
        ) {
          pins.push({ was: letter, now: at, length, weight: length });
          const first = firsts.get(old.line);
          if (!first || letter < first.letter)
            firsts.set(old.line, {
              letter,
              ...(start !== undefined && { start }),
            });
          start = undefined;
        }
        at += length;
      }
    }
  }
  const starts = [...firsts].map(([from, { start }]) => [from, start] as const);
  for (const { key, isBare } of lines) {
    const from = was.lines.get(key);
    if (!isBare && from !== undefined && !firsts.has(from))
      starts.push([from, now.lines.get(key)]);
  }
  const taken = new Set<number>();
  for (const [from, to] of starts) {
    if (to === undefined || taken.has(to) || !isStartAt(was.text, from))
      continue;
    taken.add(to);
    pins.push({ was: from, now: to, length: 1, weight: LINE_WEIGHT });
  }
  return pins;
}

/** Where the caret is in some lines. */
function $caretIn({ leaves }: Side) {
  const selection = $getSelection();
  if (!$isRangeSelection(selection) || !selection.isCollapsed())
    return undefined;
  const { key, offset } = selection.anchor;
  const leaf = leaves.get(key);
  return leaf && leaf.at + offset;
}
