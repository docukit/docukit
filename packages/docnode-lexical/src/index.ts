import { type Doc } from "@docukit/docnode";
import { type LexicalEditor } from "lexical";
import { bindLexicalToDoc } from "./bindLexicalToDoc.js";
import type { syncLexicalWithDocPresenceOptions } from "./types.js";

/**
 * Sync Lexical and DocNode. Returns a cleanup function to unbind.
 */
export function syncLexicalWithDoc(
  editor: LexicalEditor,
  doc: Doc,
  options?: syncLexicalWithDocPresenceOptions,
): () => void {
  return bindLexicalToDoc(editor, doc, options).unbind;
}
