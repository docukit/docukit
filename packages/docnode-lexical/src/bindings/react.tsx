"use client";

import { useEffect } from "react";
import { useLexicalComposerContext } from "@lexical/react/LexicalComposerContext";
import type { Doc } from "@docukit/docnode";
import { syncLexicalWithDoc } from "../index.js";
import { updatePresence } from "../presence/index.js";
import type {
  ExcludedProperties,
  PresenceSelection,
  PresenceUser,
} from "../types.js";
import type { Presence } from "../presence/types.js";

export type DocNodePluginProps = {
  doc: Doc;
  presence?: Presence | undefined;
  setPresence?:
    | ((selection: PresenceSelection | undefined) => void)
    | undefined;
  /**
   * User information to attach to presence data.
   * Missing name falls back to "Anonymous"; missing color uses the name or a random curated color.
   */
  user?: PresenceUser | undefined;
  /** Props that each replica keeps for itself (see `syncLexicalWithDoc`). */
  excludedProperties?: ExcludedProperties | undefined;
};

/**
 * Lexical plugin that syncs a DocNode document with the editor.
 * Optionally handles presence (collaborative cursors) if setPresence is provided.
 *
 * Binding runs only when `editor` or `doc` change (by reference), so the cursor is not
 * reset on parent re-renders. Pass stable setPresence/user (e.g. useCallback/useMemo) or
 * key the editor when they change.
 *
 * @example
 * ```tsx
 * import { DocNodePlugin } from "@docukit/docnode-lexical/react";
 *
 * function Editor({ doc, presence, setPresence }) {
 *   return (
 *     <LexicalComposer initialConfig={config}>
 *       <DocNodePlugin doc={doc} presence={presence} setPresence={setPresence} />
 *       <RichTextPlugin ... />
 *     </LexicalComposer>
 *   );
 * }
 * ```
 */
export function DocNodePlugin({
  doc,
  presence,
  setPresence,
  user,
  excludedProperties,
}: DocNodePluginProps) {
  const [editor] = useLexicalComposerContext();

  useEffect(() => {
    return syncLexicalWithDoc(editor, doc, {
      setPresence,
      user,
      excludedProperties,
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [editor, doc]);

  useEffect(() => {
    updatePresence(editor, presence ?? {});
  }, [editor, presence]);

  return null;
}
