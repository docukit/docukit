import { $createListItemNode, $createListNode } from "@lexical/list";
import { $createParagraphNode, $createTextNode, $getRoot } from "lexical";
import { expect, test } from "vitest";

import {
  createPeers,
  editorJsonOf,
  sync,
  syncAsOne,
  update,
} from "../utils.js";

const $item = (text: string) =>
  $createListItemNode().append($createTextNode(text));

test("two paragraphs pasted in a nested item are there when it is opened again", () => {
  const [a, b] = createPeers(() => {
    const nested = $item("two");
    $getRoot().append($createListNode("bullet").append($item("one"), nested));
    nested.setIndent(1);
  });
  update(a!, () => {
    const [, two] = $getRoot().getAllTextNodes();
    two!
      .select(3, 3)
      .insertNodes(
        [" first", "second"].map((text) =>
          $createParagraphNode().append($createTextNode(text)),
        ),
      );
  });
  sync([a!, b!]);
  // Also checks a new editor that loads the document.
  expect(editorJsonOf(b!)).toStrictEqual(editorJsonOf(a!));
  expect(JSON.stringify(editorJsonOf(b!))).toContain("second");
});

test("a paragraph that is the first one in an item is there for others", () => {
  const [a, b] = createPeers(() => undefined);
  update(a!, () => {
    const item = $createListItemNode();
    $getRoot().append($createListNode("bullet").append(item));
    item.splice(0, 0, [$createParagraphNode().append($createTextNode("one"))]);
  });
  syncAsOne(a!, b!);
  expect(editorJsonOf(b!)).toStrictEqual(editorJsonOf(a!));
});
