import { syncLexicalWithDoc } from "@docukit/docnode-lexical";
import {
  $createListItemNode,
  $createListNode,
  $isListNode,
} from "@lexical/list";
import {
  $create,
  $createParagraphNode,
  $createTextNode,
  $getRoot,
  $getSelection,
  $isRangeSelection,
  createEditor,
  DecoratorNode,
  REDO_COMMAND,
  UNDO_COMMAND,
  type RangeSelection,
} from "lexical";
import { describe, expect, test } from "vitest";

import {
  createLexicalDoc,
  createParagraphPeers,
  createPeers,
  editAt,
  markedTextOf,
  select,
  sync,
  syncAsOne,
  update,
  type Peer,
} from "../utils.js";

// The selection of a person while another one edits: each point is kept by
// the letters around it (see `letterSelection.ts`), not by its offset.

/** An icon in a line: a node with no text. */
class IconNode extends DecoratorNode<undefined> {
  override $config() {
    return this.config("icon", { extends: DecoratorNode });
  }
}

/**
 * `a` selects what `selection` marks (see `markedTextOf`), `b` selects what
 * `at` marks and runs `edit` there, and `a` gets it. Returns `a`'s text
 * with its selection marked.
 */
function afterRemoteEdit(
  selection: string,
  at: string,
  edit: (selection: RangeSelection) => void,
) {
  const texts = selection.replace(/[|[\]]/g, "").split("\n");
  const [a, b] = createParagraphPeers(texts);
  select(a!, selection);
  editAt(b!, at, edit);
  sync([a!, b!]);
  return markedTextOf(a!);
}

const type =
  (text: string) =>
  (selection: RangeSelection): void =>
    selection.insertText(text);
/** Backspace at the start of a paragraph (in the middle it needs a DOM). */
const backspace = (selection: RangeSelection) =>
  selection.deleteCharacter(true);
const remove = (selection: RangeSelection) => selection.removeText();
const enter = (selection: RangeSelection) => selection.insertParagraph();
const bold = (selection: RangeSelection) => selection.formatText("bold");

describe("a caret, while another person", () => {
  test.each([
    ["types the same letter before the letter before it", "|aa", "aa|a"],
    ["types the same letter right at it", "a|a", "a|aa"],
    ["types the same letter after the letter after it", "aa|", "a|aa"],
  ])("%s", (_, at, expected) => {
    expect(afterRemoteEdit("a|a", at, type("a"))).toBe(expected);
  });

  test("types before it in its paragraph", () => {
    expect(afterRemoteEdit("Hello wor|ld", "|Hello", type("Oh, "))).toBe(
      "Oh, Hello wor|ld",
    );
  });

  test("types before it and after it, in one change", () => {
    // A diff of the old and the new text sees one change around the caret.
    const [a, b] = createParagraphPeers(["Hello world"]);
    select(a!, "Hello wor|ld");
    editAt(b!, "Hello world|", type("!"));
    editAt(b!, "|Hello world!", type("Oh, "));
    syncAsOne(b!, a!);
    expect(markedTextOf(a!)).toBe("Oh, Hello wor|ld!");
  });

  test("deletes the letter before it", () => {
    expect(afterRemoteEdit("ab|c", "a[b]c", remove)).toBe("a|c");
  });

  test("replaces the letter before it", () => {
    expect(afterRemoteEdit("ab|c", "a[b]c", type("xy"))).toBe("axy|c");
  });

  test("deletes the letters on both sides of it", () => {
    expect(afterRemoteEdit("ab|cd", "a[bc]d", remove)).toBe("a|d");
  });

  test.each([
    ["before it", "He|llo", "He\nl|lo"],
    ["right at it", "Hel|lo", "Hel|\nlo"],
    ["after it", "Hell|o", "Hel|l\no"],
  ])("presses Enter %s", (_, at, expected) => {
    expect(afterRemoteEdit("Hel|lo", at, enter)).toBe(expected);
  });

  test("deletes all the text of its line", () => {
    expect(
      afterRemoteEdit("Hello\nwor|ld\nend", "Hello\n[world]\nend", remove),
    ).toBe("Hello\n|\nend");
  });

  test("deletes its list item: it goes to the next one, not to the list", () => {
    const [a, b] = createPeers(() => {
      const items = ["abc", ""].map((text) =>
        $createListItemNode().append($createTextNode(text)),
      );
      $getRoot().append(
        $createListNode("bullet").append(...items),
        $createParagraphNode().append($createTextNode("end")),
      );
    });
    update(a!, () => void $getRoot().getAllTextNodes()[0]?.select(2, 2));
    update(b!, () => {
      const list = $getRoot().getFirstChild();
      if ($isListNode(list)) list.getFirstChild()?.remove();
    });
    sync([a!, b!]);
    update(a!, () => {
      const selection = $getSelection();
      if ($isRangeSelection(selection)) selection.insertText("x");
    });
    expect(markedTextOf(a!)).toBe("x|\nend");
  });

  test("joins its paragraph to the one before", () => {
    expect(afterRemoteEdit("Hello\nWo|rld", "Hello\n|World", backspace)).toBe(
      "HelloWo|rld",
    );
  });

  test("makes the letters around it bold", () => {
    expect(afterRemoteEdit("Hel|lo", "H[ell]o", bold)).toBe("Hel|lo");
  });

  test("makes the letters before it bold, and types after them", () => {
    const [a, b] = createParagraphPeers(["Hello"]);
    select(a!, "Hel|lo");
    editAt(b!, "[Hel]lo", bold);
    editAt(b!, "Hel|lo", type("p"));
    sync([a!, b!]);
    expect(markedTextOf(a!)).toBe("Hel|plo");
  });
});

