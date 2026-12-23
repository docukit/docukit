import type { Doc, DocNode } from "../../main.js";
import type {
  DocDraft,
  DocOperation,
  Operations,
  StatePatch,
} from "../../operations.js";
import type { JsonDoc, TextEngine, TransactionFlags } from "../../types.js";
import { Mode } from "../mode.js";
import { NodeIds } from "../../idGenerator.js";
import {
  addMovedInto,
  copyInsertedToDiff,
  isAllNew,
} from "../../operations.js";
import { detachRange, withTransaction } from "../../utils.js";
import {
  type NodeLinks,
  adopt,
  applyLocal,
  applyReady,
  commit,
  hasLinks,
  insertLeft,
  killRows,
  linkInserted,
  linkMoved,
  nodeLinks,
  readLinks,
  putBack,
  readyBatch,
  receive,
  rollback,
  rowPlace,
  sync,
  writeLinks,
} from "./nodes.js";
import { crdtTexts, type Run, type TextState } from "./text.js";
import {
  decodeCrdtOperations,
  encodeCrdtOperations,
  isInverse,
  markInverse,
} from "./wire.js";
import type { Letters } from "../../text/runs.js";
import type { CrdtDraft } from "./types.js";

// `crdt()`: documents that sync without a central order. Every replica
// applies the batches of the others in any order, also more than once, and
// they all end the same (see `nodes.ts` for nodes and `text.ts` for
// letters). Only this mode reaches these files: a document of `ordered()`
// does not bundle them, and one of `crdt()` does not bundle `../ordered/`.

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
    this._made = Math.max(this._made, clock);
  }

  /** A new session, whose clocks go on from the ones of the last. */
  override renew() {
    const made = this._made;
    super.renew();
    this._made = made;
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
  /** The links of the nodes (see `nodes.ts`). */
  links: NodeLinks;
  /** The letters of the texts by id, made when needed (see `text.ts`). */
  letters: Letters<Run> | undefined;
  /** The texts of deleted nodes (see `hiddenIn` in `hidden.ts`). */
  readonly hiddenTexts = new Map<string, TextState>();
  /** Whether the transaction changed one of `hiddenTexts`. */
  hasHiddenChanges = false;
  /**
   * The values that batches of others changed in the transaction, as they
   * were before it: their undo is not recorded, and `getPrev` and `abort`
   * need them (see `setValue` in `nodes.ts`).
   */
  prevValues: StatePatch | undefined;
  /** Whether what is applied now was made by another replica. */
  isRemote = false;
  /** The runs whose link is cut. */
  readonly cuts = new Set<Run>();
  /**
   * The nodes whose texts the edit moved letters older than it into (see
   * `isDeletedNew` in `text.ts`).
   */
  oldLettersInto: Set<string> | undefined;
  /** The tick of the transaction (see `nodes.ts`). */
  txMade = 0;
  /** How many moves of nodes the transaction made. */
  moves = 0;
  /** After which node the next insert goes, `""` for the start. */
  left: string | undefined;
  /** Whether the transaction applies batches of others. */
  isRemoteTx = false;
  /** Whether `abort` is rolling the transaction back. */
  isAborting = false;
  /**
   * Whether this transaction only loaded a stored document: it is no edit
   * of this replica, and takes no tick.
   */
  isLoadOnly = false;
  /** What `Doc._recordLoad` recorded (see `recorded`). */
  loaded: DocDraft | undefined;

  constructor(doc: Doc, ids: CrdtIds) {
    this._doc = doc;
    this.ids = ids;
    this.links = nodeLinks(doc);
  }

  /** An insert right after `target`, or at its start (`isStart`). */
  after(target: DocNode, isStart: boolean) {
    if (target["_isAttached"]()) this.left = isStart ? "" : target.id;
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
    if (isInverse(operations))
      throw new Error(
        "In crdt(), inverseOperations cannot be applied: undo with doc.undoManager.",
      );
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
      }
    }
    if (failed) throw failed.error;
  }

  /**
   * A transaction that applies batches of others with `apply`. What its
   * normalize listeners change after them is an edit of this replica, with
   * its own tick (see `nodes.ts`).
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
        this.links.revived.clear();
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
      // and values are left (see `nodes.ts`).
      rollback(doc, inverse);
    } finally {
      this.isAborting = false;
    }
  }

  /** Clears what the transaction recorded, to start the next one. */
  reset() {
    this.loaded = undefined;
    this.hasHiddenChanges = false;
    this.prevValues = undefined;
    this.oldLettersInto = undefined;
    this.isLoadOnly = false;
    this.links.reset();
    this.moves = 0;
    this.left = undefined;
    this.isRemoteTx = false;
  }

  /**
   * Applies operations of this replica that are not made through the API (an
   * undo or a redo).
   */
  applyLocal(operations: DocDraft) {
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
    // Not through `ready`: a commit of nothing after a load does not make
    // the links that it left for later.
    this.links.rollback();
  }

  /**
   * The transaction changed something. An edit of this replica takes a tick
   * (see `nodes.ts`): also what normalize changes after batches of
   * others, but not a load. Its batch then has a head of its own.
   */
  commit() {
    const doc = this._doc;
    if (this.isLoadOnly && this.loaded) doc["_operations"] = this.loaded;
    const [ordered, patch] = doc["_operations"];
    const isOwn = this.isRemoteTx
      ? ordered.length > 0 || patch.size > 0
      : !this.isLoadOnly;
    heads.set(doc["_operations"], isOwn ? commit(doc) : undefined);
  }

  /**
   * `Doc._recordLoad` recorded the load. If normalize changes what it loaded,
   * the batch has only those edits, as after a load of its own: the others
   * have what it loaded.
   */
  recorded() {
    this.loaded = this._doc["_operations"];
    this._doc["_operations"] = [[], new Map()];
  }

  /** Whether a stored document needs the long form for what this keeps. */
  stores() {
    return this.hiddenTexts.size > 0 || hasLinks(this._doc);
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
    if (this.hiddenTexts.size > 0) letters?.hidden?.(doc);
    // Always: a stored document with nodes or letters and no links is of
    // another mode (see `read`).
    const nodeLinks = writeLinks(doc, (session) => ids.index(session));
    return (json: Exclude<JsonDoc, { length: 2 }>) => {
      const links = json.length === 12 ? letters?.links?.() : undefined;
      if (links !== undefined) json.push(links);
      // The columns before it that are not there, empty.
      const empty: ("" | [] | 0)[] = ["", [], "", 0];
      json.push(...empty.slice(json.length - 9));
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
    // The links of the nodes that the document had before (what normalize
    // made when it was created) are of a tree that is gone.
    this.links = nodeLinks(doc);
    // Its links name nodes by session and clock (see `nodes.ts`). New
    // ids come after all of these (see `CrdtIds`).
    for (const node of doc["_nodeMap"].values()) {
      if (node === doc.root) continue;
      if (node["_session"] < 0)
        throw new Error(
          `A document of crdt() needs node ids of the form session.clock, not '${node.id}'.`,
        );
      this.ids.saw(node["_clock"] + 1);
    }
    const hasLetters = letters?.finish?.(doc) ?? false;
    // Nodes or letters without links: a document of another mode, whose ids
    // no batch of crdt() covers.
    if (!stored && (doc.root.first || hasLetters))
      throw new Error(
        "A stored document of ordered() does not load in crdt(): every copy of a document must use the same mode.",
      );
    readLinks(doc, stored, sessions);
    // What normalize changes after the load is an edit, newer than what it
    // loaded, stamps included.
    this.txMade = this.ids["_made"];
    this.isLoadOnly = true;
  }
}

