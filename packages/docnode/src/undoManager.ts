import { type Doc } from "./main.js";
import { mergeDrafts, type DocDraft, type Operations } from "./operations.js";
import type { UndoManagerConfig } from "./types.js";
import type { ModeEngine } from "./modes/mode.js";

/**
 * `meta` is opaque — consumers attach arbitrary data (e.g. selection). The
 * operations are kept as the document records them: merging the steps of a
 * burst of typing needs no decoding, and only `exportHistory` writes them.
 */
type UndoStackItem = { operations: DocDraft; meta: Map<string, unknown> };

export type UndoHistoryItem = {
  operations: Operations;
  meta: Record<string, unknown>;
};

export type UndoHistory = {
  docId: string;
  docType: string;
  undoStack: UndoHistoryItem[];
  redoStack: UndoHistoryItem[];
  lastUpdate?: number;
};

type UndoManagerEvent = { meta: UndoStackItem["meta"]; type: "undo" | "redo" };

type Handler = (event: UndoManagerEvent) => void;

export class UndoManager {
  protected readonly _doc: Doc;
  private readonly _maxUndoSteps: number;
  private readonly _mergeInterval: number;
  protected _undoStack: UndoStackItem[] = [];
  protected _redoStack: UndoStackItem[] = [];
  private _txType: "undo" | "redo" | "update" = "update";
  /** What is undone or redone now, and the stack that it was in. */
  private _popped:
    | { stack: UndoStackItem[]; item: UndoStackItem; isRefused: boolean }
    | undefined;
  private _lastUpdate: number | undefined;
  private _pushHandlers = new Set<Handler>();
  private _popHandlers = new Set<Handler>();

  constructor(doc: Doc, options?: UndoManagerConfig) {
    this._doc = doc;
    this._maxUndoSteps = options?.maxUndoSteps ?? 0;
    this._mergeInterval = options?.mergeInterval ?? 500;
    if (!this.isEnabled) return;

    // In `crdt()`, a document can be not valid for a normalize listener, after
    // the batches of others: it refuses every edit then, until it is fixed.
    this._doc["_undoRefused"] = () => {
      const popped = this._popped;
      if (this._txType === "update" || !popped) return;
      popped.stack.push(popped.item);
      popped.isRefused = true;
      // What a listener changes after its abort is an edit.
      this._txType = "update";
    };

    // Not a change listener: a load, which skips undo, needs no record for it.
    this._doc["_undoListener"] = (flags) => {
      if (flags.skipUndo) return;
      const item: UndoStackItem = {
        operations: this._doc["_inverseOperations"],
        meta: new Map(),
      };
      if (this._txType === "update") {
        const now = Date.now();
        const lastItem = this._undoStack.at(-1);
        const isMerged =
          this._lastUpdate !== undefined &&
          now - this._lastUpdate < this._mergeInterval;
        // Before the handlers, as one can throw. In `ordered()`, only after
        // them: they still see there what could be redone.
        if (this._doc["_crdt"]) this._edited(now);
        if (lastItem && isMerged) {
          const drafts = [item.operations, lastItem.operations] as const;
          lastItem.operations =
            this._doc["_crdt"]?.mergeUndo(...drafts) ?? mergeDrafts(...drafts);
          this._pushHandlers.forEach((h) =>
            h({ meta: lastItem.meta, type: "undo" }),
          );
        } else {
          if (this._undoStack.length >= this._maxUndoSteps) {
            this._undoStack.shift();
          }
          this._undoStack.push(item);
          this._pushHandlers.forEach((h) =>
            h({ meta: item.meta, type: "undo" }),
          );
        }
        this._edited(now);
      } else if (this._txType === "undo") {
        this._redoStack.push(item);
        this._txType = "update";
        this._pushHandlers.forEach((h) => h({ meta: item.meta, type: "redo" }));
      } else {
        this._undoStack.push(item);
        this._txType = "update";
        this._pushHandlers.forEach((h) => h({ meta: item.meta, type: "undo" }));
      }
    };
  }

  /** An edit at `now` has its undo: there is nothing to redo any more. */
  private _edited(now: number) {
    this._redoStack = [];
    this._lastUpdate = now;
  }

  get isEnabled() {
    return this._maxUndoSteps > 0;
  }

  undo() {
    this._pop("undo");
  }

  redo() {
    this._pop("redo");
  }

