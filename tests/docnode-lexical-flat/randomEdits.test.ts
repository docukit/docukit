import { $toggleLink } from "@lexical/link";
import {
  $createListItemNode,
  $createListNode,
  $insertList,
  $isListItemNode,
  $removeList,
} from "@lexical/list";
import { $createHeadingNode } from "@lexical/rich-text";
import { $patchStyleText } from "@lexical/selection";
import {
  $createTableCellNode,
  $createTableRowNode,
  $isTableCellNode,
  $isTableRowNode,
} from "@lexical/table";
import {
  $createParagraphNode,
  $getNodeByKey,
  $getRoot,
  $isElementNode,
  $isParagraphNode,
  $isTextNode,
  $setCompositionKey,
  $setSelection,
  type ElementNode,
  type LexicalNode,
  type PointType,
} from "lexical";
import { expect, test } from "vitest";
import { seedCount, seedTimeout } from "../utils/seeds.js";
import {
  $lines,
  $list,
  $paragraph,
  $paragraphs,
  $table,
  createPeers,
  openAgain,
  redo,
  shown,
  shownByAll,
  syncAll,
  undo,
  update,
  type Peer,
} from "./utils.js";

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

type Random = () => number;

const oneOf = <T>(random: Random, all: readonly T[]) =>
  all[Math.floor(random() * all.length)]!;

/** Selects the text of `line` from `start` to `end`. */
function $selectIn(line: ElementNode, start: number, end: number) {
  const selection = line.selectStart();
  const move = (point: PointType, offset: number) => {
    let left = offset;
    for (const text of line.getAllTextNodes()) {
      const size = text.getTextContentSize();
      if (left <= size) return point.set(text.getKey(), left, "text");
      left -= size;
    }
  };
  move(selection.anchor, start);
  move(selection.focus, end);
  return selection;
}

const $isInCell = (node: LexicalNode) =>
  node.getParents().some((parent) => $isTableCellNode(parent));

/** What somebody can do in a line, or with the block that it is in. */
const EDITS: ((line: ElementNode, random: Random) => void)[] = [
  ...["type", "type", "type", "word", "word"].map(
    (kind) => (line: ElementNode, random: Random) => {
      const at = Math.floor(random() * (line.getTextContentSize() + 1));
      const text =
        kind === "word" ? "word " : oneOf(random, ["a", "xyz", "😀"]);
      $selectIn(line, at, at).insertText(text);
    },
  ),
  // Enter, and a line break.
  ...[0, 1, 2].map((kind) => (line: ElementNode, random: Random) => {
    const at = Math.floor(random() * (line.getTextContentSize() + 1));
    const selection = $selectIn(line, at, at);
    if (kind > 0) selection.insertParagraph();
    else selection.insertLineBreak();
  }),
  // What is selected: deleted, replaced or with another format.
  ...[0, 1, 2, 3, 4, 5].map((kind) => (line: ElementNode, random: Random) => {
    const size = line.getTextContentSize();
    const start = Math.floor(random() * size);
    const end = Math.min(size, start + 1 + Math.floor(random() * 8));
    const selection = $selectIn(line, start, end);
    if (kind === 0) selection.removeText();
    else if (kind === 1) selection.insertText("new");
    else if (kind === 2) selection.formatText("bold");
    else if (kind === 3)
      selection.formatText(oneOf(random, ["italic", "code"]));
    else if (kind === 4)
      $patchStyleText(selection, { color: oneOf(random, ["red", null]) });
    else if (start < end)
      $toggleLink(oneOf(random, ["https://docukit.dev", null]));
  }),
  // Over some lines.
  (line, random) => {
    const next = line.getNextSibling();
    if (!$isElementNode(next) || !$lines().includes(next)) return;
    const start = Math.floor(random() * (line.getTextContentSize() + 1));
    const end = Math.floor(random() * (next.getTextContentSize() + 1));
    const selection = $selectIn(line, start, start);
    selection.focus.set(next.getKey(), 0, "element");
    const texts = next.getAllTextNodes();
    if (texts[0])
      selection.focus.set(
        texts[0].getKey(),
        Math.min(end, texts[0].getTextContentSize()),
        "text",
      );
    if (random() < 0.5) selection.removeText();
    else selection.formatText("bold");
  },
  // Backspace at the start of a line. In the first one of all of them, or of a
  // cell, it would ask the browser.
  (line) => {
    if (
      line.getPreviousSibling() ||
      (!$isInCell(line) && !line.is($lines()[0]))
    )
      line.selectStart().deleteCharacter(true);
  },
  ...(["bullet", "number", "check"] as const).map((type) => {
    return (line: ElementNode) => {
      line.selectStart();
      $insertList(type);
    };
  }),
  (line) => {
    if ($isListItemNode(line)) line.toggleChecked();
  },
  (line) => {
    line.selectStart();
    $removeList();
  },
  ...[1, 1, -1].map((by) => (line: ElementNode) => {
    line.setIndent(Math.max(0, line.getIndent() + by));
  }),
  (line) => {
    if ($isParagraphNode(line)) line.replace($createHeadingNode("h1"), true);
  },
  (line, random) => {
    line.setFormat(oneOf(random, ["center", "right"]));
  },
  // To another place, with the block that it is in: also from or to a table.
  ...[0, 1].map((kind) => (line: ElementNode, random: Random) => {
    const block = kind === 0 ? line.getTopLevelElementOrThrow() : line;
    const target = oneOf(random, $lines());
    if ($isListItemNode(block) !== $isListItemNode(target)) return;
    if (target.is(block) || block.isParentOf(target)) return;
    if (!block.getPreviousSibling() && !block.getNextSibling()) return;
    if ($isListItemNode(block) && block.getParent()?.getChildrenSize() === 1)
      return;
    if (random() < 0.5) target.insertBefore(block);
    else target.insertAfter(block);
  }),
  (line, random) => {
    const block = line.getTopLevelElementOrThrow();
    const other = oneOf(random, [
      () => $table([["", "x"]]),
      () => $list("check", "one", "  two"),
      () => $paragraph("pasted"),
    ])();
    block.insertAfter(other);
  },
  (line) => {
    const block = line.getTopLevelElementOrThrow();
    if ($getRoot().getChildrenSize() > 1) block.remove();
  },
  // A row or a cell more, or less.
  ...[0, 1, 2].map((kind) => (line: ElementNode) => {
    const cell = line.getParents().find((node) => $isTableCellNode(node));
    const row = cell?.getParent();
    if (!cell || !$isTableRowNode(row)) return;
    const $cell = () => $createTableCellNode().append($createParagraphNode());
    if (kind === 0)
      row.insertAfter(
        $createTableRowNode().append(...row.getChildren().map($cell)),
      );
    else if (kind === 1) cell.insertAfter($cell());
    else if (row.getNextSibling()) row.remove();
  }),
];

