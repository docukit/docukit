import { syncLexicalWithDoc } from "@docukit/docnode-lexical";
import {
  $createParagraphNode,
  $createTextNode,
  $getRoot,
  UNDO_COMMAND,
  createEditor,
  type TextFormatType,
} from "lexical";
import { describe, expect, test } from "vitest";

import {
  $paragraphAt,
  $textAt,
  createLexicalDoc,
  createParagraphPeers,
  createPeers,
  createTextPeers,
  deleteAt,
  docTextsOf,
  letterOperationsSent,
  nodeOperationsSent,
  paragraphsOf,
  replicasInServerOrders,
  runsOf,
  serverOrder,
  serverOrders,
  sync,
  update,
  type Peer,
} from "../utils.js";
import { byMode } from "../../utils/mode.js";

/** Types `text` at `offset` of a text node, in its format. */
const typeIn = (
  peer: Peer,
  [paragraph, child]: [number, number],
  offset: number,
  text: string,
) =>
  update(peer, () => {
    const node = $textAt(paragraph, child);
    const selection = node.select(offset, offset);
    selection.format = node.getFormat();
    selection.insertText(text);
  });

/**
 * Toggles `format` on the letters from `start` to `end` of a text node. The
 * selection has the format of the node, as when the user selects it: Lexical
 * toggles the format of the selection.
 */
const format = (
  peer: Peer,
  [paragraph, child]: [number, number],
  start: number,
  end: number,
  type: TextFormatType,
) =>
  update(peer, () => {
    const node = $textAt(paragraph, child);
    const selection = node.select(start, end);
    selection.format = node.getFormat();
    selection.formatText(type);
  });

/** Presses Enter at `offset` of a text node. */
const enter = (
  peer: Peer,
  [paragraph, child]: [number, number],
  offset: number,
) =>
  update(peer, () =>
    $textAt(paragraph, child).select(offset, offset).insertParagraph(),
  );

/** Presses Backspace at the start of a paragraph. */
const backspaceAtStart = (peer: Peer, paragraph: number) =>
  update(peer, () => $textAt(paragraph).select(0, 0).deleteCharacter(true));

/** Both peers have the paragraphs, and the document gives the same editor. */
const expectBoth = (peers: Peer[], paragraphs: string[]) => {
  for (const peer of peers)
    expect(paragraphsOf(peer)).toStrictEqual(paragraphs);
};

