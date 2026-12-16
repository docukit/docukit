import { $toggleLink } from "@lexical/link";
import { $createListNode, $insertList, $isListItemNode } from "@lexical/list";
import { $wrapSelectionInMarkNode } from "@lexical/mark";
import { $createHeadingNode, $createQuoteNode } from "@lexical/rich-text";
import { $setBlocksType } from "@lexical/selection";
import {
  $createTableNodeWithDimensions,
  $insertTableColumnAtSelection,
  $insertTableRowAtSelection,
  $isTableNode,
} from "@lexical/table";
import {
  $createParagraphNode,
  $getRoot,
  $isElementNode,
  type LexicalNode,
} from "lexical";
import type { CaseDefinition } from "./cases.js";
import {
  $block,
  $child,
  $li,
  $p,
  $selectEndOf,
  $selectIn,
  type Edit,
  type PeerName,
  type Step,
} from "./editing.js";

/**
 * The 26 races of the published comparison page
 * (docnode-lexical-vs-lexical-y.html). The first 18 copy the commands of
 * Lexical's `packages/lexical-y/src/__tests__/unit/Races.test.ts`; the last
 * 8 follow the page's steps. `exp` is the page's expected result, copied as
 * is.
 */

const P = "Revenue grew 4% in Q3.";
const $initPara: Edit = () => void $getRoot().append($p(P));
const $initLinked: Edit = () => {
  $initPara();
  $selectIn([0], 8, 15);
  $toggleLink("https://x");
};
const $initList: Edit = () =>
  void $getRoot().append(
    $createListNode("bullet").append($li("one"), $li("two"), $li("three")),
  );
const $initTable: Edit = () => {
  $getRoot().append($createTableNodeWithDimensions(3, 3, false));
  $getRoot().append($createParagraphNode());
};
const $initTwoParagraphs =
  (second: string): Edit =>
  () =>
    void $getRoot().append($p(P), $p(second));

function $cell(row: number, column: number): LexicalNode {
  const table = $getRoot().getChildren().find($isTableNode);
  if (!table) throw new Error("no table");
  return $child($child(table, row), column);
}
const $selectCell = (row: number, column: number) => {
  const paragraph = $child($cell(row, column), 0);
  if (!$isElementNode(paragraph)) throw new Error("expected a paragraph");
  return paragraph.selectEnd();
};
const $typeInCell = (row: number, column: number, text: string) =>
  $selectCell(row, column).insertText(text);

type Race = Omit<CaseDefinition, "id" | "peers" | "expected"> & {
  slug: string;
  exp: string;
};

/** A and B edit offline, then sync. */
function offlineRace(
  slug: string,
  story: string,
  init: Edit,
  a: Edit | Edit[],
  b: Edit | Edit[],
  exp: string,
): Race {
  const edits: Record<string, Edit> = {};
  const steps: Step[] = ["offline"];
  const add = (peer: PeerName, list: Edit | Edit[]) => {
    for (const [index, edit] of [list].flat().entries()) {
      const name = `${peer}${index}`;
      edits[name] = edit;
      steps.push({ peer, edit: name });
    }
  };
  add("a", a);
  add("b", b);
  steps.push("sync");
  return { slug, story, init, edits, steps, exp };
}

const $typeBy: Edit = () => void $selectIn([0], 13).insertText("by ");
const $link8to15: Edit = () => {
  $selectIn([0], 8, 15);
  $toggleLink("https://x");
};

