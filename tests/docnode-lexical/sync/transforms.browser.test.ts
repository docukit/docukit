import { type RangeSelection, TextNode } from "lexical";
import { expect, test } from "vitest";

import {
  createParagraphPeers,
  editAt,
  markedTextOf,
  select,
  syncTo,
} from "../utils.js";

test("a change that moves the caret runs no transform", () => {
  const [author, reader] = createParagraphPeers(["HELLO"], 2, {
    presence: true,
  });
  // It would show another text than the document.
  reader!.editor.registerNodeTransform(TextNode, (node) => {
    const text = node.getTextContent();
    if (text !== text.toUpperCase()) node.setTextContent(text.toUpperCase());
  });
  select(reader!, "HEL|LO");
  editAt(author!, "|HELLO", (selection: RangeSelection) =>
    selection.insertText("oh "),
  );
  syncTo(author!, reader!);
  expect(markedTextOf(reader!)).toBe("oh HEL|LO");
});
