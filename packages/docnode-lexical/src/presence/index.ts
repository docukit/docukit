/**
 * Presence sync for Lexical editor
 * Adapted from @lexical/yjs SyncCursors.ts
 * Copyright (c) Meta Platforms, Inc. and affiliates.
 * MIT License
 */

import type { Doc } from "@docukit/docnode";
import {
  BLUR_COMMAND,
  COMMAND_PRIORITY_EDITOR,
  FOCUS_COMMAND,
  type LexicalEditor,
} from "lexical";
import type {
  KeyBinding,
  PresenceSelection,
  syncLexicalWithDocPresenceOptions,
} from "../types.js";
import { destroyCursor } from "./cursorRendering.js";
import { resolvePresenceUser } from "./resolvePresenceUser.js";
import { syncSelectionToPresence } from "./syncSelectionToPresence.js";
import { syncPresenceToSelection } from "./syncPresenceToSelection.js";
import type { Presence, PresenceBinding, PresenceHandle } from "./types.js";

const bindingByEditor = new WeakMap<
  LexicalEditor,
  { handle: PresenceHandle; lastPresence: Presence | undefined }
>();

/**
 * Update remote cursors for an editor. Call this when presence data changes
 * (e.g. from a React effect). Uses referential equality to no-op when unchanged.
 */
export function updatePresence(
  editor: LexicalEditor,
  presence: Presence,
): void {
  const binding = bindingByEditor.get(editor);
  if (!binding?.handle) return;
  if (presence === binding.lastPresence) return;
  binding.lastPresence = presence;
  binding.handle.updateRemoteCursors(presence);
}

/**
 * Sets up presence synchronization between a Lexical editor and a presence system.
 * Returns undefined if no setPresence callback is provided in presenceOptions.
 *
 * @param editor - The Lexical editor instance
 * @param keyBinding - The key mapping from syncLexicalWithDoc for converting between Lexical keys and DocNode IDs
 * @param doc - The document of the editor: each point of a selection also has
 *   the letters around it (see `PresenceSelection`), sent and read.
 * @param presenceOptions - Optional presence options. When setPresence is provided, local selection is synced.
 *   When user is provided, outgoing presence is enriched with name and color.
 * @returns Cleanup function to unbind, or undefined if no setPresence is provided
 */
export function syncPresence(
  editor: LexicalEditor,
  keyBinding: KeyBinding,
  doc: Doc,
  presenceOptions?: syncLexicalWithDocPresenceOptions,
): (() => void) | undefined {
  const { setPresence: rawSetPresence, user } = presenceOptions ?? {};
  if (!rawSetPresence) return undefined;
  const presenceUser = resolvePresenceUser(user);

  let lastSelection: PresenceSelection | undefined;

  const setPresence = (selection: PresenceSelection | undefined) => {
    const nextSelection = selection
      ? { ...selection, name: presenceUser.name, color: presenceUser.color }
      : selection;

    if (areSelectionsEqual(lastSelection, nextSelection)) return;
    lastSelection = nextSelection;
    rawSetPresence(nextSelection);
  };

  const rootElement = editor.getRootElement();
  let cursorsContainer: HTMLElement | undefined;

  if (rootElement) {
    const parent = rootElement.parentElement;
    if (parent) {
      const parentStyle = window.getComputedStyle(parent);
      if (parentStyle.position === "static") {
        parent.style.position = "relative";
      }
      cursorsContainer = document.createElement("div");
      cursorsContainer.style.cssText =
        "position:absolute;top:0;left:0;right:0;bottom:0;pointer-events:none;overflow:hidden;";
      parent.appendChild(cursorsContainer);
    }
  }

  const binding: PresenceBinding = {
    editor,
    cursorsContainer,
    cursors: new Map(),
    keyBinding,
    doc,
  };

  const editorHasFocus = (): boolean => {
    const rootElement = editor.getRootElement();
    if (!rootElement) return false;
    return (
      rootElement.contains(document.activeElement) ||
      rootElement === document.activeElement
    );
  };

  const unregisterUpdateListener = editor.registerUpdateListener(
    ({ dirtyElements, dirtyLeaves, editorState }) => {
      if (dirtyElements.size > 0 || dirtyLeaves.size > 0) {
        // Existing remote selections need fresh DOM ranges after document changes,
        // even when their presence payload is unchanged.
        const currentBinding = bindingByEditor.get(editor);
        if (currentBinding?.lastPresence) {
          syncPresenceToSelection(binding, currentBinding.lastPresence);
        }
      }

      if (!editorHasFocus()) return;
      // Note: We have to re-render selections even if the Lexical
      // selection hasn't changed. For example, when pressing enter
      // at the beginning of a non-empty paragraph.
      editorState.read(
        () => syncSelectionToPresence(doc, keyBinding, setPresence),
        { editor },
      );
    },
  );

  // The lines of the text are in other places in an editor of another size.
  // An editor without a page (on a server, or in a test) has none.
  let resizeObserver: ResizeObserver | undefined;
  if (rootElement && typeof ResizeObserver !== "undefined") {
    resizeObserver = new ResizeObserver(() => {
      const { lastPresence } = bindingByEditor.get(editor) ?? {};
      if (lastPresence) syncPresenceToSelection(binding, lastPresence);
    });
    resizeObserver.observe(rootElement);
  }

  const unregisterFocusListener = editor.registerCommand(
    FOCUS_COMMAND,
    () => {
      editor
        .getEditorState()
        .read(() => syncSelectionToPresence(doc, keyBinding, setPresence), {
          editor,
        });
      return false;
    },
    COMMAND_PRIORITY_EDITOR,
  );

  const unregisterBlurListener = editor.registerCommand(
    BLUR_COMMAND,
    () => {
      if (!editorHasFocus()) setPresence(undefined);
      return false;
    },
    COMMAND_PRIORITY_EDITOR,
  );

  const handle: PresenceHandle = {
    updateRemoteCursors: (presence: Presence) => {
      syncPresenceToSelection(binding, presence);
    },
    cleanup: () => {
      resizeObserver?.disconnect();
      unregisterUpdateListener();
      unregisterFocusListener();
      unregisterBlurListener();
      for (const cursor of binding.cursors.values()) {
        destroyCursor(binding, cursor);
      }
      binding.cursors.clear();
      if (cursorsContainer?.parentElement) {
        cursorsContainer.parentElement.removeChild(cursorsContainer);
      }
      bindingByEditor.delete(editor);
    },
  };

  bindingByEditor.set(editor, { handle, lastPresence: undefined });
  return handle.cleanup;
}

function areSelectionsEqual(
  a: PresenceSelection | undefined,
  b: PresenceSelection | undefined,
): boolean {
  if (!a || !b) return a === b;

  return (
    arePointsEqual(a.anchor, b.anchor) &&
    arePointsEqual(a.focus, b.focus) &&
    a.name === b.name &&
    a.color === b.color
  );
}

function arePointsEqual(
  a: PresenceSelection["anchor"],
  b: PresenceSelection["anchor"],
): boolean {
  return (
    a.key === b.key &&
    a.offset === b.offset &&
    a.prev === b.prev &&
    a.next === b.next
  );
}
