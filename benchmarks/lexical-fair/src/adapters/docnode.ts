// Subject: DocNode + docnode-lexical of one tree (`@docukit/*` resolves to that tree's sources at bundle time), in Base
// mode behind the emulated server (../server.ts).
//
// A foreign batch is applied as is when this client has no own batch the server has not confirmed. Otherwise the
// client rebases, as DocSync does when a sync response brings server operations while local operations are pending:
// it rebuilds the document from its confirmed snapshot (the server's state), applies the server's batches up to the
// foreign one, keeps that as the new confirmed snapshot, applies its own pending batches again, moves the undo history
// to the new document (DocSync's exportHistory / importHistory) and binds the editor to it (as DocNodePlugin does when
// DocSync replaces the document).
import { Doc } from "@docukit/docnode";
import {
  SKIP_UNDO_TAG,
  createLexicalDocNodeConfig,
  syncLexicalWithDoc,
} from "@docukit/docnode-lexical";
import {
  $createParagraphNode,
  $createTextNode,
  $getRoot,
  REDO_COMMAND,
  UNDO_COMMAND,
  createEditor,
  type LexicalEditor,
} from "lexical";

import {
  $describeDocument,
  $viewDocument,
  NODES,
  type Edit,
  type PeerName,
} from "../cases/editing.ts";
import { Client, Server, type Entry } from "../server.ts";
import { tick, type PeerHandle, type Replica, type Subject } from "./types.ts";

const DOC_ID = "01kc52hq510g6y44jhq0wqrjb3";
// Separate undo steps (no merging), as in the DocSync tests and as stopCapturing() on the Yjs side.
const config = {
  ...createLexicalDocNodeConfig({
    type: "fair",
    undoManager: { maxUndoSteps: 100, mergeInterval: 0 },
  }),
  id: DOC_ID,
};

const enc = new TextEncoder();
const dec = new TextDecoder();
type Ops = Parameters<Doc["applyOperations"]>[0];
type Json = Parameters<typeof Doc.fromJSON>[1];

const newEditor = (errors: string[]): LexicalEditor =>
  createEditor({
    namespace: "lexical-fair",
    nodes: NODES,
    onError: (error) => {
      errors.push(String(error));
      throw error;
    },
  });

const serialize = (doc: Doc): string => {
  doc.forceCommit();
  return JSON.stringify(doc.toJSON());
};
const load = (json: string): Doc => {
  const doc = Doc.fromJSON(config, JSON.parse(json) as Json);
  doc.forceCommit();
  return doc;
};

class DocNodePeer extends Client<string> {
  doc: Doc;
  readonly editor: LexicalEditor;
  private unbind: () => void;
  private offChange: () => void = () => undefined;
  private applying = false;
  /** The server's state up to `confirmedUpTo` (exclusive), serialized. */
  private confirmed: string;
  private confirmedUpTo: number;

  constructor(
    server: Server<string>,
    snapshot: string,
    readonly errors: string[],
    doc?: Doc,
    editor?: LexicalEditor,
  ) {
    super(server);
    this.doc = doc ?? load(snapshot);
    this.editor = editor ?? newEditor(errors);
    this.unbind = editor
      ? () => undefined
      : syncLexicalWithDoc(this.editor, this.doc);
    this.confirmed = snapshot;
    this.confirmedUpTo = server.log.length;
  }

  bindExisting(unbind: () => void): void {
    this.unbind = unbind;
  }

  listen(): void {
    this.offChange = this.doc.onChange((event) => {
      if (this.applying) return;
      this.emit(JSON.stringify(event.operations));
    });
  }

  private apply(doc: Doc, batch: string): void {
    this.applying = true;
    try {
      doc.applyOperations(JSON.parse(batch) as Ops, { skipUndo: true });
      doc.forceCommit();
    } finally {
      this.applying = false;
    }
  }

  protected receive(entries: Entry<string>[]): void {
    if (this.pending.length === 0) {
      for (const entry of entries) this.apply(this.doc, entry.batch);
      return;
    }
    const last = (entries.at(-1) as Entry<string>).seq;
    const history = this.doc.undoManager.exportHistory();
    const next = load(this.confirmed);
    for (let seq = this.confirmedUpTo; seq <= last; seq++)
      this.apply(next, (this.server.log[seq] as Entry<string>).batch);
    this.confirmed = serialize(next);
    this.confirmedUpTo = last + 1;
    for (const batch of this.pending) this.apply(next, batch);
    next.undoManager.importHistory(history);
    this.offChange();
    this.unbind();
    this.doc.dispose();
    this.doc = next;
    this.unbind = syncLexicalWithDoc(this.editor, this.doc);
    this.listen();
  }

  handle(): PeerHandle {
    const { editor } = this;
    const flushEditor = () =>
      editor.update(() => undefined, { discrete: true });
    return {
      edit: (fn: Edit) => editor.update(fn, { discrete: true }),
      undo: () => {
        editor.dispatchCommand(UNDO_COMMAND, undefined);
        flushEditor();
      },
      redo: () => {
        editor.dispatchCommand(REDO_COMMAND, undefined);
        flushEditor();
      },
      describe: () => editor.getEditorState().read($describeDocument),
      view: () => editor.getEditorState().read($viewDocument),
    };
  }

  dispose(): void {
    this.offChange();
    this.unbind();
  }
}

async function createSession(init: Edit, names: PeerName[]) {
  const errors: string[] = [];
  const server = new Server<string>();
  const firstDoc = new Doc(config);
  firstDoc.forceCommit();
  const firstEditor = newEditor(errors);
  const firstUnbind = syncLexicalWithDoc(firstEditor, firstDoc);
  firstEditor.update(
    () => {
      $getRoot().clear();
      init();
    },
    { discrete: true, tag: SKIP_UNDO_TAG },
  );
  const snapshot = serialize(firstDoc);
  const peers = new Map<PeerName, DocNodePeer>();
  for (const [index, name] of names.entries()) {
    const peer =
      index === 0
        ? new DocNodePeer(server, snapshot, errors, firstDoc, firstEditor)
        : new DocNodePeer(server, snapshot, errors);
    if (index === 0) peer.bindExisting(firstUnbind);
    peer.listen();
    peers.set(name, peer);
  }
  await tick();
  const handles: Partial<Record<PeerName, PeerHandle>> = {};
  for (const [name, peer] of peers) handles[name] = peer.handle();
  const all = [...peers.values()];
  return {
    peers: handles,
    async settle() {
      await tick();
      for (const peer of all) peer.flush();
    },
    offline() {
      for (const peer of all) peer.disconnect();
    },
    async sync(order: PeerName[]) {
      await tick();
      for (const name of order) peers.get(name)?.connect();
      await tick();
      await new Promise((resolve) => setTimeout(resolve, 0));
    },
    errors: () => errors,
    dispose() {
      for (const peer of all) peer.dispose();
    },
  };
}

// ------------------------------------------------------------- measurements

function bindReplica(doc: Doc): Replica {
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

function createReplica(paragraphs: string[]): Promise<Replica> {
  const doc = new Doc(config);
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

function loadReplica(stored: Uint8Array) {
  const doc = load(dec.decode(stored));
  const editor = newEditor([]);
  const unbind = syncLexicalWithDoc(editor, doc);
  if (editor.getEditorState().read(() => $getRoot().getChildrenSize()) === 0)
    throw new Error("the editor is empty after load");
  return Promise.resolve({ editor, dispose: unbind });
}

export const subject: Subject = {
  kind: "docnode",
  createSession,
  createReplica,
  loadReplica,
  recordBytes: (record) => enc.encode(JSON.stringify(record)),
};
