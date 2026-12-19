import type { Doc, DocNode } from "./main.js";
import type { DocDraft, DocOperation, Operations } from "./operations.js";
import type { JsonDoc, TextEngine, TransactionFlags } from "./types.js";
import { Mode } from "./mode.js";
import { NodeIds, numberToBase64 } from "./idGenerator.js";
import {
  addMovedInto,
  copyInsertedToDiff,
  isAllNew,
  onApplyOperations,
} from "./operations.js";
import { detachRange, withTransaction } from "./utils.js";
import {
  NodeLinks,
  applyLocal,
  applyReady,
  commit,
  dropBatch,
  forgetNew,
  hasLinks,
  insertPlace,
  killRows,
  linkInserted,
  linkMoved,
  readLinks,
  readyBatch,
  receive,
  renew,
  rollback,
  rowPlace,
  stampSet,
  writeLinks,
  type Place,
} from "./crdtNodes.js";
import {
  applyMove,
  crdtTexts,
  deleteRow,
  insertRow,
  type Letters,
  type TextLinks,
  type TextState,
} from "./crdtText.js";
import { decodeCrdtOperations, encodeCrdtOperations } from "./crdtWire.js";
import { UndoManager, type UndoHistory } from "./undoManager.js";
import type { CrdtDraft, CrdtOperation } from "./crdtTypes.js";

// `crdt()`: documents that sync without a central order. Every replica
// applies the batches of the others in any order, also more than once, and
// they all end the same (see `crdtNodes.ts` for nodes and `crdtText.ts` for
// letters). Only this mode reaches these files: a document of `ordered()`
// does not bundle them, and one of `crdt()` does not bundle `ordered.ts`.

/**
 * The ids of a document of `crdt()`: a new id is newer than every id that its
 * replica saw (Lamport's clock, as Automerge's op ids), also after a new
 * session.
 */
export class CrdtIds extends NodeIds {
  /**
   * The document has ids up to clock `clock` (not included): the next ones
   * of this session come after it.
   */
  saw(clock: number) {
    if (clock <= this._made) return;
    this._made = clock;
    this._clock = numberToBase64(clock);
  }

  /** A new session, whose clocks go on from the ones of the last. */
  override renew() {
    const made = this._made;
    super.renew();
    this._made = made;
    this._clock = numberToBase64(made);
  }
}

/**
 * The head of the batch of each transaction of this replica (see `commit`),
 * by its operations: a change event writes them later, when someone reads
 * them, and the inverse of a transaction has none.
 */
const heads = new WeakMap<DocDraft, string | undefined>();

/** What a document of `crdt()` keeps, and what it does in each step. */
export class CrdtDoc {
  private readonly _doc: Doc;
  readonly ids: CrdtIds;
  /** The links of the nodes (see `crdtNodes.ts`). */
  readonly links: NodeLinks;
  /** The letters of the texts by id, made when needed (see `crdtText.ts`). */
  letters: Letters | undefined;
  /** The texts of deleted nodes (see `hiddenIn` in `crdtHidden.ts`). */
  hiddenTexts: Map<string, TextState> | undefined;
  /** Whether the transaction changed one of `hiddenTexts`. */
  hasHiddenChanges = false;
  /** Whether what is applied now was made by another replica. */
  isRemote = false;
  /** The links that moves gave to letters (see `crdtText.ts`). */
  textLinks: TextLinks | undefined;
  /**
   * The nodes whose texts the edit moved letters older than it into (see
   * `isDeletedNew` in `crdtText.ts`).
   */
  oldLettersInto: Set<string> | undefined;
  /**
   * The texts that an undo or a redo copied in the transaction, by
   * `hiddenKey`: the slot of each piece, oldest first, with the last of its
   * new ids (see `slotInCopy` in `crdtHidden.ts`).
   */
  copiedSlots:
    | Map<string, { slot: { s: number; c: number }; last: string }[]>
    | undefined;
  /**
   * Where the inverse of the last delete of nodes starts: the letters that
   * its rows of deleted letters put back go there, after the nodes.
   */
  buriedAt = 0;
  /**
   * Where the inserts that undo the deletes of letters right before go, and
   * how many rows the transaction had after them (see `deleteLetters`).
   */
  restoresAt = 0;
  restoresAfter = -1;
  /** The tick of the transaction (see `crdtNodes.ts`). */
  txMade = 0;
  /** How many moves of nodes the transaction made. */
  moves = 0;
  /**
   * Where the next insert goes: after which node (`""` for the start), or
   * exactly (see `insertPlace`).
   */
  left: string | undefined;
  place: Place | undefined;
  /** Whether the transaction applies batches of others. */
  isRemoteTx = false;
  /** Whether `abort` is rolling the transaction back. */
  isAborting = false;
  /**
   * Whether this transaction only loaded a stored document: it is no edit
   * of this replica, and takes no tick.
   */
  isLoadOnly = false;
  /**
   * The id that an undo or a redo gave to each node or letter it made again
   * (see `applyLocal`). Only this replica's undo needs it: the others get the
   * new ones.
   */
  readonly redone = new Map<string, string>();

