// Subject: DocNode + docnode-lexical of one tree (`@docukit/*` resolves to that tree's sources at bundle time).
// Only what the timings use: a replica bound to an editor, and a replica loaded from its stored document.
//
// Kept apart from the CI adapter of the sizes (tests/docnode-lexical/benchmarks/docnode.ts) on purpose: that one
// encodes every batch inside `onChange` and copies documents with `structuredClone`, which would add work inside the
// keystroke and load windows measured here.
import * as DocNode from "@docukit/docnode";
import {
  SKIP_UNDO_TAG,
  createLexicalDocNodeConfig,
  syncLexicalWithDoc,
} from "@docukit/docnode-lexical";
import { NODES } from "docnode-tests/docnode-lexical/benchmarks/editing.ts";
import {
  $createParagraphNode,
  $createTextNode,
  $getRoot,
  createEditor,
  type LexicalEditor,
} from "lexical";

import type { Replica, Subject } from "./types.ts";

const DOC_ID = "01kc52hq510g6y44jhq0wqrjb3";
// Separate undo steps (no merging), as in the DocSync tests and as stopCapturing() on the Yjs side.
export const baseConfig = {
  ...createLexicalDocNodeConfig({
    type: "fair",
    // `?.`: a tree from before `mode` has no `ordered`, and ignores the key.
    mode: DocNode.ordered?.(),
    undoManager: { maxUndoSteps: 100, mergeInterval: 0 },
  }),
  id: DOC_ID,
};

type Config = typeof baseConfig;

const enc = new TextEncoder();
const dec = new TextDecoder();

const newEditor = (errors: string[]): LexicalEditor =>
  createEditor({
    namespace: "lexical-fair",
    nodes: NODES,
    onError: (error) => {
      errors.push(String(error));
      throw error;
    },
  });

const serialize = (doc: DocNode.Doc): string => {
  doc.forceCommit();
  return JSON.stringify(doc.toJSON());
};
// Inside the load windows: the stored JSON is read back as it was written, with no check (see README, "Typing").
const load = (config: Config, json: string): DocNode.Doc => {
  const doc = DocNode.Doc.fromJSON(config, JSON.parse(json));
  doc.forceCommit();
  return doc;
};

function bindReplica(doc: DocNode.Doc): Replica {
  const editor = newEditor([]);
  const unbind = syncLexicalWithDoc(editor, doc);
  let records: unknown[] = [];
  const offChange = doc.onChange((event) => {
    if (event.flags?.skipUndo) return;
    records.push(event.operations);
  });
  return {
    editor,
    update: (fn) => editor.update(fn, { discrete: true }),
    takeRecords: () => {
      const out = records;
      records = [];
      return out;
    },
    storedBytes: () => enc.encode(serialize(doc)),
    dispose: () => {
      offChange();
      unbind();
    },
  };
}

function createReplica(config: Config, paragraphs: string[]): Promise<Replica> {
  const doc = new DocNode.Doc(config);
  doc.forceCommit();
  const replica = bindReplica(doc);
  replica.editor.update(
    () => {
      const root = $getRoot();
      root.clear();
      for (const text of paragraphs)
        root.append($createParagraphNode().append($createTextNode(text)));
    },
    { discrete: true, tag: SKIP_UNDO_TAG },
  );
  return Promise.resolve(replica);
}

function loadReplica(config: Config, stored: Uint8Array) {
  const doc = load(config, dec.decode(stored));
  const editor = newEditor([]);
  const unbind = syncLexicalWithDoc(editor, doc);
  if (editor.getEditorState().read(() => $getRoot().getChildrenSize()) === 0)
    throw new Error("the editor is empty after load");
  return Promise.resolve({ editor, dispose: unbind });
}

/** The subject of one config: `docnode-crdt.ts` gives it the config of `crdt()`. */
export const createSubject = (config: Config): Subject => ({
  kind: "docnode",
  createReplica: (paragraphs) => createReplica(config, paragraphs),
  loadReplica: (stored) => loadReplica(config, stored),
});

export const subject = createSubject(baseConfig);
