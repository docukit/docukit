import type { Doc } from "../main.js";
import type {
  DraftOperations,
  Operations,
  OrderedOperation,
} from "../operations.js";

/**
 * How the operations of a mode travel and are applied (see `Mode`). The rest
 * (nodes, state, the undo manager, the stored format) is the same in every
 * mode.
 */
export type ModeEngine = {
  /** Writes a batch as it travels (see `ChangeEvent.operations`). */
  encode(draft: DraftOperations): Operations;
  /** Reads a batch that `encode` wrote. Throws if it is not valid. */
  decode(operations: Operations): DraftOperations;
  /**
   * Applies the ordered operations of a batch, of another replica, of an
   * undo, or of an abort. Its state patch is applied after them.
   */
  applyRows(doc: Doc, ordered: readonly OrderedOperation[]): void;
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
