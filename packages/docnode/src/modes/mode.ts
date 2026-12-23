import type { Doc, DocNode } from "../main.js";
import type { DocDraft, DocOperation, Operations } from "../operations.js";
import type { TextKit } from "../text/index.js";
import type { TextEngine } from "../types.js";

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
  /**
   * Applies the ordered operations of a batch, of another replica, of an
   * undo, or of an abort. Its state patch is applied after them.
   */
  applyRows(doc: Doc, ordered: readonly DocOperation[]): void;
  /**
   * Writes the insert of `nodes` into `parent`, before `next` or at its end,
   * before the tree has them.
   */
  insert(
    doc: Doc,
    nodes: readonly DocNode[],
    parent: DocNode,
    next: DocNode | undefined,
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
    position: "append" | "prepend" | "before" | "after",
    target: DocNode,
  ): void;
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
