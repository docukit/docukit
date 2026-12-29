import type { Doc } from "./main.js";
import type { DocDraft, Operations } from "./operations.js";
import type { UndoManagerConfig } from "./types.js";
import type { ModeEngine } from "./modes/mode.js";
import { Made, joinMade, madeIn, type MadeIds } from "./made.js";

/**
 * `meta` is opaque — consumers attach arbitrary data (e.g. selection). The
 * operations are kept as the document records them: merging the steps of a
 * burst of typing needs no decoding, and only `exportHistory` writes them.
 * `made` has what the step inserted: what others put in it stays (see
 * `made.ts`).
 */
type UndoStackItem = {
  operations: DocDraft;
  made: MadeIds | undefined;
  meta: Map<string, unknown>;
};

export type UndoHistoryItem = {
  operations: Operations;
  /**
   * The ids that the step inserted. Without it, as in a history made from the
   * inverses of the change events, an undo also deletes what others put there.
   */
  made?: MadeIds;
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
  protected _txType: "undo" | "redo" | "update" = "update";
  /** What is undone or redone now, and its stack. `crdt()` can refuse it. */
  protected _popped:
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

    // Not a change listener: a load, which skips undo, needs no record for it.
    this._doc["_undoListener"] = (flags) => {
      if (flags.skipUndo) return;
      const made = madeIn(this._doc);
      const item: UndoStackItem = {
        operations: this._doc["_inverseOperations"],
        made,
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
          lastItem.operations = this._doc["_mode"].mergeUndo(
            item.operations,
            lastItem.operations,
          );
          if (lastItem.made) joinMade(lastItem.made, made);
          this._notify(this._pushHandlers, lastItem, "undo");
        } else {
          if (this._undoStack.length >= this._maxUndoSteps) {
            this._undoStack.shift();
          }
          this._push("undo", item);
        }
        this._edited(now);
      } else this._push(this._txType === "undo" ? "redo" : "undo", item);
    };
  }

  private _notify(
    handlers: Set<Handler>,
    { meta }: UndoStackItem,
    type: "undo" | "redo",
  ) {
    handlers.forEach((handler) => handler({ meta, type }));
  }

  /** Adds `item` to the stack of `type`. */
  private _push(type: "undo" | "redo", item: UndoStackItem) {
    this._stackOf(type).push(item);
    this._txType = "update";
    this._notify(this._pushHandlers, item, type);
  }

  private _stackOf(type: "undo" | "redo") {
    return type === "undo" ? this._undoStack : this._redoStack;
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
    const stack = this._stackOf(type);
    const item = stack.pop();
    if (!item) return;
    const popped = { stack, item, isRefused: false };
    this._popped = popped;
    this._txType = type;
    this._lastUpdate = undefined;
    try {
      const made = item.made && new Made(this._doc, item.made);
      this._doc["_applyDraft"](item.operations, undefined, made);
    } finally {
      // Nothing may have changed (every operation was skipped), in which case
      // no change event resets the mode. It must not leak into the next edit.
      this._txType = "update";
      this._popped = undefined;
    }
    if (!popped.isRefused) this._notify(this._popHandlers, item, type);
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
    // A copy: the next steps can join the last one.
    ...(item.made && { made: copyOf(item.made) }),
    // Intentionally shallow: history handoff normally disposes the source doc,
    // while persistence owns serialization of its opaque metadata values. A
    // deep clone would reject valid non-serializable editor metadata.
    meta: Object.fromEntries(item.meta),
  };
}

const copyOf = (made: MadeIds): MadeIds => made.map((entry) => [...entry]);

function importStack(
  items: UndoHistoryItem[],
  maxSteps: number,
  mode: ModeEngine,
) {
  const retainedItems = maxSteps === 0 ? [] : items.slice(-maxSteps);
  return retainedItems.map((item) => ({
    operations: importOperations(item.operations, mode),
    made: item.made && copyOf(item.made),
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

function isMadeIds(value: unknown): value is MadeIds {
  return (
    Array.isArray(value) &&
    value.every(
      (entry) =>
        Array.isArray(entry) &&
        typeof entry[0] === "string" &&
        (entry.length === 1 ||
          (entry.length === 2 && Number.isInteger(entry[1]) && entry[1] > 0)),
    )
  );
}

/** Its batch is only a list here: `importOperations` checks the rest. */
function isHistoryItem(value: unknown): value is UndoHistoryItem {
  return (
    isRecord(value) &&
    Array.isArray(value.operations) &&
    (value.made === undefined || isMadeIds(value.made)) &&
    isRecord(value.meta)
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