  constructor(doc: Doc, ids: CrdtIds) {
    this._doc = doc;
    this.ids = ids;
    this.links = new NodeLinks(doc);
    keepRedoneInHistory();
  }

  /** An insert right after `target`, or at its start (`isStart`). */
  after(target: DocNode, isStart: boolean) {
    if (target["_isAttached"]()) this.left ??= isStart ? "" : target.id;
  }

  /** A transaction starts (`isNew`), or goes on. */
  begin(isNew: boolean) {
    if (isNew) this.txMade = this.ids["_made"];
    // Before the tree changes: the links that a load left for later read it
    // (see `readLinks`).
    this.links.ready();
    // And it is an edit, also in the transaction of the load.
    this.isLoadOnly = false;
  }

  /** `Doc.applyOperations`: in any order, and never undone here. */
  apply(operations: Operations, flags: TransactionFlags | undefined) {
    const doc = this._doc;
    this._receive(flags, () => receive(doc, operations));
    // Then the batches that waited for it, each in a transaction of its own:
    // one that fails leaves, and does not stop the others. Its error is
    // thrown after them.
    let failed: { error: unknown } | undefined;
    for (let batch = readyBatch(doc); batch; batch = readyBatch(doc)) {
      const ready = batch;
      try {
        this._receive(flags, () => applyReady(doc, ready));
      } catch (error) {
        failed ??= { error };
        dropBatch(doc, ready);
      }
    }
    if (failed) throw failed.error;
  }

  /**
   * A transaction that applies batches of others with `apply`. What its
   * normalize listeners change after them is an edit of this replica, with
   * its own tick (see `crdtNodes.ts`).
   */
  private _receive(flags: TransactionFlags | undefined, apply: () => void) {
    const doc = this._doc;
    if (doc["_lifeCycleStage"] === "update") doc.forceCommit();
    doc["_transactionFlags"] = { ...flags, skipUndo: true };
    withTransaction(doc, () => {
      this.isRemoteTx = true;
      this.isRemote = true;
      try {
        apply();
      } finally {
        this.isRemote = false;
        // Edits that normalize makes after it are of this replica: their
        // batch has only them, and the nodes it makes are new to it.
        this.txMade = this.ids["_made"];
        doc["_operations"] = [[], new Map()];
        this.links.created.clear();
      }
    });
    if (doc["_lifeCycleStage"] === "update") doc.forceCommit();
  }

  /** Rolls back the transaction: the links, then letters and values. */
  abort(inverse: DocDraft) {
    const doc = this._doc;
    this.isAborting = true;
    try {
      // The links go back as they were, and so does the tree: only letters
      // and values are left (see `crdtNodes.ts`).
      onApplyOperations(doc, rollback(doc, inverse));
      forgetNew(doc);
    } finally {
      this.isAborting = false;
    }
  }

  /** Clears what the transaction recorded, to start the next one. */
  reset() {
    this.hasHiddenChanges = false;
    this.oldLettersInto = undefined;
    this.copiedSlots = undefined;
    this.buriedAt = 0;
    this.restoresAt = 0;
    this.restoresAfter = -1;
    this.isLoadOnly = false;
    this.links.reset();
    this.moves = 0;
    this.left = undefined;
    this.place = undefined;
    this.isRemoteTx = false;
  }

  /** A value set: in a batch of others, it takes its tick. */
  set(node: DocNode, key: string) {
    if (this.isRemoteTx) stampSet(this._doc, node, key);
  }

  /** The insert of `nodes`, with their links (see `insertRows`). */
  insert(
    nodes: readonly DocNode[],
    parent: DocNode,
    next: DocNode | undefined,
  ) {
    const doc = this._doc;
    renew(nodes);
    insertRows(doc, nodes, parent, insertPlace(doc, parent, next));
  }

  /** The delete of the nodes from `startNode` to `endNode`. */
  delete(startNode: DocNode, endNode: DocNode) {
    deleteRows(this._doc, startNode, endNode);
  }

