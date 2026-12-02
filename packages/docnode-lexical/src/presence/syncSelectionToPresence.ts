import type { Doc } from "@docukit/docnode";
import { $getSelection, $isRangeSelection } from "lexical";
import { $presencePoint } from "../letterSelection.js";
import type { KeyBinding, PresenceSelection } from "../types.js";

/**
 * Reads the current editor selection, maps it to DocNode IDs and to the
 * letters around each point (with `doc`, see `PresenceSelection`), and sends
 * it to the presence channel so other clients can show this user's cursor.
 */
export function syncSelectionToPresence(
  doc: Doc | undefined,
  keyBinding: KeyBinding,
  setPresence: (selection: PresenceSelection | undefined) => void,
): void {
  const selection = $getSelection();

  if (!$isRangeSelection(selection)) {
    // TODO: handle node selection
    setPresence(undefined);
    return;
  }

  // DocNode IDs for cross-client compatibility. A node not yet mapped (e.g.,
  // newly created) is skipped.
  const anchor = $presencePoint(selection.anchor, doc, keyBinding);
  const focus = $presencePoint(selection.focus, doc, keyBinding);
  setPresence(anchor && focus && { anchor, focus });
}
