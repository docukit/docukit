// Subject: @lexical/y (Yjs 14). Only what the timings use: a replica bound to an editor, and a replica loaded from its
// stored document. Client id 1, gc on (Yjs's default and @lexical/y's), self-check off.
import { YBinding, createYDoc, type YDoc } from "@lexical/y";
import * as Y from "@y/y";
import { NODES } from "docnode-tests/docnode-lexical/benchmarks/editing.ts";
import {
  $createParagraphNode,
  $createTextNode,
  $getRoot,
  createEditor,
  type LexicalEditor,
} from "lexical";

import {
  tick,
  type LoadedReplica,
  type Replica,
  type Subject,
} from "./types.ts";

const REMOTE = Symbol("remote");

class YPeer {
  readonly doc: YDoc;
  readonly editor: LexicalEditor;
  readonly binding: YBinding;
  readonly stop: () => void;
  produced: Uint8Array[] = [];

  constructor(clientID: number, errors: string[], gc: boolean) {
    this.doc = createYDoc(null, { gc });
    this.doc.clientID = clientID;
    this.editor = createEditor({
      namespace: "lexical-fair-y",
      nodes: NODES,
      onError: (error) => {
        errors.push(String(error));
        throw error;
      },
      onWarn: () => undefined,
    });
    this.binding = new YBinding(this.editor, this.doc, {
      schemaVersion: 1,
      selfCheck: false,
      onStatus: null,
    });
    this.stop = this.binding.start();
    this.doc.on("update", (update, origin) => {
      if (origin !== REMOTE) this.produced.push(update);
    });
  }

  update(fn: () => void): void {
    this.binding.undoManager?.stopCapturing();
    this.editor.update(fn, { discrete: true });
  }

  seed(init: () => void): void {
    this.update(() => {
      $getRoot().clear();
      init();
    });
    this.binding.initialize();
  }
}

/** A client as in production: gc on (Yjs's default and @lexical/y's). */
async function createReplica(paragraphs: string[]): Promise<Replica> {
  const peer = new YPeer(1, [], true);
  peer.seed(() => {
    const root = $getRoot();
    for (const text of paragraphs)
      root.append($createParagraphNode().append($createTextNode(text)));
  });
  await tick();
  peer.produced = [];
  peer.binding.undoManager?.clear();
  return {
    editor: peer.editor,
    update: (fn) => peer.editor.update(fn, { discrete: true }),
    takeRecords: () => {
      const out = peer.produced;
      peer.produced = [];
      return out;
    },
    // As a server stores it: reloaded into a new gc document, without the client's undo manager (which keeps deleted
    // items alive while they are on its stack).
    storedBytes: () =>
      Y.encodeStateAsUpdate(
        createYDoc(Y.encodeStateAsUpdate(peer.doc), { gc: true }),
      ),
    dispose: () => peer.stop(),
  };
}

async function loadReplica(stored: Uint8Array): Promise<LoadedReplica> {
  const doc = createYDoc(stored, { gc: true });
  const editor = createEditor({
    namespace: "lexical-fair-y-load",
    nodes: NODES,
    onError: (error) => {
      throw error;
    },
    onWarn: () => undefined,
  });
  const binding = new YBinding(editor, doc, {
    schemaVersion: 1,
    selfCheck: false,
    onStatus: null,
  });
  const stop = binding.start();
  const deadline = Date.now() + 120_000;
  while (
    editor.getEditorState().read(() => $getRoot().getChildrenSize()) === 0
  ) {
    if (Date.now() > deadline)
      throw new Error("the editor is empty after load");
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
  return { editor, dispose: stop };
}

export const subject: Subject = { kind: "yjs", createReplica, loadReplica };
