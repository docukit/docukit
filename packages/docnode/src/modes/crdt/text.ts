import type { DocNode } from "../../main.js";
import type { TextEngine } from "../../types.js";
import { clockAt } from "../../idGenerator.js";
import { codeAt, letterAt, seek, startOf, textOf } from "../../text/runs.js";
import {
  TextMethods,
  isAttached,
  replace as replaceText,
  valueAt,
  valueOf as textValueOf,
  type TextParts,
} from "../../text/methods.js";
import {
  deleteItems,
  insertLetters,
  moveTo,
  takeRange,
  withoutTyped,
} from "./edit.js";
import { isHidden, isSeq, stateOf } from "./items.js";
import {
  endPlaceOf,
  find,
  firstRun,
  goAboveNext,
  headOrTail,
  isAfter,
  leftFor,
  placeOf,
  runAfter,
  split,
  topAfter,
  type Name,
  type Origin,
  type Run,
  type Seq,
} from "./seq.js";
import { seqReader, seqWriter } from "./stored.js";
import { attachTexts } from "./tree.js";

// The items that are letters: what `node.state[key]` of a `text()` key does in
// `crdt()`. It names letters by their index, and nodes are named by a node
// next to them: so where an insert goes is each one's own.

/**
 * Where letters typed at `index` go: after the letter before it, or before the
 * next place if something is after that letter already (see `seq.ts`), so that
 * what two people type at the same place does not mix.
 */
function originAt(seq: Seq, index: number, name: Name): Origin {
  const { tree } = seq;
  const { doc } = seq.node;
  /** After the place `own`, or before `target`. */
  const originNextTo = (
    left: Run | undefined,
    own: Name,
    target?: Run,
  ): Origin => {
    const { s, c } = target ? placeOf(target) : own;
    const to = { ps: s, pc: c, ls: own.s, lc: own.c };
    const before = target !== undefined;
    return {
      seq,
      left,
      target,
      before,
      via: undefined,
      isCarried: false,
      ...to,
    };
  };
  if (index > 0) {
    const run = seek(seq, index - 1);
    const offset = index - seq.before;
    let next: Run | undefined;
    if (offset < run.text.length) next = split(run, offset);
    else {
      const top = topAfter(doc, tree, run);
      if (top && isAfter(top, run)) next = runAfter(tree, run);
    }
    return originNextTo(run, endPlaceOf(run), next);
  }
  // Before the first letter that is there, also if it is deleted (as in Fugue):
  // so what replaces the first word stays before what others type after it.
  let first = firstRun(tree);
  while (first?.isLeft) first = runAfter(tree, first);
  const own = first ? placeOf(first) : { s: -1, c: -1 };
  const origin = originNextTo(undefined, own, first);
  const rank = { ...name, ...origin, at: undefined };
  return { ...origin, left: leftFor(doc, seq, first, !!first, rank) };
}

/** The most letters times letters that `diffOf` compares letter by letter. */
const MAX_DIFF = 1 << 16;

/** The letters of `text` (code points), sorted. */
const sortedLetters = (text: string) => Array.from(text).sort().join("");

/**
 * Letters deleted and inserted at one place, as the fewest changes, when
 * they are the same letters: a move inside the text. The ones that keep
 * their order are kept (a number) and the others are deleted and inserted
 * (deletes first, as an editor moves text). Otherwise nothing: they are as
 * they are (see `TextParts.diff`).
 */
function diffOf(removed: string, inserted: string) {
  const a = Array.from(removed);
  const b = Array.from(inserted);
  const n = a.length;
  if (
    n === 0 ||
    n !== b.length ||
    n * n > MAX_DIFF ||
    sortedLetters(removed) !== sortedLetters(inserted)
  )
    return undefined;
  const parts: (number | { insert: string } | { delete: number })[] = [];
  // The longest common subsequence of the letters from `i` of `a` and from
  // `j` of `b`, at `i * (n + 1) + j`.
  const lcs = new Uint16Array((n + 1) * (n + 1));
  const at = (i: number, j: number) => lcs[i * (n + 1) + j]!;
  for (let i = n - 1; i >= 0; i--)
    for (let j = n - 1; j >= 0; j--)
      lcs[i * (n + 1) + j] =
        a[i] === b[j]
          ? at(i + 1, j + 1) + 1
          : Math.max(at(i + 1, j), at(i, j + 1));
  let i = 0;
  let j = 0;
  let insert = "";
  let deleted = 0;
  const change = () => {
    if (deleted) parts.push({ delete: deleted });
    if (insert) parts.push({ insert });
    insert = "";
    deleted = 0;
  };
  while (i < n || j < n) {
    if (i < n && j < n && a[i] === b[j]) {
      change();
      parts.push(a[i]!.length);
      i++;
      j++;
    } else if (i < n && (j === n || at(i + 1, j) >= at(i, j + 1)))
      deleted += a[i++]!.length;
    else insert += b[j++];
  }
  change();
  return parts;
}

/** What `TextMethods` asks of the texts of `crdt()`. */
const parts: TextParts<Seq> = {
  isState: isSeq,
  stateOf,
  textOf,
  codeAt,
  letterAt,
  insert: (seq, index, text) => {
    if (text === "") return;
    const { ids } = seq.node.doc["_crdt"]!;
    const s = ids["_index"];
    const origin = originAt(seq, index, { s, c: ids["_made"] });
    const { left } = origin;
    goAboveNext(seq, left);
    insertLetters(origin, index, text, { s, c: ids.take(text.length) });
  },
  delete: deleteItems,
  move: (source, index, length, seq, targetIndex, at) => {
    const { doc } = source.node;
    const target = at > 0 ? letterAt(seq, at - 1) : "";
    const size = seq.length - (seq === source ? length : 0);
    const taken = takeRange(source, index, length);
    const left = target ? headOrTail(find(doc, target)!, false) : undefined;
    const named = withoutTyped(doc, taken);
    moveTo(doc, named, seq, left, { isLow: targetIndex === size, all: taken });
  },
  diff: diffOf,
};

/** The string of a text of `crdt()` (see `valueOf` in `../../text/methods.ts`). */
export const valueOf = (node: DocNode, key: string) =>
  textValueOf(parts, node, key);

/** Replaces a text of `crdt()` with `next` (see `TextMethods.set`). */
export const replace = (seq: Seq, next: string) =>
  replaceText(parts, seq, next);

/** What `doc` asks of texts (see `TextEngine`). */
export const crdtTexts: TextEngine = {
  methods: (node, key) => new TextMethods(node, key, parts),
  runs: (node, key) => {
    const value = valueAt(node, key);
    return isSeq(value) ? value.tree.runs() : [];
  },
  attach: (node, keys, rows) => {
    // Not the ones of a load, which is no edit (see `CrdtDoc.recorded`).
    if (!isAttached(node)) attachTexts(node, keys, rows);
  },
  letter: (doc, id) => {
    // Not a `session.clock` id: no letter has it (`split` would throw for
    // some of them, and the id can come from the network).
    if (clockAt(id, id.lastIndexOf(".")) < 0) return undefined;
    const item = find(doc, id);
    if (!item || item.run.gone) return undefined;
    const { owner } = item.run;
    const { node, key } = owner;
    if (key === undefined || isHidden(owner)) return undefined;
    return { node, key, index: startOf(owner, item.run) + item.offset };
  },
  lettersWriter: seqWriter,
  lettersReader: seqReader,
};
