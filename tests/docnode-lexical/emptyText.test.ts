import { REDO_COMMAND, UNDO_COMMAND } from "lexical";
import { describe, expect, test } from "vitest";

import {
  $paragraphAt,
  $textAt,
  createParagraphPeers,
  createTextPeers,
  deleteAt,
  docTextsOf,
  nodeOperationsSent,
  paragraphsOf,
  serverOrder,
  sync,
  update,
  type Peer,
} from "./utils.js";

/** Types `text` at `offset` of the first text node of a paragraph. */
const typeIn = (peer: Peer, paragraph: number, offset: number, text: string) =>
  update(peer, () =>
    $textAt(paragraph).select(offset, offset).insertText(text),
  );

/** Types `text` in an empty paragraph. */
const typeInEmpty = (peer: Peer, paragraph: number, text: string) =>
  update(peer, () => $paragraphAt(paragraph).select().insertText(text));

/** Every peer shows the paragraphs, and stores the texts in each one. */
const expectAll = (peers: Peer[], paragraphs: string[], texts: string[][]) => {
  for (const peer of peers) {
    expect(paragraphsOf(peer)).toStrictEqual(paragraphs);
    expect(docTextsOf(peer)).toStrictEqual(texts);
  }
};

describe("a paragraph whose whole text is deleted keeps its text node", () => {
  test("without letters, and sends no node operation", () => {
    const [a, b] = createTextPeers("stone");
    deleteAt(a!, 0, 5);
    expect(nodeOperationsSent(a!)).toStrictEqual([]);
    sync([a!, b!]);
    expectAll([a!, b!], [""], [[""]]);
  });

  test.each(["delete first", "type first"])(
    "so what another person types in it at once stays (%s)",
    (order) => {
      const [a, b, c] = createTextPeers("stone", 3);
      deleteAt(a!, 0, 5);
      typeIn(c!, 0, 0, "word ");
      const [first, second] = order === "delete first" ? [a!, c!] : [c!, a!];
      const rebased = serverOrder(first, second, [b!]);
      expectAll([first, rebased, b!], ["word "], [["word "]]);
    },
  );

  test("and what is typed in it next goes in that text", () => {
    const [a, b] = createTextPeers("stone");
    deleteAt(a!, 0, 5);
    typeInEmpty(a!, 0, "river");
    expect(nodeOperationsSent(a!)).toStrictEqual([]);
    sync([a!, b!]);
    expectAll([a!, b!], ["river"], [["river"]]);
    // Also when the delete came from another person.
    deleteAt(a!, 0, 5);
    sync([a!, b!]);
    typeInEmpty(b!, 0, "quiet");
    expect(nodeOperationsSent(b!)).toStrictEqual([]);
    sync([a!, b!]);
    expectAll([a!, b!], ["quiet"], [["quiet"]]);
  });

  test.each(["A first", "B first"])(
    "so both people who type in it again end in the same text (%s)",
    (order) => {
      const [a, b] = createTextPeers("stone");
      deleteAt(a!, 0, 5);
      sync([a!, b!]);
      typeInEmpty(a!, 0, "A");
      typeInEmpty(b!, 0, "B");
      const [first, second] = order === "A first" ? [a!, b!] : [b!, a!];
      const rebased = serverOrder(first, second);
      // In an empty text, the start the server gets last goes first.
      const text = order === "A first" ? "BA" : "AB";
      expectAll([first, rebased], [text], [[text]]);
    },
  );

  test("one per paragraph, also when it had several text nodes", () => {
    const [a, b] = createTextPeers("stone");
    update(a!, () => $textAt(0).select(2, 5).formatText("bold"));
    sync([a!, b!]);
    update(a!, () => $paragraphAt(0).select(0, 2).removeText());
    expect(nodeOperationsSent(a!)).toStrictEqual(["delete"]);
    sync([a!, b!]);
    expectAll([a!, b!], [""], [[""]]);
    // Deleting it again keeps the same one.
    typeInEmpty(b!, 0, "x");
    deleteAt(b!, 0, 1);
    sync([a!, b!]);
    expectAll([a!, b!], [""], [[""]]);
  });

  test("and is deleted with its paragraph", () => {
    const [a, b] = createParagraphPeers(["stone", "river"]);
    deleteAt(a!, 0, 5);
    sync([a!, b!]);
    update(b!, () => $paragraphAt(0).remove());
    sync([a!, b!]);
    expectAll([a!, b!], ["river"], [["river"]]);
  });

  test("and gets a node that another person inserts next to it", () => {
    const [a, b, c] = createTextPeers("stone", 3);
    deleteAt(a!, 0, 5);
    // B types a bold word at the start: a new text node before the one A
    // emptied, which C does not have in its editor.
    update(b!, () => {
      const selection = $textAt(0).select(0, 0);
      selection.toggleFormat("bold");
      selection.insertText("big ");
    });
    const rebased = serverOrder(a!, b!, [c!]);
    expectAll([a!, rebased, c!], ["big "], [["big ", ""]]);
  });

  test("and what is typed next shows, also in a paragraph with several empty ones", () => {
    const [a, b, c] = createTextPeers("stone", 3);
    deleteAt(a!, 0, 5);
    // B formats letters that A deletes: one more text node without letters.
    update(b!, () => $textAt(0).select(2, 5).formatText("bold"));
    const rebased = serverOrder(a!, b!, [c!]);
    expectAll([a!, rebased, c!], [""], [["", ""]]);
    // A new text node next to the empty ones, which the same batch deletes:
    // C has no Lexical node for them.
    typeInEmpty(a!, 0, "river");
    sync([a!, rebased, c!]);
    expectAll([a!, rebased, c!], ["river"], [["river"]]);
  });

  test("and an undo of the delete brings its letters back", () => {
    const [a, b] = createParagraphPeers(["stone"], 2, { undo: true });
    deleteAt(a!, 0, 5);
    sync([a!, b!]);
    a!.editor.dispatchCommand(UNDO_COMMAND, undefined);
    sync([a!, b!]);
    expectAll([a!, b!], ["stone"], [["stone"]]);
    a!.editor.dispatchCommand(REDO_COMMAND, undefined);
    sync([a!, b!]);
    expectAll([a!, b!], [""], [[""]]);
    a!.editor.dispatchCommand(UNDO_COMMAND, undefined);
    sync([a!, b!]);
    expectAll([a!, b!], ["stone"], [["stone"]]);
  });

  test("and a peer that never types shows the same", () => {
    const [a, b, c] = createParagraphPeers(["stone", "river"], 3);
    // B types at the start of the text; its batch comes last.
    typeIn(b!, 0, 0, "!");
    const fromB = b!.sent.splice(0);
    deleteAt(a!, 0, 5);
    sync([a!, b!, c!]);
    // C syncs the emptied paragraph with an edit of another one.
    typeIn(c!, 1, 0, "x");
    sync([c!, a!, b!]);
    b!.sent.push(...fromB);
    sync([b!, a!, c!]);
    expectAll([a!, b!, c!], ["!", "xriver"], [["!"], ["xriver"]]);
  });
});
