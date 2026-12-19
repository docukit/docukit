// Subject: @lexical/yjs (Yjs 13), the binding most Lexical apps use. Only what the timings use: a replica bound to an
// editor, and a replica loaded from its stored document. It does what Lexical's `CollaborationPlugin` does, without
// React and without cursors (modelled on `yjs.ts` and on the CI adapter tests/docnode-lexical/benchmarks/lexical-yjs.ts).
// Client id 1, gc on (Yjs's default).
import {
  createUndoManager,
  createYjsBinding,
  syncLexicalUpdateToYjs,
  syncYjsChangesToLexical,
  type Provider,
} from "@lexical/yjs";
import { NODES } from "docnode-tests/docnode-lexical/benchmarks/editing.ts";
import {
  $createParagraphNode,
  $createTextNode,
  $getRoot,
  createEditor,
} from "lexical";
import * as Y from "yjs";

import {
  tick,
  type LoadedReplica,
  type Replica,
  type Subject,
} from "./types.ts";

// The binding only uses it for the cursors, which no row looks at.
const PROVIDER: Provider = {
  awareness: {
    getLocalState: () => null,
    getStates: () => new Map(),
    on: () => undefined,
    off: () => undefined,
    setLocalState: () => undefined,
    setLocalStateField: () => undefined,
  },
  connect: () => undefined,
  disconnect: () => undefined,
  on: () => undefined,
  off: () => undefined,
};

/** An editor bound to `doc` as the plugin binds it: Lexical to Yjs in an update listener, Yjs to Lexical in observeDeep. */
function bind(doc: Y.Doc, namespace: string) {
  const editor = createEditor({
    namespace,
    nodes: NODES,
    onError: (error) => {
      throw error;
    },
    onWarn: () => undefined,
  });
  const binding = createYjsBinding({
    editor,
    id: "main",
    doc,
    docMap: new Map([["main", doc]]),
  });
  const root = binding.root.getSharedType();
  const undoManager = createUndoManager(binding, root);
  root.observeDeep((events: Y.YEvent<Y.Text>[], { origin }) => {
    if (origin !== binding)
      syncYjsChangesToLexical(
        binding,
        PROVIDER,
        events,
        origin instanceof Y.UndoManager,
        () => undefined,
      );
  });
  const stop = editor.registerUpdateListener((update) => {
    if (!update.tags.has("skip-collab"))
      syncLexicalUpdateToYjs(
        binding,
        PROVIDER,
        update.prevEditorState,
        update.editorState,
        update.dirtyElements,
        update.dirtyLeaves,
        update.normalizedNodes,
        update.tags,
      );
  });
  return { editor, undoManager, stop };
}

async function createReplica(paragraphs: string[]): Promise<Replica> {
  const doc = new Y.Doc();
  doc.clientID = 1;
  const { editor, undoManager, stop } = bind(doc, "lexical-fair-yjs");
  let produced: Uint8Array[] = [];
  editor.update(
    () => {
      const root = $getRoot().clear();
      for (const text of paragraphs)
        root.append($createParagraphNode().append($createTextNode(text)));
    },
    { discrete: true },
  );
  await tick();
  doc.on("update", (update) => produced.push(update));
  undoManager.clear();
  return {
    editor,
    update: (fn) => editor.update(fn, { discrete: true }),
    takeRecords: () => {
      const out = produced;
      produced = [];
      return out;
    },
    // As a server stores it: reloaded into a new gc document, without the client's undo manager (which keeps deleted
    // items alive while they are on its stack).
    storedBytes: () => {
      const reloaded = new Y.Doc();
      Y.applyUpdate(reloaded, Y.encodeStateAsUpdate(doc));
      return Y.encodeStateAsUpdate(reloaded);
    },
    dispose: stop,
  };
}

async function loadReplica(stored: Uint8Array): Promise<LoadedReplica> {
  const doc = new Y.Doc();
  const { editor, stop } = bind(doc, "lexical-fair-yjs-load");
  // The stored update reaches the editor through the observer, as a document arriving from a server does.
  Y.applyUpdate(doc, stored);
  const read = (): number =>
    editor.getEditorState().read(() => $getRoot().getChildrenSize());
  // The binding updates the editor in a pending update: this commits it.
  editor.read(() => undefined);
  const deadline = Date.now() + 120_000;
  while (read() === 0) {
    if (Date.now() > deadline)
      throw new Error("the editor is empty after load");
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
  return { editor, dispose: stop };
}

export const subject: Subject = { kind: "yjs13", createReplica, loadReplica };
