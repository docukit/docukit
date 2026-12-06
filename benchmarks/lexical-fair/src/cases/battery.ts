// The adversarial battery of the research harness (fair-comparison/battery.ts): the union of the suites of four
// research options ("source" lists them: 1, 2, 5 and flat), without exact duplicates, with the expectations fixed before
// anything ran. Every case is expressed with Lexical editor commands. Titles are translated to English; behavior and
// expectations are unchanged.
//
// Left out here (see README "What was dropped"): the 7 direct-delivery cases (the same batch twice, batches in reverse
// or shuffled order, a delete that arrives before its insert, two replicas that receive concurrent batches in
// different orders). They test P2P delivery; in Base mode the server gives every client one order and no duplicates.
// The research ran the long offline case by direct delivery in server order (because of a DocSync consolidation bug);
// here it runs through the same emulated server as every other case.
import { $toggleLink } from "@lexical/link";
import {
  $createTableNodeWithDimensions,
  $isTableCellNode,
  $isTableNode,
} from "@lexical/table";
import {
  $createLineBreakNode,
  $createParagraphNode,
  $createTextNode,
  $getRoot,
  type ElementNode,
} from "lexical";

import {
  $alignSelectionFormat,
  $block,
  $child,
  $p,
  $selectEndOf,
  $selectIn,
  type DocumentView,
  type Edit,
  type PeerName,
  type Step,
} from "./editing.ts";
import type { CaseDefinition, Expected } from "./types.ts";

const exact = (text: string): Expected => ({ kind: "exact", text });
const check = (
  description: string,
  test: (view: DocumentView) => boolean,
): Expected => ({ kind: "check", description, test });

// ---------------------------------------------------------------- edits

/** Caret in text node number `textIndex` of the block (not in its neighbour). */
function $caretInText(path: number[], textIndex: number, offset: number) {
  const text = $block(path).getAllTextNodes()[textIndex];
  if (text === undefined) throw new Error(`no text ${textIndex}`);
  return text.select(offset, offset);
}

const $initParagraphs =
  (...texts: string[]): Edit =>
  () => {
    $getRoot().append(...texts.map($p));
  };
const $insertAt =
  (offset: number, text: string, path: number[] = [0]): Edit =>
  () => {
    $selectIn(path, offset).insertText(text);
  };
const $deleteRange =
  (from: number, to: number, path: number[] = [0]): Edit =>
  () => {
    $selectIn(path, from, to).removeText();
  };
const $bold =
  (from: number, to: number, path: number[] = [0]): Edit =>
  () => {
    $alignSelectionFormat($selectIn(path, from, to)).formatText("bold");
  };
const $italic =
  (from: number, to: number, path: number[] = [0]): Edit =>
  () => {
    $alignSelectionFormat($selectIn(path, from, to)).formatText("italic");
  };
const $linkRange =
  (from: number, to: number, url = "https://x"): Edit =>
  () => {
    $selectIn([0], from, to);
    $toggleLink(url);
  };
const $enterAt =
  (offset: number, path: number[] = [0]): Edit =>
  () => {
    $selectIn(path, offset).insertParagraph();
  };
/** Backspace at the start of block `index`: joins it with the previous one. */
const $joinWithPrevious =
  (index: number): Edit =>
  () => {
    $block([index]).selectStart().deleteCharacter(true);
  };
/** Moves block `from` right after block `to`. */
const $moveAfter =
  (from: number, to: number): Edit =>
  () => {
    $block([to]).insertAfter($block([from]));
  };

// ---------------------------------------------------------------- table cells and view checks

function $cell(row: number, column: number): ElementNode {
  const table = $getRoot().getChildren().find($isTableNode);
  if (table === undefined) throw new Error("no table");
  const cell = $child($child(table, row), column);
  if (!$isTableCellNode(cell)) throw new Error("expected a cell");
  return cell;
}

const $initTableWithOutside: Edit = () => {
  $getRoot().append(
    $createTableNodeWithDimensions(2, 2, false),
    $p("outside"),
    $p("tail"),
  );
};
const $initTableWithTwoInCell: Edit = () => {
  $getRoot().append($createTableNodeWithDimensions(2, 2, false), $p("outside"));
  const cell = $cell(0, 0);
  cell.clear();
  cell.append($p("inside"), $p("second"));
};

