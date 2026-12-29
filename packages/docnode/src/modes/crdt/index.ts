// These two first, and `main.ts` last in `exports/index.ts`: what compresses a
// bundle finds only what repeats in 32 KB, and so what is alike is together.
import {
  decodeCrdtOperations,
  encodeCrdtOperations,
  encodeLoad,
  isInverse,
  loadIn,
  markInverse,
} from "./wire.js";
import {
  deleteNodes,
  insertNodes,
  moveNodes,
  partGhosts,
  rollback,
  setOwnValue,
} from "./tree.js";
import type { Doc, DocNode } from "../../main.js";
import type { DocDraft, Operations, StatePatch } from "../../operations.js";
import type {
  Json,
  JsonDoc,
  TextEngine,
  TransactionFlags,
} from "../../types.js";
import { textBefore, type Splice } from "../../text/methods.js";
import type { CrdtDraft, LongJson } from "./types.js";
import {
  changeEvent,
  copyInsertedToDiff,
  defaultJsonOf,
  hasChanges,
  mergeDrafts,
  stateKeyToJson,
} from "../../operations.js";
import {
  type Items,
  putKey,
  readValues,
  sameJson,
  textKeysOf,
} from "./items.js";
import { Mode, type Position } from "../mode.js";
import { NodeIds, clockAt } from "../../idGenerator.js";
import {
  checkWritable,
  equalInOrder,
  isListed,
  isObjectEmpty,
  nextIn,
  withTransaction,
} from "../../utils.js";
import { Batches, applyLocal, commit, type Waiting } from "./batch.js";
import { merge, readRuns } from "./merge.js";
import { readPart } from "./since.js";
import type { Run, Seq, Stamp } from "./seq.js";
import { invalidLinks, seqReader, seqWriter, writeRows } from "./stored.js";
import { crdtTexts, valueOf } from "./text.js";
import { invalid } from "../../wire.js";

// `crdt()`: documents that sync without a central order. Every replica
// applies the batches of the others in any order, also more than once, and
// they all end the same (see `seq.ts`). Only this mode reaches these files: a document of `ordered()`
// does not bundle them, and one of `crdt()` does not bundle `../ordered/`.

/**
 * The ids of a document of `crdt()`: a session counts only its own, as Yjs's
 * clients, but for `CrdtDoc.goAbove`. So a clock does not say what an edit saw:
 * its turn does, which only the ones that move, set values or bring nodes back
 * have.
 */
export class CrdtIds extends NodeIds {
  /** Whether what is read is the state of another replica (see `CrdtDoc.apply`). */
  isState = false;

  /** The session of the id that `split` read last, with its dot, and its index. */
  private _prefix = "";
  private _prefixIndex = 0;

  /** Mostly of the same session as the last one, as someone else types. */
  override split(id: string) {
    const prefix = this._prefix;
    const clock = id.startsWith(prefix) ? clockAt(id, prefix.length - 1) : -1;
    if (clock < 0) {
      this._prefixIndex = super.split(id);
      // None for an id without a session, whose index is -1.
      this._prefix =
        this._prefixIndex < 0 ? "" : id.slice(0, id.lastIndexOf(".") + 1);
    } else this._splitClock = clock;
    return this._prefixIndex;
  }

  /** The clock after `length` ids from `id` on, if it is of `session`, or 0. */
  endIn(session: number, id: string, length: number) {
    return this.split(id) === session ? this.splitClock + length : 0;
  }

  /** Not for a state: it can have what this replica made. */
  override avoid(sessions: readonly string[]) {
    if (!this.isState) super.avoid(sessions);
  }

  /** The highest turn that this replica saw (see `Stamp`): an insert has 0. */
  turn = 0;

  /** The edits of this replica from now on are newer than `turn`. */
  saw(turn: number) {
    this.turn = Math.max(this.turn, turn);
  }
}

/**
 * The head of the batch of each transaction of this replica (see `commit`),
 * by its operations: a change event writes them later, when someone reads
 * them, and the inverse of a transaction has none. A load has the document
 * instead.
 */
const heads = new WeakMap<DocDraft, string | JsonDoc | undefined>();

