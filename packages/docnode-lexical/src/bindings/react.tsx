"use client";

import { useEffect, useRef } from "react";
import { useLexicalComposerContext } from "@lexical/react/LexicalComposerContext";
import type { Doc } from "@docukit/docnode";
import type { LexicalEditor } from "lexical";
import { bindLexicalToDoc } from "../index.js";
import { updatePresence } from "../presence/index.js";
import type { PresenceSelection, PresenceUser } from "../types.js";
import type { Presence } from "../presence/types.js";
import type { KeptSelection } from "../syncDocNodeToLexical/transformSelection.js";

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
}: DocNodePluginProps) {
  const [editor] = useLexicalComposerContext();
  const previous = useRef<
    | {
        docId: string;
        editor: LexicalEditor;
        selection: KeptSelection | undefined;
      }
    | undefined
  >(undefined);

  useEffect(() => {
    const docId = doc.root.id;
    const last = previous.current;
    previous.current = undefined;
    const binding = bindLexicalToDoc(
      editor,
      doc,
      { setPresence, user },
      last?.docId === docId && last.editor === editor
        ? last.selection
        : undefined,
    );
    return () => {
      // DocSync can dispose the old document before React runs this cleanup.
      // The binding already saved the selection while the document was live.
      previous.current = { docId, editor, selection: binding.getSelection() };
      binding.unbind();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [editor, doc]);

  useEffect(() => {
    updatePresence(editor, presence ?? {});
  }, [editor, presence]);

  return null;
}
