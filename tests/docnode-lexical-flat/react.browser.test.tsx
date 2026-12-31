import type { Doc } from "@docukit/docnode";
import { DocNodePlugin } from "@docukit/docnode-lexical-flat/react";
import type { Presence } from "@docukit/docnode-lexical-flat";
import { LexicalComposer } from "@lexical/react/LexicalComposer";
import { useLexicalComposerContext } from "@lexical/react/LexicalComposerContext";
import { ContentEditable } from "@lexical/react/LexicalContentEditable";
import { LexicalErrorBoundary } from "@lexical/react/LexicalErrorBoundary";
import { RichTextPlugin } from "@lexical/react/LexicalRichTextPlugin";
import {
  CONTROLLED_TEXT_INSERTION_COMMAND,
  INSERT_PARAGRAPH_COMMAND,
  type LexicalEditor,
} from "lexical";
import { StrictMode, useLayoutEffect } from "react";
import { describe, expect, test } from "vitest";
import { render } from "vitest-browser-react";
import {
  $line,
  $paragraphs,
  $select,
  createPeers,
  editAt,
  presenceOf,
  shownByAll,
  syncAll,
  typeAt,
  update,
} from "./utils.js";

type Props = { doc: Doc; presence?: Presence };

/** An app with an editor of the document `doc`. */
async function open(props: Props) {
  const editors: LexicalEditor[] = [];
  function GiveEditor() {
    const [editor] = useLexicalComposerContext();
    useLayoutEffect(() => void editors.push(editor), [editor]);
    return null;
  }
  const initialConfig = {
    namespace: "react",
    onError: (error: Error) => {
      throw error;
    },
  };
  const app = ({ doc, presence }: Props) => (
    <StrictMode>
      <LexicalComposer initialConfig={initialConfig}>
        <DocNodePlugin
          doc={doc}
          presence={presence}
          setPresence={presence && (() => undefined)}
        />
        <RichTextPlugin
          contentEditable={<ContentEditable aria-label="Editor" />}
          ErrorBoundary={LexicalErrorBoundary}
        />
        <GiveEditor />
      </LexicalComposer>
    </StrictMode>
  );
  const screen = await render(app(props));
  const textbox = screen.getByRole("textbox", { name: "Editor" });
  const editor = editors.at(-1);
  if (!editor) throw new Error("No editor");
  const updateNow = ($edit: () => void) =>
    editor.update($edit, { discrete: true });
  return {
    textbox,
    show: (next: Props) => screen.rerender(app(next)),
    lines: () =>
      [...textbox.element().querySelectorAll("p")].map((x) => x.textContent),
    select(marked: string) {
      editor.getRootElement()?.focus();
      updateNow(() => void $select(marked));
    },
    enter: () =>
      updateNow(() => {
        editor.dispatchCommand(INSERT_PARAGRAPH_COMMAND, undefined);
      }),
    type: (text: string) =>
      updateNow(() => {
        editor.dispatchCommand(CONTROLLED_TEXT_INSERTION_COMMAND, text);
      }),
  };
}

test("the plugin shows the document, and writes what the user types", async () => {
  const [ana] = createPeers(() => $paragraphs("hello"), { count: 1 });
  const editor = await open({ doc: ana!.doc });
  expect(editor.lines()).toStrictEqual(["hello"]);
  editor.select("hello|");
  editor.type("!");
  await expect.element(editor.textbox).toHaveTextContent("hello!");
  // The other editor of the same document has it too.
  expect(ana!.editor.read(() => $line("hello!").getTextContent())).toBe(
    "hello!",
  );
});

/**
 * The browser changes the page, and Lexical reads it from there. `userEvent`
 * takes up to 300 ms for each key when other test files run at the same time.
 */
async function press(command: "insertText" | "delete", text?: string) {
  if (!document.execCommand(command, false, text)) throw new Error(command);
  // Lexical writes it when the event ends.
  await Promise.resolve();
}

test("two people type in the page, at the same time", async () => {
  const peers = createPeers(() => $paragraphs("one", "two"));
  const [ana, bob] = peers;
  const editor = await open({ doc: ana!.doc });
  editor.select("one|\ntwo");
  await press("insertText", "s");
  editor.enter();
  await press("insertText", "and");
  await press("delete");
  typeAt(bob!, "one|\ntwo", "!");
  typeAt(bob!, "one!\ntwo|", "?");
  syncAll(peers);
  // The caret stays in the new line.
  await press("insertText", "t");
  syncAll(peers);
  const text = shownByAll(peers);
  expect(["p: ones!\np: ant\np: two?", "p: one!s\np: ant\np: two?"]).toContain(
    text,
  );
  expect(
    editor
      .lines()
      .map((line) => `p: ${line}`)
      .join("\n"),
  ).toBe(text);
});

// DocSync gives another document when the one that it had is old.
describe("in another document of the same id, the caret stays", () => {
  test.each([
    ["a|a", "|aa", "a", "aa!a"],
    ["ab|cd", "a[bc]d", "", "a!d"],
  ])("%s", async (caret, at, text, typed) => {
    const [ana, bob] = createPeers(() => $paragraphs(caret.replace("|", "")));
    const editor = await open({ doc: ana!.doc });
    editor.select(caret);
    editAt(bob!, at, (selection) => selection.insertText(text));
    ana!.doc.dispose();
    await editor.show({ doc: bob!.doc });
    expect(window.getSelection()?.anchorOffset).toBe(typed.indexOf("!"));
    editor.type("!");
    expect(editor.lines()).toStrictEqual([typed]);
  });

  test.each([
    { isMoved: false, expected: ["+first", "!", "last"] },
    { isMoved: true, expected: ["+first", "last", "!"] },
  ])("in an empty line (moved: $isMoved)", async ({ isMoved, expected }) => {
    const [ana, bob] = createPeers(() => $paragraphs("first", "", "last"));
    const editor = await open({ doc: ana!.doc });
    editor.select("first\n|\nlast");
    typeAt(bob!, "|first", "+");
    if (isMoved) update(bob!, () => void $line("last").insertAfter($line("")));
    ana!.doc.dispose();
    await editor.show({ doc: bob!.doc });
    editor.type("!");
    expect(editor.lines()).toStrictEqual(expected);
  });
});

test("another document has another text, and no caret of the one before", async () => {
  const [ana] = createPeers(() => $paragraphs("one"), { count: 1 });
  const editor = await open({ doc: ana!.doc });
  editor.select("on|e");
  const [bob] = createPeers(() => $paragraphs("two", "three"), { count: 1 });
  await editor.show({ doc: bob!.doc });
  expect(editor.lines()).toStrictEqual(["two", "three"]);
});

test("the plugin shows the cursors of the others", async () => {
  const peers = createPeers(() => $paragraphs("one two"), { isInPage: true });
  const [ana, ada] = peers;
  update(ada!, () => void $select("one [two]"));
  const { anchor, focus } = presenceOf(ada!);
  const presence = { ada: { anchor, focus, name: "Ada", color: "#000000" } };
  const editor = await open({ doc: ana!.doc, presence: {} });
  const page = editor.textbox.element().parentElement!;
  expect(page.textContent).not.toContain("Ada");
  await editor.show({ doc: ana!.doc, presence });
  expect(page.textContent).toContain("Ada");
});
