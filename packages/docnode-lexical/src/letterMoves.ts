import { type DocNode } from "@docukit/docnode";
import { $getNodeByKey, $isTextNode, type NodeKey } from "lexical";

import { $hasTextPropsOf, LexicalDocNode } from "./lexicalDocNode.js";
import type { KeyBinding } from "./types.js";

// When Lexical splits a text node (formatting part of it, Enter in the
// middle of it) or merges two (Backspace at the start of a paragraph, the
// normalization of neighbours with the same format), it copies text into
// nodes with other keys. Writing that text again would give the letters new
// ids, and what other people type in them at the same time would be lost or
// written twice. Instead, the letters that leave a text node in an update
// and the same letters that appear in another one are moved with `moveTo`,
// which keeps their ids (see `$planLetterMoves`).

/** What the plan reads of the update. */
type Update = {
  doc: DocNode["doc"];
  keyBinding: KeyBinding;
  dirtyLeaves: Set<NodeKey>;
};

/** A text node whose text changed in the update. */
type Change = {
  key: NodeKey;
  /** Its DocNode before the update; none for a new node. */
  docNode: DocNode<typeof LexicalDocNode> | undefined;
  /** Its text before the update. */
  old: string;
  /** Its text now, or none if it left the editor. */
  next: string | undefined;
};

/**
 * The letters of the new text of a node from `at`: letters of the old text
 * of `source` (from `start`), or new letters (`text`).
 */
type Segment = { at: number } & (
  | {
      source: Change;
      start: number;
      length: number;
      /** A move of one text (see `$markSplitRests`). */
      oneText?: true;
    }
  | { text: string }
);

/** A text node that shrank or left the editor, and the letters it keeps. */
type Source = { change: Change; kept: { start: number; length: number } };

/** The letters that go from one text node to another in an update. */
export type LetterMoves = {
  /**
   * The nodes that get letters of others: a new node, or one that grew and
   * keeps all of its letters. Their segments are what they got.
   */
  receivers: {
    change: Change;
    segments: Segment[];
    /** Where the first of the letters it gets is, in their old text. */
    first: number;
  }[];
  sources: Source[];
  /** The keys of the text nodes whose text the plan writes. */
  keys: Set<NodeKey>;
};

/** Letters of the old text of a change that no node got yet. */
type Range = { change: Change; start: number; end: number };

/** Beyond this many letter runs to match, texts are written as they are. */
const MAX_MATCHES = 10_000;

/**
 * Plans the letters that go from one text node to another in the update:
 * the parts of the old text of a node that it lost (a node that shrank, or
 * one that left the editor), and the same letters in a node that gained
 * them (a new node, or one that grew), longest first.
 *
 * A node that Lexical replaced with a new one (Lexical 0.53 does so when a
 * selection that starts at its first letter is replaced) gives its DocNode
 * to the new node if its last letters are the last ones of the new node: the
 * text is then edited in place, and what others type at its end stays.
 *
 * It only reads the dirty text nodes of the update. Returns nothing when no
 * letters move: then each text is written with the cursor diff.
 */
export function $planLetterMoves(update: Update): LetterMoves | undefined {
  const keptAt = $keepUnformatted(update);
  let moves = plan($textChanges(update), keptAt);
  if (moves && rekey(moves, update.keyBinding))
    moves = plan($textChanges(update), keptAt);
  if (moves) $markSplitRests(moves);
  return moves;
}

/**
 * When Lexical formats a part of a text node, the rest after it goes, in the
 * old format, to a new node right after it. Its move is a move of one text
 * (`moveTo`'s `oneText`): if another person split the same text at the same
 * time, the move does not cross their new nodes and take their letters with
 * it. Other moves (a merge, the letters a format changes, Enter) take the
 * letters of the siblings between (see `partsOf` in DocNode).
 */
function $markSplitRests(moves: LetterMoves) {
  for (const { change, segments } of moves.receivers) {
    const last = segments.at(-1);
    if (change.docNode || !last || !("source" in last)) continue;
    const { source } = last;
    const node = $getNodeByKey(change.key);
    const split = $getNodeByKey(source.key);
    if (
      source.docNode &&
      $isTextNode(node) &&
      $isTextNode(split) &&
      split.isAttached() &&
      node.getParent() === split.getParent() &&
      last.start + last.length === source.old.length &&
      $hasTextPropsOf(node, source.docNode)
    )
      last.oneText = true;
  }
}

