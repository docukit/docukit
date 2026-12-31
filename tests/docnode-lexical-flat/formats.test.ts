import { $toggleLink } from "@lexical/link";
import {
  $createMarkNode,
  $isMarkNode,
  $wrapSelectionInMarkNode,
} from "@lexical/mark";
import { $patchStyleText } from "@lexical/selection";
import {
  $createTextNode,
  $isElementNode,
  type RangeSelection,
  type TextFormatType,
} from "lexical";
import { describe, expect, test } from "vitest";
import { withSession } from "../utils/session.js";
import {
  $line,
  $paragraph,
  $paragraphs,
  createPeer,
  createPeers,
  editAt,
  shown,
  shownByAll,
  syncAll,
  typeAt,
  typeKeys,
  undo,
  update,
  type Peer,
} from "./utils.js";

// What a letter has (bold, a link, a comment) is in a range of the document
// that names it: see `ranges.ts`.

const format = (type: TextFormatType) => (selection: RangeSelection) =>
  selection.formatText(type);
const bold = format("bold");
const link = (url: string | null) => () => $toggleLink(url);
const comment = (id: string) => (selection: RangeSelection) =>
  $wrapSelectionInMarkNode(selection, false, id);

/** The ranges that the document has. */
const rangesOf = ({ doc }: Peer) =>
  Object.keys(doc.toJSON()[1]).filter((key) => key.startsWith("~"));

