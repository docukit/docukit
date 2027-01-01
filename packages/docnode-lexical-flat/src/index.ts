import type { Doc } from "@docukit/docnode";
import { _INTERNAL_isChanging as isChanging } from "@docukit/docnode/internal";
import type { LexicalEditor } from "lexical";
import { syncPresence } from "./presence/index.js";
import { $selectAgain, type Kept } from "./selection.js";
import { sync } from "./sync.js";
import type { syncLexicalWithDocPresenceOptions } from "./types.js";
import { setUpUndo } from "./undo.js";

/**
 * Sync Lexical and DocNode. Returns a cleanup function to unbind.
 * Create or load the document with `createLexicalDocNodeConfig({ mode })`.
 */
export function syncLexicalWithDoc(
  editor: LexicalEditor,
  doc: Doc,
  options?: syncLexicalWithDocPresenceOptions,
): () => void {
  return bindLexicalToDoc(editor, doc, options).unbind;
}

/** `previous`: the selection that the editor had with a copy of the document. */
export function bindLexicalToDoc(
  editor: LexicalEditor,
  doc: Doc,
  options?: syncLexicalWithDocPresenceOptions,
  previous?: Kept,
) {
  // What the editor shows is not the document once this app cannot show a node of
  // it, and an edit there would delete that node for everyone. So the editor is
  // read-only until it is bound again.
  let wasEditable: boolean | undefined;
  let stopUndo: (() => void) | undefined;
  const lock = () => {
    stopUndo?.();
    stopUndo = undefined;
    wasEditable ??= editor.isEditable();
    editor.setEditable(false);
  };
  const offs: (() => void)[] = [() => stopUndo?.()];
  const stop = () => {
    for (const off of offs.splice(0).reverse()) off();
  };
  const unbind = () => {
    stop();
    if (wasEditable) editor.setEditable(true);
    wasEditable = undefined;
  };
  const own = sync(
    editor,
    doc,
    (types) => {
      lock();
      editor._onError(
        new Error(
          "This app does not have these nodes of the document: " +
            `${[...types].join(", ")}. The editor shows the rest, read-only.`,
        ),
      );
    },
    () => {
      lock();
      stop();
    },
  );
  offs.push(own.stop);
  const { binding } = own;
  const getSelection = () => binding.kept;
  // A document that was just loaded takes what comes next as a part of the load,
  // which has no undo.
  if (!isChanging(doc)) doc.forceCommit();
  try {
    own.start(previous && (() => $selectAgain(previous, binding)));
  } catch (error) {
    // An `onError` that throws: no one gets `unbind`.
    unbind();
    throw error;
  }
  if (own.isOn()) offs.push(syncPresence(binding, options));
  if (wasEditable === undefined) stopUndo = setUpUndo(editor, doc, own);
  return { getSelection, unbind };
}