/**
 * When Lexical formats the start of a text node, it keeps the start in the
 * node and puts the rest, in the old format, in a new node. The DocNode goes
 * to the rest instead: only the letters whose format changes move, and a
 * format that another person gives the rest at the same time stays.
 *
 * Returns where the rest starts in the old text, by the key of its node: a
 * text that repeats letters (`ABCABC`) has the rest at its start too.
 */
function $keepUnformatted({ doc, keyBinding, dirtyLeaves }: Update) {
  const { lexicalKeyToDocNodeId, docNodeIdToLexicalKey } = keyBinding;
  const keptAt = new Map<NodeKey, number>();
  for (const key of dirtyLeaves) {
    const node = $getNodeByKey(key);
    const id = lexicalKeyToDocNodeId.get(key);
    if (!$isTextNode(node) || id === undefined) continue;
    const rest = node.getNextSibling();
    if (!$isTextNode(rest) || lexicalKeyToDocNodeId.has(rest.getKey()))
      continue;
    const docNode = doc.getNodeById(id);
    if (!docNode?.is(LexicalDocNode)) continue;
    const old = docNode.state.t.get();
    const start = node.getTextContent();
    if (
      old !== start + rest.getTextContent() ||
      $hasTextPropsOf(node, docNode) ||
      !$hasTextPropsOf(rest, docNode)
    )
      continue;
    lexicalKeyToDocNodeId.delete(key);
    lexicalKeyToDocNodeId.set(rest.getKey(), id);
    docNodeIdToLexicalKey.set(id, rest.getKey());
    keptAt.set(rest.getKey(), start.length);
  }
  return keptAt;
}

/** The dirty text nodes whose length changed, or that left the editor. */
function $textChanges({ doc, keyBinding, dirtyLeaves }: Update): Change[] {
  const changes: Change[] = [];
  let shrank = false;
  let grew = false;
  for (const key of dirtyLeaves) {
    const id = keyBinding.lexicalKeyToDocNodeId.get(key);
    const found = id === undefined ? undefined : doc.getNodeById(id);
    const docNode = found?.is(LexicalDocNode) ? found : undefined;
    const length = docNode?.state.t.length ?? 0;
    const node = $getNodeByKey(key);
    if ($isTextNode(node) && node.isAttached()) {
      const next = node.getTextContent();
      if (next.length === length) continue;
      if (next.length < length) shrank = true;
      else grew = true;
      changes.push({ key, docNode, old: "", next });
    } else if (length > 0) {
      shrank = true;
      changes.push({ key, docNode, old: "", next: undefined });
    }
  }
  // Letters can only move from a text that lost some to one that got some.
  if (!shrank || !grew) return [];
  for (const change of changes)
    change.old = change.docNode?.state.t.get() ?? "";
  return changes;
}

/**
 * Matches the letters that left texts with the ones that appeared. `keptAt`
 * says where the letters a text keeps start in its old text, if known (see
 * `$keepUnformatted`).
 */
