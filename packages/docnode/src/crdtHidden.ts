import type { Doc, DocNode } from "./main.js";
import type { TextRef } from "./operations.js";
import type {
  CrdtInsertLetters,
  CrdtMoveLetters,
  LetterLink,
} from "./crdtTypes.js";
import { addMovedInto } from "./operations.js";
import { follows } from "./wire.js";
import {
  Run,
  TextState,
  buried,
  deleteLetters,
  find,
  firstRun,
  goesFirst,
  headOrTail,
  hiddenKey,
  idOf,
  insertAt,
  insertRow,
  isBefore,
  isNewer,
  isDeletedNew,
  isRestOf,
  isRestore,
  letterId,
  lettersOf,
  plus,
  pull,
  pushDeletes,
  put,
  rankOf,
  runAfter,
  recut,
  restoresOf,
  seek,
  setAside,
  sizeOf,
  split,
  startOf,
  stateOf,
  textIn,
  textLinksOf,
  textRef,
  type Letter,
  type Link,
  type Rank,
} from "./crdtText.js";

// The letter code that only documents of `crdt()` use (see "Links" in
// `crdtText.ts`): marks of deleted letters, the hidden texts of deleted nodes,
// and what undo and abort need there.

/**
 * Where a part of a move was, by the row that puts it back
 * (see `movePart`). An abort puts it back as it was, not with a new link: no
 * one saw the move, and a new link would win over the moves of others.
 */
export const placeOf = new WeakMap<
  LetterLink,
  {
    link: Link | undefined;
    ps: number;
    pc: number;
    before: boolean;
    text: TextRef;
  }
>();

/**
 * The runs that a move gave the link of their last move
 * (see `keepMove`), by the operation that puts it back. An abort takes them
 * away.
 */
export const keptBy = new WeakMap<CrdtMoveLetters, Run[]>();

/**
 * Deletes `length` letters from `index`, and a mark stays
 * in their place (see `erase`).
 */
export function keepMarks(state: TextState, index: number, length: number) {
  const tree = state.tree;
  const letters = state.node.doc["_crdt"]!.letters;
  let run = seek(state, index);
  const offset = index - state.before;
  const taken: Run[] = [];
  state.at = undefined;
  state.cached = undefined;
  // The last letter of a run (Backspace) with its mark right after, the most
  // common delete: the mark grows, and no run is made.
  if (length === 1 && offset > 0 && offset === run.text.length - 1) {
    const items = run.leaf!.items;
    const mark = items[items.indexOf(run) + 1];
    if (mark?.gone && isRestOf(mark, run)) {
      const last = new Run(
        run.s,
        run.c + offset,
        run.text.slice(offset),
        state,
      );
      last.life = run.life;
      taken.push(last);
      run.text = run.text.slice(0, offset);
      tree.resize(run, -1);
      mark.c--;
      mark.pc--;
      mark.gone++;
      return taken;
    }
  }
  if (offset > 0) run = split(state, run, offset);
  for (let left = length; left > 0; ) {
    const size = run.text.length;
    if (size > left) split(state, run, left);
    const { s, c, text, life } = run;
    left -= text.length;
    const last = taken[taken.length - 1];
    if (last?.s === s && last.c + last.text.length === c && last.life === life)
      last.text += text;
    else {
      const copy = new Run(s, c, text, state);
      copy.life = life;
      taken.push(copy);
    }
    tree.resize(run, -text.length);
    run.text = "";
    run.gone = text.length;
    // With the marks next to it, when they follow in clock.
    const items = run.leaf!.items;
    const at = items.indexOf(run);
    const next = items[at + 1];
    if (next?.gone && isRestOf(next, run)) {
      tree.remove(next);
      letters?.remove(next);
      run.gone += next.gone;
    }
    const prev = items[at - 1];
    if (prev?.gone && isRestOf(run, prev)) {
      tree.remove(run);
      letters?.remove(run);
      prev.gone += run.gone;
    }
    if (left > 0) run = tree.find(index);
  }
  return taken;
}

/**
 * Writes the inserts that put the deleted `runs` back at `at` of the
 * inverse, which the transaction reverses: the first run is the first
 * of them there.
 */
