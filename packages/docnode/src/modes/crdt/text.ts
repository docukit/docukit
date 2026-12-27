import type { DocNode } from "../../main.js";
import type { TextEngine } from "../../types.js";
import { clockAt } from "../../idGenerator.js";
import { codeAt, letterAt, seek, startOf, textOf } from "../../text/runs.js";
import {
  TextMethods,
  isAttached,
  replace as replaceText,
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
  find,
  firstOfPiece,
  headOrTail,
  isAfter,
  isRestOf,
  placeOf,
  runAfter,
  runBefore,
  type Origin,
  type Run,
  type Seq,
} from "./seq.js";
import { seqReader, seqWriter } from "./stored.js";
import { attachTexts } from "./tree.js";

// The items that are letters: what `node.state[key]` of a `text()` key does in
// `crdt()`. It names letters by their index, and nodes are named by a node
// next to them: so where an insert goes is each one's own.

/** Where letters typed at `index` go: after the letter before it, or before the next one. */
function originAt(seq: Seq, index: number): Origin {
  /** After the item `c` of session `s`, or before it, which is in `target`. */
  const originNextTo = (
    left: Run | undefined,
    s: number,
    c: number,
    target?: Run,
  ) => ({
    seq,
    left,
    target,
    ps: s,
    pc: c,
    before: target !== undefined,
    ls: s,
    lc: c,
    via: undefined,
    isCarried: false,
  });
  const { tree } = seq;
  if (index > 0) {
    const run = seek(seq, index - 1);
    const offset = index - seq.before;
    // If somebody typed there already, before that: as in Fugue, so that what
    // two people type backwards at the same place does not mix. Not if it is
    // the rest of what was typed with that letter: as inside a run.
    const next = offset === run.text.length ? runAfter(tree, run) : undefined;
    if (
      next &&
      !next.isLeft &&
      !next.befores?.length &&
      (next.before || (!next.at && isAfter(next, run) && !isRestOf(next, run)))
    ) {
      const { s, c } = placeOf(next);
      return originNextTo(run, s, c, next);
    }
    const { s, c } = placeOf(run);
    return originNextTo(run, s, c + offset - 1);
  }
  if (seq.length === 0) return originNextTo(undefined, -1, -1);
  const before = seek(seq, 0);
  const left = runBefore(tree, firstOfPiece(before));
  const { s, c } = placeOf(before);
  return originNextTo(left, s, c, before);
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
    const name = { s: ids["_index"], c: ids.take(text.length) };
    insertLetters(originAt(seq, index), index, text, name);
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