function plan(
  changes: Change[],
  keptAt: Map<NodeKey, number>,
): LetterMoves | undefined {
  const pool: Range[] = [];
  const sources: Source[] = [];
  for (const change of changes) {
    const { old, next = "" } = change;
    if (next.length >= old.length) continue;
    // Lexical keeps the start of a text in the node it splits.
    const start =
      change.next === undefined
        ? 0
        : (keptAt.get(change.key) ?? occurrence(old, next));
    if (start < 0) continue;
    if (start > 0) pool.push({ change, start: 0, end: start });
    if (start + next.length < old.length)
      pool.push({ change, start: start + next.length, end: old.length });
    sources.push({ change, kept: { start, length: next.length } });
  }

  const gains: [Change, number][] = [];
  for (const change of changes) {
    const { old, next } = change;
    if (next === undefined || next.length <= old.length) continue;
    const at = old ? occurrence(next, old) : 0;
    if (at >= 0) gains.push([change, at]);
  }
  if (pool.length * gains.length > MAX_MATCHES) return undefined;
  // The node that got the most letters first: a letter typed in a node of
  // its own when Lexical splits a text (a format kept from before) would
  // otherwise take the same letter from the middle of the part that goes to
  // the next node, and cut its move in three.
  gains.sort(([a], [b]) => grown(b) - grown(a));

  const receivers: LetterMoves["receivers"] = [];
  const moved = new Set<Change>();
  for (const [change, at] of gains) {
    const { old, next = "" } = change;
    const segments = [
      ...fill(next.slice(0, at), 0, pool),
      ...fill(next.slice(at + old.length), at + old.length, pool),
    ];
    let first = Infinity;
    for (const segment of segments)
      if ("source" in segment) {
        moved.add(change);
        moved.add(segment.source);
        first = Math.min(first, segment.start);
      }
    if (moved.has(change)) receivers.push({ change, segments, first });
  }
  if (moved.size === 0) return undefined;
  // The letters move from left to right: a part from the middle of a text
  // is not its last letters when it moves (see `moveLetters`).
  receivers.sort((a, b) => a.first - b.first);
  return {
    receivers,
    sources: sources.filter((source) => moved.has(source.change)),
    keys: new Set([...moved].map((change) => change.key)),
  };
}

/**
 * Where `part` is in `text`: at its start, else at its end, else anywhere.
 * `-1` if nowhere, or if it would cut an emoji in half.
 */
function occurrence(text: string, part: string) {
  const start = text.startsWith(part)
    ? 0
    : text.endsWith(part)
      ? text.length - part.length
      : text.indexOf(part);
  return start < 0 ||
    splitsPair(text, start) ||
    splitsPair(text, start + part.length)
    ? -1
    : start;
}

/**
 * The segments of `text`, which starts at `at` of its node: the longest run
 * of letters it shares with a range of `pool` (the whole range in it, the
 * whole text in the range, or a shared start or end), taken from the pool,
 * and the same for the text on each side of it. What is left are new
 * letters.
 */
function fill(text: string, at: number, pool: Range[]): Segment[] {
  if (!text) return [];
  let best: { index: number; from: number; to: number; length: number } = {
    index: -1,
    from: 0,
    to: 0,
    length: 0,
  };
  pool.forEach((range, index) => {
    const letters = range.change.old.slice(range.start, range.end);
    const consider = (from: number, to: number, length: number) => {
      if (
        length > best.length &&
        !splitsPair(letters, from) &&
        !splitsPair(letters, from + length) &&
        !splitsPair(text, to) &&
        !splitsPair(text, to + length)
      )
        best = { index, from, to, length };
    };
    const inText = text.indexOf(letters);
    if (inText >= 0) consider(0, inText, letters.length);
    const inLetters = letters.indexOf(text);
    if (inLetters >= 0) consider(inLetters, 0, text.length);
    consider(0, 0, sharedStart(letters, text));
    const end = sharedEnd(letters, text);
    consider(letters.length - end, text.length - end, end);
  });
  const { index, from, to, length } = best;
  const range = pool[index];
  if (!range) return [{ at, text }];
  const start = range.start + from;
  const rest: Range[] = [];
  if (from > 0) rest.push({ ...range, end: start });
  if (start + length < range.end)
    rest.push({ ...range, start: start + length });
  pool.splice(index, 1, ...rest);
  return [
    ...fill(text.slice(0, to), at, pool),
    { at: at + to, source: range.change, start, length },
    ...fill(text.slice(to + length), at + to + length, pool),
  ];
}

/** How many letters a change got. */
const grown = (change: Change) =>
  (change.next?.length ?? 0) - change.old.length;

const sharedStart = (a: string, b: string) => {
  let length = 0;
  while (length < a.length && length < b.length && a[length] === b[length])
    length++;
  return length;
};

const sharedEnd = (a: string, b: string) => {
  let length = 0;
  while (
    length < a.length &&
    length < b.length &&
    a[a.length - 1 - length] === b[b.length - 1 - length]
  )
    length++;
  return length;
};

