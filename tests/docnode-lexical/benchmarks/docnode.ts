import {
  Doc,
  type JsonDoc,
  type Mode,
  type Operations,
} from "@docukit/docnode";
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
} from "./editing.js";
import { seededIds } from "../../docnode/benchmarks/kevin/seeded.js";
import { Client, type Entry, Server } from "./server.js";
import {
  type PeerHandle,
  type Replica,
  type Session,
  type Subject,
  tick,
} from "./subject.js";
import { isCrdt, testMode } from "../../utils/mode.js";

/**
 * DocNode and its Lexical binding, in a mode, behind the server of
 * `server.ts`. A batch is the operations of one transaction; its bytes are
 * their JSON. The stored document is `doc.toJSON()` as JSON.
 *
 * A foreign batch is applied as is when the client has no own batch the
 * server has not confirmed. Otherwise the client rebases, as DocSync does
 * when a sync brings server operations while local ones are pending: it
 * rebuilds the document from its confirmed snapshot (the server's state),
 * applies the server's batches up to the foreign one, keeps that as the new
 * confirmed snapshot, applies its own pending batches again, moves the undo
 * history to the new document (`exportHistory` / `importHistory`) and binds
 * the editor to it.
 *
 * With `crdt()` the order does not matter: a client applies every foreign
 * batch as it arrives, also with own batches pending, and never rebases. The
 * session ids decide between concurrent edits there, so the documents of a
 * session draw them from a seeded source: a case gives the same result in
 * every run, like the fixed client ids on the Yjs side.
 */
const configOf = (mode: Mode) => ({
  ...createLexicalDocNodeConfig({
    type: "fair",
    mode,
    // Separate undo steps (no merging), as `stopCapturing()` on the Yjs side.
    undoManager: { maxUndoSteps: 100, mergeInterval: 0 },
  }),
  id: "01kc52hq510g6y44jhq0wqrjb3",
});
type Config = ReturnType<typeof configOf>;

const encoder = new TextEncoder();
const bytesOf = (json: unknown) => encoder.encode(JSON.stringify(json));

/** `toJSON()` shares the document's values: the copy does not. */
const snapshotOf = (doc: Doc): JsonDoc => {
  doc.forceCommit();
  return structuredClone(doc.toJSON());
};
const load = (config: Config, json: JsonDoc) => {
  const doc = Doc.fromJSON(config, structuredClone(json));
  doc.forceCommit();
  return doc;
};
const apply = (doc: Doc, batch: Operations) => {
  doc.applyOperations(structuredClone(batch), { skipUndo: true });
  doc.forceCommit();
};

const newEditor = (errors: string[]): LexicalEditor =>
  createEditor({
    namespace: "lexical-fair",
    nodes: NODES,
    onError: (error) => {
      errors.push(String(error));
      throw error;
    },
  });

class DocNodePeer extends Client<Operations> {
  private _doc: Doc;
  private _unbind: () => void;
  private _offChange: () => void = () => undefined;
  private _applying = false;
  /** The server's state before log position `_confirmedUpTo`. */
  private _confirmed: JsonDoc;
  private _confirmedUpTo: number;

  constructor(
    private readonly _config: Config,
    private readonly _rebases: boolean,
    private readonly _withIds: ReturnType<typeof seededIds>,
    server: Server<Operations>,
    snapshot: JsonDoc,
    readonly editor: LexicalEditor,
    bound?: { doc: Doc; unbind: () => void },
  ) {
    super(server);
    this._doc = bound?.doc ?? _withIds(() => load(_config, snapshot));
    this._unbind = bound?.unbind ?? syncLexicalWithDoc(editor, this._doc);
    this._confirmed = snapshot;
    this._confirmedUpTo = server.log.length;
    this._listen();
  }

  private _listen() {
    this._offChange = this._doc.onChange(({ operations }) => {
      if (!this._applying) this.emit(operations);
    });
  }

  private _apply(doc: Doc, batch: Operations) {
    this._applying = true;
    try {
      apply(doc, batch);
    } finally {
      this._applying = false;
    }
  }