  /** The move of the nodes from `startNode` to `endNode`. */
  move(
    startNode: DocNode,
    endNode: DocNode,
    parent: DocNode,
    position: "append" | "prepend" | "before" | "after",
    target: DocNode,
  ) {
    const doc = this._doc;
    const nodes: DocNode[] = [];
    startNode.to(endNode).forEach((node) => nodes.push(node));
    const currentParent = startNode.parent!;
    linkMoved(doc, nodes, parent, position, target);
    addMovedInto(parent, currentParent);
    const diff = doc["_diff"];
    for (const node of nodes)
      if (!diff.inserted.has(node.id)) diff.moved.add(node.id);
  }

  /**
   * Applies operations of this replica that are not made through the API (an
   * undo or a redo), unless it aborts: then `false`, and the document
   * applies them (see `abort`).
   */
  applyLocal(operations: DocDraft) {
    if (this.isAborting) return false;
    applyLocal(this._doc, operations);
    return true;
  }

  /**
   * Forgets the links that a transaction of this replica that changed nothing
   * made (nodes made and deleted in it, or put in a deleted box), and their
   * texts: no one gets its batch.
   */
  discard() {
    if (this.isRemoteTx) return;
    const { created } = this.links;
    const hidden = this.hiddenTexts;
    if (hidden && created.size > 0)
      for (const name of hidden.keys())
        if (created.has(name.slice(0, name.indexOf(" ")))) {
          hidden.delete(name);
          this.letters = undefined;
        }
    // Not through `ready`: a commit of nothing after a load does not make
    // the links that it left for later.
    this.links.rollback();
  }

  /**
   * The transaction changed something. An edit of this replica takes a tick
   * (see `crdtNodes.ts`): also what normalize changes after batches of
   * others, but not a load. Its batch then has a head of its own.
   */
  commit() {
    const doc = this._doc;
    const [ordered, patch] = doc["_operations"];
    const isOwn = this.isRemoteTx
      ? ordered.length > 0 || patch.size > 0
      : !this.isLoadOnly;
    heads.set(doc["_operations"], isOwn ? commit(doc) : undefined);
  }

  /** Whether a stored document needs the long form for what this keeps. */
  stores() {
    return (this.hiddenTexts?.size ?? 0) > 0 || hasLinks(this._doc);
  }

  /**
   * Writes the texts of deleted nodes and the links, after the nodes (see
   * `Doc._writeJson`). Returns what puts their columns in the document.
   */
  write(
    letters: ReturnType<TextEngine["lettersWriter"]> | undefined,
    ids: { index(session: number): number },
  ) {
    const doc = this._doc;
    if ((this.hiddenTexts?.size ?? 0) > 0) letters?.hidden?.(doc);
    // Always: a stored document with nodes or letters and no links is of
    // another mode (see `read`).
    const nodeLinks = writeLinks(doc, (session) => ids.index(session));
    return (json: Exclude<JsonDoc, { length: 2 }>) => {
      const links = json.length === 12 ? letters?.links?.() : undefined;
      if (links !== undefined) json.push(links);
      // The columns before it that are not there, empty.
      if (json.length === 9) json.push("");
      if (json.length === 10) json.push([]);
      if (json.length === 11) json.push("");
      if (json.length === 12) json.push(0);
      json.push(nodeLinks);
    };
  }

  /**
   * Reads the texts of deleted nodes and the links of a stored document,
   * after its nodes (see `Doc._readJson`). Its transaction is a load.
   */
  read(
    stored: JsonDoc[13],
    sessions: number[],
    letters: ReturnType<TextEngine["lettersReader"]> | undefined,
  ) {
    const doc = this._doc;
    // Its links name nodes by session and clock (see `crdtNodes.ts`). New
    // ids come after all of these (see `CrdtIds`).
    let seen = 0;
    for (const node of doc["_nodeMap"].values()) {
      if (node === doc.root) continue;
      if (node["_session"] < 0)
        throw new Error(
          `A document of crdt() needs node ids of the form session.clock, not '${node.id}'.`,
        );
      seen = Math.max(seen, node["_clock"] + 1);
    }
    this.ids.saw(seen);
    const hasLetters = letters?.finish?.(doc) ?? false;
    // Nodes or letters without links: a document of another mode, whose ids
    // no batch of crdt() covers.
    if (!stored && (doc.root.first || hasLetters))
      throw new Error(
        "A stored document of ordered() does not load in crdt(): every copy of a document must use the same mode.",
      );
    readLinks(doc, stored, sessions);
    this.isLoadOnly = true;
  }
}