function $edit(random: Random) {
  const lines = $lines();
  const $do = oneOf(random, EDITS);
  if (lines.length === 0) $getRoot().append($createParagraphNode());
  else $do(oneOf(random, lines), random);
  // What other people do moves the selection, if there is one.
  if (random() < 0.5) $setSelection(null);
}

/** Makes a random edit in the editor of `peer`. */
const edit = (peer: Peer, random: Random) => update(peer, () => $edit(random));

const starts = {
  paragraphs: () => $paragraphs("abcdefghijkl", "mnopqrstuvwx"),
  "a list": () =>
    $getRoot().append(
      $list("bullet", "one", "  two", "  three", "four"),
      $createListNode("number").append(
        $createListItemNode().append($createParagraphNode()),
      ),
    ),
  "a table": () =>
    $getRoot().append(
      $paragraph("before"),
      $table([
        ["a1", "b1"],
        ["a2", "b2"],
      ]),
      $paragraph("after"),
    ),
};

// A seed is one session; CI runs seeds 1 to 100 of each, `SEEDS=n` runs 1 to n
// (see `tests/utils/seeds.ts`).
const seeds = async (run: (random: Random, seed: number) => void) => {
  for (let seed = 1; seed <= seedCount(100); seed++) {
    // The microtasks of a seed keep its documents until they run.
    await new Promise((resolve) => setImmediate(resolve));
    try {
      run(randomOf(seed), seed);
    } catch (error) {
      throw new Error(`Seed ${seed}`, { cause: error });
    }
  }
};

test.each(Object.entries(starts))(
  "all the editors show the document that they share: %s",
  { timeout: seedTimeout(8000) },
  (_name, $start) =>
    seeds((random) => {
      const peers = createPeers($start, { count: 3 });
      for (let round = 0; round < 3; round++) {
        for (const peer of peers)
          for (let i = 0; i < 3; i++)
            if (random() < 0.1) undo(peer);
            else edit(peer, random);
        syncAll(peers);
        shownByAll(peers);
        const [first, ...others] = peers.map(({ doc }) => doc.toJSON());
        for (const other of others) expect(other).toStrictEqual(first);
      }
    }),
);

test.each(Object.entries(starts))(
  "two editors of a document show it, also with edits that wait: %s",
  { timeout: seedTimeout(8000) },
  (_name, $start) =>
    seeds((random) => {
      const [ana] = createPeers($start, { count: 1 });
      const bob = openAgain(ana!);
      for (let round = 0; round < 6; round++) {
        // Lexical commits it later, and `bob` changes the document before.
        ana!.editor.update(() => $edit(random));
        for (let i = 0; i < 2; i++) edit(bob, random);
        ana!.editor.update(() => undefined, { discrete: true });
        shownByAll([ana!, bob]);
      }
    }),
);

