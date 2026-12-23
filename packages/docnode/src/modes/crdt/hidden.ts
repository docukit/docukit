import type { Doc, DocNode } from "../../main.js";
import type { CrdtInsertLetters } from "./types.js";
import { addMovedInto } from "../../operations.js";
import { seek, textOf } from "../../text/runs.js";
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
  keep,
  lettersOf,
  pushDeletes,
  record,
  removeRun,
  restoresOf,
  replace,
  setLink,
  setText,
  split,
  valueOf,
  type Link,
} from "./text.js";

// The letter code that only documents of `crdt()` use (see "Links" in
// `text.ts`): marks of deleted letters, the hidden texts of deleted nodes,
// and what undo and abort need there.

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
  state.at = state.cached = undefined;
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
        run.life,
      );
      taken.push(last);
      keep(run);
      keep(mark);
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
    else taken.push(new Run(s, c, text, state, life));
    keep(run);
    tree.resize(run, -text.length);
    run.text = "";
    run.gone = text.length;
    // With the marks next to it, when they follow in clock.
    const items = run.leaf!.items;
    const at = items.indexOf(run);
    const next = items[at + 1];
    if (next?.gone && isRestOf(next, run)) {
      removeRun(next);
      letters?.remove(next);
      run.gone += next.gone;
    }
    const prev = items[at - 1];
    if (prev?.gone && isRestOf(run, prev)) {
      removeRun(run);
      letters?.remove(run);
      keep(prev);
      prev.gone += run.gone;
    }
    if (left > 0) run = tree.find(index);
  }
  return taken;
}

/**
 * The text of a deleted node: it keeps the places of its letters, and the
 * letters that others typed there at the same time, which nobody deleted: a
 * move can take them to a text that is there, or an undo can bring the node
 * back.
 */
export function hiddenIn(doc: Doc, nodeId: string | 0, key: string) {
  const { hiddenTexts, links } = doc["_crdt"]!;
  const name = hiddenKey(nodeId, key);
  let state = hiddenTexts.get(name);
  if (!state) {
    const node = doc["_storedNode"](String(nodeId), doc.root.type, -1, 0);
    state = new TextState(node, key, [], "");
    state.isOut = true;
    links.keepIn(hiddenTexts, name, state);
  }
  return state;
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
  const length = end - run.c;
  keep(run);
  setLink(run, { ...link, slot: undefined, low: false, cut: false, length });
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
  const { hiddenTexts, links } = doc["_crdt"]!;
  if (firstRun(state.tree) && !isDeletedNew(state))
    links.keepIn(hiddenTexts, hiddenKey(node.id, state.key), state);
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
  const { hiddenTexts, links } = doc["_crdt"]!;
  links.keepIn(hiddenTexts, hiddenKey(node.id, key), undefined);
  const { node: old } = back;
  back.node = node;
  back.isOut = false;
  setText(back, node, back);
  record(back, () => {
    back.node = old;
    back.isOut = true;
  });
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