describe("two people at the same time", () => {
  test.each<[string, string, typeof bold, string, typeof bold, string]>([
    [
      "each give a format to the same word",
      "a [word] b",
      bold,
      "a [word] b",
      format("italic"),
      "p: a [bold italic]word[/] b",
    ],
    [
      "make parts of a text that overlap bold",
      "[one two] three",
      bold,
      "one [two three]",
      bold,
      "p: [bold]one two three[/]",
    ],
    [
      "make the same word bold",
      "a [word] b",
      bold,
      "a [word] b",
      bold,
      "p: a [bold]word[/] b",
    ],
    [
      "give parts that overlap bold and a link",
      "[one two] three",
      bold,
      "one [two three]",
      link("https://a.dev"),
      "p: [bold]one [/][link][bold]two[/] three[/]",
    ],
    [
      "comment parts that overlap",
      "[one two] three",
      comment("a"),
      "one [two three]",
      comment("b"),
      "p: [mark]one [/][mark]two[/][mark] three[/]",
    ],
  ])("%s", (_, atAna, $ana, atBob, $bob, expected) => {
    const text = atAna.replace(/[[\]]/g, "");
    const peers = createPeers(() => $paragraphs(text));
    editAt(peers[0]!, atAna, $ana);
    editAt(peers[1]!, atBob, $bob);
    syncAll(peers);
    expect(shownByAll(peers)).toBe(expected);
  });

  test("one types inside a word that the other makes bold: it is bold", () => {
    const peers = createPeers(() => $paragraphs("a word b"));
    editAt(peers[0]!, "a [word] b", bold);
    typeAt(peers[1]!, "a wo|rd b", "--");
    syncAll(peers);
    expect(shownByAll(peers)).toBe("p: a [bold]wo--rd[/] b");
  });

  test.each([
    ["before", "a |word b", "a --[bold]word[/] b"],
    ["after", "a word| b", "a [bold]word[/]-- b"],
  ])("one types right %s a word that the other makes bold", (_, at, line) => {
    const peers = createPeers(() => $paragraphs("a word b"));
    editAt(peers[0]!, "a [word] b", bold);
    typeAt(peers[1]!, at, "--");
    syncAll(peers);
    expect(shownByAll(peers)).toBe(`p: ${line}`);
  });

  test("one makes a line bold and the other splits it", () => {
    const peers = createPeers(() => $paragraphs("one two"));
    editAt(peers[0]!, "[one two]", bold);
    editAt(peers[1]!, "one| two", (selection) => selection.insertParagraph());
    syncAll(peers);
    expect(shownByAll(peers)).toBe("p: [bold]one[/]\np: [bold] two[/]");
  });

  test("one takes the bold out of a part, and the other types there", () => {
    const peers = createPeers(() => {
      $paragraphs("one two");
      $line("one two").getAllTextNodes()[0]?.setFormat("bold");
    });
    editAt(peers[0]!, "one[ two]", bold);
    typeAt(peers[1]!, "one tw|o", "!");
    syncAll(peers);
    expect(shownByAll(peers)).toBe("p: [bold]one[/] tw!o");
  });

  test("they set two properties of the style of a word", () => {
    const peers = createPeers(() => $paragraphs("word"));
    editAt(peers[0]!, "[word]", (x) => $patchStyleText(x, { color: "red" }));
    editAt(peers[1]!, "[word]", (x) =>
      $patchStyleText(x, { "font-size": "20px" }),
    );
    syncAll(peers);
    expect(shownByAll(peers)).toBe("p: [color: red;font-size: 20px;]word[/]");
  });

  test("they set the same property of a word: it has one of both", () => {
    const peers = createPeers(() => $paragraphs("word"));
    for (const [i, color] of ["red", "blue"].entries())
      editAt(peers[i]!, "[word]", (x) => $patchStyleText(x, { color }));
    syncAll(peers);
    expect(["p: [color: red;]word[/]", "p: [color: blue;]word[/]"]).toContain(
      shownByAll(peers),
    );
  });

  test("two properties that are of one another keep their order", () => {
    const peers = createPeers(() => $paragraphs("word"));
    const style = (peer: Peer, props: Record<string, string | null>) =>
      editAt(peer, "[word]", (x) => $patchStyleText(x, props));
    style(peers[0]!, { "font-size": "30px" });
    style(peers[0]!, { font: "14px serif" });
    syncAll(peers);
    expect(shownByAll(peers)).toBe(
      "p: [font-size: 30px;font: 14px serif;]word[/]",
    );
    style(peers[1]!, { "font-size": null, font: null });
    style(peers[1]!, { font: "14px serif" });
    style(peers[1]!, { "font-size": "20px" });
    syncAll(peers);
    expect(shownByAll(peers)).toBe(
      "p: [font: 14px serif;font-size: 20px;]word[/]",
    );
  });

  test("a word is not a subscript and a superscript", () => {
    const peers = createPeers(() => $paragraphs("word"));
    editAt(peers[0]!, "[word]", format("subscript"));
    editAt(peers[1]!, "[word]", format("superscript"));
    syncAll(peers);
    shownByAll(peers);
    peers[0]!.editor.getEditorState().read(() => {
      const [text] = $line("word").getAllTextNodes();
      const isLow = text?.hasFormat("subscript");
      expect(text?.hasFormat("superscript")).toBe(!isLow);
    });
  });
});