test.each(Object.entries(starts))(
  "the letter that somebody composes stays while others edit: %s",
  { timeout: seedTimeout(8000) },
  (_name, $start) =>
    seeds((random) => {
      const peers = createPeers($start);
      const [ana, bob] = peers;
      // It shows then what waited.
      const compose = ($edit: () => void) =>
        ana!.editor.update($edit, { discrete: true });
      for (let round = 0; round < 3; round++) {
        const texts = ana!.editor.read(() => $getRoot().getAllTextNodes());
        if (texts.length === 0) return;
        const key = oneOf(random, texts).getKey();
        const $composed = () => {
          const node = $getNodeByKey(key);
          if (!$isTextNode(node)) throw new Error("The composition ended");
          return node;
        };
        compose(() => {
          $composed().select();
          $setCompositionKey(key);
        });
        for (let i = 0; i < 3; i++) {
          compose(() => {
            const text = $composed().getTextContent();
            $composed().setTextContent(`${text}に`).select();
          });
          edit(bob!, random);
          if (random() < 0.7) syncAll(peers);
          expect(ana!.editor.read(() => $composed().isAttached())).toBe(true);
        }
        compose(() => $setCompositionKey(null));
        syncAll(peers);
        shownByAll(peers);
      }
    }),
);

/** Some blocks, as an app makes them again from another format. */
function $blocks(random: Random) {
  const word = () =>
    oneOf(random, ["alpha one", "bravo", "- bravo", "charlie!", ""]);
  const kinds: (() => ElementNode)[] = [
    () => $paragraph(word()),
    () => $createHeadingNode("h1").append(...$paragraph(word()).getChildren()),
    () => $list("bullet", word(), `  ${word()}`, word()),
    () => $list("number", `  ${word()}`, word()),
    () => $table([[word(), word()]]),
  ];
  const count = 1 + Math.floor(random() * 4);
  return Array.from({ length: count }, () => oneOf(random, kinds)());
}

test(
  "an app replaces all of the document with other nodes",
  { timeout: seedTimeout(8000) },
  () =>
    seeds((random) => {
      const peers = createPeers(() => $getRoot().append(...$blocks(random)));
      for (let round = 0; round < 3; round++) {
        update(peers[0]!, () => {
          const root = $getRoot().clear();
          root.append(...$blocks(random));
          if (random() < 0.5) root.selectEnd();
        });
        syncAll(peers);
        shownByAll(peers);
      }
    }),
);

test.each(Object.entries(starts))(
  "to undo gives each state of before, and to redo each one of after: %s",
  { timeout: seedTimeout(8000) },
  (_name, $start) =>
    seeds((random) => {
      const [ana] = createPeers($start, { count: 1 });
      const states = [shown(ana!)];
      for (let i = 0; i < 8; i++) {
        const steps = ana!.sent.length;
        edit(ana!, random);
        if (ana!.sent.length > steps) states.push(shown(ana!));
      }
      for (const state of states.slice(0, -1).reverse()) {
        undo(ana!);
        expect(shown(ana!)).toBe(state);
      }
      for (const state of states.slice(1)) {
        redo(ana!);
        expect(shown(ana!)).toBe(state);
      }
    }),
);

test.each(Object.entries(starts))(
  "to undo leaves what another person wrote since then, and to redo too: %s",
  { timeout: seedTimeout(8000) },
  (_name, $start) =>
    seeds((random) => {
      const peers = createPeers($start);
      const [ana, bob] = peers;
      edit(ana!, random);
      syncAll(peers);
      const words = ["①", "②", "③"];
      for (const word of words)
        update(bob!, () => {
          const lines = $lines();
          if (lines.length === 0) $getRoot().append($createParagraphNode());
          const line = oneOf(random, $lines());
          const at = Math.floor(random() * (line.getTextContentSize() + 1));
          $selectIn(line, at, at).insertText(word);
        });
      syncAll(peers);
      const before = shownByAll(peers);
      const steps = ana!.sent.length;
      undo(ana!);
      const isUndone = ana!.sent.length > steps;
      syncAll(peers);
      const after = shownByAll(peers);
      for (const word of words) expect(after).toContain(word);
      if (!isUndone) return;
      redo(ana!);
      syncAll(peers);
      expect(shownByAll(peers)).toBe(before);
    }),
);

/** Types `words` in some places. Returns what the editor shows then. */
function typeWords(peer: Peer, random: Random, words: readonly string[]) {
  for (const word of words)
    update(peer, () => {
      if ($lines().length === 0) $getRoot().append($createParagraphNode());
      const line = oneOf(random, $lines());
      const at = Math.floor(random() * (line.getTextContentSize() + 1));
      $selectIn(line, at, at).insertText(word);
    });
}

test.each(Object.entries(starts))(
  "to undo some steps leaves what another person did since then: %s",
  { timeout: seedTimeout(8000) },
  (_name, $start) =>
    seeds((random) => {
      const peers = createPeers($start);
      const [ana, bob] = peers;
      for (let i = 0; i < 3; i++) edit(ana!, random);
      syncAll(peers);
      for (let i = 0; i < 3; i++) edit(bob!, random);
      const words = ["①", "②", "③"];
      typeWords(bob!, random, words);
      syncAll(peers);
      for (let i = 0; i < 3; i++) {
        undo(ana!);
        syncAll(peers);
        const text = shownByAll(peers);
        for (const word of words) expect(text).toContain(word);
      }
      for (let i = 0; i < 3; i++) redo(ana!);
      syncAll(peers);
      shownByAll(peers);
    }),
);