describe("letters that go to another text node or line keep their ids", () => {
  test("formatting part of a text writes no letter", () => {
    const [a, b] = createTextPeers("Revenue grew 4% in Q3.");
    format(a!, [0, 0], 8, 15, "bold");
    typeIn(b!, [0, 0], 13, "by ");
    expect(letterOperationsSent(a!)).toStrictEqual([]);
    sync([a!, b!]);
    for (const peer of [a!, b!])
      expect(runsOf(peer)).toStrictEqual([
        "Revenue ",
        "grew by 4%{1}",
        " in Q3.",
      ]);
    expect(docTextsOf(a!)).toStrictEqual([["Revenue grew by 4% in Q3."]]);
  });

  test("a letter typed in another format writes only that letter", () => {
    const [a, b] = createTextPeers("Hello world");
    update(a!, () => {
      const selection = $textAt(0).select(5, 5);
      selection.format = 1;
      selection.insertText("o");
    });
    typeIn(b!, [0, 0], 8, "X");
    expect(nodeOperationsSent(a!)).toStrictEqual([]);
    expect(letterOperationsSent(a!)).toStrictEqual(["insert"]);
    sync([a!, b!]);
    for (const peer of [a!, b!])
      expect(runsOf(peer)).toStrictEqual(["Hello", "o{1}", " woXrld"]);
  });

  test("Enter in the middle of a line moves the end of it", () => {
    const [a, b] = createTextPeers("Hello world");
    enter(a!, [0, 0], 6);
    typeIn(b!, [0, 0], 8, "X");
    expect(letterOperationsSent(a!)).toStrictEqual(["move"]);
    sync([a!, b!]);
    expectBoth([a!, b!], ["Hello ", "woXrld"]);
  });

  test("Backspace at the start of a paragraph leaves its letters in it", () => {
    const [a, b] = createParagraphPeers(["Hello", " world"]);
    backspaceAtStart(a!, 1);
    typeIn(b!, [1, 0], 2, "X");
    expect(letterOperationsSent(a!)).toStrictEqual([]);
    expect(nodeOperationsSent(a!)).toStrictEqual(["move"]);
    sync([a!, b!]);
    expectBoth([a!, b!], ["Hello wXorld"]);
    // The second paragraph is in the first one, with what others write in it.
    expect(docTextsOf(a!)).toStrictEqual([["Hello", " wXorld"]]);
  });

  test("Backspace between two equal lines keeps what others type in each", () => {
    const [a, b] = createParagraphPeers(["Hello", "Hello"]);
    backspaceAtStart(a!, 1);
    typeIn(b!, [1, 0], 1, "X");
    sync([a!, b!]);
    expectBoth([a!, b!], ["HelloHXello"]);
  });

  describe("a delete from the middle of a line to the middle of a later one", () => {
    /** Deletes from letter `start` to letter `end` of line `last`, and types `text` there. */
    const deleteAcross = (
      peer: Peer,
      { start = 5, last = 1, end = 6, text = "" } = {},
    ) =>
      update(peer, () => {
        const selection = $textAt(0).select(start, start);
        selection.focus.set($textAt(last).getKey(), end, "text");
        if (text) selection.insertText(text);
        else selection.removeText();
      });

    // `|` is where the other person types.
    test.for([
      ["Pack light", "Bring sunscreen| and water"],
      ["Pack light clothes, shoes and a very warm hat", "Bring sunscreen| and"],
      // The two lines have the same letters.
      ["Pack light clothes.", "Bring water.|"],
      ["Pack light water", "Bring sunscreen and water|"],
      ["Pack light clothes", "Bring warm clo|thes"],
      ["Pack light", "water wat|er"],
      // What stays is the same as what was deleted.
      ["Pack light", "Bring lig|ht"],
      ["Pack light clothes", "Bring lig|ht"],
      ["Pack lights", "Bring lig|ht"],
      ["Pack summer clothes", "Bring su|nscreen"],
    ] as const)(
      "keeps what others type in the rest: %s / %s",
      ([line, next]) => {
        const caret = next.indexOf("|");
        const [a, b] = createParagraphPeers([line, next.replace("|", "")]);
        deleteAcross(a!);
        typeIn(b!, [0, 0], 2, "X");
        typeIn(b!, [1, 0], caret, "Y");
        // In `crdt()`, letters with one id after another are one delete.
        expect(letterOperationsSent(a!)).toStrictEqual(
          byMode({ ordered: ["delete", "delete"], crdt: ["delete"] }),
        );
        sync([a!, b!]);
        expectBoth([a!, b!], ["PaXck " + next.replace("|", "Y").slice(6)]);
      },
    );

    test("also with lines between them, and text typed over it", () => {
      const [a, b] = createParagraphPeers(["Pack a.", "b.", "Bring c."]);
      deleteAcross(a!, { last: 2, text: "no " });
      typeIn(b!, [2, 0], 8, " d.");
      sync([a!, b!]);
      expectBoth([a!, b!], ["Pack no c. d."]);
    });

    test("also with a line between them that ends the same", () => {
      const lines = ["Pack light", "", "Bring light", "Bring light"];
      const [a, b] = createParagraphPeers(lines);
      deleteAcross(a!, { last: 3 });
      typeIn(b!, [3, 0], 9, "Y");
      sync([a!, b!]);
      expectBoth([a!, b!], ["Pack ligYht"]);
    });

    test("an emoji at the edge stays whole", () => {
      // The two emojis have the same first half.
      const [a, b] = createParagraphPeers(["Pack 😀", "Bring 😁 now"]);
      deleteAcross(a!, { text: "😂" });
      typeIn(b!, [1, 0], 12, "!");
      sync([a!, b!]);
      expectBoth([a!, b!], ["Pack 😂😁 now!"]);
    });

    test("also with another text over the whole first line", () => {
      const [a, b] = createParagraphPeers(["Pack a.", "Bring c."]);
      deleteAcross(a!, { start: 0, text: "No " });
      typeIn(b!, [1, 0], 8, " d.");
      sync([a!, b!]);
      expectBoth([a!, b!], ["No c. d."]);
    });

    test("also if the lines have other formats", () => {
      const [a, b] = createParagraphPeers(["Pack ", "no no"]);
      format(a!, [0, 0], 0, 5, "bold");
      sync([a!, b!]);
      deleteAcross(a!, { end: 3 });
      typeIn(b!, [1, 0], 4, "X");
      sync([a!, b!]);
      expectBoth([a!, b!], ["Pack nXo"]);
    });
  });

  test("a letter that makes one text of two is not a delete across them", () => {
    // As in highlighted code: "const" has a type of its own, and "consty" is
    // plain, so the highlighter puts it in one new text with what follows.
    const [a, b] = createTextPeers("const total");
    format(a!, [0, 0], 0, 5, "bold");
    sync([a!, b!]);
    update(a!, () => {
      const merged = $createTextNode("consty total");
      $textAt(0, 1).remove();
      $textAt(0, 0).replace(merged);
      merged.select(6, 6);
    });
    typeIn(b!, [0, 0], 0, "x");
    expect(letterOperationsSent(a!)).not.toContain("delete");
    sync([a!, b!]);
    expectBoth([a!, b!], ["xconsty total"]);
  });

  test("a line that another person empties stays", () => {
    const [a, b, c] = createTextPeers("Hello world", 3);
    enter(a!, [0, 0], 6);
    deleteAt(b!, 6, 11);
    typeIn(c!, [0, 0], 0, "> ");
    sync([a!, b!, c!]);
    expectBoth([a!, b!, c!], ["> Hello ", ""]);
    expect(docTextsOf(a!)).toStrictEqual([["> Hello "], [""]]);
  });

  test("a text node replaced by a new one keeps what others type at its end", () => {
    // Lexical 0.53 replaces the node when a selection from its start is
    // replaced: the new node gets the DocNode, and its text is edited.
    const [a, b] = createTextPeers("Revenue grew 4% in Q3.");
    update(a!, () =>
      $textAt(0).replace($createTextNode("Sales grew 4% in Q3.")),
    );
    typeIn(b!, [0, 0], 22, " Margins held.");
    expect(letterOperationsSent(a!)).toStrictEqual(["insert", "delete"]);
    sync([a!, b!]);
    expectBoth([a!, b!], ["Sales grew 4% in Q3. Margins held."]);
  });

  test("the letters a text node loses that no node gets are deleted", () => {
    const [a] = createTextPeers("Hello big world", 1);
    update(a!, () => {
      const [, big, world] = $textAt(0).splitText(6, 10);
      big?.remove();
      world?.toggleFormat("bold");
    });
    expect(letterOperationsSent(a!)).toStrictEqual(["delete"]);
    expect(runsOf(a!)).toStrictEqual(["Hello ", "world{1}"]);
  });

  test("an undo of a format gives the letters the one they had", () => {
    const editor = createEditor({
      namespace: "test",
      onError: (error) => {
        throw error;
      },
    });
    const peer: Peer = {
      doc: createLexicalDoc(),
      editor,
      sent: [],
      start: ["root", {}],
    };
    syncLexicalWithDoc(editor, peer.doc);
    update(peer, () => {
      $getRoot().append(
        $createParagraphNode().append($createTextNode("Hi you")),
      );
    });
    format(peer, [0, 0], 3, 6, "bold");
    expect(runsOf(peer)).toStrictEqual(["Hi ", "you{1}"]);
    editor.dispatchCommand(UNDO_COMMAND, undefined);
    expect(runsOf(peer)).toStrictEqual(["Hi you"]);
  });

  test("an emoji at the edge of a split stays whole", () => {
    const [a, b] = createTextPeers("a😀b😀c");
    format(a!, [0, 0], 1, 3, "bold");
    sync([a!, b!]);
    expectBoth([a!, b!], ["a😀b😀c"]);
  });

  test("a format of half an emoji does not repeat its letters", () => {
    const [a, b] = createTextPeers("😀abc");
    format(a!, [0, 0], 0, 1, "bold");
    sync([a!, b!]);
    expectBoth([a!, b!], ["😀abc"]);
  });
});

