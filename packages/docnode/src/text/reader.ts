import type { Doc, DocNode } from "../main.js";
import { clockAt, numberToBase64 } from "../idGenerator.js";
import { valueAt, type Splice, type TextMethods } from "./methods.js";

// What an editor binding reads of the texts of a document, after each
// keystroke and without making the string of a long text. Only
// `exports/internal.ts` imports it: an app does not bundle it.

/**
 * The id of the letter with the clock `clock` of a session.
 *
 * @internal
 */
export const letterId = (session: string, clock: number) =>
  `${session}.${numberToBase64(clock)}`;

/**
 * The session and the clock of the id of a letter (see `letterId`).
 *
 * @internal
 */
export function parseLetterId(id: string): [session: string, clock: number] {
  const dot = id.lastIndexOf(".");
  return [id.slice(0, dot), clockAt(id, dot)];
}

/**
 * The letters from `index` on whose ids go one after the other: the session
 * and the clock of the first one, and their text. `undefined` at the end of
 * the text. The node of the text must be in the document.
 *
 * @internal
 */
export function runAt(text: TextMethods, index: number) {
  const node = text["_node"];
  const state = valueAt(node, text["_key"]);
  if (index >= text.length || !text["_parts"].isState(state)) return undefined;
  const run = state.tree.find(index);
  const from = index - state.tree.before;
  return {
    session: node.doc["_nodeIds"]!.session(run.s),
    clock: run.c + from,
    text: run.text.slice(from),
  };
}

/**
 * The code unit of the letter at `index`, which must be in the text.
 *
 * @internal
 */
export function letterCodeAt(text: TextMethods, index: number) {
  const state = valueAt(text["_node"], text["_key"]);
  const parts = text["_parts"];
  return parts.isState(state) ? parts.codeAt(state, index) : Number.NaN;
}

/**
 * What a transaction changed in the texts, for a listener of `doc.onChange`:
 *
 * - `texts`: the edits of the text of each node and key, in order. They are
 *   `undefined` for a node that the transaction took out and put back: any
 *   letter can be another one.
 * - `moved`: the letters that a move of `crdt()` names, each entry `length`
 *   ones from the id `start` on. A move that leaves the same string is not in
 *   the edits.
 *
 * @internal
 */
export function textChanges(doc: Doc) {
  const texts: {
    node: DocNode;
    key: string;
    splices: readonly Splice[] | undefined;
  }[] = [];
  for (const [node, byKey] of doc["_textChanges"] ?? [])
    for (const [key, splices] of byKey) {
      const isBack = doc["_crdt"]?.textBefore(node, key) !== undefined;
      texts.push({ node, key, splices: isBack ? undefined : splices });
    }
  const moved: [start: string, length: number][] = [];
  for (const row of doc["_operations"][0])
    if (row[0] === 9) moved.push(...row[1]);
  return { texts, moved };
}

/**
 * The keys of the state of a node that a transaction set, of any replica.
 *
 * @internal
 */
export function changedKeys({ doc, id }: DocNode) {
  const own = doc["_operations"][1].get(id);
  const theirs = doc["_crdt"]?.prevValues?.get(id);
  return new Set(Object.keys({ ...own, ...theirs }));
}

/**
 * Whether the document knows where a deleted letter was, as `crdt()` does. In
 * `ordered()`, what somebody else typed next to it at the same time is lost.
 *
 * @internal
 */
export const keepsDeleted = (doc: Doc) => doc["_crdt"] !== undefined;

/**
 * Whether the document tells its listeners about a change now: until that ends,
 * nobody can change it.
 *
 * @internal
 */
export const isChanging = (doc: Doc) => doc["_lifeCycleStage"] === "change";

/**
 * The data that an editor keeps in the step that the next undo, or redo, does.
 *
 * @internal
 */
export const nextStep = ({ undoManager }: Doc, type: "undo" | "redo") =>
  undoManager[type === "undo" ? "_undoStack" : "_redoStack"].at(-1)?.meta;
