import type { Doc } from "@docukit/docnode";
import { _INTERNAL_isChanging as isChanging } from "@docukit/docnode/internal";
import {
  $addUpdateTag,
  $getRoot,
  $hasUpdateTag,
  COLLABORATION_TAG,
  COMMAND_PRIORITY_BEFORE_CRITICAL,
  INTERNAL_registerNodeStructure,
  SELECTION_CHANGE_COMMAND,
  type EditorState,
  type LexicalEditor,
} from "lexical";
import { Binding } from "./binding.js";
import { SKIP_UNDO_TAG } from "./constants.js";
import { $keep, $kept, $restore } from "./selection.js";
import { Dirt } from "./show/dirt.js";
import { $planOf, $showDocument, $showPlan } from "./show/show.js";
import type { EditorUpdate } from "./write/segments.js";
import { $write } from "./write/write.js";

/**
 * Keeps an editor and a document the same. What the user does is written in the
 * document (`write`), and what other people do is shown (`show`).
 *
 * An app of an older version can be without what a new one wrote:
 * - `onMissing`: it does not have the class of some nodes. The editor shows the
 *   rest, and what the user does is not written any more: it would delete them.
 * - `onNotShown`: a class throws. Lexical shows nothing of that change.
 */
export function sync(
  editor: LexicalEditor,
  doc: Doc,
  onMissing: (types: ReadonlySet<string>) => void,
  onNotShown: () => void,
) {
  const binding = new Binding(editor, doc);
  let dirt = new Dirt(binding);
  let isWriting = false;
  let isOn = true;
  let isLater = false;
  let isQueued = false;
  let isTold = false;
  /** Puts another selection than the one of before with the next change. */
  let $select: (() => void) | undefined;

  const tellMissing = () => {
    if (isTold || !isOn || binding.missing.size === 0) return;
    isTold = true;
    onMissing(binding.missing);
  };

  /** Shows something of the document: it is not an edit of the user. */
  const update = ($show: () => void) => {
    editor.update(
      () => {
        $addUpdateTag(COLLABORATION_TAG);
        try {
          $show();
        } catch (error) {
          onNotShown();
          throw error;
        }
      },
      // Without transforms: the document has what the ones of its authors did,
      // and the editor shows the document.
      { discrete: true, skipTransforms: true },
    );
    // Lexical does it once the update that this one is in ends.
    if (editor._updating) queueMicrotask(tellMissing);
    else tellMissing();
  };

  /** What is left to show, which waits until the user composes a letter. */
  const wait = (rest: Dirt) => {
    dirt = rest;
    dirt.waitsFor = editor._compositionKey ?? undefined;
  };
  const isWaiting = () =>
    dirt.isEmpty ||
    (dirt.waitsFor !== undefined && dirt.waitsFor === editor._compositionKey);

  const $showChanges = () => {
    const kept = $kept(binding);
    const plan = $planOf(dirt, binding);
    $showPlan(plan, binding);
    wait(plan.rest);
    if ($select) $select();
    else if (kept) $restore(kept, binding);
    $select = undefined;
  };

  /**
   * Shows what changed in the document. Lexical puts together all the updates
   * that it did not commit yet, and an edit of the user among them would be
   * taken for one of the document: then it is shown after that one.
   */
  const show = () => {
    // It is shown once what the user did is in the document.
    if (edits.length > 0) return;
    if (isWaiting() && !$select) return;
    if (editor._dirtyType !== 0) return later();
    if (!editor._updating) return update($showChanges);
    if (isQueued) return;
    isQueued = true;
    // An error of that update discards this one.
    later();
    editor.update(() => {
      isQueued = false;
      if (editor._dirtyType !== 0 || editor._updates.length > 0) later();
      else update($showChanges);
    });
  };
  const later = () => {
    if (isLater) return;
    isLater = true;
    queueMicrotask(() => {
      isLater = false;
      isQueued = false;
      // Else the listener of that update does it.
      if (isOn && editor._dirtyType === 0) show();
    });
  };

  /** What the user did that is not in the document yet. */
  const edits: { change: EditorUpdate; skipUndo: boolean }[] = [];
  const writeAll = () => {
    const [edit] = edits;
    if (!edit) return;
    try {
      write(edit.change, edit.skipUndo);
    } finally {
      edits.shift();
      writeAll();
    }
  };
  /**
   * An app can change the editor when it shows what another person did, and a
   * listener of the document cannot change it.
   */
  const writeLater = () => {
    if (edits.length > 1) return;
    queueMicrotask(() => {
      if (!isOn) return;
      writeAll();
      keep(editor.getEditorState());
      show();
    });
  };

  const write = (change: EditorUpdate, skipUndo: boolean) => {
    const { state } = change;
    const isBehind = !dirt.isEmpty;
    let lines: ReturnType<typeof $write> = [];
    const run = () => {
      lines = state.read(() => $write(binding, change, isBehind), { editor });
    };
    isWriting = true;
    try {
      if (skipUndo) doc.forceCommit(run, { skipUndo });
      else {
        run();
        doc.forceCommit();
      }
    } finally {
      isWriting = false;
    }
    for (const { name, isMoved } of lines) dirt.addLine(name, isMoved);
    state.read(
      () => {
        const plan = $planOf(dirt, binding);
        try {
          $showPlan(plan, binding);
          wait(plan.rest);
        } catch {
          // Nearly always the editor shows it all already. Else `show` writes it.
        }
      },
      { editor },
    );
  };

  const wasRecording = editor._recordTextEdits;
  editor._recordTextEdits = true;
  const offs = [
    () => {
      editor._recordTextEdits = wasRecording;
    },
    INTERNAL_registerNodeStructure(editor),
    // Lexical says that a selection moved in one more update inside of the one
    // that moved it, and that one runs the transforms, unless an update without
    // them is in it.
    editor.registerCommand(
      SELECTION_CHANGE_COMMAND,
      () => {
        if ($hasUpdateTag(COLLABORATION_TAG))
          editor.update(() => undefined, { skipTransforms: true });
        return false;
      },
      COMMAND_PRIORITY_BEFORE_CRITICAL,
    ),
  ];
  const keep = (state: EditorState) => {
    binding.kept = state.read(() => $keep(binding), { editor });
  };

  return {
    binding,
    /** Shows the document, and starts. `$select` puts the selection. */
    start($select?: () => void) {
      update(() => {
        const root = $getRoot();
        root.clear();
        $showDocument(root, binding);
        $select?.();
      });
      if (!isOn) return;
      keep(editor.getEditorState());
      offs.push(
        editor.registerUpdateListener(
          ({
            editorState,
            prevEditorState,
            dirtyElements,
            dirtyLeaves,
            tags,
          }) => {
            const isEdit =
              !tags.has(COLLABORATION_TAG) &&
              dirtyElements.size + dirtyLeaves.size > 0;
            if (isEdit && binding.missing.size === 0) {
              const change = {
                editor,
                prevState: prevEditorState,
                state: editorState,
                dirtyElements,
                dirtyLeaves,
              };
              edits.push({ change, skipUndo: tags.has(SKIP_UNDO_TAG) });
              if (isChanging(doc)) writeLater();
              else writeAll();
            }
            keep(editorState);
            if (edits.length > 0) return;
            for (const key of [...dirtyElements.keys(), ...dirtyLeaves])
              if (!editorState._nodeMap.has(key)) binding.forget(key);
            show();
          },
        ),
        doc.onChange((event) => {
          dirt.collect(event);
          if (!isWriting) show();
        }),
      );
    },
    stop: () => {
      isOn = false;
      for (const off of offs.splice(0)) off();
      if (!isChanging(doc)) writeAll();
    },
    isOn: () => isOn,
    /** Whether the user is changing the document now. */
    isWriting: () => isWriting,
    /** Puts a selection once the editor shows the document. */
    select: (select: () => void) => {
      $select = select;
      show();
    },
  };
}