  /** Undoes or redoes the last item of its stack. */
  private _pop(type: "undo" | "redo") {
    // First: the commit of an edit empties the redo stack.
    this._doc.forceCommit();
    const stack = type === "undo" ? this._undoStack : this._redoStack;
    const item = stack.pop();
    if (!item) return;
    const popped = { stack, item, isRefused: false };
    this._popped = popped;
    this._txType = type;
    this._lastUpdate = undefined;
    try {
      this._doc["_applyDraft"](item.operations);
    } finally {
      // Nothing may have changed (every operation was skipped), in which case
      // no change event resets the mode. It must not leak into the next edit.
      this._txType = "update";
      this._popped = undefined;
    }
    if (popped.isRefused) return;
    this._popHandlers.forEach((h) => h({ meta: item.meta, type }));
  }

  canUndo() {
    return this._undoStack.length > 0;
  }

  canRedo() {
    return this._redoStack.length > 0;
  }

  /**
   * Exports undo and redo state without exporting editor-specific listeners.
   * Metadata uses plain objects so consumers can persist histories whose
   * metadata values are supported by their chosen storage format.
   */
  exportHistory(): UndoHistory {
    // Not only for the history: DocSync relies on this commit to push a pending
    // edit into its local operations batch, so the replacement document picks
    // it up. Do not skip it when undo is disabled.
    this._doc.forceCommit();
    const mode = this._doc["_mode"];
    return {
      docId: this._doc.root.id,
      docType: this._doc.root.type,
      undoStack: this._undoStack.map((item) => exportStackItem(item, mode)),
      redoStack: this._redoStack.map((item) => exportStackItem(item, mode)),
      ...(this._lastUpdate !== undefined && { lastUpdate: this._lastUpdate }),
    };
  }

  /**
   * Replaces this manager's history with a previously exported history.
   * The document ID and type must match because operations contain node IDs.
   */
  importHistory(history: unknown): void {
    if (!isUndoHistory(history)) {
      throw new TypeError("Invalid undo history");
    }
    if (
      history.docId !== this._doc.root.id ||
      history.docType !== this._doc.root.type
    ) {
      throw new Error("Undo history belongs to a different document");
    }

    const maxSteps = this._maxUndoSteps;
    // Both stacks first: one that does not decode changes neither.
    const mode = this._doc["_mode"];
    const undoStack = importStack(history.undoStack, maxSteps, mode);
    const redoStack = importStack(history.redoStack, maxSteps, mode);
    this._undoStack = undoStack;
    this._redoStack = redoStack;
    this._lastUpdate = history.lastUpdate;
    this._txType = "update";
  }

  /**
   * Fires synchronously when an item is pushed to either stack.
   * Text editor bindings will often store selection state here.
   */
  onPush(handler: Handler): () => void {
    this._pushHandlers.add(handler);
    return () => {
      this._pushHandlers.delete(handler);
    };
  }

  /**
   * Fires synchronously after `applyOperations` returns on undo/redo.
   * Text editor bindings will often restore selection state here.
   */
  onPop(handler: Handler): () => void {
    this._popHandlers.add(handler);
    return () => {
      this._popHandlers.delete(handler);
    };
  }
}

function exportStackItem(
  item: UndoStackItem,
  mode: ModeEngine,
): UndoHistoryItem {
  return {
    // Since #129 the history shares its state values with the stack: do not change them in place.
    operations: mode.encode(item.operations),
    // Intentionally shallow: history handoff normally disposes the source doc,
    // while persistence owns serialization of its opaque metadata values. A
    // deep clone would reject valid non-serializable editor metadata.
    meta: Object.fromEntries(item.meta),
  };
}

function importStack(
  items: UndoHistoryItem[],
  maxSteps: number,
  mode: ModeEngine,
) {
  const retainedItems = maxSteps === 0 ? [] : items.slice(-maxSteps);
  return retainedItems.map((item) => ({
    operations: importOperations(item.operations, mode),
    meta: new Map(Object.entries(item.meta)),
  }));
}

/** The draft of an item's batch: the mode's `decode` checks its format. */
function importOperations(operations: Operations, mode: ModeEngine) {
  try {
    return mode.decode(operations);
  } catch (cause) {
    throw new TypeError("Invalid undo history", { cause });
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

/** Its batch is only a list here: `importOperations` checks the rest. */
function isHistoryItem(value: unknown): value is UndoHistoryItem {
  return (
    isRecord(value) && Array.isArray(value.operations) && isRecord(value.meta)
  );
}

function isUndoHistory(value: unknown): value is UndoHistory {
  return (
    isRecord(value) &&
    typeof value.docId === "string" &&
    typeof value.docType === "string" &&
    Array.isArray(value.undoStack) &&
    value.undoStack.every(isHistoryItem) &&
    Array.isArray(value.redoStack) &&
    value.redoStack.every(isHistoryItem) &&
    (value.lastUpdate === undefined ||
      (typeof value.lastUpdate === "number" &&
        Number.isFinite(value.lastUpdate)))
  );
}