/**
 * Writes the insert of `nodes` into `parent`, after the node `left` ("" for
 * its start), right after `prev` in the tree: a row for the new ones that
 * follow each other, with their links (see `insertRows` in `../ordered/`).
 * The ones that the document had come back (see `putBack`). With `undo`, an
 * undo deletes them.
 */
function insertRows(
  doc: Doc,
  nodes: readonly DocNode[],
  parent: DocNode,
  left: string,
  prev: DocNode | undefined,
  undo: boolean,
) {
  const { links } = doc["_crdt"]!;
  /** Whether the document had `node`. Not the ones of an edit that aborted. */
  const isBack = (node: DocNode) => {
    if (node["_id"] !== undefined && !links.links.has(node["_id"]))
      node["_id"] = undefined;
    return node["_id"] !== undefined;
  };
  let place = links.between(parent.id, left);
  for (let start = 0; start < nodes.length; ) {
    let end = start;
    const first = nodes[start]!;
    if (isBack(first)) {
      putBack(doc, first, parent.id, left, prev?.id, undo);
      place = links.between(parent.id, first.id);
      copyInsertedToDiff(first);
      // Now: the box that it had can go in it here (see `adopt`).
      first["_set"]("parent", parent);
      // What the edit changes in it needs an inverse (see `isAllNew`).
      addMovedInto(first, doc.root);
    } else {
      while (
        end < nodes.length - 1 &&
        !nodes[end]!.first &&
        !isBack(nodes[end + 1]!)
      )
        end++;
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
      // A delete for each row, as a replica that applies the rows has.
      if (undo)
        doc["_inverseOperations"][0].push([
          1,
          first.id,
          end > start ? nodes[end]!.id : 0,
        ]);
      // After the row: the inserts of its texts' letters follow it.
      for (let k = start; k <= end; k++) copyInsertedToDiff(nodes[k]!);
      place = { anchor: nodes[end]!.id, before: false };
    }
    const last = nodes[end]!;
    if (last.first) {
      const children: DocNode[] = [];
      last.children().forEach((child) => children.push(child));
      insertRows(doc, children, last, "", undefined, false);
    }
    if (links.revived.has(last.id)) adopt(doc, last);
    left = last.id;
    prev = last;
    start = end + 1;
  }
}

