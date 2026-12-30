import { $toggleLink } from "@lexical/link";
import {
  $createListItemNode,
  $createListNode,
  $insertList,
  $isListItemNode,
  $isListNode,
  $removeList,
} from "@lexical/list";
import { $createHeadingNode } from "@lexical/rich-text";
import {
  $createParagraphNode,
  $createTextNode,
  $getRoot,
  $isElementNode,
  $isParagraphNode,
  type ElementNode,
  type LexicalNode,
  type PointType,
} from "lexical";
import { expect, test } from "vitest";
import { seedCount, seedTimeout } from "../../utils/seeds.js";
import {
  createPeer,
  createPeers,
  serverOrder,
  update,
  type Peer,
} from "../utils.js";

// Two people edit the same document offline, at random, and then sync, for
// some rounds. Both editors must always show the document they share, also
// the one that gets the changes of the other one by one (the other one loads
// the document again, see `serverOrder`).

/** Random numbers from 0 to 1, the same ones for a `seed` (mulberry32). */
function randomOf(seed: number) {
  let state = seed * 7919;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), state | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
  };
}

/** Selects the text of `block` from `start` to `end`. */
function $select(block: ElementNode, start: number, end: number) {
  const selection = block.selectStart();
  const move = (point: PointType, offset: number) => {
    let left = offset;
    for (const text of block.getAllTextNodes()) {
      const size = text.getTextContentSize();
      if (left <= size) return point.set(text.getKey(), left, "text");
      left -= size;
    }
  };
  move(selection.anchor, start);
  move(selection.focus, end);
  return selection;
}

/** The blocks with text of the editor: its paragraphs, headings and items. */
function $blocks(): ElementNode[] {
  const $in = (node: LexicalNode): ElementNode[] => {
    if (!$isElementNode(node)) return [];
    if ($isListNode(node) || $isListNode(node.getFirstChild()))
      return node.getChildren().flatMap($in);
    return [node];
  };
  return $getRoot().getChildren().flatMap($in);
}

/** Makes a random edit in the editor of `peer`. */
function edit(peer: Peer, random: () => number) {
  const [kind, where, place, size, to] = Array.from({ length: 5 }, random);
  if (kind! < 0.1) return void peer.doc.undoManager.undo();
  let written = "";
  update(peer, () => {
    $edit();
    written = $lettersIn();
  });
  // The document can show a block in another place, but never other letters
  // than the ones that this user sees.
  expect(peer.editor.getEditorState().read($lettersIn)).toBe(written);

  function $edit() {
    const blocks = $blocks();
    const index = Math.floor(where! * blocks.length);
    const block = blocks[index];
    if (!block) return void $getRoot().append($createParagraphNode());
    const length = block.getTextContentSize();
    const start = Math.floor(place! * (length + 1));
    const end = Math.min(length, start + 1 + Math.floor(size! * 8));
    const caret = () => $select(block, start, start);
    const range = () => $select(block, start, end);
    const top = block.getTopLevelElementOrThrow();
    if ($isListItemNode(block) && to! < 0.4) {
      const indent = block.getIndent() + (to! < 0.25 ? 1 : -1);
      block.setIndent(Math.max(0, indent));
    } else if (kind! < 0.25) caret().insertText("xyz");
    else if (kind! < 0.3) caret().insertLineBreak();
    else if (kind! < 0.4) caret().insertParagraph();
    else if (kind! < 0.55) range().formatText("bold");
    else if (kind! < 0.65) range().formatText("italic");
    else if (kind! < 0.75) range().removeText();
    else if (kind! < 0.8) {
      caret();
      $insertList(size! < 0.5 ? "bullet" : "number");
    } else if (kind! < 0.83) {
      caret();
      $removeList();
    } else if (kind! < 0.85) {
      if (start === end) return;
      range();
      $toggleLink(size! < 0.7 ? "https://docukit.dev" : null);
    } else if (kind! < 0.87) {
      if ($isParagraphNode(block))
        block.replace($createHeadingNode("h1"), true);
    } else if (kind! < 0.93) {
      // At the start of the document, it would ask the browser.
      if (index > 0) block.selectStart().deleteCharacter(true);
    } else if (kind! < 0.95) {
      // Another block with most of its text, as an agent writes it.
      if ($isListItemNode(block)) return;
      const text = block.getTextContent();
      const next = text.slice(0, start) + "XYZ" + text.slice(end);
      const other = $createParagraphNode().append($createTextNode(next));
      block.replace(other);
      other.selectEnd();
    } else {
      const target = $getRoot().getChildAtIndex(
        Math.floor(to! * $getRoot().getChildrenSize()),
      );
      if (target && !target.is(top)) target.insertBefore(top);
    }
  }
}

/** The letters of the editor, in any order. */
const $lettersIn = () =>
  [...$getRoot().getTextContent().replace(/\s/g, "")].sort().join("");

/**
 * What the editor shows: its nodes, without the format that a paragraph gives
 * to what is typed in it when it is empty. The document does not have it
 * while the paragraph has text: Lexical exports the one of its first text.
 */
function shownIn({ editor }: Peer) {
  const shown = (node: LexicalNode): unknown[] => [
    { ...node.exportJSON(), textFormat: 0 },
    $isElementNode(node) ? node.getChildren().map(shown) : [],
  ];
  return editor.getEditorState().read(() => shown($getRoot()));
}

const starts = {
  paragraphs: () => {
    for (const text of ["abcdefghijkl", "mnopqrstuvwx"])
      $getRoot().append($createParagraphNode().append($createTextNode(text)));
  },
  "a list": () => {
    const items = ["one", "two", "three", "four", "five"].map((text) =>
      $createListItemNode().append($createTextNode(text)),
    );
    $getRoot().append($createListNode("bullet").append(...items));
  },
};

// A seed is one session of 3 rounds; CI runs seeds 1 to 100, `SEEDS=n`
// runs 1 to n (see `tests/utils/seeds.ts`). More time than other tests: it
// is many sessions.
test.each(Object.entries(starts))(
  "two editors always show the document they share: %s",
  { timeout: seedTimeout(8000) },
  async (_name, $start) => {
    for (let seed = 1; seed <= seedCount(100); seed++) {
      // Pending microtasks (DocNode and the binding queue some) keep each
      // seed's documents until they run: without a pause between seeds,
      // 5,000 seeds need over 2 GB.
      await new Promise((resolve) => setImmediate(resolve));
      const random = randomOf(seed);
      const [peerA, peerB] = createPeers($start, 2, [], { undo: true });
      let [first, second] = [peerA!, peerB!];
      for (let round = 0; round < 3; round++) {
        for (const peer of [first, second])
          for (let i = 0; i < 4; i++) edit(peer, random);
        if (random() < 0.5) [first, second] = [second, first];
        second = serverOrder(first, second);
        const message = `seed ${seed}, round ${round}`;
        for (const peer of [first, second]) {
          const loaded = createPeer(peer.doc.toJSON());
          expect(shownIn(peer), message).toStrictEqual(shownIn(loaded));
          peer.start = peer.doc.toJSON();
        }
        expect(first.doc.toJSON(), message).toStrictEqual(second.doc.toJSON());
      }
    }
  },
);