/** Calls `act` with `value`, and adds what it throws to `errors`. */
function attempt<T>(errors: unknown[], act: (value: T) => void, value: T) {
  try {
    act(value);
  } catch (error) {
    errors.push(error);
  }
}

const notInNormalize = () =>
  new Error(
    "In crdt(), a normalize listener cannot commit, nor apply operations.",
  );

const needsClocks = () =>
  new Error("In crdt(), node ids must be of the form session.clock.");

/** Throws `errors`, if any: as it is if it is only one. */
function raise(errors: unknown[]) {
  // Its message has none of them: what is thrown can have no text.
  if (errors.length > 1)
    throw new AggregateError(errors, "Several listeners threw: see `errors`.");
  if (errors.length > 0) throw errors[0];
}

/** What a document of `crdt()` keeps, and what it does in each step. */
export class CrdtDoc {
  private readonly _doc: Doc;
  readonly ids: CrdtIds;

  /** The runs of all the sequences by id, made when needed (see `itemsOf`). */
  items: Items | undefined;
  /**
   * The sequences that are not the value of a key of a node: the children of
   * every node, and the texts of the ones out of the tree (see `items.ts`).
   */
  readonly seqs = new Map<string, Seq>();
  /** Whether a move made places here, ever: mostly not, and it is faster. */
  isMoved = false;
  /** The places that do not count, as they close a circle. */
  readonly voids = new Set<Run>();
  /** The runs that do not go with their item, as they would close a circle. */
  readonly stuck = new Set<Run>();
  /** The ones put before one that they are not next to (see `noteApart`). */
  readonly apart = new Set<Run>();
  /** The nodes that are out of the tree and not deleted (see `tree.ts`). */
  readonly ghosts = new Map<string, DocNode>();
  /** The stamps of the values set after their node's insert. */
  readonly stamps = new Map<string, Map<string, Stamp>>();
  /** The stamp of what brought back each node that was deleted. */
  readonly births = new Map<string, Stamp>();
  /** The batches applied, and the ones that wait (see `batch.ts`). */
  batches: Batches;

  /**
   * The edit that is made or applied: its session, its tick and its turn `p`
   * (see `Stamp`). The items of its session from its tick on are new. The first
   * one has turn 1: 0 is none (see `versionOf`).
   */
  edit: { s: number; c: number; p: number } = { s: 0, c: 0, p: 1 };
  /** The clock of the last move of the edit (see `turnAt` in `seq.ts`). */
  lastMove = 0;
  /** The items of the state that is merged. */
  theirs: Items | undefined;
  /** The nodes that may have to change in the tree (see `sync`). */
  readonly touched = new Set<string>();
  /** The ones of the whole transaction, for an abort. */
  readonly allTouched = new Set<string>();
  /** The nodes that the edit brought back. */
  readonly revived = new Set<string>();
  /** What came back in them: ids and how many follow (see `noteRestored`). */
  readonly restored = new Map<string, number>();
  /** What undoes each change of the transaction, for an abort. */
  private _journal: (() => void)[] = [];
  /** Whether the transaction changed something that nobody sees. */
  isDirty = false;
  /**
   * The values that batches of others changed in the transaction, as they
   * were before it: their undo is not recorded, and `getPrev` needs them (see
   * `setValue` in `tree.ts`).
   */
  prevValues: StatePatch | undefined;
  /**
   * What the nodes that the transaction took out had before it, if they changed
   * since or are there again (see `_keep`).
   */
  private readonly _before = new Map<
    string,
    { state: Record<string, Json>; texts: Record<string, string> }
  >();
  /** The letters that batches of others deleted in the transaction (see `hide`). */
  readonly deletes = new Set<Splice>();
  /** Whether what is applied now was made by another replica. */
  isRemote = false;
  /** Whether the transaction applies batches of others. */
  isRemoteTx = false;
  /** Whether `abort` is rolling the transaction back. */
  isAborting = false;
  /** The sequences of new nodes that the transaction moved old items to. */
  readonly mixed = new Set<Seq>();
  /** What is of one transaction, cleared after it. */
  private readonly _sets = [
    this.touched,
    this.allTouched,
    this.revived,
    this.restored,
    this.mixed,
    this.deletes,
    this._before,
  ];