/**
 * Takes a node that the transaction deletes out of the diff, and keeps its
 * values for the undo (see `copyDeletedToDiff` in `../ordered/`).
 */
function copyDeletedToDiff(node: DocNode) {
  const doc = node.doc;
  const { id } = node;
  const diff = doc["_diff"];
  const isShownNow = diff.inserted.delete(id);
  diff.moved.delete(id);
  // Not one that was in a deleted box or deleted before.
  if (!isShownNow) diff.deleted.set(id, node);
  // Made by the transaction: no one else saw it.
  if (doc["_crdt"]!.links.created.has(id))
    (doc["_deletedNew"] ??= new Set()).add(id);
  // One that the transaction deleted before has the values it had then.
  else if (!doc["_reinserted"]?.has(id)) {
    const inversePatch = doc["_inverseOperations"][1];
    const state = node["_stateJson"](false);
    inversePatch.set(id, { ...state, ...inversePatch.get(id) });
  }
}

/**
 * Writes the delete of the nodes from `startNode` to `endNode` (see
 * `deleteRows` in `../ordered/`): its rows kill every node it saw (see
 * `killRows`). The undo brings back all that were there before the edit, in
 * one row, where their links say, and then their letters.
 */
function deleteRows(doc: Doc, startNode: DocNode, endNode: DocNode) {
  const operations = doc["_operations"][0];
  const inverseOperations = doc["_inverseOperations"][0];
  // A new parent is deleted as a whole: its children need no undo.
  const undo = !isAllNew(startNode.parent!);
  const tops: DocNode[] = [];
  startNode.to(endNode).forEach((node) => tops.push(node));
  for (const row of killRows(doc, tops)) operations.push(row);
  detachRange(startNode, endNode);
  const back: [string, string][] = [];
  const textInserts: DocOperation[] = [];
  const definitions = doc["_resolvedNodeDefs"];
  for (const top of tops)
    top.descendants({ includeSelf: true }).forEach((node) => {
      const { id, type } = node;
      if (!doc["_crdt"]!.links.created.has(id)) back.push([id, type]);
      copyDeletedToDiff(node);
      doc["_operations"][1].delete(id);
      doc["_diff"].updated.delete(id);
      const textKeys = definitions.get(type)!.textKeys;
      if (textKeys)
        crdtTexts.detach(node, textKeys, undo ? textInserts : undefined);
    });
  // From the last one: the undo reverses them (see `deleteRows` in
  // `../ordered/`).
  for (let i = textInserts.length - 1; i >= 0; i--)
    inverseOperations.push(textInserts[i]!);
  if (undo && back.length > 0) inverseOperations.push([0, back, 0, 0, 0]);
}

/**
 * How documents of `crdt()` write, read and apply their operations (see
 * `ModeEngine`). An abort applies only rows of letters (see `abort`).
 */
const engine = {
  // A draft of this mode has only its own rows (see `types.ts`).
  encode: (draft: CrdtDraft) =>
    heads.has(draft)
      ? encodeCrdtOperations(draft, heads.get(draft))
      : markInverse(encodeCrdtOperations(draft)),
  decode: decodeCrdtOperations,
  insert: (
    doc: Doc,
    nodes: readonly DocNode[],
    parent: DocNode,
    next: DocNode | undefined,
  ) => {
    const left = insertLeft(doc, parent, next);
    const prev = next ? next.prev : parent.last;
    // A new parent is deleted as a whole: its children need no undo.
    insertRows(doc, nodes, parent, left, prev, !isAllNew(parent));
  },
  delete: deleteRows,
  move: (
    doc: Doc,
    startNode: DocNode,
    endNode: DocNode,
    parent: DocNode,
    _prev: DocNode | undefined,
    _next: DocNode | undefined,
    position: "append" | "prepend" | "before" | "after",
    target: DocNode,
  ) => {
    const nodes: DocNode[] = [];
    startNode.to(endNode).forEach((node) => nodes.push(node));
    const currentParent = startNode.parent!;
    linkMoved(doc, nodes, parent, position, target);
    addMovedInto(parent, currentParent);
    const diff = doc["_diff"];
    for (const node of nodes)
      if (!diff.inserted.has(node.id)) diff.moved.add(node.id);
  },
  // Nothing gets here: `applyLocal` applies the operations of an undo, and
  // `abort` applies none.
  applyRows: sync,
  text: () => crdtTexts,
  init: (doc: Doc) => {
    if (!doc["_compactIds"])
      throw new Error(
        "A document of crdt() needs node ids of the form session.clock: its nodeIdGenerator cannot have `allNodes: true`.",
      );
    const ids = new CrdtIds();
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
 * `session.clock` (see `NodeIdGenerator.allNodes`).
 */
export const crdt = () => new Mode(engine);
