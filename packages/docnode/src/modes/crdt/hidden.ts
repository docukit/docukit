import type { Doc, DocNode } from "../../main.js";
import type { TextRef } from "../../operations.js";
import type {
  CrdtInsertLetters,
  CrdtMoveLetters,
  LetterLink,
} from "./types.js";
import { addMovedInto } from "../../operations.js";
import { seek, textOf } from "../../text/runs.js";
import { follows } from "../../wire.js";
import {
  Run,
  TextState,
  buried,
  find,
  firstRun,
  headOrTail,
  hiddenKey,
  insertRow,
  isDeletedNew,
  isRestOf,
  isRestore,
  lettersOf,
  plus,
  pull,
  pushDeletes,
  put,
  recut,
  restoresOf,
  replace,
  setAside,
  split,
  textIn,
  textLinksOf,
  valueOf,
  type Link,
} from "./text.js";

// The letter code that only documents of `crdt()` use (see "Links" in
// `text.ts`): marks of deleted letters, the hidden texts of deleted nodes,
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
 * Deletes `length` letters from `index`: a mark stays in their place (see
 * `Run`), one for letters that follow in clock. Returns them as runs, in
 * order, the ones that follow in clock joined.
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
    const place = placeOf.get(row);
    // One that did not move (see `tiesOf` in `text.ts`).
    if (!place) continue;
    const { link, ps, pc, before, text } = place;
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
    doc["_crdt"]!.restoresAfter = doc["_operations"][0].length;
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
  let inserts: CrdtInsertLetters[] = [];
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
  const value = valueOf(node, key);
  // Its own delete took them: they come back with it.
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
  // The app inserts it again: with what it wrote in it while it was out, or
  // with the letters that others deleted with it.
  const isEmptied = value !== "" && textOf(back) === "";
  if (!doc["_crdt"]!.isRemote && (value !== (before?.text ?? "") || isEmptied))
    replace(back, value);
}
