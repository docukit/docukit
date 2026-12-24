import type { Doc, DocNode } from "../main.js";
import type { DocDraft, Operations } from "../operations.js";
import type { TextKit } from "../text/index.js";
import type { Json, JsonDoc, TextEngine, TransactionFlags } from "../types.js";

/** Where nodes go: in a node, or next to it. */
export type Position = "append" | "prepend" | "before" | "after";

/** An edit of the nodes from `first` to `last` (see `ModeEngine.redirect`). */
export type RangeEdit = (
  first: DocNode,
  last: DocNode,
  target: DocNode,
) => void;

/**
 * How the operations of a mode travel and are applied (see `Mode`). The rest
 * (nodes, state, the undo manager, the stored format) is the same in every
 * mode.
 */
export type ModeEngine = {
  /**
   * Writes a batch as it travels (see `ChangeEvent.operations`): `doc` is
   * there for the batch of a transaction, not for its inverse.
   */
  encode(draft: DocDraft, doc?: Doc): Operations;
  /** Reads a batch that `encode` wrote. Throws if it is not valid. */
  decode(operations: Operations): DocDraft;
  /** `Doc.applyOperations`. */
  receive(
    doc: Doc,
    operations: Operations,
    flags: TransactionFlags | undefined,
  ): void;
  /** Applies the operations of an undo, or of a batch that `receive` decoded. */
  applyDraft(doc: Doc, draft: DocDraft): void;
  /**
   * Ends the transaction, if it changed something (or if `isForced`): calls the
   * normalize listeners, then the undo manager and the change listeners.
   */
  commit(doc: Doc, isForced: boolean): void;
  /** Puts back what the transaction changed. */
  abort(doc: Doc): void;
  /** `Doc.fromJSON`: reads `json` into a new document. */
  load(doc: Doc, json: JsonDoc): void;
  /**
   * Records the nodes `fromJSON` loaded as inserts, for the event of the load.
   * Like Yjs, which builds its update only when someone listens
   * (`Transaction.js`), it runs only when someone may use it: when the load's
   * transaction commits, in `fromJSON`, with normalize or change listeners
   * (the undo manager is not one: it ignores a load, which skips undo).
   */
  recordLoad(doc: Doc): void;
  /**
   * Writes the insert of `nodes` into `parent`, before `next` or at its end
   * (`position` of `target`), before the tree has them.
   */
  insert(
    doc: Doc,
    nodes: readonly DocNode[],
    parent: DocNode,
    next: DocNode | undefined,
    position: Position,
    target: DocNode,
  ): void;
  /** Writes the delete of the nodes from `start` to `end`, and detaches them. */
  delete(doc: Doc, start: DocNode, end: DocNode): void;
  /**
   * Writes the move of the nodes from `start` to `end`, detached, to
   * `parent`, between `prev` and `next` (`position` of `target`).
   */
  move(
    doc: Doc,
    start: DocNode,
    end: DocNode,
    parent: DocNode,
    prev: DocNode | undefined,
    next: DocNode | undefined,
    position: Position,
    target: DocNode,
  ): void;
  /** Sets the value of `key`, and records it if `node` is in the document. */
  set(node: DocNode, key: string, value: unknown): void;
  /**
   * Whether `json` is the default `fallback` of its key, which documents and
   * operations leave out.
   */
  isDefault: (json: Json, fallback: Json | undefined) => boolean;
  /** Joins what undoes an edit and what undoes the one before it, `first`. */
  mergeUndo(last: DocDraft, first: DocDraft): DocDraft;
  /**
   * The document's own object of `node`: when an undo puts a deleted node
   * back, the document has a new object with its id. Throws if it has none: a
   * deleted node still names the parent and siblings it had, and a change next
   * to them would break the tree. Without it, only the document's own objects
   * are in it.
   */
  live?(doc: Doc, node: DocNode): DocNode;
  /** Like `live`, but `node` itself if the document has none. */
  current?(node: DocNode): DocNode;
  /**
   * Makes `edit` on the document's own objects of `nodes` (see `live`) and
   * returns true, if one of `nodes` is not its own.
   */
  redirect?(
    doc: Doc,
    nodes: readonly [first: DocNode, last: DocNode, target: DocNode],
    edit: RangeEdit,
  ): boolean;
  /** What the texts of a document of this mode use, made with `text()`'s kit. */
  text(kit: TextKit): TextEngine;
  /** Sets up a new document of this mode. */
  init?(doc: Doc): void;
};

/**
 * How the documents of a config sync with other replicas: what `ordered()`
 * returns. What it does is internal. Every replica of a document must use
 * the same mode.
 */
export class Mode {
  private readonly _engine: ModeEngine;

  /** @internal Made by `ordered()`. */
  constructor(engine: ModeEngine) {
    this._engine = engine;
  }
}