describe("texts that two people edit at the same time", () => {
  /** Toggles `type` on the letters from `start` to `end` of the text node. */
  const formatAt =
    (start: number, end: number, type: TextFormatType = "bold") =>
    (peer: Peer) =>
      format(peer, [0, 0], start, end, type);

  test("keep the formats that both give to other letters", () => {
    const result = ["A", "B{1}", "C", "D{2}", "EF"];
    expect(
      serverOrders("ABCDEF", formatAt(1, 2), formatAt(3, 4, "italic")),
    ).toStrictEqual([result, result]);
  });

  test("keep both formats of the letters that both format", () => {
    const bold = formatAt(8, 15);
    const italic = formatAt(11, 19, "italic");
    const result = ["Revenue ", "gre{1}", "w 4%{3}", " in {2}", "Q3."];
    expect(serverOrders("Revenue grew 4% in Q3.", bold, italic)).toStrictEqual([
      result,
      result,
    ]);
  });

  describe("a format of the start of a text", () => {
    const text = "Note: hello big world";
    const boldNote = formatAt(0, 5);

    test("leaves the rest without it when another person deletes part of both", () => {
      const remove = (peer: Peer) => deleteAt(peer, 3, 8);
      const result = ["Not{1}", "llo big world"];
      expect(serverOrders(text, boldNote, remove)).toStrictEqual([
        result,
        result,
      ]);
    });

    test("keeps the format that another person gives the rest", () => {
      const result = ["Note:{1}", " hello ", "big{2}", " world"];
      expect(
        serverOrders(text, boldNote, formatAt(12, 15, "italic")),
      ).toStrictEqual([result, result]);
    });

    test("keeps the Enter that another person presses in the rest", () => {
      const build = () =>
        $getRoot().append($createParagraphNode().append($createTextNode(text)));
      const pressEnter = (peer: Peer) => enter(peer, [0, 0], 12);
      for (const peer of replicasInServerOrders(build, boldNote, pressEnter))
        expect(paragraphsOf(peer)).toStrictEqual(["Note: hello ", "big world"]);
    });

    test("is of the start of a text that repeats its letters", () => {
      const typeX = (peer: Peer) => typeIn(peer, [0, 0], 1, "x");
      const result = ["AxBC{1}", "ABC"];
      expect(serverOrders("ABCABC", formatAt(0, 3), typeX)).toStrictEqual([
        result,
        result,
      ]);
    });
  });

  test("a delete of letters that the other person formats deletes them", () => {
    const remove = (peer: Peer) => deleteAt(peer, 4, 13);
    expect(
      serverOrders("The Peritext editor", remove, formatAt(5, 11)),
    ).toStrictEqual([["The editor"], ["The editor"]]);
  });

  test("a format of the first word keeps what others type before it, also after a delete there", () => {
    const peers = createTextPeers("XHello world");
    const [a, b] = peers;
    deleteAt(a!, 0, 1);
    sync(peers);
    typeIn(a!, [0, 0], 0, "Say ");
    format(b!, [0, 0], 0, 5, "bold");
    update(b!, () => $textAt(0, 1).select(0, 6).removeText());
    sync(peers);
    expectBoth(peers, ["Say Hello"]);
  });
});