/** The history of the undo of `crdt()`, with the copies its undos made. */
type CrdtHistory = UndoHistory & { crdtRedone?: [string, string][] };

/** Whether `value` is a list of pairs of ids, as `crdtRedone`. */
const isRedone = (value: unknown): value is [string, string][] =>
  Array.isArray(value) &&
  value.every(
    (pair) =>
      Array.isArray(pair) &&
      pair.length === 2 &&
      typeof pair[0] === "string" &&
      typeof pair[1] === "string",
  );

let isRedoneKept = false;

/**
 * The history of the undo of a document of `crdt()` has the copies that its
 * undos and redos made (`CrdtDoc.redone`): another document that takes the
 * history needs them for its undos (see `nowOf` in `crdtNodes.ts`). It is
 * here, not in `UndoManager`: the histories of other modes do not change,
 * and their apps do not load it.
 */
function keepRedoneInHistory() {
  if (isRedoneKept) return;
  isRedoneKept = true;
  const proto = UndoManager.prototype;
  // Called on the manager below, with `call`.
  // eslint-disable-next-line @typescript-eslint/unbound-method
  const { exportHistory, importHistory } = proto;
  proto.exportHistory = function (this: UndoManager) {
    const history: CrdtHistory = exportHistory.call(this);
    const redone = this["_doc"]["_crdt"]?.redone;
    if (redone && redone.size > 0) history.crdtRedone = [...redone];
    return history;
  };
  proto.importHistory = function (this: UndoManager, history: unknown) {
    const redone =
      typeof history === "object" && history !== null && "crdtRedone" in history
        ? history.crdtRedone
        : [];
    if (!isRedone(redone)) throw new TypeError("Invalid undo history");
    importHistory.call(this, history);
    const crdt = this["_doc"]["_crdt"];
    if (crdt) for (const [old, id] of redone) crdt.redone.set(old, id);
  };
}

/**
 * Writes the insert of `nodes` into `parent`, at `place` (see `insertRows` in
 * `operations.ts`): each row with the links of its nodes.
 */
function insertRows(
  doc: Doc,
  nodes: readonly DocNode[],
  parent: DocNode,
  place: Place,
) {
  // A node inserted again takes a new id (see `renew`): it is a new one.
  // A new parent is deleted as a whole: its children need no undo.
  const undo = !isAllNew(parent);
  for (let start = 0; start < nodes.length; ) {
    let end = start;
    while (end < nodes.length - 1 && !nodes[end]!.first) end++;
    const written: [string, string][] = [];
    for (let k = start; k <= end; k++) {
      const node = nodes[k]!;
      node["_takeId"]();
      written.push([node.id, node.type]);
    }
    linkInserted(doc, nodes.slice(start, end + 1), parent.id, place);
    doc["_operations"][0].push([
      0,
      written,
      parent === doc.root ? 0 : parent.id,
      ...rowPlace(place),
    ]);
    const last = nodes[end]!;
    // A delete for each row, as a replica that applies the rows has.
    if (undo)
      doc["_inverseOperations"][0].push([
        1,
        nodes[start]!.id,
        end > start ? last.id : 0,
      ]);
    // After the row: the inserts of its texts' letters follow it.
    for (let k = start; k <= end; k++) copyInsertedToDiff(nodes[k]!);
    if (last.first) {
      const children: DocNode[] = [];
      for (
        let child: DocNode | undefined = last.first;
        child;
        child = child.next
      )
        children.push(child);
      insertRows(doc, children, last, { anchor: "", before: false });
    }
    place = { anchor: last.id, before: false };
    start = end + 1;
  }
}

/**
 * Takes a node that the transaction deletes out of the diff, and keeps its
 * values for the undo, its texts too (see `copyDeletedToDiff` in
 * `operations.ts`).
 */
function copyDeletedToDiff(node: DocNode) {
  const doc = node.doc;
  const diff = doc["_diff"];
  const insertedInSameTransaction = diff.inserted.delete(node.id);
  diff.moved.delete(node.id);
  if (insertedInSameTransaction) {
    // Made by the transaction: no one else saw it. Not one that it only
    // showed (it came out of a deleted box): the others keep its texts.
    if (doc["_crdt"]!.links.created.has(node.id))
      (doc["_deletedNew"] ??= new Set()).add(node.id);
    return;
  }
  const inversePatch = doc["_inverseOperations"][1];
  const currentState = node["_stateJson"](true);
  inversePatch.set(node.id, { ...currentState, ...inversePatch.get(node.id) });
  diff.deleted.set(node.id, node);
}