function putBack(doc: Doc, runs: readonly Run[], at: number) {
  const inverse = doc["_inverseOperations"][0];
  for (const insert of restoresOf(doc, runs)) {
    // The one put there before goes before it: if these letters come right
    // after its own, in the same life, one insert for them all.
    const prev = inverse[at];
    if (
      prev?.[0] === 7 &&
      isRestore(prev) &&
      prev[6] === insert[6] &&
      follows(plus(prev[1], prev[2].length - 1), insert[1])
    )
      inverse[at] = [7, prev[1], prev[2] + insert[2], 0, 0, 0, prev[6]];
    else inverse.splice(at, 0, insert);
  }
}

/**
 * The text of a deleted node: it keeps the places of its letters, and the
 * letters that others typed there at the same time, which nobody deleted: a
 * move can take them to a text that is there, or an undo can bring the node
 * back.
 */
export function hiddenIn(doc: Doc, nodeId: string | 0, key: string) {
  const texts = (doc["_crdt"]!.hiddenTexts ??= new Map<string, TextState>());
  const name = hiddenKey(nodeId, key);
  let state = texts.get(name);
  if (!state) {
    const node = doc["_storedNode"](String(nodeId), doc.root.type, -1, 0);
    state = new TextState(node, key, [], "");
    state.isOut = true;
    texts.set(name, state);
  }
  return state;
}

/**
 * An abort puts the parts of a move back where they were,
 * the last one first (see `placeOf`).
 */
export function restorePlaces(doc: Doc, operation: CrdtMoveLetters) {
  const links = textLinksOf(doc);
  for (const run of keptBy.get(operation) ?? []) {
    run.link = undefined;
    links.linked.delete(run);
  }
  const [, rows] = operation;
  // Where there are cuts or a circle, set aside, and put back with the cuts
  // found again, as `connect` does.
  const pieces = new Set<Run>();
  const into = new Map<Run, TextState | undefined>();
  for (let i = rows.length - 1; i >= 0; i--) {
    const row = rows[i]!;
    const { link, ps, pc, before, text } = placeOf.get(row)!;
    const run = headOrTail(find(doc, row.letter)!, true);
    const runs = pull(doc, run);
    run.link = link;
    run.ps = ps;
    run.pc = pc;
    run.before = before;
    if (link) links.linked.add(run);
    else links.linked.delete(run);
    const to = ps < 0 ? undefined : lettersOf(doc).find(ps, pc);
    const isCircle = to !== undefined && runs.includes(to);
    if (links.cuts.size === 0 && !isCircle) {
      put(doc, run, runs, textIn(doc, text));
      continue;
    }
    setAside(run, runs);
    pieces.add(run);
    into.set(run, textIn(doc, text));
  }
  if (pieces.size > 0) recut(doc, pieces, into);
}

/**
 * The letter `id` keeps `move`, the last move that named
 * it, as a link of its own: another move took only the letters before it,
 * which named it too (see `lastLinkOf`). Else a move older than that one
 * would win on it where it comes later. It ranks as typed, as it did.
 */
export function keepMove(
  doc: Doc,
  id: string,
  { link, end }: { link: Link; end: number },
) {
  const run = headOrTail(find(doc, id)!, true);
  run.link = {
    ...link,
    slot: undefined,
    low: false,
    cut: false,
    length: end - run.c,
  };
  textLinksOf(doc).linked.add(run);
  return run;
}

/**
 * The deleted node `id` is inserted again with a new id: its hidden texts
 * stay with `standIn`, which keeps the old one. Returns what undoes it.
 */
export function leave(
  node: DocNode,
  id: string,
  keys: string[],
  standIn: DocNode,
) {
  const hidden = node.doc["_crdt"]!.hiddenTexts;
  const states: TextState[] = [];
  for (const key of keys) {
    const state = hidden?.get(hiddenKey(id, key));
    if (!state) continue;
    state.node = standIn;
    standIn["_values"]()[key] = state;
    states.push(state);
  }
  return () => {
    for (const state of states) state.node = node;
  };
}

/**
 * Puts new letters for `letters` (their ids and characters, or "" for a
 * deleted one), of a deleted text, hanging as they hang there, from the
 * copies made here or the ones `mapped` gives, wherever they are, or else at
 * the start of the text of the node's key: their new ids, by old id.
 */
