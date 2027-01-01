import {
  $handleListInsertParagraph,
  $insertList,
  $isListNode,
  $removeList,
} from "@lexical/list";
import { $createHeadingNode } from "@lexical/rich-text";
import { $getRoot, $isElementNode, type LexicalNode } from "lexical";
import { describe, expect, test } from "vitest";
import {
  $item,
  $line,
  $list,
  $paragraph,
  $paragraphs,
  createPeers,
  editAt,
  shownByAll,
  syncAll,
  typeAt,
  update,
  type Peer,
} from "./utils.js";

// The document has no lists: each line says which one it is an item of, and
// at which level. Lines side by side with the same list are its items.

const $abc = () => $getRoot().append($list("bullet", "a", "b", "c"));

const indent = (peer: Peer, text: string, by = 1) =>
  update(peer, () => {
    const item = $item(text);
    item.setIndent(item.getIndent() + by);
  });

/** The list that a line is in. */
const $listOf = (text: string) => {
  const list = $item(text).getParent();
  if (!$isListNode(list)) throw new Error("No list");
  return list;
};

const lines = (...all: string[]) => all.join("\n");

test("lists of each type, with levels and numbers", () => {
  const peers = createPeers(() =>
    $getRoot().append(
      $list("number", "one", "  one one", "  one two", "two").setStart(3),
      $list("check", "todo"),
      $list("bullet", "a", "    a a a"),
    ),
  );
  expect(shownByAll(peers)).toBe(
    lines(
      "number:",
      "  3. one",
      "  number:",
      "    1. one one",
      "    2. one two",
      "  4. two",
      "check:",
      "  1. todo",
      "bullet:",
      "  1. a",
      "  bullet:",
      "    bullet:",
      "      1. a a a",
    ),
  );
});

test("the look of an item that only holds a list is of no line", () => {
  const peers = createPeers(() =>
    $getRoot().append($list("bullet", "a", "  b", "  c")),
  );
  // Lexical writes it there too when it makes the items inside bold.
  update(peers[0]!, () => {
    const nest = $item("b").getParentOrThrow().getParentOrThrow();
    if ($isElementNode(nest)) nest.setTextFormat(1).setTextStyle("color: red;");
    $item("b").selectEnd().insertText("!");
  });
  syncAll(peers);
  const text = "bullet:\n  1. a\n  bullet:\n    1. b!\n    2. c";
  expect(shownByAll(peers)).toBe(text);
});

describe("two people at the same time", () => {
  test("add an item in the same list", () => {
    const peers = createPeers($abc);
    editAt(peers[0]!, "a|\nb\nc", (selection) => selection.insertParagraph());
    typeAt(peers[0]!, "a\n|\nb\nc", "new");
    typeAt(peers[1]!, "a\nb\nc|", "!");
    syncAll(peers);
    expect(shownByAll(peers)).toBe(
      lines("bullet:", "  1. a", "  2. new", "  3. b", "  4. c!"),
    );
  });

  test("indent two items: both are in one list, one level in", () => {
    const peers = createPeers($abc);
    indent(peers[0]!, "b");
    indent(peers[1]!, "c");
    syncAll(peers);
    expect(shownByAll(peers)).toBe(
      lines("bullet:", "  1. a", "  bullet:", "    1. b", "    2. c"),
    );
  });

  test("indent and outdent the items of a list in several levels", () => {
    const peers = createPeers(() =>
      $getRoot().append($list("bullet", "a", "  b", "c", "d", "e")),
    );
    indent(peers[0]!, "e");
    indent(peers[0]!, "d");
    indent(peers[1]!, "d");
    indent(peers[1]!, "c");
    indent(peers[1]!, "b", -1);
    syncAll(peers);
    expect(shownByAll(peers)).toBe(
      lines(
        "bullet:",
        "  1. a",
        "  2. b",
        "  bullet:",
        "    1. c",
        "    2. d",
        "    3. e",
      ),
    );
  });

  test("one types in an item, and the other changes the type of the list", () => {
    const peers = createPeers($abc);
    typeAt(peers[0]!, "a\nb|\nc", "!");
    editAt(peers[1]!, "a|\nb\nc", () => $insertList("number"));
    syncAll(peers);
    expect(shownByAll(peers)).toBe(
      lines("number:", "  1. a", "  2. b!", "  3. c"),
    );
  });

  test("one makes some paragraphs a list, and the other types there", () => {
    const peers = createPeers(() => $paragraphs("a", "b", "c"));
    editAt(peers[0]!, "[a\nb]\nc", () => $insertList("bullet"));
    typeAt(peers[1]!, "a\nb|\nc", "!");
    syncAll(peers);
    expect(shownByAll(peers)).toBe(
      lines("bullet:", "  1. a", "  2. b!", "p: c"),
    );
  });

  test("one takes the list out, and the other adds an item", () => {
    const peers = createPeers($abc);
    editAt(peers[0]!, "[a\nb\nc]", () => $removeList());
    editAt(peers[1]!, "a\nb\nc|", (selection) => selection.insertParagraph());
    typeAt(peers[1]!, "a\nb\nc\n|", "d");
    syncAll(peers);
    expect(shownByAll(peers)).toBe(
      lines("p: a", "p: b", "p: c", "bullet:", "  1. d"),
    );
  });

  test("one moves an item, and the other types in it", () => {
    const peers = createPeers($abc);
    update(peers[0]!, () => void $item("c").insertAfter($item("a")));
    typeAt(peers[1]!, "a|\nb\nc", "!");
    syncAll(peers);
    expect(shownByAll(peers)).toBe(
      lines("bullet:", "  1. b", "  2. c", "  3. a!"),
    );
  });

  test("one splits a list with a paragraph, and the other types after it", () => {
    const peers = createPeers($abc);
    editAt(peers[0]!, "a\n[b]\nc", (selection) => selection.removeText());
    editAt(peers[0]!, "a\n|\nc", () => void $handleListInsertParagraph());
    typeAt(peers[1]!, "a\nb\nc|", "!");
    syncAll(peers);
    expect(shownByAll(peers)).toBe(
      lines("bullet:", "  1. a", "p:", "bullet:", "  1. c!"),
    );
  });

  test("they add an item to two lists", () => {
    const peers = createPeers(() =>
      $getRoot().append(
        $list("number", "a"),
        $paragraph("middle"),
        $list("number", "b"),
      ),
    );
    editAt(peers[0]!, "a|\nmiddle\nb", (x) => x.insertParagraph());
    update(peers[1]!, () => $line("middle").remove());
    syncAll(peers);
    // Lists side by side with the same are one.
    expect(shownByAll(peers)).toBe(
      lines("number:", "  1. a", "  2.", "  3. b"),
    );
  });
});