describe("text nodes that are one after the changes of two people", () => {
  /**
   * Replicas of a paragraph per pair of texts, the first in italic and the
   * second in bold. A removes the italic and B the bold: once both changes
   * are applied, each paragraph has one text node.
   */
  const createMergingPeers = (
    count: number,
    pairs: [string, string][] = [["one", "two"]],
  ) => {
    const peers = createPeers(() => {
      $getRoot().append(
        ...pairs.map(([first, second]) =>
          $createParagraphNode().append(
            $createTextNode(first).toggleFormat("italic"),
            $createTextNode(second).toggleFormat("bold"),
          ),
        ),
      );
    }, count);
    pairs.forEach(([first, second], paragraph) => {
      format(peers[0]!, [paragraph, 0], 0, first.length, "italic");
      format(peers[1]!, [paragraph, 1], 0, second.length, "bold");
    });
    return peers;
  };

  /**
   * Merging peers A, B and C of `pairs`, in sync: B and C edit at once. For
   * each order a server can give their batches, the paragraphs of A, and of
   * B and C once they have the server's document.
   */
  const afterServerOrders = (
    pairs: [string, string][],
    editB: (peer: Peer) => void,
    editC: (peer: Peer) => void,
  ) =>
    [false, true].map((cFirst) => {
      const [a, b, c] = createMergingPeers(3, pairs);
      sync([a!, b!, c!]);
      editB(b!);
      editC(c!);
      const [first, second] = cFirst ? [c!, b!] : [b!, c!];
      const rebased = serverOrder(first, second, [a!]);
      return [a!, first, rebased].map(paragraphsOf);
    });

  test("still get the changes made to each of them", () => {
    const [a, b, c] = createMergingPeers(3);
    typeIn(c!, [0, 1], 2, "X");
    sync([a!, b!, c!]);
    expectBoth([a!, b!, c!], ["onetwXo"]);
  });

  test("leave the editor when another person deletes them", () => {
    const [a, b, c] = createMergingPeers(3);
    sync([a!, b!, c!]);
    update(c!, () => $paragraphAt(0).clear());
    sync([a!, b!, c!]);
    expectBoth([a!, b!, c!], [""]);
    expect(docTextsOf(a!)).toStrictEqual([[""]]);
    update(b!, () => $paragraphAt(0).select().insertText("!"));
    sync([a!, b!, c!]);
    expectBoth([a!, b!, c!], ["!"]);
  });

  test("keep what two people type in different ones at once", () => {
    const pairs: [string, string][] = [
      ["one ", "the"],
      ["two ", "the"],
    ];
    const typeInFirst = (peer: Peer) => typeIn(peer, [0, 0], 5, "X");
    const typeInSecond = (peer: Peer) => typeIn(peer, [1, 0], 7, "!");
    const paragraphs = ["one tXhe", "two the!"];
    expect(afterServerOrders(pairs, typeInSecond, typeInFirst)).toStrictEqual([
      [paragraphs, paragraphs, paragraphs],
      [paragraphs, paragraphs, paragraphs],
    ]);
  });

  test("keep what two people type in the same merged node at once", () => {
    const typeInOne = (peer: Peer) => typeIn(peer, [0, 0], 1, "X");
    const typeInTwo = (peer: Peer) => typeIn(peer, [0, 0], 5, "Y");
    const paragraphs = ["oXnetwYo"];
    expect(
      afterServerOrders([["one", "two"]], typeInOne, typeInTwo),
    ).toStrictEqual([
      [paragraphs, paragraphs, paragraphs],
      [paragraphs, paragraphs, paragraphs],
    ]);
  });
});
