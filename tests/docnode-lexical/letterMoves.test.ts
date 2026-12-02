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
  $textAt,
  createLegacyTextPeers,
  createLexicalDoc,
  createParagraphPeers,
  createPeers,
  createTextPeers,
  deleteAt,
  docTextsOf,
  letterOperationsSent,
  paragraphsOf,
  sync,
  update,
  type Peer,
} from "./utils.js";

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

/** Toggles `format` on the letters from `start` to `end` of a text node. */
const format = (
  peer: Peer,
  [paragraph, child]: [number, number],
  start: number,
  end: number,
  type: TextFormatType,
) =>
  update(peer, () =>
    $textAt(paragraph, child).select(start, end).formatText(type),
  );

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
    expect(docTextsOf(a!)).toStrictEqual([["Hello wXorld"]]);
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

  test("a text node stored before t gets no letters: its text stays in j", () => {
    const [a] = createLegacyTextPeers("Hello world");
    enter(a!, [0, 0], 6);
    backspaceAtStart(a!, 1);
    expectBoth([a!], ["Hello world"]);
    expect(docTextsOf(a!)).toStrictEqual([[""]]);
  });
});

describe("text nodes that Lexical merges while it applies a change", () => {
  /**
   * Replicas of "one" in italic and "two" in bold. A removes the italic and
   * B the bold: once both changes are applied, Lexical merges the two nodes.
   */
  const createMergingPeers = (count: number) => {
    const peers = createPeers(() => {
      $getRoot().append(
        $createParagraphNode().append(
          $createTextNode("one").toggleFormat("italic"),
          $createTextNode("two").toggleFormat("bold"),
        ),
      );
    }, count);
    format(peers[0]!, [0, 0], 0, 3, "italic");
    format(peers[1]!, [0, 1], 0, 3, "bold");
    return peers;
  };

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
});
