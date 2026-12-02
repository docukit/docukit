// Subject: @lexical/y (Yjs 14) behind the same emulated server (../server.ts). Every update a peer produces is one
// batch; foreign updates are applied in server order. Yjs needs no rebase. Fixed client ids (A=1, B=2, C=3), gc off in
// the sessions (the default of Lexical's own lexical-y test harness, and what the research did); self-check off.
import { YBinding, createYDoc, type YDoc } from "@lexical/y";
import * as Y from "@y/y";
import {
  $createParagraphNode,
  $createTextNode,
  $getRoot,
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
import {
  tick,
  type LoadedReplica,
  type PeerHandle,
  type Replica,
  type Subject,
} from "./types.ts";

const REMOTE = Symbol("remote");
const CLIENT_IDS: Record<PeerName, number> = { a: 1, b: 2, c: 3 };
type Update = Uint8Array<ArrayBuffer>;

class YPeer {
  readonly doc: YDoc;
  readonly editor: LexicalEditor;
  readonly binding: YBinding;
  readonly stop: () => void;
  produced: Update[] = [];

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
    });
    this.stop = this.binding.start();
    this.doc.on("update", (update: Update, origin: unknown) => {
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

class YClient extends Client<Update> {
  constructor(
    server: Server<Update>,
    readonly peer: YPeer,
  ) {
    super(server);
  }

  /** Moves what the peer produced into the client's queue. */
  collect(): void {
    for (const update of this.peer.produced) this.emit(update);
    this.peer.produced = [];
  }

  protected receive(entries: Entry<Update>[]): void {
    for (const entry of entries)
      Y.applyUpdate(this.peer.doc, entry.batch, REMOTE);
  }

  handle(): PeerHandle {
    const { peer } = this;
    return {
      edit: (fn: Edit) => peer.update(fn),
      undo: () => {
        peer.binding.undoManager?.stopCapturing();
        peer.binding.undo();
      },
      redo: () => {
        peer.binding.undoManager?.stopCapturing();
        peer.binding.redo();
      },
      describe: () => peer.editor.getEditorState().read($describeDocument),
      view: () => peer.editor.getEditorState().read($viewDocument),
    };
  }
}

async function createSession(init: Edit, names: PeerName[]) {
  const errors: string[] = [];
  const server = new Server<Update>();
  const peers = new Map<PeerName, YPeer>();
  for (const name of names)
    peers.set(name, new YPeer(CLIENT_IDS[name], errors, false));
  const all = [...peers.values()];
  const first = all[0];
  if (first === undefined) throw new Error("a case without peers");
  first.seed(init);
  await tick();
  const seed = Y.encodeStateAsUpdate(first.doc);
  for (const peer of all)
    if (peer !== first) Y.applyUpdate(peer.doc, seed, REMOTE);
  await tick();
  for (const peer of all) {
    peer.binding.undoManager?.clear();
    peer.produced = [];
  }
  const clients = new Map<PeerName, YClient>();
  for (const [name, peer] of peers)
    clients.set(name, new YClient(server, peer));
  const handles: Partial<Record<PeerName, PeerHandle>> = {};
  for (const [name, client] of clients) handles[name] = client.handle();
  const collectAll = () => {
    for (const client of clients.values()) client.collect();
  };
  return {
    peers: handles,
    async settle() {
      await tick();
      collectAll();
      for (const client of clients.values()) client.flush();
    },
    offline() {
      for (const client of clients.values()) client.disconnect();
    },
    async sync(order: PeerName[]) {
      await tick();
      collectAll();
      for (const name of order) clients.get(name)?.connect();
      await tick();
      await new Promise((resolve) => setTimeout(resolve, 0));
    },
    errors: () => errors,
    dispose() {
      for (const peer of all) peer.stop();
    },
  };
}

// ------------------------------------------------------------- measurements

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

export const subject: Subject = {
  kind: "yjs",
  createSession,
  createReplica,
  loadReplica,
  recordBytes: (record) => {
    if (!(record instanceof Uint8Array)) throw new Error("not an update");
    return record;
  },
};