  /** What a load leaves until the children of the nodes are needed. */
  later: (() => void) | undefined;
  /**
   * The stored document that this transaction loads, if any: it is no edit of
   * this replica, and takes no tick. What normalize changes in it is.
   */
  private _loaded: LongJson | undefined;
  /** Whether a normalize listener threw in the last transaction, or aborted it. */
  isRefused = false;
  /** Whether `_make` calls the normalize listeners. */
  isMaking = false;

  constructor(doc: Doc, ids: CrdtIds) {
    this._doc = doc;
    this.ids = ids;
    this.batches = new Batches(doc);
  }

  /**
   * Records `undo`, which undoes a change, for an abort. All that is stored
   * changes with one, so a batch of others that records none changes nothing.
   */
  record(undo: () => void) {
    this._journal.push(undo);
    if (this.isRemoteTx) this.isDirty = true;
  }

  /**
   * The same for what fires no event: a batch that starts or stops waiting, and
   * a run cut in two, which is stored as before.
   */
  onAbort(undo: () => void) {
    this._journal.push(undo);
  }

  /** The transaction inserts `node`, which it took out, or another object of it. */
  reinsert(node: DocNode) {
    const reinserted = (this._doc["_reinserted"] ??= new Map());
    if (reinserted.has(node.id)) return;
    reinserted.set(node.id, node);
    this._keep(node);
  }

  /**
   * The app writes in `node`, which is not in the document: the transaction can
   * have taken it out.
   */
  keep(node: DocNode) {
    const doc = this._doc;
    const id = node["_id"];
    if (id === undefined) return;
    if ((doc["_reinserted"]?.get(id) ?? doc["_diff"].deleted.get(id)) === node)
      this._keep(node);
  }

  /**
   * Keeps what `node`, which the transaction took out, had before it: an abort
   * puts it back, and the event of its change needs it.
   */
  private _keep(node: DocNode) {
    const { id } = node;
    if (this._before.has(id)) return;
    const doc = this._doc;
    const values = node["_values"]();
    const old = { ...values };
    const inverse = doc["_inverseOperations"][1].get(id);
    readValues(node, inverse, old);
    this.onAbort(() => {
      for (const key in { ...old, ...values }) putKey(values, old, key);
    });
    const texts: Record<string, string> = {};
    for (const key of textKeysOf(node))
      texts[key] = textBefore(
        valueOf(node, key),
        doc["_textChanges"]?.get(node)?.get(key) ?? [],
      );
    const theirs = this.prevValues?.get(id);
    const state = { ...node["_stateJson"](false), ...inverse, ...theirs };
    this._before.set(id, { state, texts });
  }

  /**
   * The text of `key` of `node` before the transaction, if that took it out and
   * inserted it again: its changes are then not one after the other.
   */
  textBefore(node: DocNode, key: string) {
    if (!node["_isAttached"]()) return undefined;
    return this._before.get(node.id)?.texts[key];
  }

  /** The same for a value. */
  valueBefore({ id, type }: DocNode, key: string) {
    const doc = this._doc;
    const before = this._before.get(id);
    if (!before) return undefined;
    const value = before.state[key];
    return value === undefined
      ? defaultJsonOf(doc["_resolvedNodeDefs"].get(type)!, key)
      : value;
  }

  /** The value of `key` of `node` before the transaction, if that changed it. */
  prevOf(node: DocNode, key: string) {
    const { id } = node;
    let prev = this.valueBefore(node, key);
    // One that a batch of others changed has no inverse.
    if (prev === undefined) prev = this.prevValues?.get(id)?.[key];
    if (prev === undefined)
      prev = this._doc["_inverseOperations"][1].get(id)?.[key];
    return prev === undefined || sameJson(prev, stateKeyToJson(node, key))
      ? undefined
      : prev;
  }

