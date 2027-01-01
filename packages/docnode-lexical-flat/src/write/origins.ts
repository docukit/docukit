import type { EditorState, NodeKey, NodeMap } from "lexical";
import { $isTextNode } from "lexical";

/**
 * Letters of a text node: the ones that the node `key` had from `from` on
 * before the update, or, without `key`, new ones.
 */
export type Origin = { key: NodeKey | undefined; from: number; length: number };

const letters = (key: NodeKey | undefined, length: number): Origin[] =>
  length > 0 ? [{ key, from: 0, length }] : [];

/** The letters of `origins` from `from` to `to`. */
function slice(origins: readonly Origin[], from: number, to: number) {
  const part: Origin[] = [];
  let at = 0;
  for (const { key, from: first, length } of origins) {
    const start = Math.max(from, at);
    const end = Math.min(to, at + length);
    if (start < end)
      part.push({ key, from: first + start - at, length: end - start });
    at += length;
  }
  return part;
}

/**
 * Where the letters of each text node were before an update. A comparison of
 * two texts cannot tell which `a` of `aaa` somebody typed, nor which letters
 * went to another node: Lexical keeps each edit that it makes
 * (`_recordTextEdits`), and this follows the letters through them. A text that
 * was set whole is new (`align` compares it).
 */
export function originsOf(state: EditorState, prev: NodeMap) {
  const nodes = new Map<NodeKey, Origin[]>();
  /** The letters of a node, whose text has `length` at this point. */
  const of = (key: NodeKey, length: number) => {
    const origins = nodes.get(key);
    if (origins) return origins;
    const was = prev.get(key);
    return letters($isTextNode(was) ? key : undefined, length);
  };
  for (const edit of state._textEdits?.get(prev) ?? [])
    if (edit[0] === "splice") {
      const [, key, at, removed, { length: added }, { length }] = edit;
      const all = of(key, length);
      nodes.set(key, [
        ...slice(all, 0, at),
        ...letters(undefined, added),
        ...slice(all, at + removed, length),
      ]);
    } else if (edit[0] === "split") {
      const [, key, parts, starts, { length }] = edit;
      const all = of(key, length);
      for (const [i, part] of parts.entries())
        nodes.set(part, slice(all, starts[i] ?? 0, starts[i + 1] ?? length));
    } else if (edit[0] === "merge") {
      const [, key, other, isBefore, text, otherText] = edit;
      const both = [of(key, text.length), of(other, otherText.length)];
      nodes.set(key, (isBefore ? both.reverse() : both).flat());
    } else if (edit[0] === "move") {
      // From the start of a node to the end of the one before it.
      const [, from, to, length, text, toText] = edit;
      const all = of(from, text.length);
      nodes.set(to, [...of(to, toText.length), ...slice(all, 0, length)]);
      nodes.set(from, slice(all, length, text.length));
    } else if (edit[0] === "retype") {
      const [, key, now, { length }] = edit;
      nodes.set(now, of(key, length));
    } else if (edit[0] === "set") {
      const [, key, before, after] = edit;
      if (before !== after) nodes.set(key, letters(undefined, after.length));
    }
  return (key: NodeKey, text: string): readonly Origin[] => {
    const was = prev.get(key);
    const isOld = !$isTextNode(was) || was.__text === text;
    const origins =
      nodes.get(key) ?? letters(was && isOld ? key : undefined, text.length);
    const length = origins.reduce((sum, origin) => sum + origin.length, 0);
    return length === text.length ? origins : letters(undefined, text.length);
  };
}
