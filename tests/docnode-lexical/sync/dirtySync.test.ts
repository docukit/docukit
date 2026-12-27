import { describe, expect, test } from "vitest";

import {
  $paragraphAt,
  $textAt,
  createParagraphPeers,
  paragraphsOf,
  update,
} from "../utils.js";

describe("a local edit syncs what Lexical changed", () => {
  test("typing in one paragraph", () => {
    const [a] = createParagraphPeers(["one", "two", "three"], 1);
    update(a!, () => $textAt(1).select(3, 3).insertText("!"));
    expect(paragraphsOf(a!)).toStrictEqual(["one", "two!", "three"]);
  });

  test("a change to a paragraph and to a text in another one", () => {
    const [a] = createParagraphPeers(["one", "two", "three"], 1);
    update(a!, () => {
      $paragraphAt(0).setFormat("center");
      $textAt(2).setTextContent("3");
    });
    expect(paragraphsOf(a!)).toStrictEqual(["one", "two", "3"]);
  });

  test("Enter and Backspace change the list of paragraphs", () => {
    const [a] = createParagraphPeers(["one", "two", "three"], 1);
    update(a!, () => $textAt(1).select(1, 1).insertParagraph());
    expect(paragraphsOf(a!)).toStrictEqual(["one", "t", "wo", "three"]);
    update(a!, () => $textAt(3).select(0, 0).deleteCharacter(true));
    expect(paragraphsOf(a!)).toStrictEqual(["one", "t", "wothree"]);
  });
});