  /**
   * Adds the nodes that the transaction took out and inserted again to
   * `diff.updated`, if they are not as before it.
   */
  addUpdated() {
    const doc = this._doc;
    for (const id of doc["_reinserted"]?.keys() ?? []) {
      const node = doc.getNodeById(id);
      if (!node) continue;
      const { state, texts } = this._before.get(id)!;
      const isUpdated =
        Object.keys({ ...state, ...node["_stateJson"](false) }).some(
          (key) => this.prevOf(node, key) !== undefined,
        ) ||
        Object.keys(texts).some((key) => texts[key] !== valueOf(node, key));
      if (isUpdated) doc["_diff"].updated.add(id);
    }
  }

  /** Sets `key` of `map`, or takes it out without a `value`. */
  readonly keepIn = <K, V>(map: Map<K, V>, key: K, value: V | undefined) => {
    const old = map.get(key);
    const set = (now: V | undefined) => {
      if (now === undefined) map.delete(key);
      else map.set(key, now);
    };
    set(value);
    this.record(() => set(old));
  };

  /** Undoes what the transaction changed. */
  abort() {
    const changes = this._journal;
    if (changes.length === 0) return;
    this._journal = [];
    this.items = undefined;
    for (const change of changes.reverse()) change();
    for (const id of this.allTouched) this.touched.add(id);
  }

  /** Node `id` may have to change in the tree. */
  touch(id: string) {
    this.touched.add(id);
    this.allTouched.add(id);
  }

  /** Makes what a load left for later. */
  ready() {
    const { later } = this;
    this.later = undefined;
    later?.();
  }

  /** The next edit is of this replica, from the next id on. */
  private _begin() {
    const { ids } = this;
    this.edit = {
      s: ids["_index"],
      c: ids["_made"],
      p: Math.max(ids.turn + 1, ids["_made"]),
    };
    this.lastMove = 0;
  }

  /**
   * The clocks of an edit go on from the last one of its session, or from the
   * places next to its first new one, if they are higher: then a stored document
   * mostly need not say what it was put after (see `parentIn`). And from the last
   * turn, if it starts with what has one: then its tick is its turn.
   */
  goAbove(clock: number) {
    const { edit, ids } = this;
    if (ids["_made"] !== edit.c) return;
    edit.c = ids["_made"] = Math.max(edit.c, clock + 1);
  }

  /**
   * Throws in a normalize listener after batches of others: what it changed
   * would be sent, and it can still refuse it.
   */
  checkCommit() {
    if (this.isMaking && this._doc["_lifeCycleStage"] !== "change")
      throw notInNormalize();
  }

  /**
   * `isListed`, also if `node` was in a range that was deleted: its nodes still
   * name each other.
   */
  readonly isIn = (node: DocNode, parent: DocNode) =>
    isListed(node, parent) &&
    (parent.last === node ||
      !!parent.children().find((child) => child === node));

  /**
   * Throws if the app inserts the same node twice with `nodes`, or with what is
   * in them, also as two objects of one id: an undo of its delete makes another.
   */
  checkOnce(nodes: readonly DocNode[]) {
    const seen = new Set<DocNode | string>();
    const check = (node: DocNode) => {
      const { size } = seen;
      const name = node["_id"] ?? node;
      if (seen.add(name).size === size)
        throw new Error(
          `A node of type '${node.type}' cannot be inserted twice.`,
        );
    };
    for (const node of nodes)
      node.descendants({ includeSelf: true }).forEach(check);
  }

  /**
   * Throws if `node` is not in the document, before it is deleted, moved or
   * taken as a place: its siblings are not the ones that are there. In a
   * `parent`, it can be a place if that and all it is in is new.
   */
  checkPlace(node: DocNode, parent?: DocNode) {
    if (node["_isAttached"]()) return;
    let at: DocNode | undefined = parent && node;
    while (at && at["_id"] === undefined) at = at.parent;
    if (at || !parent) throw new Error("This node is not in the document");
  }

  /** Throws unless the app can insert nodes at `position` of `target`. */
  checkInsert(target: DocNode, position: Position) {
    this._check(target);
    if (position === "before" || position === "after")
      this.checkPlace(target, target.parent);
  }

