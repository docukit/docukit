import { LexicalDocNode, syncLexicalWithDoc } from "@docukit/docnode-lexical";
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

describe("letters that go to another text node keep their ids", () => {
  test("formatting part of a text node moves the rest to new nodes", () => {
    const [a, b] = createTextPeers("Revenue grew 4% in Q3.");
    format(a!, [0, 0], 8, 15, "bold");
    typeIn(b!, [0, 0], 13, "by ");
    expect(letterOperationsSent(a!)).toStrictEqual(["move", "move"]);
    sync([a!, b!]);
    expectBoth([a!, b!], ["Revenue grew by 4% in Q3."]);
    expect(docTextsOf(a!)).toStrictEqual([
      ["Revenue ", "grew by 4%", " in Q3."],
    ]);
  });

  test("a letter typed in another format moves the rest of the text at once", () => {
    // The typed "o" is also in the tail: it must not take that letter, which
    // would cut the tail's move in three.
    const [a, b] = createTextPeers("Hello world");
    update(a!, () => {
      const selection = $textAt(0).select(5, 5);
      selection.format = 1;
      selection.insertText("o");
    });
    typeIn(b!, [0, 0], 8, "X");
    expect(nodeOperationsSent(a!)).toStrictEqual(["insert"]);
    expect(letterOperationsSent(a!)).toStrictEqual(["insert", "move"]);
    sync([a!, b!]);
    expectBoth([a!, b!], ["Helloo woXrld"]);
    expect(docTextsOf(a!)).toStrictEqual([["Hello", "o", " woXrld"]]);
  });

  test("Enter in the middle of a text node moves its tail", () => {
    const [a, b] = createTextPeers("Hello world");
    enter(a!, [0, 0], 6);
    typeIn(b!, [0, 0], 8, "X");
    expect(letterOperationsSent(a!)).toStrictEqual(["move"]);
    sync([a!, b!]);
    expectBoth([a!, b!], ["Hello ", "woXrld"]);
  });

  test("Backspace at the start of a paragraph moves its letters", () => {
    const [a, b] = createParagraphPeers(["Hello", " world"]);
    backspaceAtStart(a!, 1);
    typeIn(b!, [1, 0], 2, "X");
    expect(letterOperationsSent(a!)).toStrictEqual(["move"]);
    sync([a!, b!]);
    expectBoth([a!, b!], ["Hello wXorld"]);
    // The second paragraph is in the first one, for what others write in it.
    expect(docTextsOf(a!)).toStrictEqual([["Hello wXorld", ""]]);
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
      ["Pack light", "Bring lig|ht"],
      ["Pack light", "water wat|er"],
      ["Pack summer clothes", "Bring su|nscreen"],
    ] as const)(
      "keeps what others type in the rest: %s / %s",
      ([line, next]) => {
        const caret = next.indexOf("|");
        const [a, b] = createParagraphPeers([line, next.replace("|", "")]);
        deleteAcross(a!);
        typeIn(b!, [0, 0], 2, "X");
        typeIn(b!, [1, 0], caret, "Y");
        // Each line has its own delete.
        expect(letterOperationsSent(a!)).toStrictEqual([
          "delete",
          "move",
          "delete",
        ]);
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

  test("a text node that another person empties is deleted with the next edit", () => {
    const [a, b, c] = createTextPeers("Hello world", 3);
    enter(a!, [0, 0], 6);
    deleteAt(b!, 6, 11);
    typeIn(c!, [0, 0], 0, "> ");
    sync([a!, b!, c!]);
    // Lexical removed the empty text node; the next local edit deletes it.
    expectBoth([a!, b!, c!], ["> Hello ", ""]);
    expect(docTextsOf(a!)).toStrictEqual([["> Hello "], [""]]);
    typeIn(a!, [0, 0], 8, "!");
    sync([a!, b!, c!]);
    expectBoth([a!, b!, c!], ["> Hello !", ""]);
    for (const peer of [a!, b!, c!])
      expect(docTextsOf(peer)).toStrictEqual([["> Hello !"], []]);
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
    expectBoth([a!], ["Hello world"]);
    expect(docTextsOf(a!)).toStrictEqual([["Hello ", "world"]]);
  });

  test("an undo moves the letters back", () => {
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
    expect(docTextsOf(peer)).toStrictEqual([["Hi ", "you"]]);
    editor.dispatchCommand(UNDO_COMMAND, undefined);
    expectBoth([peer], ["Hi you"]);
    expect(docTextsOf(peer)).toStrictEqual([["Hi you"]]);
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

describe("text nodes that two people split at the same time", () => {
  /** Toggles `type` on the letters from `start` to `end` of the text node. */
  const formatAt =
    (start: number, end: number, type: TextFormatType = "bold") =>
    (peer: Peer) =>
      format(peer, [0, 0], start, end, type);

  // THE RANGE RULE of ordered(): the letters that the second person moves or deletes must
  // still be in their text. If the first one moved them, nothing happens: the
  // second person repeats the edit. In crdt() both edits apply, in either order.
  // The letters never change their order.
  test("keep the format of the second person if its letters are still in their text", () => {
    expect(
      serverOrders("ABCDEF", formatAt(1, 2), formatAt(3, 4, "italic")),
    ).toStrictEqual([
      byMode({
        ordered: ["A", "B{1}", "CDEF"],
        crdt: ["A", "B{1}", "C", "D{2}", "EF"],
      }),
      ["A", "B{1}", "C", "D{2}", "EF"],
    ]);
  });

  test("of letters that both format keep the format of the first person, or in crdt() the newer one", () => {
    const bold = formatAt(8, 15);
    const italic = formatAt(11, 19, "italic");
    expect(serverOrders("Revenue grew 4% in Q3.", bold, italic)).toStrictEqual(
      byMode({
        ordered: [
          ["Revenue ", "grew 4%{1}", " in Q3."],
          ["Revenue gre", "w 4% in {2}", "Q3."],
        ],
        crdt: [
          ["Revenue ", "gre{1}", "w 4% in {2}", "Q3."],
          ["Revenue ", "gre{1}", "w 4% in {2}", "Q3."],
        ],
      }),
    );
  });

  describe("a format of the start of a text", () => {
    const text = "Note: hello big world";
    const boldNote = formatAt(0, 5);

    test("moves only the letters it formats", () => {
      const [a] = createTextPeers(text);
      const node = a!.doc.root.first!.first!;
      boldNote(a!);
      expect(docTextsOf(a!)).toStrictEqual([["Note:", " hello big world"]]);
      expect(a!.doc.root.first!.last).toBe(node);
      expect(letterOperationsSent(a!)).toStrictEqual(["move"]);
    });

    test("leaves the rest without it when another person deletes part of both", () => {
      const remove = (peer: Peer) => deleteAt(peer, 3, 8);
      expect(serverOrders(text, boldNote, remove)).toStrictEqual(
        byMode({
          ordered: [["Note:{1}", " hello big world"], ["Notllo big world"]],
          crdt: [
            ["Not{1}", "llo big world"],
            ["Not{1}", "llo big world"],
          ],
        }),
      );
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

    test("moves the start of a text that repeats its letters", () => {
      const typeX = (peer: Peer) => typeIn(peer, [0, 0], 1, "x");
      const result = ["AxBC{1}", "ABC"];
      expect(serverOrders("ABCABC", formatAt(0, 3), typeX)).toStrictEqual([
        result,
        result,
      ]);
    });
  });

  test("a delete of letters that the other person formatted before does nothing, but in crdt()", () => {
    const remove = (peer: Peer) => deleteAt(peer, 4, 13);
    expect(
      serverOrders("The Peritext editor", remove, formatAt(5, 11)),
    ).toStrictEqual([
      ["The editor"],
      byMode({
        ordered: ["The P", "eritex{1}", "t editor"],
        crdt: ["The editor"],
      }),
    ]);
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

describe("text nodes that Lexical merges while it applies a change", () => {
  /**
   * Replicas of a paragraph per pair of texts, the first in italic and the
   * second in bold. A removes the italic and B the bold: once both changes
   * are applied, Lexical merges the two nodes of each paragraph.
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

  test("are merged in the document by the next local edit", () => {
    const [a, b] = createMergingPeers(2);
    sync([a!, b!]);
    expectBoth([a!, b!], ["onetwo"]);
    expect(docTextsOf(b!)).toStrictEqual([["one", "two"]]);
    typeIn(b!, [0, 0], 6, "!");
    expect(docTextsOf(b!)).toStrictEqual([["onetwo!"]]);
    sync([a!, b!]);
    expectBoth([a!, b!], ["onetwo!"]);
    expect(docTextsOf(a!)).toStrictEqual([["onetwo!"]]);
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
    expect(docTextsOf(a!)).toStrictEqual([[]]);
    update(b!, () => $paragraphAt(0).select().insertText("!"));
    sync([a!, b!, c!]);
    expectBoth([a!, b!, c!], ["!"]);
  });

  test("get a node inserted next to one of them before it moves", () => {
    const [a, b, c] = createMergingPeers(3, [
      ["one", "two"],
      ["three", "four"],
    ]);
    // A batch of the document alone: insert "new" after "two", then move
    // "two" to the end of the second paragraph.
    const two = c!.doc.root.first!.last!;
    const added = c!.doc.createNode(LexicalDocNode);
    if (!two.is(LexicalDocNode)) throw new Error("Expected a text DocNode");
    for (const key of two.additionalState.keys())
      added.additionalState.set(key, two.additionalState.get(key));
    added.state.t.insert(0, "new");
    two.insertAfter(added);
    two.move(c!.doc.root.last!, "append");
    c!.doc.forceCommit();
    sync([a!, b!, c!]);
    expectBoth([a!, b!, c!], ["onenew", "threefourtwo"]);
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