const RACES: Race[] = [
  offlineRace(
    "link-type-inside",
    `"${P}": A types "by " inside "grew 4%" while B links "grew 4%"`,
    $initPara,
    $typeBy,
    $link8to15,
    'paragraph("Revenue " link<https://x>("grew by 4%") " in Q3.")',
  ),
  offlineRace(
    "unlink-type",
    `"${P}" with "grew 4%" linked: A types "by " inside the link while B removes the link`,
    $initLinked,
    $typeBy,
    () => {
      $selectIn([0], 8, 15);
      $toggleLink(null);
    },
    'paragraph("Revenue grew by 4% in Q3.")',
  ),
  offlineRace(
    "link-type-after",
    `"${P}": A types "ZZ" before "Q3." while B links "grew 4%"`,
    $initPara,
    () => void $selectIn([0], 19).insertText("ZZ"),
    $link8to15,
    'paragraph("Revenue " link<https://x>("grew 4%") " in ZZQ3.")',
  ),
  {
    slug: "undo-link-after-peer-typed",
    story: `"${P}": A links "grew 4%", sync; B types "by " inside the link, sync; A undoes the link, sync`,
    init: $initPara,
    edits: { link: $link8to15, type: $typeBy },
    steps: [
      { peer: "a", edit: "link" },
      "sync",
      { peer: "b", edit: "type" },
      "sync",
      { peer: "a", undo: true },
      "sync",
    ],
    exp: 'paragraph("Revenue grew by 4% in Q3.")',
  },
  offlineRace(
    "bold-italic-overlap",
    `"${P}": A bolds letters 8-15 while B italicizes letters 11-19`,
    $initPara,
    () => void $selectIn([0], 8, 15).formatText("bold"),
    () => void $selectIn([0], 11, 19).formatText("italic"),
    'paragraph("Revenue " "gre"{1} "w 4%"{3} " in "{2} "Q3.")',
  ),
  offlineRace(
    "heading-type",
    `"${P}": A types "by " while B turns the paragraph into an h1`,
    $initPara,
    $typeBy,
    () =>
      void $setBlocksType($selectIn([0], 0), () => $createHeadingNode("h1")),
    'heading[h1]("Revenue grew by 4% in Q3.")',
  ),
  offlineRace(
    "quote-type",
    `"${P}": A types "by " while B turns the paragraph into a quote`,
    $initPara,
    $typeBy,
    () => void $setBlocksType($selectIn([0], 0), () => $createQuoteNode()),
    'quote("Revenue grew by 4% in Q3.")',
  ),
  offlineRace(
    "enter-type-in-tail",
    `"${P}": A presses Enter after "Revenue " while B types "by " in the part that moves to the new line`,
    $initPara,
    () => void $selectIn([0], 8).insertParagraph(),
    $typeBy,
    'paragraph("Revenue ") / paragraph("grew by 4% in Q3.")',
  ),
  offlineRace(
    "backspace-join-type-second-line",
    `"${P}" / "Second line.": A joins the lines with Backspace while B types "really " in the second line`,
    $initTwoParagraphs("Second line."),
    () => void $selectIn([1], 0).deleteCharacter(true),
    () => void $selectIn([1], 7).insertText("really "),
    'paragraph("Revenue grew 4% in Q3.Second really line.")',
  ),
  offlineRace(
    "list-indent-type",
    `Bullet list one/two/three: A indents "two" while B types "X" at its end`,
    $initList,
    () => {
      $selectIn([0, 1], 3);
      const item = $block([0, 1]);
      if (!$isListItemNode(item)) throw new Error("expected a list item");
      item.setIndent(1);
    },
    () => void $selectIn([0, 1], 3).insertText("X"),
    'list[bullet](listitem("one") listitem(list[bullet](listitem("twoX"))) listitem("three"))',
  ),
  offlineRace(
    "list-type-type",
    `Bullet list one/two/three: A makes it a numbered list while B types "X" after "two"`,
    $initList,
    () => {
      $selectIn([0, 1], 1);
      $insertList("number");
    },
    () => void $selectIn([0, 1], 3).insertText("X"),
    'list[number](listitem("one") listitem("twoX") listitem("three"))',
  ),
  offlineRace(
    "enter-in-list-item-type",
    `Bullet list one/two/three: A presses Enter after "t" of "two" while B types "X" after "two"`,
    $initList,
    () => void $selectIn([0, 1], 1).insertParagraph(),
    () => void $selectIn([0, 1], 3).insertText("X"),
    'list[bullet](listitem("one") listitem("t") listitem("woX") listitem("three"))',
  ),
  offlineRace(
    "move-type",
    `"${P}" / "Second.": A types "by " in the first paragraph while B moves the first paragraph below "Second."`,
    $initTwoParagraphs("Second."),
    $typeBy,
    () => void $block([1]).insertAfter($block([0])),
    'paragraph("Second.") / paragraph("Revenue grew by 4% in Q3.")',
  ),
  offlineRace(
    "move-move",
    `one / two / three: A moves "one" after "three" while B moves "three" before "one"`,
    () => void $getRoot().append($p("one"), $p("two"), $p("three")),
    () => void $block([2]).insertAfter($block([0])),
    () => void $block([0]).insertBefore($block([2])),
    "each paragraph exactly once",
  ),
  {
    slug: "rows-inserted-then-typing-in-cells",
    story:
      "3×3 table: A inserts a row after row 0 twice (sync after each); B types x in cell (1,1), sync, then y in cell (4,2), sync",
    init: $initTable,
    edits: {
      row: () => {
        $selectCell(0, 0);
        $insertTableRowAtSelection(true);
      },
      x: () => void $typeInCell(1, 1, "x"),
      y: () => void $typeInCell(4, 2, "y"),
    },
    steps: [
      { peer: "a", edit: "row" },
      "sync",
      { peer: "a", edit: "row" },
      "sync",
      { peer: "b", edit: "x" },
      "sync",
      { peer: "b", edit: "y" },
      "sync",
    ],
    exp: 'table[["","",""],["","x",""],["","",""],["","",""],["","","y"]] / paragraph()',
  },
  offlineRace(
    "typing-in-cells-both",
    "3×3 table: A types a in (0,0) and c in (1,1) while B types b in (0,1) and d in (1,1)",
    $initTable,
    () => {
      $typeInCell(0, 0, "a");
      $typeInCell(1, 1, "c");
    },
    () => {
      $typeInCell(0, 1, "b");
      $typeInCell(1, 1, "d");
    },
    'table[["a","b",""],["","cd" or "dc",""],["","",""]] / paragraph()',
  ),
  offlineRace(
    "row-insert-column-insert",
    "3×3 table: A inserts a row after row 0 while B inserts a column after column 1",
    $initTable,
    () => {
      $selectCell(0, 0);
      $insertTableRowAtSelection(true);
    },
    () => {
      $selectCell(0, 1);
      $insertTableColumnAtSelection(true);
    },
    'table[["","","",""],["","",""],["","","",""],["","","",""]] / paragraph()',
  ),
  offlineRace(
    "marknode-comment-type",
    `"${P}": A types "by " inside "grew 4%" while B wraps "grew 4%" in a comment mark c1`,
    $initPara,
    $typeBy,
    () => void $wrapSelectionInMarkNode($selectIn([0], 8, 15), false, "c1"),
    'paragraph("Revenue " mark<c1>("grew by 4%") " in Q3.")',
  ),
  offlineRace(
    "type-type-same-paragraph",
    `"${P}": A types "by " in the middle while B types " Up YoY." at the end`,
    $initPara,
    $typeBy,
    () => void $selectIn([0], P.length).insertText(" Up YoY."),
    'paragraph("Revenue grew by 4% in Q3. Up YoY.")',
  ),
  offlineRace(
    "agent-rewrites-word-person-types",
    `"${P}": A replaces "4%" with "5%" while B types "Q3 recap: " at the start`,
    $initPara,
    () => void $selectIn([0], 13, 15).insertText("5%"),
    () => void $selectIn([0], 0).insertText("Q3 recap: "),
    'paragraph("Q3 recap: Revenue grew 5% in Q3.")',
  ),
  offlineRace(
    "bold-word-type-elsewhere",
    `"${P}": A bolds "Revenue" while B types " Up YoY." at the end`,
    $initPara,
    () => void $selectIn([0], 0, 7).formatText("bold"),
    () => void $selectIn([0], P.length).insertText(" Up YoY."),
    'paragraph("Revenue"{1} " grew 4% in Q3. Up YoY.")',
  ),
  offlineRace(
    "both-fix-same-typo",
    `"Hello wrld!": A and B both insert the missing "o" at the same place`,
    () => void $getRoot().append($p("Hello wrld!")),
    () => void $selectIn([0], 7).insertText("o"),
    () => void $selectIn([0], 7).insertText("o"),
    'paragraph("Hello world!")',
  ),
  {
    slug: "undo-own-typing-after-peer-typed",
    story: `"${P}": A types "by ", sync; B types " Up YoY." at the end, sync; A undoes, sync`,
    init: $initPara,
    edits: {
      typeBy: $typeBy,
      typeAtEnd: () => void $selectEndOf([0]).insertText(" Up YoY."),
    },
    steps: [
      { peer: "a", edit: "typeBy" },
      "sync",
      { peer: "b", edit: "typeAtEnd" },
      "sync",
      { peer: "a", undo: true },
      "sync",
    ],
    exp: 'paragraph("Revenue grew 4% in Q3. Up YoY.")',
  },
  offlineRace(
    "offline-two-sentences-peer-edits",
    `"${P}": A, offline, adds " Margins held." then " Costs fell." at the end while B replaces "Revenue" with "Sales"`,
    $initPara,
    [
      () => void $selectEndOf([0]).insertText(" Margins held."),
      () => void $selectEndOf([0]).insertText(" Costs fell."),
    ],
    () => void $selectIn([0], 0, 7).insertText("Sales"),
    'paragraph("Sales grew 4% in Q3. Margins held. Costs fell.")',
  ),
  offlineRace(
    "delete-paragraph-type-in-it",
    `"${P}" / "Second.": A deletes "Second." while B types " line" in it`,
    $initTwoParagraphs("Second."),
    () => void $block([1]).remove(),
    () => void $selectIn([1], 6).insertText(" line"),
    'paragraph("Revenue grew 4% in Q3.")',
  ),
  offlineRace(
    "wrap-in-quote-type",
    `"${P}" / "Second.": A turns "Second." into a quote while B types " line" in it`,
    $initTwoParagraphs("Second."),
    () => void $setBlocksType($selectIn([1], 0), () => $createQuoteNode()),
    () => void $selectIn([1], 6).insertText(" line"),
    'paragraph("Revenue grew 4% in Q3.") / quote("Second line.")',
  ),
];

export const RACE_CASES: CaseDefinition[] = RACES.map(
  ({ slug, exp, ...race }) => ({
    ...race,
    id: `races/${slug}`,
    peers: ["a", "b"],
    expected: { kind: "published", text: exp },
  }),
);