  protected receive(entries: Entry<Operations>[]) {
    if (this.pending.length === 0 || !this._rebases) {
      for (const { batch } of entries) this._apply(this._doc, batch);
      return;
    }
    const last = entries.at(-1)!.seq;
    const history = this._doc.undoManager.exportHistory();
    const next = this._withIds(() => load(this._config, this._confirmed));
    for (let seq = this._confirmedUpTo; seq <= last; seq++)
      this._apply(next, this.server.log[seq]!.batch);
    this._confirmed = snapshotOf(next);
    this._confirmedUpTo = last + 1;
    for (const batch of this.pending) this._apply(next, batch);
    next.undoManager.importHistory(history);
    this.dispose();
    this._doc.dispose();
    this._doc = next;
    this._unbind = syncLexicalWithDoc(this.editor, next);
    this._listen();
  }

  handle(): PeerHandle {
    const { editor } = this;
    const flushEditor = () =>
      editor.update(() => undefined, { discrete: true });
    return {
      edit: (edit) => editor.update(edit, { discrete: true }),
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

  dispose() {
    this._offChange();
    this._unbind();
  }
}

async function createSession(
  config: Config,
  rebases: boolean,
  init: Edit,
  names: PeerName[],
): Promise<Session> {
  const errors: string[] = [];
  const server = new Server<Operations>();
  const withIds = seededIds(5);
  const firstDoc = withIds(() => new Doc(config));
  firstDoc.forceCommit();
  const firstEditor = newEditor(errors);
  const unbind = syncLexicalWithDoc(firstEditor, firstDoc);
  firstEditor.update(
    () => {
      $getRoot().clear();
      init();
    },
    { discrete: true, tag: SKIP_UNDO_TAG },
  );
  const snapshot = snapshotOf(firstDoc);
  const peers = new Map(
    names.map((name, index) => [
      name,
      index === 0
        ? new DocNodePeer(
            config,
            rebases,
            withIds,
            server,
            snapshot,
            firstEditor,
            { doc: firstDoc, unbind },
          )
        : new DocNodePeer(
            config,
            rebases,
            withIds,
            server,
            snapshot,
            newEditor(errors),
          ),
    ]),
  );
  await tick();
  const all = [...peers.values()];
  return {
    peers: Object.fromEntries(
      [...peers].map(([name, peer]) => [name, peer.handle()]),
    ),
    async settle() {
      await tick();
      for (const peer of all) peer.flush();
    },
    offline() {
      for (const peer of all) peer.disconnect();
    },
    async sync(order) {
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

/** A client with these paragraphs. Its batches skip the server: the sizes need one replica. */
function createReplica(config: Config, paragraphs: string[]): Replica {
  const doc = new Doc(config);
  doc.forceCommit();
  const editor = newEditor([]);
  const unbind = syncLexicalWithDoc(editor, doc);
  editor.update(
    () => {
      const root = $getRoot();
      root.clear();
      for (const text of paragraphs)
        root.append($createParagraphNode().append($createTextNode(text)));
    },
    { discrete: true, tag: SKIP_UNDO_TAG },
  );
  let batches: Uint8Array[] = [];
  const offChange = doc.onChange(({ operations, flags }) => {
    if (!flags.skipUndo) batches.push(bytesOf(operations));
  });
  return {
    editor,
    update: (edit) => editor.update(edit, { discrete: true }),
    takeBatches: () => {
      const taken = batches;
      batches = [];
      return taken;
    },
    stored: () => {
      doc.forceCommit();
      return bytesOf(doc.toJSON());
    },
    dispose: () => {
      offChange();
      unbind();
    },
  };
}

/** DocNode with the documents of `mode`; `rebases`: whether a client puts its pending batches after a foreign one. */
const subjectOf = (mode: Mode, rebases: boolean): Subject => {
  const config = configOf(mode);
  return {
    createSession: (init, names) => createSession(config, rebases, init, names),
    createReplica: (paragraphs) => createReplica(config, paragraphs),
  };
};

/** DocNode in the mode of this run. */
export const docNode = subjectOf(testMode(), !isCrdt());