  /** Throws if `target`, where nodes go, is of another document. */
  private _check(target: DocNode) {
    if (target.doc !== this._doc)
      throw new Error("The target is from a different doc");
  }

  /** Throws unless the nodes from `start` to `end` can move to `target`. */
  checkMove(start: DocNode, end: DocNode, target: DocNode) {
    this._check(target);
    this.checkPlace(start);
    this.checkPlace(target);
    // Also if they would not move: `end` can be out of the document.
    start.to(end).forEach(() => undefined);
  }

  /**
   * Throws if `nodes` cannot replace the ones from `start` to `end`, before those
   * are deleted. They can be in them.
   */
  checkReplace(start: DocNode, end: DocNode, nodes: DocNode[]) {
    const doc = this._doc;
    withTransaction(doc, () => {
      this.checkPlace(start);
      const gone = new Set<string>();
      start.to(end).forEach((top) => {
        top.descendants({ includeSelf: true }).forEach((node) => {
          gone.add(node.id);
        });
      });
      for (const node of nodes) doc["_checkNode"](node, gone);
      this.checkOnce(nodes);
    });
  }

  /** A transaction starts (`isNew`), or goes on. */
  begin(isNew: boolean) {
    // Before the tree changes: what a load left for later reads it.
    this.ready();
    if (isNew) this._begin();
  }

  /**
   * `Doc.applyOperations`: in any order. What a listener throws does not stop
   * it: it is thrown at the end.
   */
  apply(operations: Operations, flags: TransactionFlags | undefined) {
    if (isInverse(operations))
      throw invalid("only doc.undoManager applies an inverse");
    const doc = this._doc;
    checkWritable(doc);
    if (doc["_lifeCycleStage"] === "normalize" || this.isMaking)
      throw notInNormalize();
    // It throws there, before anything is applied.
    if (doc["_isForceCommitCallback"]) doc.forceCommit();
    const json = loadIn(operations);
    const state = json ? this._readState(json) : readPart(doc, operations);
    const { batches } = this;
    const errors: unknown[] = [];
    // The edit of this replica that is not made yet.
    if (doc["_lifeCycleStage"] === "update")
      attempt(errors, () => doc.forceCommit(), undefined);
    const receive = (apply: () => void) =>
      this._make(errors, () => {
        doc["_transactionFlags"] = { ...flags, skipUndo: true };
        withTransaction(doc, () => this._asOthers(apply));
      });
    receive(() => {
      if (state) merge(doc, state);
      else batches.receive(operations);
    });
    // Then the batches that waited for it, each in a transaction of its own.
    for (const ready of batches.ready())
      receive(() => batches.applyReady(ready));
    raise(errors);
  }

  /**
   * `Doc.fromJSON`: loads `json`, with the batches that are ready in it. Also if
   * a normalize listener refuses it: what others made stays (see `_make`).
   */
  open(json: JsonDoc) {
    const doc = this._doc;
    const errors: unknown[] = [];
    this._make(
      errors,
      () => {
        withTransaction(doc, () => doc["_readJson"](json));
        this._settle();
        doc["_transactionFlags"] = { skipUndo: true };
      },
      // Also if it is empty: it was not normalized before it.
      true,
    );
    raise(errors);
  }

  /**
   * Makes the transaction that `start` begins, with what others made. They have
   * it too, whatever a normalize listener thinks of it, and each one gets it in
   * another order: if one throws or aborts, what it changed is discarded, and the
   * transaction is made again without them.
   */
  private _make(errors: unknown[], start: () => void, isLoad = false) {
    const doc = this._doc;
    const make = () => {
      start();
      if (doc["_lifeCycleStage"] === "update") doc["_forceCommit"](isLoad);
    };
    this.isRefused = false;
    this.isMaking = true;
    attempt(errors, make, undefined);
    this.isMaking = false;
    if (!this.isRefused) return;
    // A load opens also then, as the document was before it was saved: the
    // edits after it are refused until one fixes it.
    if (isLoad) errors.length = 0;
    const listeners = doc["_normalizeListeners"];
    doc["_normalizeListeners"] = new Set();
    attempt(errors, make, undefined);
    doc["_normalizeListeners"] = listeners;
  }

