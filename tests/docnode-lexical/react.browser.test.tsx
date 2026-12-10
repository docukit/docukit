import type { Doc } from "@docukit/docnode";
import { DocNodePlugin } from "@docukit/docnode-lexical/react";
import { LexicalComposer } from "@lexical/react/LexicalComposer";
import { useLexicalComposerContext } from "@lexical/react/LexicalComposerContext";
import { ContentEditable } from "@lexical/react/LexicalContentEditable";
import { LexicalErrorBoundary } from "@lexical/react/LexicalErrorBoundary";
import { RichTextPlugin } from "@lexical/react/LexicalRichTextPlugin";
import {
  $getRoot,
  $isTextNode,
  CONTROLLED_TEXT_INSERTION_COMMAND,
  type LexicalEditor,
} from "lexical";
import { useLayoutEffect } from "react";
import { expect, test } from "vitest";
import { render } from "vitest-browser-react";
import { createParagraphPeers, editAt } from "./utils.js";

function CaptureEditor({
  onEditor,
}: {
  onEditor: (editor: LexicalEditor) => void;
}) {
  const [editor] = useLexicalComposerContext();
  useLayoutEffect(() => onEditor(editor), [editor, onEditor]);
  return null;
}

async function mountEditor(doc: Doc) {
  let editor: LexicalEditor | undefined;
  const onEditor = (instance: LexicalEditor) => {
    editor = instance;
  };
  const view = (currentDoc: Doc) => (
    <LexicalComposer
      initialConfig={{
        namespace: "replace-doc",
        onError: (error) => {
          throw error;
        },
      }}
    >
      <DocNodePlugin doc={currentDoc} />
      <RichTextPlugin
        contentEditable={<ContentEditable aria-label="Editor" />}
        ErrorBoundary={LexicalErrorBoundary}
      />
      <CaptureEditor onEditor={onEditor} />
    </LexicalComposer>
  );
  const screen = await render(view(doc));
  const textbox = screen.getByRole("textbox", { name: "Editor" });
  if (!editor) throw new Error("Missing editor");
  const instance = editor;
  return {
    textbox,
    replace: (next: Doc) => screen.rerender(view(next)),
    placeCaret(offset: number) {
      instance.getRootElement()?.focus();
      instance.update(
        () => {
          const text = $getRoot().getFirstDescendant();
          if (!$isTextNode(text)) throw new Error("Missing text");
          text.select(offset, offset);
        },
        { discrete: true },
      );
    },
    type(text: string) {
      instance.update(
        () => {
          instance.dispatchCommand(CONTROLLED_TEXT_INSERTION_COMMAND, text);
        },
        { discrete: true },
      );
    },
  };
}

test.each([
  { before: "aa", offset: 1, edit: "|aa", insert: "a", afterTyping: "aa!a" },
  { before: "abcd", offset: 2, edit: "a[bc]d", insert: "", afterTyping: "a!d" },
])(
  "typing stays at the caret after replacing a live document ($before)",
  async ({ before, offset, edit, insert, afterTyping }) => {
    const [original, replacement] = createParagraphPeers([before]);
    if (!original || !replacement) throw new Error("Missing replicas");
    const editor = await mountEditor(original.doc);
    editor.placeCaret(offset);

    editAt(replacement, edit, (selection) => selection.insertText(insert));
    original.doc.dispose();
    await editor.replace(replacement.doc);
    expect(window.getSelection()?.anchorOffset).toBe(afterTyping.indexOf("!"));
    editor.type("!");

    await expect.element(editor.textbox).toHaveTextContent(afterTyping);
  },
);