const cellText = (view: DocumentView, row: number, column: number) => {
  const table = view.blocks.find((block) => block.type === "table");
  const cell = table?.children?.[row]?.children?.[column];
  return (cell?.children ?? []).map((block) => block.text);
};
const rootTexts = (view: DocumentView) =>
  view.blocks.filter((block) => block.type !== "table").map((b) => b.text);
const texts = (view: DocumentView) => view.blocks.map((b) => b.text);
const boldAt = (view: DocumentView, index: number): boolean => {
  let at = 0;
  for (const run of view.blocks[0]?.runs ?? []) {
    if (index < at + run.text.length) return (run.format & 1) === 1;
    at += run.text.length;
  }
  return false;
};

// ---------------------------------------------------------------- builders

type PeerEdits = Partial<Record<PeerName, Edit | Edit[]>>;
type Head = { slug: string; title: string; source: string; story: string };

function buildSteps(
  edits: Record<string, Edit>,
  peerEdits: PeerEdits,
  prefix = "",
): Step[] {
  const steps: Step[] = [];
  for (const [peer, list] of Object.entries(peerEdits) as [
    PeerName,
    Edit | Edit[] | undefined,
  ][]) {
    if (list === undefined) continue;
    for (const [index, edit] of [list].flat().entries()) {
      const name = `${prefix}${peer}${index}`;
      edits[name] = edit;
      steps.push({ peer, edit: name });
    }
  }
  return steps;
}

const make = (
  head: Head,
  init: Edit,
  edits: Record<string, Edit>,
  steps: Step[],
  peers: PeerName[],
  expected: Expected,
): CaseDefinition => ({
  id: `battery/${head.slug}`,
  suite: "battery",
  title: head.title,
  source: head.source,
  story: head.story,
  init,
  edits,
  peers,
  steps,
  expected,
});

/** Everyone offline, each does their edits, then everyone syncs. */
function concurrent(
  head: Head,
  init: Edit,
  peerEdits: PeerEdits,
  expected: Expected,
): CaseDefinition {
  const edits: Record<string, Edit> = {};
  const steps: Step[] = ["offline", ...buildSteps(edits, peerEdits), "sync"];
  return make(
    head,
    init,
    edits,
    steps,
    Object.keys(peerEdits) as PeerName[],
    expected,
  );
}

/** A first synced round, then a concurrent round. */
function afterSync(
  head: Head,
  init: Edit,
  before: PeerEdits,
  concurrentEdits: PeerEdits,
  expected: Expected,
): CaseDefinition {
  const edits: Record<string, Edit> = {};
  const steps: Step[] = [
    ...buildSteps(edits, before, "before-"),
    "sync",
    "offline",
    ...buildSteps(edits, concurrentEdits),
    "sync",
  ];
  const peers = [
    ...new Set([...Object.keys(before), ...Object.keys(concurrentEdits)]),
  ] as PeerName[];
  return make(head, init, edits, steps, peers, expected);
}

const DOG = "The quick brown fox jumps over the lazy dog.";
const OFFLINE_EDITS = 2000;

/** One peer offline for a very long time while the other makes 2,000 edits. */
function offlineCase(): CaseDefinition {
  const edits: Record<string, Edit> = { late: $insertAt(35, "very ") };
  const steps: Step[] = ["offline", { peer: "b", edit: "late" }];
  for (let index = 0; index < OFFLINE_EDITS; index++) {
    edits[`e${index}`] =
      index % 5 === 0 ? $deleteRange(1, 2) : $insertAt(1, "x");
    steps.push({ peer: "a", edit: `e${index}` });
  }
  steps.push("sync");
  return make(
    {
      slug: "offline-very-long",
      title: `a peer offline for a very long time (${OFFLINE_EDITS} edits by the other)`,
      source: "1,2,5,flat",
      story: `"${DOG}": B, offline, types "very " before "lazy" while A makes ${OFFLINE_EDITS} edits near the start (x inserted, every 5th edit deletes a letter)`,
    },
    $initParagraphs(DOG),
    edits,
    steps,
    ["a", "b"],
    check("the offline insertion is still before lazy dog", (v) =>
      (v.blocks[0]?.text ?? "").includes("very lazy dog."),
    ),
  );
}

// ---------------------------------------------------------------- the battery

