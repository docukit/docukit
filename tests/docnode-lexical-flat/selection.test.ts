import { syncLexicalWithDoc } from "@docukit/docnode-lexical-flat";
import {
  $create,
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
  $item,
  $line,
  $list,
  $paragraph,
  $paragraphs,
  $select,
  $table,
  createPeers,
  editAt,
  selected,
  shownByAll,
  syncAll,
  typeAt,
  typeKeys,
  update,
  type Peer,
} from "./utils.js";

// The selection of a person while another one edits: each point is kept by the
// letters around it (see `selection.ts`), not by its offset.

const select = (peer: Peer, marked: string) =>
  update(peer, () => void $select(marked));

/**
 * `ana` selects what `selection` marks, `bob` selects what `at` marks and does
 * `$edit` there, and `ana` gets it. Returns the text of `ana`, with what is
 * selected marked.
 */
function afterRemoteEdit(
  selection: string,
  at: string,
  $edit: (selection: RangeSelection) => void,
) {
  const texts = selection.replace(/[|[\]]/g, "").split("\n");
  const peers = createPeers(() => $paragraphs(...texts));
  const [ana, bob] = peers;
  select(ana!, selection);
  editAt(bob!, at, $edit);
  syncAll(peers);
  shownByAll(peers);
  return selected(ana!);
}

const type = (text: string) => (selection: RangeSelection) =>
  selection.insertText(text);
/** Backspace at the start of a line (in the middle it needs a page). */
const backspace = (selection: RangeSelection) =>
  selection.deleteCharacter(true);
const remove = (selection: RangeSelection) => selection.removeText();
const enter = (selection: RangeSelection) => void selection.insertParagraph();
const bold = (selection: RangeSelection) => selection.formatText("bold");

describe("a caret, while another person", () => {
  test.each([
    ["types the same letter before the letter before it", "|aa", "aa|a"],
    ["types the same letter right at it", "a|a", "a|aa"],
    ["types the same letter after the letter after it", "aa|", "a|aa"],
  ])("%s", (_, at, expected) => {
    expect(afterRemoteEdit("a|a", at, type("a"))).toBe(expected);
  });

  test("types before it in its line", () => {
    expect(afterRemoteEdit("Hello wor|ld", "|Hello world", type("Oh, "))).toBe(
      "Oh, Hello wor|ld",
    );
  });

  test("types before it and after it, in one change", () => {
    const peers = createPeers(() => $paragraphs("Hello world"));
    const [ana, bob] = peers;
    select(ana!, "Hello wor|ld");
    typeAt(bob!, "Hello world|", "!");
    typeAt(bob!, "|Hello world!", "Oh, ");
    syncAll(peers);
    expect(selected(ana!)).toBe("Oh, Hello wor|ld!");
  });

  test.each<[string, string, string, typeof bold, string]>([
    ["deletes the letter before it", "ab|c", "a[b]c", remove, "a|c"],
    ["replaces the letter before it", "ab|c", "a[b]c", type("xy"), "axy|c"],
    ["deletes the letters around it", "ab|cd", "a[bc]d", remove, "a|d"],
    ["presses Enter before it", "Hel|lo", "He|llo", enter, "He\nl|lo"],
    ["presses Enter right at it", "Hel|lo", "Hel|lo", enter, "Hel|\nlo"],
    ["presses Enter after it", "Hel|lo", "Hell|o", enter, "Hel|l\no"],
    [
      "deletes all the text of its line",
      "Hello\nwor|ld\nend",
      "Hello\n[world]\nend",
      remove,
      "Hello\n|\nend",
    ],
    [
      "joins its line to the one before",
      "Hello\nWo|rld",
      "Hello\n|World",
      backspace,
      "HelloWo|rld",
    ],
    ["makes the letters around it bold", "Hel|lo", "H[ell]o", bold, "Hel|lo"],
  ])("%s", (_, selection, at, $edit, expected) => {
    expect(afterRemoteEdit(selection, at, $edit)).toBe(expected);
  });

  test("makes the letters before it bold, and types after them", () => {
    const peers = createPeers(() => $paragraphs("Hello"));
    const [ana, bob] = peers;
    select(ana!, "Hel|lo");
    editAt(bob!, "[Hel]lo", bold);
    typeAt(bob!, "Hel|lo", "p");
    syncAll(peers);
    expect(selected(ana!)).toBe("Hel|plo");
  });

  test("deletes its item: it goes to a line, and typing goes on there", () => {
    const peers = createPeers(() =>
      $getRoot().append($list("bullet", "abc", "b"), $paragraph("end")),
    );
    const [ana, bob] = peers;
    select(ana!, "ab|c\nb\nend");
    update(bob!, () => $item("abc").remove());
    syncAll(peers);
    typeKeys(ana!, "x");
    expect(selected(ana!)).toBe("x|b\nend");
  });

  test("moves its line", () => {
    const peers = createPeers(() => $paragraphs("one", "two"));
    const [ana, bob] = peers;
    select(ana!, "o|ne\ntwo");
    update(bob!, () => void $line("two").insertAfter($line("one")));
    syncAll(peers);
    expect(selected(ana!)).toBe("two\no|ne");
  });

  test("changes the type of its line", () => {
    const peers = createPeers(() =>
      $getRoot().append($list("bullet", "a", "b")),
    );
    const [ana, bob] = peers;
    select(ana!, "a\nb|");
    update(bob!, () => void $item("b").setIndent(1));
    syncAll(peers);
    expect(selected(ana!)).toBe("a\nb|");
  });
});