  /**
   * Applies the batches that are ready to a document that was just read, as if
   * it had them: a change listener saved it before they were applied. One that
   * fails waits for the next `applyOperations`, which throws it.
   */
  private _settle() {
    const doc = this._doc;
    const { batches } = this;
    if (batches.pending.size === 0) return;
    const loaded = this._loaded;
    const failed: Waiting[] = [];
    for (const ready of batches.ready()) {
      // Not in the transaction of the load, which an error would undo.
      doc["_reset"]();
      try {
        withTransaction(doc, () =>
          this._asOthers(() => batches.applyReady(ready)),
        );
      } catch {
        failed.push(ready);
      }
    }
    for (const { batch, draft } of failed) batches.receive(batch, draft, true);
    doc["_reset"]();
    withTransaction(doc, () => {
      doc["_unrecordedLoad"] = doc.root.first !== undefined;
      this._loaded = loaded;
      this.isDirty = true;
    });
  }

  /** Reads `json`, the state of another replica, apart from the document. */
  private _readState(json: LongJson) {
    const doc = this._doc;
    const { ids } = this;
    const { root } = doc;
    const nodes = doc["_nodeMap"];
    const made = ids["_made"];
    const crdt = new CrdtDoc(doc, ids);
    doc["_crdt"] = crdt;
    ids.isState = true;
    try {
      doc["_readJson"](json);
      const { clocks, pending } = crdt.batches;
      return {
        crdt,
        clocks,
        pending: [...pending.values()],
        nodes: doc["_nodeMap"],
        ...readRuns(doc),
      };
    } finally {
      doc["_crdt"] = this;
      doc["_nodeMap"] = nodes;
      doc["_unrecordedLoad"] = false;
      // @ts-expect-error - read-only property
      doc.root = root;
      ids["_made"] = made;
      ids.isState = false;
    }
  }

  /**
   * What `apply` changes in the transaction is of others. What its normalize
   * listeners change after it is an edit of this replica, with its own tick.
   */
  private _asOthers(apply: () => void) {
    this.isRemoteTx = true;
    this.isRemote = true;
    try {
      apply();
    } finally {
      this.isRemote = false;
      this._begin();
      this._doc["_operations"] = [[], new Map()];
      this.revived.clear();
      this.restored.clear();
    }
  }

  /** Clears what the transaction recorded, to start the next one. */
  reset() {
    this._journal = [];
    // Not the empty ones, as while someone types: a `clear` makes a new table.
    for (const set of this._sets) if (set.size > 0) set.clear();
    this.isDirty = false;
    this.prevValues = undefined;
    this._loaded = undefined;
    this.isRemoteTx = false;
  }

  /**
   * The transaction changed something. An edit of this replica takes a tick:
   * also what normalize changes after batches of others, but not a load. Its
   * batch then has a head of its own.
   */
  commit() {
    const doc = this._doc;
    // What the normalize listeners inserted again too.
    this.addUpdated();
    if (this.ghosts.size > 0) partGhosts(doc);
    const [ordered, patch] = doc["_operations"];
    const loaded = this._loaded;
    const isEdit = ordered.length > 0 || patch.size > 0;
    const head = isEdit ? commit(doc) : undefined;
    // The whole document: a replica that gets it can have none of it. Written
    // now, only if normalize changed it and someone listens.
    const isChanged = loaded && isEdit && doc["_changeListeners"].size > 0;
    const state = isChanged ? doc.toJSON({ unsafe: true }) : loaded;
    heads.set(doc["_operations"], state ?? head);
  }

  /** Whether a stored document needs the long form for what this keeps. */
  stores() {
    const { clocks, pending } = this.batches;
    return clocks.size > 0 || pending.size > 0;
  }