/**
 * Gives the DocNode of a text node that left the editor to the new node that
 * got its last letters at its end (see `$planLetterMoves`). Returns whether
 * any did.
 */
function rekey(moves: LetterMoves, keyBinding: KeyBinding): boolean {
  const { lexicalKeyToDocNodeId, docNodeIdToLexicalKey } = keyBinding;
  let rekeyed = false;
  for (const { change, segments } of moves.receivers) {
    const last = segments.at(-1);
    if (change.docNode || !last || !("source" in last)) continue;
    const { source } = last;
    if (
      !source.docNode ||
      source.next !== undefined ||
      last.at + last.length !== change.next?.length ||
      last.start + last.length !== source.old.length ||
      docNodeIdToLexicalKey.get(source.docNode.id) !== source.key
    )
      continue;
    lexicalKeyToDocNodeId.delete(source.key);
    lexicalKeyToDocNodeId.set(change.key, source.docNode.id);
    docNodeIdToLexicalKey.set(source.docNode.id, change.key);
    rekeyed = true;
  }
  return rekeyed;
}

/**
 * The index of the last letter that the text of `key` keeps, in its text
 * before the plan, or -1 if it keeps none or gets letters.
 */
export function lastKept(moves: LetterMoves, key: NodeKey): number {
  for (const { change, kept } of moves.sources)
    if (change.key === key) return kept.start + kept.length - 1;
  return -1;
}

/**
 * Moves the letters of the plan, and deletes the letters a text lost that
 * no other text got. Every DocNode is in the document: new nodes are
 * inserted before, and nodes that leave are deleted after.
 */
export function moveLetters(
  moves: LetterMoves,
  docNodeOf: (key: NodeKey) => DocNode | undefined,
): void {
  const textOf = (change: Change) => {
    const docNode = change.docNode ?? docNodeOf(change.key);
    if (!docNode?.is(LexicalDocNode)) throw new Error("Missing text DocNode");
    return docNode.state.t;
  };
  // The ranges of the old text of each source that went to other texts.
  const gone = new Map<Change, [start: number, length: number][]>();
  const indexIn = (change: Change, start: number) => {
    let index = start;
    for (const [from, length] of gone.get(change) ?? [])
      if (from < start) index -= length;
    return index;
  };

  // A receiver has its old letters, and gets the others from left to right:
  // each segment goes where it is in its new text. The receivers go in the
  // order of the letters they get: only the last letters of a text are a
  // move of its end, which also takes what others type after them (and is
  // dropped where another replica split the text right before them).
  for (const { change, segments } of moves.receivers) {
    const target = textOf(change);
    for (const segment of segments) {
      if ("text" in segment) {
        target.insert(segment.at, segment.text);
        continue;
      }
      const { source, start, length, oneText } = segment;
      textOf(source).moveTo(
        indexIn(source, start),
        length,
        target,
        segment.at,
        { oneText: oneText ?? false },
      );
      const ranges = gone.get(source);
      if (ranges) ranges.push([start, length]);
      else gone.set(source, [[start, length]]);
    }
  }

  // From the end, so that the index of the letters before does not change.
  for (const { change, kept } of moves.sources) {
    if (change.next === undefined) continue;
    const text = textOf(change);
    const taken = [...(gone.get(change) ?? []), [kept.start, kept.length]];
    taken.sort((a, b) => (b[0] ?? 0) - (a[0] ?? 0));
    let end = change.old.length;
    for (const [start = 0, length = 0] of taken) {
      if (start + length < end)
        text.delete(indexIn(change, start + length), end - start - length);
      end = start;
    }
    if (end > 0) text.delete(0, end);
  }
}

/** Whether `index` falls between the two halves of a surrogate pair. */
export const splitsPair = (text: string, index: number) =>
  index > 0 &&
  isHighSurrogate(text.charCodeAt(index - 1)) &&
  isLowSurrogate(text.charCodeAt(index));
const isHighSurrogate = (code: number) => code >= 0xd800 && code <= 0xdbff;
const isLowSurrogate = (code: number) => code >= 0xdc00 && code <= 0xdfff;