describe("a range, while another person", () => {
  test("types before and inside it", () => {
    const peers = createPeers(() => $paragraphs("Hello world"));
    const [ana, bob] = peers;
    select(ana!, "He[llo wo]rld");
    typeAt(bob!, "|Hello world", "1");
    typeAt(bob!, "1Hello |world", "2");
    syncAll(peers);
    expect(selected(ana!)).toBe("1He[llo 2wo]rld");
  });

  // Else it grows, and its owner deletes what the other person typed.
  test.each([
    ["types right before it", "He|llo", type("x"), "Hex[ll]o", "Hex]ll[o"],
    ["types right after it", "Hell|o", type("x"), "He[ll]xo", "He]ll[xo"],
    ["presses Enter before it", "He|llo", enter, "He\n[ll]o", "He\n]ll[o"],
    ["presses Enter after it", "Hell|o", enter, "He[ll]\no", "He]ll[\no"],
  ])("%s: it does not grow", (_, at, $edit, forward, backward) => {
    expect(afterRemoteEdit("He[ll]o", at, $edit)).toBe(forward);
    expect(afterRemoteEdit("He]ll[o", at, $edit)).toBe(backward);
  });

  test("replaces letters at its edges: the new ones are in it", () => {
    expect(afterRemoteEdit("He[ll]o", "He[l]lo", type("x"))).toBe("He[xl]o");
    expect(afterRemoteEdit("He[ll]o", "Hel[l]o", type("x"))).toBe("He[lx]o");
  });

  test("splits and joins its lines", () => {
    const peers = createPeers(() => $paragraphs("Item one.", "Item two."));
    const [ana, bob] = peers;
    select(ana!, "Item [one.\nItem t]wo.");
    editAt(bob!, "Item one.\nIt|em two.", enter);
    syncAll(peers);
    expect(selected(ana!)).toBe("Item [one.\nIt\nem t]wo.");
    editAt(bob!, "Item one.\nIt\n|em two.", backspace);
    editAt(bob!, "Item one.\n|Item two.", backspace);
    syncAll(peers);
    expect(selected(ana!)).toBe("Item [one.Item t]wo.");
  });

  test("deletes it and more around it", () => {
    expect(afterRemoteEdit("a[bc]d", "[abcd]", type("x"))).toBe("x|");
  });
});

test("an empty line keeps its caret while another person types in it", () => {
  const peers = createPeers(() => $paragraphs("Hello", ""));
  select(peers[0]!, "Hello\n|");
  typeAt(peers[1]!, "Hello\n|", "x");
  syncAll(peers);
  expect(selected(peers[0]!)).toBe("Hello\n|x");
});

