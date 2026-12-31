import type { Doc } from "@docukit/docnode";
import {
  $flushSyncAfterUpdate,
  $onUpdate,
  CAN_REDO_COMMAND,
  CAN_UNDO_COMMAND,
  COMMAND_PRIORITY_EDITOR,
  COMMAND_PRIORITY_HIGH,
  REDO_COMMAND,
  UNDO_COMMAND,
  type LexicalEditor,
} from "lexical";
import { isRecord } from "./json.js";
import { $select, selectionOf, type Selected } from "./selection.js";
import type { sync } from "./sync.js";
import { addNote, goStep } from "./undoStep.js";

const SELECTION = "selection";

/**
 * The undo of the editor is the one of the document (`doc.undoManager`): it
 * takes back only what the user did. Each step keeps the selection of before.
 */
export function setUpUndo(
  editor: LexicalEditor,
  doc: Doc,
  { binding, select, isWriting }: ReturnType<typeof sync>,
): () => void {
  const { undoManager } = doc;
  if (process.env.NODE_ENV !== "production") warnOfHistoryPlugin(editor);
  if (!undoManager.isEnabled) return () => undefined;

  let canUndo: boolean | undefined;
  let canRedo: boolean | undefined;
  const tell = () => {
    const [wasUndo, wasRedo] = [canUndo, canRedo];
    canUndo = undoManager.canUndo();
    canRedo = undoManager.canRedo();
    if (canUndo !== wasUndo) editor.dispatchCommand(CAN_UNDO_COMMAND, canUndo);
    if (canRedo !== wasRedo) editor.dispatchCommand(CAN_REDO_COMMAND, canRedo);
  };
  tell();

  let isUndoing = false;
  let pushed: Map<string, unknown> | undefined;
  let popped: unknown;
  const go = (type: "undo" | "redo") => {
    isUndoing = true;
    try {
      pushed = popped = undefined;
      const note = goStep(binding, type);
      if (!note) return;
      // The way back does the same.
      if (pushed) addNote(pushed, note);
      if (isSelection(popped)) {
        const selection = popped;
        select(() => $select(selection, binding));
      }
    } finally {
      isUndoing = false;
      // Also if nothing changed: there is one step less.
      tell();
    }
  };
  const $go = (type: "undo" | "redo") => () => {
    // What the user did just now is not in the document yet: it is the last step.
    if (editor._dirtyType !== 0 || editor._updates.length > 0) {
      $flushSyncAfterUpdate();
      $onUpdate(() => go(type));
      return true;
    }
    const can = type === "undo" ? undoManager.canUndo() : undoManager.canRedo();
    if (can) go(type);
    return can;
  };

  const offs = [
    doc.onChange(tell),
    undoManager.onPush(({ meta }) => {
      const { kept } = binding;
      if (isWriting()) addNote(meta, binding.note);
      if (isUndoing) pushed = meta;
      if ((isWriting() || isUndoing) && kept && !meta.has(SELECTION)) {
        const { format, style } = kept;
        meta.set(SELECTION, { ...selectionOf(binding), format, style });
      }
    }),
    undoManager.onPop(({ meta }) => {
      const selection = meta.get(SELECTION);
      if (isUndoing) popped = selection;
      else if (isSelection(selection))
        select(() => $select(selection, binding));
      tell();
    }),
    // Before the ones of `HistoryPlugin`, if the app has it.
    editor.registerCommand(UNDO_COMMAND, $go("undo"), COMMAND_PRIORITY_HIGH),
    editor.registerCommand(REDO_COMMAND, $go("redo"), COMMAND_PRIORITY_HIGH),
  ];
  return () => {
    for (const off of offs) off();
  };
}

const isPoint = (value: unknown) =>
  isRecord(value) &&
  typeof value.key === "string" &&
  typeof value.offset === "number";

/** An app can keep the steps of the undo, and load them. */
const isSelection = (value: unknown): value is Selected =>
  isRecord(value) &&
  isPoint(value.anchor) &&
  isPoint(value.focus) &&
  ["number", "undefined"].includes(typeof value.format) &&
  ["string", "undefined"].includes(typeof value.style);

function warnOfHistoryPlugin(editor: LexicalEditor) {
  queueMicrotask(() => {
    const others = editor._commands.get(UNDO_COMMAND);
    if (others?.[COMMAND_PRIORITY_EDITOR]?.size)
      console.warn(
        "[docnode-lexical-flat] Another UNDO_COMMAND handler detected " +
          "(likely <HistoryPlugin />). Remove it and instead enable DocNode's " +
          "undoManager, which ignores remote operations, is more reliable " +
          "for collaborative edits, and consumes less memory because it only " +
          "stores deltas and not full snapshots.",
      );
  });
}