  /**
   * Writes what a stored document has of this, after its nodes (see
   * `Doc._writeJson`). Returns what puts it in the document.
   */
  write(
    letters: ReturnType<TextEngine["lettersWriter"]> | undefined,
    ids: { index(session: number): number },
  ) {
    this.ready();
    const index = (session: number) => ids.index(session);
    const writer = letters ?? seqWriter(index);
    const links = writer.links!(this._doc);
    return (json: LongJson) => {
      // The columns before it that are not there, empty. Always: a stored
      // document with nodes or letters and no links is of another mode (see
      // `read`).
      const empty = ["", [], letters ? "" : writeRows(writer.runs, 3)];
      json.push(...empty.slice(json.length - 9), links);
    };
  }

  /**
   * Reads what `write` wrote, after the nodes of a stored document (see
   * `Doc._readJson`). Its transaction is a load.
   */
  read(
    json: LongJson | undefined,
    sessions: number[],
    letters: ReturnType<TextEngine["lettersReader"]> | undefined,
  ) {
    const doc = this._doc;
    const stored = json?.[12];
    // It had another part before the format changed: it is not read as this one.
    if (json && json.length > 13) throw invalidLinks();
    // What the document had before (what normalize made when it was created)
    // is of a tree that is gone.
    this._journal = [];
    this.items = this.later = undefined;
    this.batches = new Batches(doc);
    for (const own of [
      this.seqs,
      this.ghosts,
      this.stamps,
      this.births,
      this.voids,
      this.stuck,
      this.apart,
    ])
      own.clear();
    // Its rows name nodes by session and clock.
    for (const node of doc["_nodeMap"].values()) {
      if (node === doc.root) continue;
      if (node["_session"] < 0) throw needsClocks();
    }
    const reader = letters ?? seqReader(json?.[11], sessions, stored);
    const hasLetters = reader.finish!(doc);
    // Nodes, letters or values without links: a document of another mode, which
    // no batch of crdt() covers.
    if (
      !stored &&
      (doc.root.first ||
        hasLetters ||
        !isObjectEmpty(doc.root["_stateJson"](false)))
    )
      throw new Error(
        "A stored document of ordered() does not load in crdt().",
      );
    // What normalize changes after the load is an edit, newer than what it
    // loaded, stamps included.
    this._begin();
    this._loaded = json;
    // Sent also if nothing is seen in it, as only deleted items.
    this.isDirty = json !== undefined;
  }
}

/**
 * After the batches of others, a document can be not valid for a normalize
 * listener: it refuses every edit then, until it is fixed. What was undone or
 * redone goes back to its stack.
 */
function refuseUndo({ undoManager }: Doc) {
  // There is none yet while the document is made.
  const popped = undoManager?.["_popped"];
  if (!popped || undoManager["_txType"] === "update") return;
  popped.stack.push(popped.item);
  popped.isRefused = true;
  // What a listener changes after its abort is an edit.
  undoManager["_txType"] = "update";
}

/**
 * Joins what undoes an edit, `last`, and the one before it, `first`. The nodes
 * that `first` puts back have all of their values in it: not the ones of `last`,
 * which would be for a key that has its default there.
 */
function mergeUndo([ordered, patch]: DocDraft, first: DocDraft) {
  const own = new Map(patch);
  for (const op of first[0])
    if (op[0] === 0) for (const [id] of op[1]) own.delete(id);
  return mergeDrafts([ordered, own], first);
}

/**
 * Whether a transaction changed nothing. Then no one gets the batch of an edit:
 * what it made is forgotten (nodes made and deleted in it).
 */
function isEmpty(doc: Doc, crdt: CrdtDoc) {
  if (hasChanges(doc) || crdt.isDirty) return false;
  if (!crdt.isRemoteTx) crdt.abort();
  return true;
}

/**
 * Calls the normalize listeners. Returns whether one refused what others made:
 * until it is made again without them, all that they change is discarded.
 */
function normalize(doc: Doc, crdt: CrdtDoc, stage: "normalize" | "normalize2") {
  doc["_lifeCycleStage"] = stage;
  // What a listener writes in one that others took out is not in the document.
  if (crdt.ghosts.size > 0) partGhosts(doc);
  for (const listener of doc["_normalizeListeners"]) {
    listener({ diff: doc["_diff"] });
    if (crdt.isRefused && crdt.isMaking) return true;
  }
  return false;
}