export function copy(
  doc: Doc,
  letters: Map<string, string>,
  node: DocNode,
  key: string,
  mapped: (id: string) => string | undefined,
) {
  const ids = doc["_crdt"]!.ids;
  const source = find(doc, letters.keys().next().value!)!.run.owner;
  const { tree } = source;
  const target = stateOf(node, key);
  // Where a letter of the document is now, if it is there.
  const isThere = (id: string) => {
    const to = mapped(id);
    const owner = to === undefined ? undefined : find(doc, to)?.run.owner;
    return owner !== undefined && !owner.isOut;
  };
  // The letter that `id` hangs from.
  const parentOfLetter = (id: string): Letter | undefined => {
    const { run, offset } = find(doc, id)!;
    if (offset > 0) return { s: run.s, c: run.c + offset - 1 };
    return run.ps < 0 || run.link?.cut ? undefined : { s: run.ps, c: run.pc };
  };
  // The letters there that they hang from (in the same text: a letter
  // goes where the one it hangs from goes) are copied too, deleted (as
  // marks): what comes back or moves later finds them.
  const marks = new Set<string>();
  for (const id of letters.keys())
    for (let parent = parentOfLetter(id); parent; ) {
      const other = letterId(doc, parent);
      if (letters.has(other) || marks.has(other) || isThere(other)) break;
      marks.add(other);
      parent = parentOfLetter(other);
    }
  // The letters to copy in pieces, as they hang in their text.
  type Piece = {
    s: number;
    c: number;
    text: string;
    isMark: boolean;
    rank: Rank;
    parent: Letter | undefined;
    before: boolean;
  };
  const pieces: Piece[] = [];
  for (let run = firstRun(tree); run; run = runAfter(tree, run)) {
    let piece: Piece | undefined;
    for (let k = 0; k < sizeOf(run); k++) {
      const id = idOf(doc, run, k);
      const isMark = marks.has(id) || letters.get(id) === "";
      const char = isMark ? " " : letters.get(id);
      if (char === undefined) piece = undefined;
      else if (piece?.isMark === isMark) piece.text += char;
      else {
        const letter = { s: run.s, c: run.c + k };
        const isHead = k === 0;
        piece = {
          ...letter,
          text: char,
          isMark,
          rank: isHead
            ? rankOf(run)
            : { slot: letter, stamp: { ...letter, seq: 0 }, low: false },
          parent: parentOfLetter(id),
          before: isHead && isBefore(run),
        };
        pieces.push(piece);
      }
    }
  }
  // New ids in the order of their ranks: the pieces that hang from the
  // same letter keep their order.
  pieces.sort((a, b) => (goesFirst(doc, a.rank, b.rank) ? 1 : -1));
  const copied = new Map<string, string>();
  const pieceOf = new Map<string, Piece>();
  const made = new Map<Piece, Letter>();
  const s = ids["_index"];
  const slots: { slot: Letter; last: string }[] = [];
  (doc["_crdt"]!.copiedSlots ??= new Map()).set(hiddenKey(node.id, key), slots);
  for (const piece of pieces) {
    // And one id more, which no letter takes: a slot between this piece
    // and the next one (see `slotInCopy`).
    const c = ids.take(piece.text.length + 1);
    made.set(piece, { s, c });
    const last = letterId(doc, { s, c: c + piece.text.length });
    slots.push({ slot: piece.rank.slot, last });
    for (let k = 0; k < piece.text.length; k++) {
      const old = letterId(doc, { s: piece.s, c: piece.c + k });
      copied.set(old, letterId(doc, { s, c: c + k }));
      pieceOf.set(old, piece);
    }
  }
  // Each after the one it hangs from (a moved letter can be newer than
  // the ones that hang from it).
  const ref = textRef(target);
  const put = (piece: Piece) => {
    const at = made.get(piece);
    if (!at) return;
    made.delete(piece);
    // The copy of the letter it hangs from, or that letter, wherever it is
    // now in the document (as Yjs's origins): it is one of the two (see
    // `marks`).
    const { parent, before } = piece;
    let to: string | undefined;
    if (parent) {
      const id = letterId(doc, parent);
      const other = pieceOf.get(id);
      if (other) put(other);
      to = copied.get(id) ?? mapped(id);
    }
    const start = letterId(doc, at);
    const row: CrdtInsertLetters =
      to === undefined
        ? [7, start, piece.text, ref, 0, 0, 0]
        : before
          ? [7, start, piece.text, ref, 0, to, 0]
          : [7, start, piece.text, ref, to, 0, 0];
    insertAt(doc, row, piece.text, at.s, at.c);
  };
  for (const piece of pieces) put(piece);
  for (const piece of pieces) {
    if (!piece.isMark) continue;
    const { run, offset } = find(doc, copied.get(letterId(doc, piece))!)!;
    const state = run.owner;
    deleteLetters(state, startOf(state, run) + offset, piece.text.length);
  }
  return copied;
}

