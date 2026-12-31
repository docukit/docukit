/**
 * Presence sync for Lexical editor
 * Adapted from @lexical/yjs SyncCursors.ts
 * Copyright (c) Meta Platforms, Inc. and affiliates.
 * MIT License
 */

import {
  BLUR_COMMAND,
  COMMAND_PRIORITY_EDITOR,
  FOCUS_COMMAND,
  type LexicalEditor,
} from "lexical";
import type { Binding } from "../binding.js";
import { sameJson } from "../json.js";
import { $spotOf, selectionOf } from "../selection.js";
import type {
  PresenceSelection,
  syncLexicalWithDocPresenceOptions,
} from "../types.js";
import {
  createCursor,
  createCursorSelection,
  destroyCursor,
  updateCursor,
} from "./cursorRendering.js";
import { resolvePresenceUser } from "./resolvePresenceUser.js";
import type { Presence, PresenceBinding } from "./types.js";

type Shown = { show: (presence: Presence) => void; last: Presence | undefined };
const shownByEditor = new WeakMap<LexicalEditor, Shown>();

/**
 * Shows the cursors of the other people. Call it each time that one changes,
 * as in a React effect: with the same object it does nothing.
 */
export function updatePresence(editor: LexicalEditor, presence: Presence) {
  const shown = shownByEditor.get(editor);
  if (!shown || presence === shown.last) return;
  shown.last = presence;
  shown.show(presence);
}

/** Sends the selection of the user, and shows the ones of the others. */
export function syncPresence(
  binding: Binding,
  { setPresence, user }: syncLexicalWithDocPresenceOptions = {},
): () => void {
  if (!setPresence) return () => undefined;
  const { editor } = binding;
  const { name, color } = resolvePresenceUser(user);

  let last: PresenceSelection | undefined;
  const send = (isAway: boolean) => {
    const selection = isAway ? undefined : selectionOf(binding);
    const next = selection && { ...selection, name, color };
    if (sameJson(last, next)) return;
    last = next;
    setPresence(next);
  };

  const rootElement = editor.getRootElement();
  const cursorsContainer = addContainer(
    rootElement?.parentElement ?? undefined,
  );
  const cursors: PresenceBinding = {
    editor,
    cursorsContainer,
    cursors: new Map(),
  };
  const own: Shown = {
    last: undefined,
    show: (presence) => showCursors(cursors, presence, binding),
  };
  shownByEditor.set(editor, own);
  const showAgain = () => {
    if (own.last) own.show(own.last);
  };

  const hasFocus = () =>
    editor.getRootElement()?.contains(document.activeElement) ?? false;

  // The lines of the text are in other places in an editor of another size.
  // An editor without a page (on a server, or in a test) has none.
  let resizeObserver: ResizeObserver | undefined;
  if (rootElement && typeof ResizeObserver !== "undefined") {
    resizeObserver = new ResizeObserver(showAgain);
    resizeObserver.observe(rootElement);
  }
  const offs = [
    editor.registerUpdateListener(({ dirtyElements, dirtyLeaves }) => {
      if (dirtyElements.size + dirtyLeaves.size > 0) showAgain();
      if (hasFocus()) send(false);
    }),
    editor.registerCommand(
      FOCUS_COMMAND,
      () => {
        send(false);
        return false;
      },
      COMMAND_PRIORITY_EDITOR,
    ),
    editor.registerCommand(
      BLUR_COMMAND,
      () => {
        if (!hasFocus()) send(true);
        return false;
      },
      COMMAND_PRIORITY_EDITOR,
    ),
  ];
  return () => {
    for (const off of offs) off();
    resizeObserver?.disconnect();
    for (const cursor of cursors.cursors.values())
      destroyCursor(cursors, cursor);
    cursorsContainer?.remove();
    shownByEditor.delete(editor);
  };
}

/** The element that the cursors are in, over the editor. */
function addContainer(parent: HTMLElement | undefined) {
  if (!parent) return undefined;
  if (window.getComputedStyle(parent).position === "static")
    parent.style.position = "relative";
  const container = document.createElement("div");
  container.style.cssText =
    "position:absolute;top:0;left:0;right:0;bottom:0;pointer-events:none;overflow:hidden;";
  parent.appendChild(container);
  return container;
}

function showCursors(
  shown: PresenceBinding,
  presence: Presence,
  binding: Binding,
) {
  const { editor, cursors } = shown;
  const state = editor.getEditorState();
  for (const [id, own] of Object.entries(presence)) {
    if (!own) continue;
    // Each point by its letters: what a third person types before it does not
    // shift it until its owner sends it again.
    const [anchor, focus] = state.read(() => [
      $spotOf(own.anchor, false, binding),
      $spotOf(own.focus, false, binding),
    ]);
    // Its line has not arrived yet.
    if (!anchor || !focus) continue;
    let cursor = cursors.get(id);
    if (!cursor) {
      cursor = createCursor(own.name, own.color);
      cursors.set(id, cursor);
    }
    const selection =
      cursor.selection ??
      createCursorSelection(
        cursor,
        anchor.key,
        anchor.offset,
        focus.key,
        focus.offset,
      );
    Object.assign(selection.anchor, { key: anchor.key, offset: anchor.offset });
    Object.assign(selection.focus, { key: focus.key, offset: focus.offset });
    updateCursor(shown, cursor, selection, state._nodeMap);
  }
  for (const [id, cursor] of cursors) {
    if (presence[id]) continue;
    destroyCursor(shown, cursor);
    cursors.delete(id);
  }
}