/**
 * Writes the delete of the nodes from `startNode` to `endNode` (see
 * `onDeleteRange` in `operations.ts`): its rows kill every node it saw (see
 * `killRows`).
 */
function deleteRows(doc: Doc, startNode: DocNode, endNode: DocNode) {
  const operations = doc["_operations"][0];
  const inverseOperations = doc["_inverseOperations"][0];
  const tempInverseOperations: DocOperation[] = [];
  const parent = startNode.parent!;
  const tops: DocNode[] = [];
  startNode.to(endNode).forEach((node) => tops.push(node));
  for (const row of killRows(doc, tops)) operations.push(row);
  const jsonNodes: [string, string][] = [];
  startNode.to(endNode).forEach((node) => {
    jsonNodes.push([node.id, node.type]);
    copyDeletedToDiff(node);
  });
  // A new parent is deleted as a whole: its children need no undo.
  const shouldAddToInverseOps = !isAllNew(parent);
  if (shouldAddToInverseOps) {
    tempInverseOperations.push([
      0,
      jsonNodes,
      parent === doc.root ? 0 : parent.id,
      startNode.prev?.id ?? 0,
      endNode.next?.id ?? 0,
    ]);
  }
  detachRange(startNode, endNode);
  // The inserts that put the texts' letters back, after the nodes.
  const textInserts: DocOperation[] = [];
  const definitions = doc["_resolvedNodeDefs"];
  startNode.to(endNode).forEach((node) => {
    node.descendants({ includeSelf: true }).forEach((node) => {
      doc["_operations"][1].delete(node.id);
      doc["_diff"].updated.delete(node.id);
      const textKeys = definitions.get(node.type)!.textKeys;
      if (textKeys)
        crdtTexts.detach(
          node,
          textKeys,
          shouldAddToInverseOps ? textInserts : undefined,
        );
      if (node.first) {
        const jsonNodes: [string, string][] = [];
        node.children().forEach((childNode) => {
          copyDeletedToDiff(childNode);
          jsonNodes.push([childNode.id, childNode.type]);
        });
        if (shouldAddToInverseOps)
          tempInverseOperations.push([0, jsonNodes, node.id, 0, 0]);
      }
    });
  });
  doc["_crdt"]!.buriedAt = inverseOperations.length;
  // From the last one: the undo reverses them (see `onDeleteRange`).
  for (const list of [textInserts, tempInverseOperations])
    for (let i = list.length - 1; i >= 0; i--) inverseOperations.push(list[i]!);
}

/**
 * How documents of `crdt()` write, read and apply their operations (see
 * `ModeEngine`). An abort applies only rows of letters (see `abort`).
 */
const engine = {
  // A draft of this mode has only its own rows (see `crdtTypes.ts`).
  encode: (draft: CrdtDraft) =>
    heads.has(draft)
      ? encodeCrdtOperations(draft, heads.get(draft), true)
      : encodeCrdtOperations(draft),
  decode: decodeCrdtOperations,
  applyRows: (doc: Doc, rows: readonly CrdtOperation[]) => {
    // Only an abort applies rows here, which are of letters (see `abort`).
    for (const row of rows)
      switch (row[0]) {
        case 7:
          insertRow(doc, row);
          break;
        case 8:
          deleteRow(doc, row[1], row[2], row[3]);
          break;
        case 9:
          applyMove(doc, row);
      }
  },
  text: crdtTexts,
  init: (doc: Doc) => {
    const extractTime = doc["_idGen"].extractTime;
    if (!extractTime)
      throw new Error(
        "A document of crdt() needs node ids of the form session.clock: give its nodeIdGenerator an extractTime.",
      );
    const ids = new CrdtIds(doc, extractTime);
    doc["_nodeIds"] = ids;
    doc["_crdt"] = new CrdtDoc(doc, ids);
  },
};

/**
 * Makes the documents of a config sync without a central order, with or
 * without a server: every replica applies the operations of the others in
 * any order, also more than once, and they all end the same.
 *
 * ```ts
 * const doc = new Doc({ ...config, mode: crdt() });
 * ```
 *
 * Every replica of a document must use the same mode: a document saved with
 * `crdt()` is loaded with it. Its node ids must be of the form
 * `session.clock` (see `NodeIdGenerator.extractTime`).
 */
export const crdt = () => new Mode(engine);