/**
 * The slot that a move of an undo or a redo into `text`, a copy, gets for
 * `slot`, which is not a letter that a copy made again (a move's own id). If
 * the transaction copied `text`: right after the newest piece older than it
 * (see `copy`), so that it keeps its place among them. Else `0`, the newest.
 */
export function slotInCopy(doc: Doc, [node, key]: TextRef, slot: string) {
  const pieces =
    node === 0
      ? undefined
      : doc["_crdt"]!.copiedSlots?.get(hiddenKey(node, key));
  if (!pieces) return 0;
  const ids = doc["_crdt"]!.ids;
  const at = { s: ids.split(slot), c: ids.splitClock };
  let now = slot;
  for (const piece of pieces)
    if (isNewer(doc, at, piece.slot)) now = piece.last;
  return now;
}

/**
 * The letters `taken` that a delete took from `state`,
 * whose rows start at `before`, come back with an undo (see
 * `deleteLetters`).
 */
export function putBackDeleted(
  state: TextState,
  taken: readonly Run[],
  before: number,
) {
  const { node } = state;
  const doc = node.doc;
  if (
    state.isOut &&
    (doc["_diff"].deleted.has(node.id) || doc["_deletedNew"]?.has(node.id))
  )
    // Letters of a node deleted now: after the nodes, as the author's
    // delete puts them (see `engine.detach`).
    putBack(doc, taken, doc["_crdt"]!.buriedAt);
  else {
    // The deletes right after the one before put their letters back with
    // it: in the order of their rows, one insert for letters that follow,
    // on the author's replica and on the others, which can apply a row in
    // parts (see `engine.delete`).
    const inverse = doc["_inverseOperations"][0];
    if (before !== doc["_crdt"]!.restoresAfter)
      doc["_crdt"]!.restoresAt = inverse.length;
    putBack(doc, taken, doc["_crdt"]!.restoresAt);
  }
}

/**
 * The text `state`, whose string is `text`, of a node that
 * is deleted. Who deletes the node deletes the letters it sees too (the
 * inserts that put them back, if any). The ones that it did not see stay,
 * hidden.
 */
export function hide(state: TextState, text: string) {
  const { node } = state;
  const doc = node.doc;
  let inserts: CrdtInsertLetters[] | undefined;
  if (!doc["_crdt"]!.isRemote && text !== "") {
    const taken = keepMarks(state, 0, state.length);
    pushDeletes(doc, taken, doc["_operations"][0]);
    inserts = restoresOf(doc, taken);
  }
  // A node of this transaction: no one else saw it, nor typed in it.
  if (firstRun(state.tree) && !isDeletedNew(state))
    (doc["_crdt"]!.hiddenTexts ??= new Map()).set(
      hiddenKey(node.id, state.key),
      state,
    );
  return inserts;
}

/**
 * The hidden text `back` of the key of a node that comes
 * back, with what others typed.
 */
export function show(node: DocNode, key: string, back: TextState) {
  const { doc } = node;
  // The index of the letters has to have the hidden ones.
  lettersOf(doc);
  // Its own delete took them: an abort puts them back. Not what the app
  // wrote in the node while it was out, in the same transaction.
  const before = buried.get(node)?.get(key);
  doc["_crdt"]!.hiddenTexts!.delete(hiddenKey(node.id, key));
  back.node = node;
  back.isOut = false;
  node["_values"]()[key] = back;
  // Its letters are old: what happens to them now needs an inverse.
  addMovedInto(node, doc.root);
  // Sent even if the node leaves again: later changes can name what was
  // typed in it meanwhile.
  doc["_crdt"]!.hasHiddenChanges = true;
  for (const operation of before?.inserts ?? []) insertRow(doc, operation);
}
