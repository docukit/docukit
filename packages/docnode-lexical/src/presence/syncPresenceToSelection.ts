import {
  createCursor,
  createCursorSelection,
  destroyCursor,
  updateCursor,
} from "./cursorRendering.js";
import { $presencePointOf } from "../letterSelection.js";
import type { PresenceSelection } from "../types.js";
import type { Presence, PresenceBinding } from "./types.js";

/**
 * Takes incoming presence from other users, maps their DocNode IDs to local
 * Lexical keys, and creates/updates/removes the cursor DOM for each remote user.
 */
export function syncPresenceToSelection(
  binding: PresenceBinding,
  presence: Presence,
): void {
  const { editor, cursors, keyBinding, doc } = binding;
  const editorState = editor.getEditorState();
  const nodeMap = editorState._nodeMap;
  const visitedUserIds = new Set<string>();

  // Each point by its letters, so that a third person who types before it
  // does not shift it until its owner sends it again; else (a point that is
  // not in a text, or whose letters are gone or not here yet) by its
  // DocNode and offset.
  const pointOf = (point: PresenceSelection["anchor"]) =>
    editorState.read(() => $presencePointOf(point, doc, keyBinding)) ?? {
      key: keyBinding.docNodeIdToLexicalKey.get(point.key),
      offset: point.offset,
    };

  for (const [userId, userPresence] of Object.entries(presence)) {
    if (!userPresence) continue;

    visitedUserIds.add(userId);

    const { name, color } = userPresence;
    // Convert DocNode IDs and letters to local Lexical keys
    const anchor = pointOf(userPresence.anchor);
    const focus = pointOf(userPresence.focus);
    const anchorLexicalKey = anchor.key;
    const focusLexicalKey = focus.key;

    if (!anchorLexicalKey || !focusLexicalKey) {
      // Node not yet mapped in this editor, skip this cursor
      continue;
    }

    let cursor = cursors.get(userId);

    if (!cursor) {
      cursor = createCursor(name, color);
      cursors.set(userId, cursor);
    }

    let selection = cursor.selection;
    if (!selection) {
      selection = createCursorSelection(
        cursor,
        anchorLexicalKey,
        anchor.offset,
        focusLexicalKey,
        focus.offset,
      );
    } else {
      // Update existing selection with converted keys
      selection.anchor.key = anchorLexicalKey;
      selection.anchor.offset = anchor.offset;
      selection.focus.key = focusLexicalKey;
      selection.focus.offset = focus.offset;
    }

    updateCursor(binding, cursor, selection, nodeMap);
  }

  // Clean up cursors for users no longer in presence
  for (const [userId, cursor] of cursors) {
    if (!visitedUserIds.has(userId)) {
      destroyCursor(binding, cursor);
      cursors.delete(userId);
    }
  }
}