test("one makes a line a list, and the other a heading: it is one of both", () => {
  // Which one is a matter of chance: the ids of the two changes.
  for (let i = 0; i < 10; i++) {
    const peers = createPeers(() => $paragraphs("a"), { count: 3 });
    const [ana, bob, eva] = peers;
    editAt(ana!, "|a", () => $insertList("number"));
    update(bob!, () => void $line("a").replace($createHeadingNode("h1"), true));
    syncAll(peers);
    expect(["heading: a", "number:\n  1. a"]).toContain(shownByAll(peers));
    // An item is always in a list, also if one says what it is in and another
    // one what it is.
    editAt(ana!, "|a", () => $insertList("bullet"));
    editAt(eva!, "|a", () => $insertList("number"));
    syncAll(peers);
    const lists = ["bullet:\n  1. a", "number:\n  1. a"];
    expect(lists).toContain(shownByAll(peers));
  }
});

test("a line that is no item keeps no level", () => {
  const peers = createPeers($abc);
  indent(peers[0]!, "b");
  editAt(peers[1]!, "|a\nb\nc", () => $removeList());
  syncAll(peers);
  expect(shownByAll(peers)).toBe("p: a\np: b\np: c");
  editAt(peers[1]!, "a\n|b\nc", () => $insertList("bullet"));
  syncAll(peers);
  expect(shownByAll(peers)).toBe("p: a\nbullet:\n  1. b\np: c");
});

test("the first item of a list goes a level in: it stays in its list", () => {
  const peers = createPeers(() =>
    $getRoot().append($list("bullet", "a"), $list("number", "b", "c")),
  );
  indent(peers[0]!, "b");
  syncAll(peers);
  const text = lines(
    "bullet:",
    "  1. a",
    "number:",
    "  number:",
    "    1. b",
    "  1. c",
  );
  expect(shownByAll(peers)).toBe(text);
});

test("a list with another one first has the type of its own items", () => {
  const peers = createPeers(() => {
    $getRoot().append($list("number", "  a", "b"));
    $listOf("a").setListType("check");
  });
  expect(shownByAll(peers)).toBe(
    lines("number:", "  check:", "    1. a", "  1. b"),
  );
});

test("two equal lists side by side stay two", () => {
  const peers = createPeers($abc);
  // Lexical joins the ones that a command leaves together, and not these.
  update(peers[0]!, () => void $listOf("a").insertAfter($list("bullet", "d")));
  syncAll(peers);
  const shown = shownByAll(peers);
  typeAt(peers[1]!, "a\nb\nc|\nd", "!");
  syncAll(peers);
  expect(shownByAll(peers)).toBe(shown.replace("c", "c!"));
});

test("Backspace at the start of a list joins its first item to the line before", () => {
  const peers = createPeers(() =>
    $getRoot().append($paragraph("one"), $list("bullet", "a", "b")),
  );
  editAt(peers[0]!, "one\n|a\nb", (selection) =>
    selection.deleteCharacter(true),
  );
  typeAt(peers[1]!, "one\na|\nb", "!");
  syncAll(peers);
  shownByAll(peers);
  const $texts = () =>
    $getRoot()
      .getAllTextNodes()
      .map((node: LexicalNode) => node.getTextContent())
      .join("");
  expect(peers[1]!.editor.getEditorState().read($texts)).toBe("onea!b");
});

test("two paragraphs pasted in a nested item are there for others", () => {
  const peers = createPeers(() =>
    $getRoot().append($list("bullet", "a", "  b")),
  );
  editAt(peers[0]!, "a\nb|", (selection) =>
    selection.insertNodes([$paragraph(" first"), $paragraph("second")]),
  );
  syncAll(peers);
  expect(shownByAll(peers)).toContain("second");
});

test("a list item checked by one, and typed in by the other", () => {
  const peers = createPeers(() => $getRoot().append($list("check", "a", "b")));
  update(peers[0]!, () => void $item("a").setChecked(true));
  typeAt(peers[1]!, "a|\nb", "!");
  syncAll(peers);
  shownByAll(peers);
  const isChecked = peers[1]!.editor
    .getEditorState()
    .read(() => $item("a!").getChecked());
  expect(isChecked).toBe(true);
});

test("one checks an item, and the other makes the list one of bullets and back", () => {
  const peers = createPeers(() => $getRoot().append($list("check", "a")));
  const [ana, bob] = peers;
  update(ana!, () => $listOf("a").setListType("bullet"));
  update(bob!, () => void $item("a").setChecked(true));
  syncAll(peers);
  expect(shownByAll(peers)).toBe(lines("bullet:", "  1. a"));
  update(bob!, () => $listOf("a").setListType("check"));
  syncAll(peers);
  shownByAll(peers);
});