test("another person deletes the table that the caret is in", () => {
  const peers = createPeers(() => {
    $getRoot().append($paragraph("a"), $table([["b"]]), $paragraph("z"));
    $line("b").insertAfter($paragraph("c"));
    $line("b").insertAfter($paragraph());
  });
  const [ana, bob] = peers;
  editAt(ana!, "a\nb\n|\nc\nz", (selection) => selection.deleteCharacter(true));
  syncAll(peers);
  update(bob!, () => $getRoot().getChildAtIndex(1)?.remove());
  syncAll(peers);
  expect(shownByAll(peers)).toBe("p: a\np: z");
  typeKeys(ana!, "!");
  syncAll(peers);
  expect(shownByAll(peers)).toContain("!");
});

test("a caret in a cell stays there while another person edits the table", () => {
  const peers = createPeers(() =>
    $getRoot().append($paragraph("a"), $table([["b"], ["c"]])),
  );
  select(peers[0]!, "a\nb\nc|");
  update(peers[1]!, () => $line("a").remove());
  typeAt(peers[1]!, "|b\nc", "!");
  typeAt(peers[1]!, "!b\n|c", "!");
  syncAll(peers);
  expect(selected(peers[0]!)).toBe("!b\n!c|");
});

/** An icon in a line: a node without text. */
class IconNode extends DecoratorNode<undefined> {
  override $config() {
    return this.config("icon", { extends: DecoratorNode, inline: true });
  }
}

test("a caret between two icons stays there when the text next to it goes", () => {
  const peers = createPeers(
    () => {
      $paragraphs("a");
      const line = $line("a");
      line.clear();
      line.append($create(IconNode), $createTextNode("a"), $create(IconNode));
    },
    { nodes: [IconNode] },
  );
  select(peers[0]!, "a|");
  update(peers[1]!, () => $line("a").getAllTextNodes()[0]?.remove());
  syncAll(peers);
  typeKeys(peers[0]!, "x");
  expect(shownByAll([peers[0]!])).toBe("p: (icon)x(icon)");
});

describe("undo and redo", () => {
  test("select what was selected, by its letters", () => {
    const peers = createPeers(() => $paragraphs("Hello"));
    const [ana, bob] = peers;
    select(ana!, "He[ll]o");
    typeAt(ana!, "He[ll]o", "X");
    syncAll(peers);
    typeAt(bob!, "|HeXo", "Oh ");
    syncAll(peers);
    expect(selected(ana!)).toBe("Oh HeX|o");
    ana!.editor.dispatchCommand(UNDO_COMMAND, undefined);
    expect(selected(ana!)).toBe("Oh He[ll]o");
    ana!.editor.dispatchCommand(REDO_COMMAND, undefined);
    expect(selected(ana!)).toBe("Oh HeX|o");
  });

  test("of a line whose text another person deleted", () => {
    const peers = createPeers(() => $paragraphs("one", "two"));
    const [ana, bob] = peers;
    typeAt(ana!, "one|\ntwo", "!");
    syncAll(peers);
    update(bob!, () => $line("one!").remove());
    syncAll(peers);
    ana!.editor.dispatchCommand(UNDO_COMMAND, undefined);
    typeKeys(ana!, "x");
    syncAll(peers);
    expect(shownByAll(peers)).toContain("x");
  });
});

test("a selection that is not a range stays as it is", () => {
  const peers = createPeers(() => $paragraphs("one"));
  typeAt(peers[1]!, "one|", "!");
  syncAll(peers);
  const isRange = peers[0]!.editor
    .getEditorState()
    .read(() => $isRangeSelection($getSelection()));
  expect(isRange).toBe(false);
});

test("an editor without a page can have presence", () => {
  const editor = createEditor();
  const [peer] = createPeers(() => undefined, { count: 1 });
  const unbind = syncLexicalWithDoc(editor, peer!.doc, {
    setPresence: () => undefined,
  });
  expect(unbind).toBeTypeOf("function");
  unbind();
});