describe("typing in a format", () => {
  test("who types letter by letter in bold writes one range", () => {
    const peers = createPeers(() => $paragraphs("a "));
    const [ana] = peers;
    editAt(ana!, "a |", bold);
    typeKeys(ana!, "word");
    expect(rangesOf(ana!)).toHaveLength(1);
    update(ana!, () => $line("a word").selectEnd().formatText("bold"));
    typeKeys(ana!, " plain");
    syncAll(peers);
    expect(shownByAll(peers)).toBe("p: a [bold]word[/] plain");
    expect(rangesOf(ana!)).toHaveLength(1);
  });

  test("two people type in the same bold word", () => {
    const peers = createPeers(() => $paragraphs("a"));
    const [ana, bob] = peers;
    editAt(ana!, "a|", bold);
    typeKeys(ana!, "bc");
    syncAll(peers);
    editAt(bob!, "ab|c", () => undefined);
    typeKeys(bob!, "x");
    typeKeys(ana!, "d");
    syncAll(peers);
    expect(shownByAll(peers)).toBe("p: a[bold]bxcd[/]");
  });

  test("who types elsewhere ends the range", () => {
    const peers = createPeers(() => $paragraphs("a", "b"));
    const [ana] = peers;
    editAt(ana!, "a|\nb", bold);
    typeKeys(ana!, "x");
    editAt(ana!, "ax\nb|", () => undefined);
    typeKeys(ana!, "y");
    syncAll(peers);
    expect(shownByAll(peers)).toBe("p: a[bold]x[/]\np: by");
  });

  test("a range with letters of others ends where its author stops", () => {
    const peers = createPeers(() => $paragraphs("one", "two"));
    const [ana] = peers;
    typeAt(ana!, "one\ntw|o", "s");
    editAt(ana!, "one\n[tws]o", bold);
    typeAt(ana!, "one\ntws|o", "!");
    typeAt(ana!, "one|\ntws!o", "?");
    syncAll(peers);
    expect(shownByAll(peers)).toBe("p: one?\np: [bold]tws![/]o");
    expect(rangesOf(ana!)).toHaveLength(1);
  });

  test("a line break in a bold text does not end it", () => {
    const peers = createPeers(() => $paragraphs("one two"));
    editAt(peers[0]!, "one| two", (selection) => selection.insertLineBreak());
    update(peers[0]!, () => $line("one\n two").select(0).formatText("bold"));
    syncAll(peers);
    expect(shownByAll(peers)).toBe("p: [bold]one[/]⏎[bold] two[/]");
    expect(rangesOf(peers[0]!)).toHaveLength(1);
  });
});

test("a format that goes on and off leaves no ranges", () => {
  const peers = createPeers(() => $paragraphs("a word b"));
  for (let i = 0; i < 10; i++) editAt(peers[0]!, "a [word] b", bold);
  expect(rangesOf(peers[0]!)).toHaveLength(0);
  syncAll(peers);
  expect(shownByAll(peers)).toBe("p: a word b");
});

test("the text of a range goes, and the range goes with it", () => {
  const peers = createPeers(() => $paragraphs("a word b"));
  editAt(peers[0]!, "a [word] b", bold);
  editAt(peers[0]!, "a [word] b", (selection) => selection.removeText());
  expect(rangesOf(peers[0]!)).toHaveLength(0);
});

test("two people reuse the place of a range for different things", () => {
  const peers = createPeers(() => $paragraphs("one two"));
  editAt(peers[0]!, "[one] two", bold);
  syncAll(peers);
  // Both take the bold out, and give a format to another word.
  for (const [i, type] of (["italic", "underline"] as const).entries()) {
    editAt(peers[i]!, "[one] two", bold);
    editAt(peers[i]!, "one [two]", format(type));
  }
  syncAll(peers);
  expect(shownByAll(peers)).toBe("p: one [italic underline]two[/]");
});

test("an undo of bold keeps the one of another person", () => {
  const peers = createPeers(() => $paragraphs("one two three"));
  editAt(peers[0]!, "[one two] three", bold);
  editAt(peers[1]!, "one [two three]", bold);
  syncAll(peers);
  undo(peers[0]!);
  syncAll(peers);
  expect(shownByAll(peers)).toBe("p: one [bold]two three[/]");
});

describe("links", () => {
  const $withLink = () => {
    $paragraphs("a link b");
    const text = $line("a link b").getAllTextNodes()[0];
    text?.select(2, 6);
    $toggleLink("https://a.dev");
  };

  test("two people type in a link and next to it", () => {
    const peers = createPeers($withLink);
    typeAt(peers[0]!, "a li|nk b", "--");
    typeAt(peers[1]!, "a link b|", "!");
    syncAll(peers);
    expect(shownByAll(peers)).toBe("p: a [link]li--nk[/] b!");
  });

  test("one takes the link out, and the other makes a word of it bold", () => {
    const peers = createPeers($withLink);
    editAt(peers[0]!, "a [link] b", link(null));
    editAt(peers[1]!, "a [li]nk b", bold);
    syncAll(peers);
    expect(shownByAll(peers)).toBe("p: a [bold]li[/]nk b");
  });

  test("two people change the address: it has one of both", () => {
    const peers = createPeers($withLink);
    for (const [i, url] of ["https://b.dev", "https://c.dev"].entries())
      editAt(peers[i]!, "a [link] b", link(url));
    syncAll(peers);
    expect(shownByAll(peers)).toBe("p: a [link]link[/] b");
  });
});

