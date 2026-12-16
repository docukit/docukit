import {
  createUndoManager,
  createYjsBinding,
  type Provider,
  syncLexicalUpdateToYjs,
  syncYjsChangesToLexical,
} from "@lexical/yjs";
import {
  $createParagraphNode,
  $createTextNode,
  $getRoot,
  createEditor,
} from "lexical";
import * as Y from "yjs";
import { clientId13 } from "../../docnode/benchmarks/kevin/seeded.js";
import {
  $describeDocument,
  $viewDocument,
  NODES,
  type Edit,
  type PeerName,
} from "./editing.js";
import { Client, type Entry, Server } from "./server.js";
import {
  type PeerHandle,
  type Replica,
  type Session,
  type Subject,
  tick,
} from "./subject.js";

/**
 * `@lexical/yjs` (Yjs 13), the binding most Lexical apps use, behind the same
 * server as the others. It does what Lexical's `CollaborationPlugin` does,
 * without React. Every Yjs update a peer makes is one batch; foreign updates
 * are applied in server order. Fixed client ids (A=1, B=2, C=3).
 */
const REMOTE = Symbol("remote");
const CLIENT_IDS: Record<PeerName, number> = { a: 1, b: 2, c: 3 };

// The binding only uses it for the cursors, which no case looks at.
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

function createPeer(clientID: number, errors: string[]) {
  const doc = new Y.Doc();
  doc.clientID = clientID;
  const editor = createEditor({
    namespace: "lexical-fair-yjs",
    nodes: NODES,
    onError: (error) => {
      errors.push(String(error));
      throw error;
    },
  });
  const binding = createYjsBinding({
    editor,
    id: "main",
    doc,
    docMap: new Map([["main", doc]]),
  });
  const root = binding.root.getSharedType();
  const undoManager = createUndoManager(binding, root);
  let made: Uint8Array[] = [];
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
  doc.on("update", (update, origin) => {
    if (origin !== REMOTE) made.push(update);
  });
  return {
    doc,
    editor,
    undoManager,
    update: (edit: Edit) => {
      undoManager.stopCapturing();
      editor.update(edit, { discrete: true });
    },
    takeMade: () => {
      const taken = made;
      made = [];
      return taken;
    },
    stop,
  };
}
type Peer = ReturnType<typeof createPeer>;

class YjsClient extends Client<Uint8Array> {
  constructor(
    server: Server<Uint8Array>,
    readonly peer: Peer,
  ) {
    super(server);
  }

  /** Moves what the peer made into the client's queue. */
  collect() {
    for (const update of this.peer.takeMade()) this.emit(update);
  }

  protected receive(entries: Entry<Uint8Array>[]) {
    for (const { batch } of entries)
      Y.applyUpdate(this.peer.doc, batch, REMOTE);
  }

  handle(): PeerHandle {
    const { editor, undoManager, update } = this.peer;
    return {
      edit: update,
      undo: () => {
        undoManager.stopCapturing();
        undoManager.undo();
      },
      redo: () => {
        undoManager.stopCapturing();
        undoManager.redo();
      },
      describe: () => editor.getEditorState().read($describeDocument),
      view: () => editor.getEditorState().read($viewDocument),
    };
  }
}

async function createSession(init: Edit, names: PeerName[]): Promise<Session> {
  const errors: string[] = [];
  const server = new Server<Uint8Array>();
  const peers = new Map(
    names.map((name) => [name, createPeer(CLIENT_IDS[name], errors)]),
  );
  const [first, ...others] = peers.values();
  if (!first) throw new Error("a case without peers");
  first.update(() => {
    $getRoot().clear();
    init();
  });
  await tick();
  const seed = Y.encodeStateAsUpdate(first.doc);
  for (const peer of others) Y.applyUpdate(peer.doc, seed, REMOTE);
  // The binding cleans up in an update of its own after a foreign change.
  await tick();
  await tick();
  for (const peer of peers.values()) {
    peer.undoManager.clear();
    peer.takeMade();
  }
  const clients = new Map(
    [...peers].map(([name, peer]) => [name, new YjsClient(server, peer)]),
  );
  const exchange = async () => {
    await tick();
    for (const client of clients.values()) client.collect();
    for (const client of clients.values()) client.flush();
  };
  return {
    peers: Object.fromEntries(
      [...clients].map(([name, client]) => [name, client.handle()]),
    ),
    async settle() {
      await exchange();
      await tick();
    },
    offline() {
      for (const client of clients.values()) client.disconnect();
    },
    async sync(order) {
      await tick();
      for (const client of clients.values()) client.collect();
      for (const name of order) clients.get(name)?.connect();
      // What the binding writes after a foreign change also goes to the others.
      for (let round = 0; round < 3; round++) await exchange();
      await new Promise((resolve) => setTimeout(resolve, 0));
    },
    errors: () => errors,
    dispose() {
      for (const peer of peers.values()) peer.stop();
    },
  };
}

function createReplica(paragraphs: string[]): Replica {
  const peer = createPeer(clientId13(), []);
  peer.update(() => {
    const root = $getRoot().clear();
    for (const text of paragraphs)
      root.append($createParagraphNode().append($createTextNode(text)));
  });
  peer.takeMade();
  peer.undoManager.clear();
  return {
    editor: peer.editor,
    update: (edit) => peer.editor.update(edit, { discrete: true }),
    takeBatches: peer.takeMade,
    // As a server stores it: without the client's undo manager.
    stored: () => {
      const doc = new Y.Doc();
      Y.applyUpdate(doc, Y.encodeStateAsUpdate(peer.doc));
      return Y.encodeStateAsUpdate(doc);
    },
    dispose: () => peer.stop(),
  };
}

export const lexicalYjs: Subject = { createSession, createReplica };
