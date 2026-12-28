import {
  Doc,
  defineNode,
  defineState,
  type DocConfig,
  type JsonDoc,
  type Operations,
} from "@docukit/docnode";
import { packed, readable, type ReadableDoc } from "../utils.js";
import { testMode } from "../../utils/mode.js";

/** The batches `doc` writes while `edit` runs, one per commit. */
export const batchesOf = (doc: Doc, edit: () => void) => {
  doc.forceCommit();
  const batches: Operations[] = [];
  const stop = doc.onChange(({ operations }) => batches.push(operations));
  edit();
  doc.forceCommit();
  stop();
  return batches;
};

/** Each change of `edit` as its own commit. */
export const commits =
  (doc: Doc, ...edits: (() => void)[]) =>
  () =>
    edits.forEach((edit) => {
      edit();
      doc.forceCommit();
    });

/** A node whose state is any JSON value, `null` when unset. */
export const Maybe = defineNode({
  type: "maybe",
  state: { value: defineState({ fromJSON: (json) => json ?? null }) },
});

/** A document with one `Maybe` node, and a replica loaded from it. */
export const maybeDocs = (register?: (doc: Doc) => void) => {
  const extension = register
    ? { nodes: [Maybe], register }
    : { nodes: [Maybe] };
  const maybeConfig = {
    type: "root",
    mode: testMode(),
    extensions: [extension],
  };
  const sender = new Doc(maybeConfig);
  const node = sender.createNode(Maybe);
  sender.root.append(node);
  sender.forceCommit();
  const receiver = Doc.fromJSON(
    { ...maybeConfig, id: sender.root.id },
    sender.toJSON(),
  );
  receiver.forceCommit();
  return { sender, node, receiver };
};

export const ROOT_ID = "01kc52hq510g6y44jhq0wqrjb3";

export type StoredTypes = [name: string, ...keys: string[]][];

/** `docConfig` with the id `Doc.fromJSON` needs: a stored document has none. */
export const withId = (docConfig: DocConfig, id = ROOT_ID) => ({
  ...docConfig,
  id,
});

/** The `letters` column of a stored document. */
export const lettersOf = (json: JsonDoc) => {
  const doc = readable(json);
  return doc.length === 2 ? [] : doc[10];
};

/** A document with a node in the root for each of `ids`, with lists for columns. */
export const readableStored = (
  types: StoredTypes,
  states: number[],
  ids: string[],
): ReadableDoc => [
  "root",
  {},
  types,
  ids.map(() => 0),
  [ids.length, ...ids.map(() => 0)],
  states,
  states.filter((state) => state > 0).map(() => "x"),
  [],
  ids,
];

/** The same, stored. */
export const storedNodes = (
  types: StoredTypes,
  states: number[],
  ids: string[],
) => packed(readableStored(types, states, ids));

/** The largest clock of an id, `zzzzzzzz`: 8 digits of 64. */
export const MAX_CLOCK = 64 ** 8 - 1;

/**
 * Two text nodes in the root, with the given sessions and ids: for each
 * run, its session, clock and length (see `ReadableDoc`).
 */
export const twoNodesWithIds = (sessions: string[], ids: (string | number)[]) =>
  packed([
    "root",
    {},
    [["text"]],
    [0, 0],
    [2, 0, 0],
    [0, 0],
    [],
    sessions,
    ids,
  ]);