export const BATTERY: CaseDefinition[] = [
  // --- identity, not context ---
  concurrent(
    {
      slug: "copy-ahead-while-insert-between-words",
      title:
        "cat dog: whole copy pasted ahead while another inserts between the words",
      source: "1,5,flat",
      story:
        '"cat dog": A types " X" after "cat" while B types "cat dog " at the start',
    },
    $initParagraphs("cat dog"),
    { a: $insertAt(3, " X"), b: $insertAt(0, "cat dog ") },
    exact('paragraph("cat dog cat X dog")'),
  ),
  concurrent(
    {
      slug: "copy-behind-while-insert-between-words",
      title:
        "cat dog: whole copy pasted behind while another inserts between the words",
      source: "1,5,flat",
      story:
        '"cat dog": A types " X" after "cat" while B types " cat dog" at the end',
    },
    $initParagraphs("cat dog"),
    { a: $insertAt(3, " X"), b: $insertAt(7, " cat dog") },
    exact('paragraph("cat X dog cat dog")'),
  ),
  concurrent(
    {
      slug: "delete-a-insert-around-it",
      title:
        "abc: A deletes a, B inserts p right after a, C inserts q right before it",
      source: "1,2,5,flat",
      story:
        '"abc": A deletes "a", B types "p" after "a", C types "q" before "a"',
    },
    $initParagraphs("abc"),
    { a: $deleteRange(0, 1), b: $insertAt(1, "p"), c: $insertAt(0, "q") },
    exact('paragraph("qpbc")'),
  ),
  concurrent(
    {
      slug: "identical-rows-in-paragraph",
      title: "identical rows in one paragraph: the edit stays in its row",
      source: "5",
      story:
        '"item; item; item; item; ": A types "!" after the 4th "item" while B types "item; " at the start',
    },
    $initParagraphs("item; item; item; item; "),
    { a: $insertAt(16, "!"), b: $insertAt(0, "item; ") },
    exact('paragraph("item; item; item; item!; item; ")'),
  ),
  concurrent(
    {
      slug: "identical-rows-with-line-breaks",
      title: "identical rows with line breaks: each edit in its row",
      source: "2",
      story:
        'row⏎row⏎row⏎row: A types "X" at the end of the 3rd row while B types "Y" at the start of the 2nd',
    },
    () => {
      $getRoot().append(
        $createParagraphNode().append(
          $createTextNode("row"),
          $createLineBreakNode(),
          $createTextNode("row"),
          $createLineBreakNode(),
          $createTextNode("row"),
          $createLineBreakNode(),
          $createTextNode("row"),
        ),
      );
    },
    {
      a: () => void $caretInText([0], 2, 3).insertText("X"),
      b: () => void $caretInText([0], 1, 0).insertText("Y"),
    },
    exact('paragraph("row" br "Yrow" br "rowX" br "row")'),
  ),
  concurrent(
    {
      slug: "identical-rows-as-paragraphs",
      title: "identical rows as paragraphs: the edit stays in its row",
      source: "flat",
      story:
        'four "row" paragraphs: A types "!" at the end of the 3rd while B inserts a new "row" paragraph at the top',
    },
    $initParagraphs("row", "row", "row", "row"),
    {
      a: () => void $selectIn([2], 3).insertText("!"),
      b: () => void $block([0]).insertBefore($p("row")),
    },
    exact(
      'paragraph("row") / paragraph("row") / paragraph("row") / paragraph("row!") / paragraph("row")',
    ),
  ),
  concurrent(
    {
      slug: "backward-typing-three-replicas",
      title: "backward typing in three replicas: the runs do not interleave",
      source: "1,2,5,flat",
      story:
        '"xy": A types c, b, a at offset 1 (so "abc"), B types "def" the same way, C types "ghi" the same way',
    },
    $initParagraphs("xy"),
    {
      a: [$insertAt(1, "c"), $insertAt(1, "b"), $insertAt(1, "a")],
      b: [$insertAt(1, "f"), $insertAt(1, "e"), $insertAt(1, "d")],
      c: [$insertAt(1, "i"), $insertAt(1, "h"), $insertAt(1, "g")],
    },
    check(
      "starts with x, ends with y, and abc, def and ghi stay whole",
      (v) => {
        const text = v.blocks[0]?.text ?? "";
        return (
          text.length === 11 &&
          text.startsWith("x") &&
          text.endsWith("y") &&
          ["abc", "def", "ghi"].every((run) => text.includes(run))
        );
      },
    ),
  ),

  // --- marks outside the characters ---
  concurrent(
    {
      slug: "typing-at-existing-link-edges",
      title: "typing at the exact edge of an existing link stays outside",
      source: "2,5",
      story:
        '"see cat now" with "cat" linked: A types "the " just before the link while B types "s" just after it',
    },
    () => {
      $getRoot().append($p("see cat now"));
      $linkRange(4, 7)();
    },
    {
      a: () => void $caretInText([0], 0, 4).insertText("the "),
      b: () => void $caretInText([0], 2, 0).insertText("s"),
    },
    exact('paragraph("see the " link<https://x>("cat") "s now")'),
  ),
  concurrent(
    {
      slug: "create-link-while-typing-at-edges",
      title: "creating a link while others type right at its edges",
      source: "1",
      story:
        '"see cat now": A links "cat", B types "s" after "cat", C types "the " before "cat"',
    },
    $initParagraphs("see cat now"),
    { a: $linkRange(4, 7), b: $insertAt(7, "s"), c: $insertAt(4, "the ") },
    exact('paragraph("see the " link<https://x>("cat") "s now")'),
  ),
  concurrent(
    {
      slug: "typing-at-link-edge-while-bold-later",
      title: "typing at the link edge while another bolds text further on",
      source: "flat",
      story:
        '"see this now" with "this" linked: A types "X" right after the link while B bolds "now"',
    },
    () => {
      $getRoot().append($p("see this now"));
      $linkRange(4, 8)();
    },
    { a: () => void $caretInText([0], 2, 0).insertText("X"), b: $bold(9, 12) },
    exact('paragraph("see " link<https://x>("this") "X " "now"{1})'),
  ),
  concurrent(
    {
      slug: "link-keeps-range-when-paragraph-bolded",
      title: "a link keeps its range when another bolds the paragraph",
      source: "2",
      story:
        '"see link here": A links "link" while B bolds the whole paragraph',
    },
    $initParagraphs("see link here"),
    { a: $linkRange(4, 8), b: $bold(0, 13) },
    exact('paragraph("see "{1} link<https://x>("link"{1}) " here"{1})'),
  ),
  concurrent(
    {
      slug: "bold-and-unbold-overlap",
      title: "overlapping bold and unbold: each side keeps its own part",
      source: "1,5",
      story:
        '"The fox jumped." with letters 4-15 bold: A bolds letters 0-9 while B unbolds letters 4-15',
    },
    () => {
      $getRoot().append($p("The fox jumped."));
      $bold(4, 15)();
    },
    { a: $bold(0, 9), b: $bold(4, 15) },
    check(
      "letters 0-3 stay bold and 9-14 not bold (the overlap may be either)",
      (v) =>
        [0, 1, 2, 3].every((i) => boldAt(v, i)) &&
        [9, 10, 11, 12, 13, 14].every((i) => !boldAt(v, i)),
    ),
  ),
  concurrent(
    {
      slug: "unbold-and-italic-overlap",
      title: "overlapping unbold and italic combine per letter",
      source: "2,flat",
      story:
        '"abcdefgh" all bold: A unbolds letters 0-5 while B italicizes letters 3-8',
    },
    () => {
      $getRoot().append($p("abcdefgh"));
      $bold(0, 8)();
    },
    { a: $bold(0, 5), b: $italic(3, 8) },
    exact('paragraph("abc" "de"{2} "fgh"{3})'),
  ),
  concurrent(
    {
      slug: "two-overlapping-bolds",
      title: "two overlapping bolds do not cut each other",
      source: "2",
      story:
        '"The fox jumped.": A bolds letters 0-7 while B bolds letters 4-15',
    },
    $initParagraphs("The fox jumped."),
    { a: $bold(0, 7), b: $bold(4, 15) },
    exact('paragraph("The fox jumped."{1})'),
  ),

  // --- emoji and surrogate pairs ---
  concurrent(
    {
      slug: "emoji-insert-around-and-delete",
      title: "emoji: inserted around and deleted, never split",
      source: "1",
      story: '"a😀b": A types "X" after 😀, B deletes 😀, C types 🎉 before 😀',
    },
    $initParagraphs("a😀b"),
    { a: $insertAt(3, "X"), b: $deleteRange(1, 3), c: $insertAt(1, "🎉") },
    exact('paragraph("a🎉Xb")'),
  ),
  concurrent(
    {
      slug: "zwj-emoji-stays-whole",
      title: "a ZWJ emoji stays whole",
      source: "2",
      story:
        '"a😀b👩‍🚀c": A deletes 😀, B types "X" after it, C types 😎 before it',
    },
    $initParagraphs("a😀b👩‍🚀c"),
    { a: $deleteRange(1, 3), b: $insertAt(3, "X"), c: $insertAt(1, "😎") },
    exact('paragraph("a😎Xb👩‍🚀c")'),
  ),
  concurrent(
    {
      slug: "repeated-emoji-delete-one-insert-ahead",
      title: "repeated emoji: one is deleted and another inserted ahead",
      source: "5",
      story:
        '"a😀b😀😀c": A types "X" after the first 😀 while B deletes the first 😀 and types 😀 at the start',
    },
    $initParagraphs("a😀b😀😀c"),
    { a: $insertAt(3, "X"), b: [$deleteRange(1, 3), $insertAt(0, "😀")] },
    exact('paragraph("😀aXb😀😀c")'),
  ),
  concurrent(
    {
      slug: "emoji-next-to-deleted-and-inserted",
      title: "emoji next to what is deleted and inserted",
      source: "flat",
      story:
        '"a😀b🍕c": A types "1" before 😀 and deletes 🍕 while B types "2" after 😀 and "Z" after 🍕',
    },
    $initParagraphs("a😀b🍕c"),
    {
      a: [$insertAt(1, "1"), $deleteRange(5, 7)],
      b: [$insertAt(3, "2"), $insertAt(5, "Z")],
    },
    exact('paragraph("a1😀2bZc")'),
  ),

  // --- Enter and Backspace ---
  concurrent(
    {
      slug: "two-enters-same-place",
      title: "two Enters at the same place: head and tail only once",
      source: "1,2,5,flat",
      story: '"Hello world": A and B both press Enter after "Hello "',
    },
    $initParagraphs("Hello world"),
    { a: $enterAt(6), b: $enterAt(6) },
    check(
      "first paragraph Hello, the other two (any order) empty and world",
      (v) => {
        const lines = texts(v);
        return (
          lines.length === 3 &&
          lines[0] === "Hello " &&
          [lines[1], lines[2]].sort().join("|") === "|world"
        );
      },
    ),
  ),
  concurrent(
    {
      slug: "enter-while-typing-in-tail",
      title: "Enter while another types in the tail of the line",
      source: "1,2,5,flat",
      story:
        '"Hello world": A presses Enter after "Hello " while B types "X" inside "world"',
    },
    $initParagraphs("Hello world"),
    { a: $enterAt(6), b: $insertAt(8, "X") },
    exact('paragraph("Hello ") / paragraph("woXrld")'),
  ),
  concurrent(
    {
      slug: "enter-while-typing-in-head",
      title: "Enter while another types in the head of the line",
      source: "1",
      story:
        '"Hello world": A presses Enter after "Hello " while B types "X" inside "Hello"',
    },
    $initParagraphs("Hello world"),
    { a: $enterAt(6), b: $insertAt(1, "X") },
    exact('paragraph("HXello ") / paragraph("world")'),
  ),
  concurrent(
    {
      slug: "text-typed-at-the-cut",
      title: "text typed exactly at the cut stays with its left neighbour",
      source: "2",
      story:
        '"Hello world": A presses Enter after "Hello " while B types "NEW" at the same place',
    },
    $initParagraphs("Hello world"),
    { a: $enterAt(6), b: $insertAt(6, "NEW") },
    exact('paragraph("Hello NEW") / paragraph("world")'),
  ),
  concurrent(
    {
      slug: "backspace-join-while-typing-second-line",
      title: "Backspace (join) while another types in the second line",
      source: "1,2,5,flat",
      story:
        '"Hello" / " world": A joins the lines with Backspace while B types "X" inside " world"',
    },
    $initParagraphs("Hello", " world"),
    { a: $joinWithPrevious(1), b: $insertAt(1, "X", [1]) },
    exact('paragraph("Hello Xworld")'),
  ),
  afterSync(
    {
      slug: "enter-then-join-while-typing-tail",
      title:
        "Enter, then a peer joins the same line while another types in the tail",
      source: "1,2",
      story:
        '"Hello world": A presses Enter after "Hello ", sync; then B joins the two lines while A types "X" inside "world"',
    },
    $initParagraphs("Hello world"),
    { a: $enterAt(6) },
    { b: $joinWithPrevious(1), a: $insertAt(2, "X", [1]) },
    exact('paragraph("Hello woXrld")'),
  ),

  // --- offline ---
  offlineCase(),

  // --- undo ---
  make(
    {
      slug: "undo-insert-keeps-peer-typing-around",
      title: "undoing an insertion keeps what another typed around it",
      source: "2",
      story:
        '"ab": A types "XY" after "a", sync; B types "Z" between X and Y, sync; A undoes, sync',
    },
    $initParagraphs("ab"),
    { xy: $insertAt(1, "XY"), z: $insertAt(2, "Z") },
    [
      { peer: "a", edit: "xy" },
      "sync",
      { peer: "b", edit: "z" },
      "sync",
      { peer: "a", undo: true },
      "sync",
    ],
    ["a", "b"],
    exact('paragraph("aZb")'),
  ),
  make(
    {
      slug: "undo-delete-restores-in-place",
      title: "undoing a delete restores the text in its original place",
      source: "2",
      story:
        '"abcd": A deletes "bc", sync; B types "Z" where it was, sync; A undoes, sync',
    },
    $initParagraphs("abcd"),
    { del: $deleteRange(1, 3), z: $insertAt(1, "Z") },
    [
      { peer: "a", edit: "del" },
      "sync",
      { peer: "b", edit: "z" },
      "sync",
      { peer: "a", undo: true },
      "sync",
    ],
    ["a", "b"],
    exact('paragraph("aZbcd")'),
  ),
  make(
    {
      slug: "undo-delete-does-not-revive-peer-delete",
      title: "undoing a delete does not bring back what another also deleted",
      source: "2",
      story:
        '"abcd": offline, A deletes "bc" while B deletes "c"; sync; A undoes, sync',
    },
    $initParagraphs("abcd"),
    { aDel: $deleteRange(1, 3), bDel: $deleteRange(2, 3) },
    [
      "offline",
      { peer: "a", edit: "aDel" },
      { peer: "b", edit: "bDel" },
      "sync",
      { peer: "a", undo: true },
      "sync",
    ],
    ["a", "b"],
    exact('paragraph("abd")'),
  ),
  make(
    {
      slug: "undo-redo-only-own",
      title: "undo and redo: revert only your own edit and bring it back",
      source: "1",
      story:
        '"abc": A types "X" after "a", sync; B types "Y" after "b", sync; A undoes, sync; A redoes, sync',
    },
    $initParagraphs("abc"),
    { x: $insertAt(1, "X"), y: $insertAt(3, "Y") },
    [
      { peer: "a", edit: "x" },
      "sync",
      { peer: "b", edit: "y" },
      "sync",
      { peer: "a", undo: true },
      "sync",
      { peer: "a", redo: true },
      "sync",
    ],
    ["a", "b"],
    exact('paragraph("aXbYc")'),
  ),

  // --- moving blocks ---
  concurrent(
    {
      slug: "type-in-neighbour-while-block-moves",
      title: "typing in a neighbour block while another block moves",
      source: "flat",
      story:
        'one / two / three: A moves "three" right after "one" while B types "-typed" at the end of "one"',
    },
    $initParagraphs("one", "two", "three"),
    {
      a: $moveAfter(2, 0),
      b: () => void $selectEndOf([0]).insertText("-typed"),
    },
    exact('paragraph("one-typed") / paragraph("three") / paragraph("two")'),
  ),
  concurrent(
    {
      slug: "type-inside-moving-block",
      title: "typing inside the block that moves",
      source: "flat",
      story:
        'one / two / three: A moves "three" right after "one" while B types "-typed" at the end of "three"',
    },
    $initParagraphs("one", "two", "three"),
    {
      a: $moveAfter(2, 0),
      b: () => void $selectEndOf([2]).insertText("-typed"),
    },
    exact('paragraph("one") / paragraph("three-typed") / paragraph("two")'),
  ),
  concurrent(
    {
      slug: "same-block-moved-to-two-places",
      title: "two people move the same block to different places",
      source: "flat",
      story:
        'one / two / three / four: A moves "two" after "three" while B moves "two" after "four"',
    },
    $initParagraphs("one", "two", "three", "four"),
    { a: $moveAfter(1, 2), b: $moveAfter(1, 3) },
    check(
      "each paragraph appears exactly once",
      (v) => [...texts(v)].sort().join("|") === "four|one|three|two",
    ),
  ),
  concurrent(
    {
      slug: "type-in-block-moved-into-cell",
      title: "typing in a block while it moves into another container (a cell)",
      source: "flat",
      story:
        '2×2 table / "outside" / "tail": A moves "outside" into cell (0,0) while B types "!!" at its end',
    },
    $initTableWithOutside,
    {
      a: () => void $cell(0, 0).append($block([1])),
      b: () => void $selectEndOf([1]).insertText("!!"),
    },
    check(
      "the edited paragraph is inside the cell, once",
      (v) =>
        cellText(v, 0, 0).includes("outside!!") &&
        rootTexts(v).length === 1 &&
        rootTexts(v)[0] === "tail",
    ),
  ),
  make(
    {
      slug: "undo-move-out-of-container",
      title:
        "moving a block out of a container and undoing puts it back inside",
      source: "flat",
      story:
        'cell (0,0) holds "inside" / "second", then "outside": A moves "second" after "outside", sync; A undoes, sync',
    },
    $initTableWithTwoInCell,
    {
      out: () => {
        const second = $child($cell(0, 0), 1);
        $block([1]).insertAfter(second);
      },
    },
    [{ peer: "a", edit: "out" }, "sync", { peer: "a", undo: true }, "sync"],
    ["a", "b"],
    check(
      "the cell has inside and second again, and outside stays outside",
      (v) =>
        cellText(v, 0, 0).join("|") === "inside|second" &&
        rootTexts(v).join("|") === "outside",
    ),
  ),
  concurrent(
    {
      slug: "delete-block-while-moved",
      title: "deleting a block while another moves it: the delete wins",
      source: "flat",
      story:
        'one / two / three: A moves "three" right after "one" while B deletes "three"',
    },
    $initParagraphs("one", "two", "three"),
    { a: $moveAfter(2, 0), b: () => void $block([2]).remove() },
    exact('paragraph("one") / paragraph("two")'),
  ),

  // --- rare conflicts (2026-12-06): shown, never counted (subjective in classification.ts) ---
  concurrent(
    {
      slug: "two-enters-different-places",
      title: "two Enters in different places of a paragraph keep its order",
      source: "simple-ops",
      story:
        '"one two three": A presses Enter after "one " while B presses Enter after "two "',
    },
    $initParagraphs("one two three"),
    { a: $enterAt(4), b: $enterAt(8) },
    exact('paragraph("one ") / paragraph("two ") / paragraph("three")'),
  ),
  concurrent(
    {
      slug: "bold-in-paragraph-joined-with-previous",
      title:
        "a word bolded in a paragraph that another joins with the one before",
      source: "simple-ops",
      story:
        '"one " / "two three four": A bolds "three" while B presses Backspace at the start of the second paragraph',
    },
    $initParagraphs("one ", "two three four"),
    { a: $bold(4, 9, [1]), b: $joinWithPrevious(1) },
    exact('paragraph("one two " "three"{1} " four")'),
  ),
  concurrent(
    {
      slug: "bold-in-tail-while-enter",
      title: "a word bolded in the tail of a line that another splits",
      source: "simple-ops",
      story:
        '"one two three four": A bolds "three" while B presses Enter after "one "',
    },
    $initParagraphs("one two three four"),
    { a: $bold(8, 13), b: $enterAt(4) },
    exact('paragraph("one ") / paragraph("two " "three"{1} " four")'),
  ),
  concurrent(
    {
      slug: "two-words-formatted",
      title: "two people format different words of the same text",
      source: "simple-ops",
      story: '"one two three four": A bolds "two" while B makes "four" italic',
    },
    $initParagraphs("one two three four"),
    { a: $bold(4, 7), b: $italic(14, 18) },
    exact('paragraph("one " "two"{1} " three " "four"{2})'),
  ),
];
