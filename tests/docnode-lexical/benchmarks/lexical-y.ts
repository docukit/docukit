import { YBinding, type YDoc, createYDoc } from "@lexical/y";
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
} from "./editing.js";
import { clientId14 } from "../../docnode/benchmarks/kevin/seeded.js";
import { Client, type Entry, Server } from "./server.js";
import {
  type PeerHandle,
  type Replica,
  type Session,
  type Subject,
  tick,
} from "./subject.js";

/**
 * `@lexical/y` (Yjs 14) behind the same server. Every Yjs update a peer
 * makes is one batch; foreign updates are applied in server order, with no
 * rebase. Fixed client ids (A=1, B=2, C=3), `gc` off in the sessions (the
 * default of Lexical's own `@lexical/y` test harness), self-check off.
 */
const REMOTE = Symbol("remote");
const CLIENT_IDS: Record<PeerName, number> = { a: 1, b: 2, c: 3 };

class YPeer {
  readonly doc: YDoc;
  readonly editor: LexicalEditor;
  readonly binding: YBinding;
  readonly stop: () => void;
  made: Uint8Array[] = [];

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
      if (origin !== REMOTE) this.made.push(update);
    });
  }

  update(edit: Edit) {
    this.binding.undoManager?.stopCapturing();
    this.editor.update(edit, { discrete: true });
  }

  seed(init: Edit) {
    this.update(() => {
      $getRoot().clear();
      init();
    });
    this.binding.initialize();
  }
}

class YClient extends Client<Uint8Array> {
  constructor(
    server: Server<Uint8Array>,
    readonly peer: YPeer,
  ) {
    super(server);
  }

  /** Moves what the peer made into the client's queue. */
  collect() {
    for (const update of this.peer.made) this.emit(update);
    this.peer.made = [];
  }

  protected receive(entries: Entry<Uint8Array>[]) {
    for (const { batch } of entries)
      Y.applyUpdate(this.peer.doc, batch, REMOTE);
  }

  handle(): PeerHandle {
    const { peer } = this;
    return {
      edit: (edit) => peer.update(edit),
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

async function createSession(init: Edit, names: PeerName[]): Promise<Session> {
  const errors: string[] = [];
  const server = new Server<Uint8Array>();
  const peers = new Map(
    names.map((name) => [name, new YPeer(CLIENT_IDS[name], errors, false)]),
  );
  const [first, ...others] = peers.values();
  if (!first) throw new Error("a case without peers");
  first.seed(init);
  await tick();
  const seed = Y.encodeStateAsUpdate(first.doc);
  for (const peer of others) Y.applyUpdate(peer.doc, seed, REMOTE);
  await tick();
  for (const peer of peers.values()) {
    peer.binding.undoManager?.clear();
    peer.made = [];
  }
  const clients = new Map(
    [...peers].map(([name, peer]) => [name, new YClient(server, peer)]),
  );
  const collectAll = () => {
    for (const client of clients.values()) client.collect();
  };
  return {
    peers: Object.fromEntries(
      [...clients].map(([name, client]) => [name, client.handle()]),
    ),
    async settle() {
      await tick();
      collectAll();
      for (const client of clients.values()) client.flush();
    },
    offline() {
      for (const client of clients.values()) client.disconnect();
    },
    async sync(order) {
      await tick();
      collectAll();
      for (const name of order) clients.get(name)?.connect();
      await tick();
      await new Promise((resolve) => setTimeout(resolve, 0));
    },
    errors: () => errors,
    dispose() {
      for (const peer of peers.values()) peer.stop();
    },
  };
}

/**
 * A client as in production: `gc` on (the default of Yjs and `@lexical/y`),
 * and a client id drawn as Yjs 14 draws it (a fixed small id would make each
 * update a few bytes smaller than in a real editor).
 */
function createReplica(paragraphs: string[]): Replica {
  const peer = new YPeer(clientId14(), [], true);
  peer.seed(() => {
    const root = $getRoot();
    for (const text of paragraphs)
      root.append($createParagraphNode().append($createTextNode(text)));
  });
  peer.made = [];
  peer.binding.undoManager?.clear();
  return {
    editor: peer.editor,
    update: (edit) => peer.editor.update(edit, { discrete: true }),
    takeBatches: () => {
      const taken = peer.made;
      peer.made = [];
      return taken;
    },
    // As a server stores it: loaded into a new `gc` document, without the
    // client's undo manager (which keeps deleted items while they are on
    // its stack).
    stored: () =>
      Y.encodeStateAsUpdate(
        createYDoc(Y.encodeStateAsUpdate(peer.doc), { gc: true }),
      ),
    dispose: () => peer.stop(),
  };
}

export const lexicalY: Subject = { createSession, createReplica };