describe("a range, while another person", () => {
  test("types before and inside it", () => {
    const [a, b] = createParagraphPeers(["Hello world"]);
    select(a!, "He[llo wo]rld");
    editAt(b!, "|Hello world", type("1"));
    editAt(b!, "1Hello |world", type("2"));
    sync([a!, b!]);
    expect(markedTextOf(a!)).toBe("1He[llo 2wo]rld");
  });

  // Else it grows, and its owner deletes what the other person typed.
  test.each([
    ["types right before it", "He|llo", type("x"), "Hex[ll]o", "Hex]ll[o"],
    ["types right after it", "Hell|o", type("x"), "He[ll]xo", "He]ll[xo"],
    ["presses Enter before it", "He|llo", enter, "He\n[ll]o", "He\n]ll[o"],
    ["presses Enter after it", "Hell|o", enter, "He[ll]\no", "He]ll[\no"],
  ])("%s: it does not grow", (_, at, edit, forward, backward) => {
    expect(afterRemoteEdit("He[ll]o", at, edit)).toBe(forward);
    expect(afterRemoteEdit("He]ll[o", at, edit)).toBe(backward);
  });

  test("replaces letters at its edges: the new ones are in it", () => {
    expect(afterRemoteEdit("He[ll]o", "He[l]lo", type("x"))).toBe("He[xl]o");
    expect(afterRemoteEdit("He[ll]o", "Hel[l]o", type("x"))).toBe("He[lx]o");
  });

  test("keeps its direction", () => {
    expect(afterRemoteEdit("He]ll[o", "|Hello", type("x"))).toBe("xHe]ll[o");
  });

  test("spans paragraphs that another person splits and joins", () => {
    const [a, b] = createParagraphPeers(["Item one.", "Item two."]);
    select(a!, "Item [one.\nItem t]wo.");
    editAt(b!, "Item one.\nIt|em two.", enter);
    sync([a!, b!]);
    expect(markedTextOf(a!)).toBe("Item [one.\nIt\nem t]wo.");
    editAt(b!, "Item one.\nIt\n|em two.", backspace);
    editAt(b!, "Item one.\n|Item two.", backspace);
    sync([a!, b!]);
    expect(markedTextOf(a!)).toBe("Item [one.Item t]wo.");
  });

  test("deletes it and more around it", () => {
    expect(afterRemoteEdit("a[bc]d", "[abcd]", type("x"))).toBe("|x");
  });
});

test.each([
  ["a caret", "abc|\nend", "x|\nend"],
  ["the start of a range", "a[bc\ne]nd", "x|nd"],
  ["the end of a range", "start\na[b]c", "start\nx|"],
])(
  "%s stays between the icons of a line that is emptied",
  (_, at, expected) => {
    const lines = at.replace(/[|[\]]/g, "").split("\n");
    const [a, b] = createPeers(
      () => {
        for (const line of lines)
          $getRoot().append(
            $createParagraphNode().append(
              $create(IconNode),
              $createTextNode(line),
              $create(IconNode),
            ),
          );
      },
      2,
      [IconNode],
    );
    const iconsOf = (peer: Peer) =>
      peer.editor.getEditorState().read(() =>
        $getRoot()
          .getAllTextNodes()
          .flatMap((text) => [text.getPreviousSibling(), text.getNextSibling()])
          .map((node) => node instanceof IconNode),
      );
    select(a!, at);
    update(b!, () => {
      for (const text of $getRoot().getAllTextNodes())
        if (text.getTextContent().startsWith("a")) text.remove();
    });
    sync([a!, b!]);
    update(a!, () => {
      const selection = $getSelection();
      if ($isRangeSelection(selection)) selection.insertText("x");
    });
    expect(markedTextOf(a!)).toBe(expected);
    expect(iconsOf(a!)).not.toContain(false);
  },
);

test("an empty paragraph keeps its caret while another person types in it", () => {
  const [a, b] = createParagraphPeers(["Hello", ""]);
  select(a!, "Hello\n|");
  editAt(b!, "Hello\n|", type("x"));
  sync([a!, b!]);
  expect(markedTextOf(a!)).toBe("Hello\n|x");
  expect(
    a!.editor.getEditorState().read(() => $getRoot().getTextContent()),
  ).toBe("Hello\n\nx");
});

describe("undo and redo, after another person typed before the selection", () => {
  test("put back the selection by its letters", () => {
    const [a, b] = createParagraphPeers(["Hello"], 2, { undo: true });
    select(a!, "He[ll]o");
    editAt(a!, "He[ll]o", type("X"));
    sync([a!, b!]);
    editAt(b!, "|HeXo", type("Oh "));
    sync([a!, b!]);
    expect(markedTextOf(a!)).toBe("Oh HeX|o");
    a!.editor.dispatchCommand(UNDO_COMMAND, undefined);
    expect(markedTextOf(a!)).toBe("Oh He[ll]o");
    a!.editor.dispatchCommand(REDO_COMMAND, undefined);
    expect(markedTextOf(a!)).toBe("Oh HeX|o");
  });
});

test("an editor without a page can have presence", () => {
  const editor = createEditor();
  const unbind = syncLexicalWithDoc(editor, createLexicalDoc(), {
    setPresence: () => undefined,
  });
  expect(unbind).toBeTypeOf("function");
});