/**
 * Ends the transaction of `doc` (see `ModeEngine.commit`), as `ordered()` does.
 * It makes no closures: it runs in every one.
 */
function finish(doc: Doc, isForced: boolean) {
  const crdt = doc["_crdt"]!;
  if (!isForced && isEmpty(doc, crdt)) return;
  crdt.isRefused = false;
  crdt.addUpdated();
  try {
    if (normalize(doc, crdt, "normalize")) return doc.abort();
    // Not if they aborted it: what others made stays, so they could abort it
    // again.
    if (doc["_strictMode"] && !crdt.isRefused)
      normalize(doc, crdt, "normalize2");
  } catch (error) {
    doc["_lifeCycleStage"] = "normalize";
    doc.abort();
    throw error;
  }
  if (isEmpty(doc, crdt)) return;
  doc["_inverseOperations"][0].reverse();
  crdt.commit();
  doc["_lifeCycleStage"] = "change";
  // One that throws does not stop the next one, which can be the one that sends
  // the change: it is thrown at the end.
  const errors: unknown[] = [];
  const undoListener = doc["_undoListener"];
  if (undoListener) attempt(errors, undoListener, doc["_transactionFlags"]);
  const listeners = doc["_changeListeners"];
  const event = listeners.size > 0 && changeEvent(doc);
  if (event) for (const listener of listeners) attempt(errors, listener, event);
  raise(errors);
}

/**
 * How documents of `crdt()` write, read and apply their operations (see
 * `ModeEngine`).
 */
const engine = {
  // A draft of this mode has only its own rows (see `types.ts`).
  encode: (draft: CrdtDraft) => {
    const head = heads.get(draft);
    if (typeof head === "object") return encodeLoad(head);
    const operations = encodeCrdtOperations(draft, head);
    return heads.has(draft) ? operations : markInverse(operations);
  },
  decode: decodeCrdtOperations,
  insert: insertNodes,
  delete: deleteNodes,
  move: (
    doc: Doc,
    startNode: DocNode,
    endNode: DocNode,
    parent: DocNode,
    _prev: DocNode | undefined,
    _next: DocNode | undefined,
    position: Position,
    target: DocNode,
  ) => moveNodes(doc, startNode, endNode, parent, position, target),
  receive: (
    doc: Doc,
    operations: Operations,
    flags: TransactionFlags | undefined,
  ) => doc["_crdt"]!.apply(operations, flags),
  // Only those of an undo.
  applyDraft: applyLocal,
  commit: (doc: Doc, isForced: boolean) => {
    try {
      finish(doc, isForced);
    } catch (error) {
      // The next transaction goes on, or the batches that wait would never be
      // applied.
      doc["_reset"]();
      throw error;
    }
  },
  abort: (doc: Doc) => {
    const crdt = doc["_crdt"]!;
    crdt.isAborting = true;
    if (doc["_lifeCycleStage"] === "normalize") {
      crdt.isRefused = true;
      refuseUndo(doc);
    }
    try {
      rollback(doc);
    } finally {
      crdt.isAborting = false;
    }
  },
  load: (doc: Doc, json: JsonDoc) => doc["_crdt"]!.open(json),
  // Only the diff: what a load sends is the stored document (see
  // `CrdtDoc.commit`), as the rows of what is seen in it do not say what was
  // deleted, nor which edits it has. And nothing undoes it.
  recordLoad: (doc: Doc) => {
    const { root } = doc;
    for (let node = root.first; node; node = nextIn(root, node))
      copyInsertedToDiff(node);
    doc["_operations"] = [[], new Map()];
  },
  set: setOwnValue,
  // Also in the order of its keys. A replica that does not get a value, or loads
  // it, has the default as its definition gives it.
  isDefault: equalInOrder,
  mergeUndo,
  text: () => crdtTexts,
  init: (doc: Doc) => {
    if (!doc["_compactIds"]) throw needsClocks();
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
 *
 * @experimental Its API, its operations and its stored documents are more
 * likely to change than the ones of `ordered()`.
 */
export const crdt = () => new Mode(engine);
