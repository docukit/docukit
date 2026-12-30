import type { Doc, DocNode } from "../main.js";
import { clockAt, numberToBase64 } from "../idGenerator.js";

// The ids of many letters at once, for `@docukit/docnode-lexical`, which keeps
// the formats of the letters by their ids. `idAt` and `getLetterById` are for
// one letter: each one looks for it again.

/** Letters whose ids are one after the other. */
type LetterRun = {
  readonly session: string;
  /** The clock of the first letter. */
  readonly clock: number;
  readonly text: string;
};

/**
 * The letters of the text of the node's key, in order. The one at `i` of a run
 * has the id `letterId(session, clock + i)`.
 *
 * @internal Exported as `_INTERNAL_letterRuns`.
 */
export function letterRuns(node: DocNode, key: string): LetterRun[] {
  const engine = node.doc["_textEngine"];
  const ids = node.doc["_nodeIds"];
  const runs: LetterRun[] = [];
  if (!engine || !ids) return runs;
  for (const { s, c, text } of engine.runs(node, key))
    // In `crdt()`, a run can be a mark of deleted letters.
    if (text) runs.push({ session: ids.session(s), clock: c, text });
  return runs;
}

/**
 * The session and the clock that the next letter written in this document
 * gets.
 *
 * @internal Exported as `_INTERNAL_nextLetter`.
 */
export function nextLetter(doc: Doc): [session: string, clock: number] {
  const ids = doc["_nodeIds"];
  return ids ? [ids["_session"], ids["_made"]] : ["", 0];
}

/** @internal Exported as `_INTERNAL_letterId`. */
export const letterId = (session: string, clock: number) =>
  `${session}.${numberToBase64(clock)}`;

/**
 * The session and the clock of an id of `letterId`. The clock of another
 * string is -1.
 *
 * @internal Exported as `_INTERNAL_letterOf`.
 */
export function letterOf(id: string): [session: string, clock: number] {
  const dot = id.lastIndexOf(".");
  return [id.slice(0, dot), clockAt(id, dot)];
}

/**
 * The values that the node keeps, by key: one that changed is another value.
 * To find which of many keys changed, without reading each one.
 *
 * @internal Exported as `_INTERNAL_valuesOf`.
 */
export const valuesOf = (node: DocNode): Readonly<Record<string, unknown>> =>
  node["_state"];