describe("comments", () => {
  const $idsOf = (text: string) => {
    const line = $line(text);
    return line.getChildren().flatMap((node) => {
      if (!$isMarkNode(node)) return [];
      return [[node.getTextContent(), ...node.getIDs().toSorted()]];
    });
  };

  test("a comment on a part of another one keeps both", () => {
    const peers = createPeers(() => $paragraphs("one two three"));
    editAt(peers[0]!, "[one two] three", comment("a"));
    editAt(peers[1]!, "one [two three]", comment("b"));
    syncAll(peers);
    shownByAll(peers);
    for (const { editor } of peers)
      expect(
        editor.getEditorState().read(() => $idsOf("one two three")),
      ).toStrictEqual([
        ["one ", "a"],
        ["two", "a", "b"],
        [" three", "b"],
      ]);
  });

  test("one takes a comment out, and the other adds one", () => {
    const peers = createPeers(() => {
      $paragraphs("one two");
      const line = $line("one two");
      const mark = $createMarkNode(["a"]).append($createTextNode("one"));
      if ($isElementNode(line))
        line.clear().append(mark, $createTextNode(" two"));
    });
    update(peers[0]!, () => {
      const mark = $line("one two").getFirstChild();
      if ($isMarkNode(mark)) mark.deleteID("a").addID("c");
    });
    update(peers[1]!, () => {
      const mark = $line("one two").getFirstChild();
      if ($isMarkNode(mark)) mark.addID("b");
    });
    syncAll(peers);
    shownByAll(peers);
    expect(
      peers[0]!.editor.getEditorState().read(() => $idsOf("one two")),
    ).toStrictEqual([["one", "b", "c"]]);
  });
});

test("the bold of a line that somebody else moves goes with it", () => {
  const peers = createPeers(() => $paragraphs("one", "two"));
  editAt(peers[0]!, "[one]\ntwo", bold);
  update(peers[1]!, () => $line("two").insertAfter($line("one")));
  syncAll(peers);
  expect(shownByAll(peers)).toBe("p: two\np: [bold]one[/]");
});

test("the ranges of a document that is open again are other ones", () => {
  const [ana] = createPeers(() => $paragraphs("one two"), { count: 1 });
  editAt(ana!, "[one] two", bold);
  // The random values are the same ones: the name of a range is taken.
  const again = withSession(1, () => createPeer(ana!.doc.toJSON()));
  editAt(again, "one [two]", format("italic"));
  expect(shown(again)).toBe("p: [bold]one[/] [italic]two[/]");
  expect(rangesOf(again)).toHaveLength(2);
});

test("what is no range, or names more letters than a document has, is not read", () => {
  const [ana] = createPeers(() => $paragraphs("one"), { count: 1 });
  editAt(ana!, "[one]", bold);
  const json = ana!.doc.toJSON();
  const [LETTERS, MARKS] = [0, 2];
  const italic = { "f:italic": true };
  for (const [i, range] of [
    [2, italic, LETTERS, "---------.0", 1e15],
    [2, italic, LETTERS, "---------.0", 1e300],
    [2, italic, LETTERS, "---------.0", "x"],
    [2, italic, LETTERS, "---------.0", 1.5],
    [2, { type: "quote" }, MARKS, "---------.-", 1e15],
    "x",
  ].entries())
    json[1][`~${i}`] = range;
  const peers = [createPeer(json), createPeer(json)];
  expect(shownByAll(peers)).toBe("p: [bold]one[/]");
  update(peers[0]!, () => void $line("one").replace($paragraph("two")));
  syncAll(peers);
  expect(shownByAll(peers)).toBe("p: two");
});
