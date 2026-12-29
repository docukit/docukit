import { $isLinkNode, AutoLinkNode, LinkNode } from "@lexical/link";
import {
  $createListItemNode,
  $isListItemNode,
  $isListNode,
  ListItemNode,
  ListNode,
} from "@lexical/list";
import { $isMarkNode, MarkNode } from "@lexical/mark";
import { $isHeadingNode, HeadingNode, QuoteNode } from "@lexical/rich-text";
import {
  $isTableCellNode,
  $isTableNode,
  $isTableRowNode,
  TableCellNode,
  TableNode,
  TableRowNode,
} from "@lexical/table";
import {
  $createParagraphNode,
  $createRangeSelection,
  $createTextNode,
  $getRoot,
  $isElementNode,
  $isLineBreakNode,
  $isTextNode,
  $setSelection,
  type ElementNode,
  type Klass,
  type LexicalNode,
  type RangeSelection,
  type TextNode,
} from "lexical";
import type { SessionEdit } from "./documents.js";

/**
 * Editor commands and document views of every case. Each peer runs its own
 * Lexical editor, so a case is data: named edits (run inside a peer's
 * editor) and steps.
 */
export const NODES: Klass<LexicalNode>[] = [
  HeadingNode,
  QuoteNode,
  ListNode,
  ListItemNode,
  LinkNode,
  AutoLinkNode,
  TableNode,
  TableRowNode,
  TableCellNode,
  MarkNode,
];

export type PeerName = "a" | "b" | "c";
export const PEERS: PeerName[] = ["a", "b", "c"];
export type Edit = () => void;
export type Step =
  | "offline"
  | "sync"
  | { peer: PeerName; edit: string }
  | { peer: PeerName; undo: true }
  | { peer: PeerName; redo: true };

// ---------------------------------------------------------------- selection

export function $child(parent: LexicalNode, index: number): LexicalNode {
  if (!$isElementNode(parent)) throw new Error("expected an element");
  const child = parent.getChildAtIndex(index);
  if (child === null) throw new Error(`no child at ${index}`);
  return child;
}

/** The element at `path` (child indexes from the root). */
export function $block(path: number[]): ElementNode {
  let node: LexicalNode = $getRoot();
  for (const index of path) node = $child(node, index);
  if (!$isElementNode(node)) throw new Error("expected an element");
  return node;
}

/** The text node and the offset in it of a letter offset in a block. */
export function $locateIn(
  block: ElementNode,
  offset: number,
): [TextNode, number] | undefined {
  const texts = block.getAllTextNodes();
  let before = 0;
  for (const [index, text] of texts.entries()) {
    const size = text.getTextContentSize();
    if (
      offset < before + size ||
      (offset === before + size && index === texts.length - 1)
    )
      return [text, offset - before];
    before += size;
  }
  return undefined;
}

export function $selectIn(path: number[], start: number, end = start) {
  const block = $block(path);
  const from = $locateIn(block, start);
  const to = $locateIn(block, end);
  if (!from || !to) throw new Error(`offset ${start}-${end} out of range`);
  const selection = $createRangeSelection();
  selection.anchor.set(from[0].getKey(), from[1], "text");
  selection.focus.set(to[0].getKey(), to[1], "text");
  $setSelection(selection);
  return selection;
}

export const $selectEndOf = (path: number[]) =>
  $selectIn(path, $block(path).getTextContentSize());

export const $p = (text: string) =>
  $createParagraphNode().append($createTextNode(text));
export const $li = (text: string) =>
  $createListItemNode().append($createTextNode(text));

/**
 * Lexical decides whether to set or remove a format from
 * `selection.format`. In a real editor that field is the format of the
 * selected text; a selection made by hand starts at 0 and would always set
 * the format. This sets it as the browser would: the format common to the
 * whole range. The same for every subject.
 */
export function $alignSelectionFormat(selection: RangeSelection) {
  let common: number | undefined;
  for (const node of selection.getNodes())
    if ($isTextNode(node))
      common = (common ?? node.getFormat()) & node.getFormat();
  selection.setFormat(common ?? 0);
  return selection;
}

export function $nthBlock(index: number) {
  const node = $getRoot().getChildAtIndex(index);
  if (!$isElementNode(node)) throw new Error(`no block ${index}`);
  return node;
}

/**
 * One edit of the seeded session (`makeSession`). Typing goes through
 * `$alignSelectionFormat`, as in a browser: Lexical's `select()` keeps the
 * format of the previous selection, so without it a letter typed after a
 * bold edit came out bold (about 4,400 of them).
 */
export function $applySessionEdit(edit: SessionEdit) {
  const count = $getRoot().getChildrenSize();
  if (count === 0) return;
  const index = Math.floor(edit.p * count);
  const block = $nthBlock(index);
  const size = block.getTextContentSize();
  if (edit.kind === "backspace") {
    if (index > 0) block.selectStart().deleteCharacter(true);
    return;
  }
  if (size === 0) {
    if (edit.kind === "type")
      $alignSelectionFormat(block.selectStart()).insertText(edit.letter);
    return;
  }
  const located = $locateIn(
    block,
    Math.min(size - 1, Math.floor(edit.at * size)),
  );
  if (!located) return;
  const [text, at] = located;
  if (edit.kind === "type")
    $alignSelectionFormat(text.select(at, at)).insertText(edit.letter);
  else if (edit.kind === "delete") text.select(at, at + 1).removeText();
  else if (edit.kind === "enter") text.select(at, at).insertParagraph();
  else {
    const end = Math.min(
      text.getTextContentSize(),
      at + 1 + Math.floor(edit.len * 8),
    );
    $alignSelectionFormat(text.select(at, end)).formatText("bold");
  }
}

// ---------------------------------------------------------------- notation

const textOf = (text: string, format: number) =>
  JSON.stringify(text) + (format ? `{${format}}` : "");

function $describeNode(node: LexicalNode, merge: boolean): string {
  if ($isTextNode(node)) return textOf(node.getTextContent(), node.getFormat());
  if ($isLineBreakNode(node)) return "br";
  if (!$isElementNode(node)) return node.getType();
  let label = node.getType();
  if ($isHeadingNode(node)) label += `[${node.getTag()}]`;
  else if ($isListNode(node)) {
    const start = node.getStart();
    label += `[${node.getListType()}${start !== 1 ? `,${start}` : ""}]`;
  } else if ($isLinkNode(node)) label += `<${node.getURL()}>`;
  else if ($isMarkNode(node)) label += `<${node.getIDs().join(",")}>`;
  if ($isListItemNode(node) && node.getChecked() !== undefined)
    label += node.getChecked() ? "[x]" : "[ ]";
  const inner = merge
    ? $describeMergedChildren(node)
    : node
        .getChildren()
        .map((child) => $describeNode(child, false))
        .join(" ");
  return `${label}(${inner})`;
}

/** Neighbour text nodes with the same format joined: Lexical may leave two in a row, the user sees one. */
function $describeMergedChildren(element: ElementNode): string {
  const parts: string[] = [];
  let pending: { text: string; format: number } | undefined;
  const flush = () => {
    if (pending) parts.push(textOf(pending.text, pending.format));
    pending = undefined;
  };
  for (const child of element.getChildren()) {
    if ($isTextNode(child)) {
      const format = child.getFormat();
      if (pending?.format === format) pending.text += child.getTextContent();
      else {
        flush();
        pending = { text: child.getTextContent(), format };
      }
      continue;
    }
    flush();
    parts.push($describeNode(child, true));
  }
  flush();
  return parts.join(" ");
}

function $describe(merge: boolean): string {
  return $getRoot()
    .getChildren()
    .map((node) => {
      if (!$isTableNode(node)) return $describeNode(node, merge);
      const rows = node
        .getChildren()
        .filter($isTableRowNode)
        .map((row) =>
          row
            .getChildren()
            .filter($isTableCellNode)
            .map((cell) => cell.getTextContent()),
        );
      return `table${JSON.stringify(rows)}`;
    })
    .join(" / ");
}

/** The notation of the published race page (tables as in Lexical's `Races.test.ts`). */
export const $describeDocument = () => $describe(false);

// ---------------------------------------------------------------- the structured view

/** A run of text with the same style inside a block. */
type RunView = { text: string; format: number; link?: string; mark?: string[] };
export type BlockView = {
  type: string;
  text: string;
  runs?: RunView[];
  children?: BlockView[];
};
/** The race notation with neighbour text nodes of the same format joined, and a structured view for checks. */
export type DocumentView = { describe: string; blocks: BlockView[] };

function $runsOf(node: ElementNode, inherited: Partial<RunView>): RunView[] {
  const runs: RunView[] = [];
  for (const child of node.getChildren()) {
    if ($isTextNode(child))
      runs.push({
        ...inherited,
        text: child.getTextContent(),
        format: child.getFormat(),
      });
    else if ($isLineBreakNode(child))
      runs.push({ ...inherited, text: "\n", format: 0 });
    else if ($isElementNode(child) && child.isInline()) {
      const extra = { ...inherited };
      if ($isLinkNode(child)) extra.link = child.getURL();
      if ($isMarkNode(child)) extra.mark = child.getIDs();
      runs.push(...$runsOf(child, extra));
    }
  }
  const merged: RunView[] = [];
  for (const run of runs) {
    const last = merged.at(-1);
    if (
      last?.format === run.format &&
      last.link === run.link &&
      JSON.stringify(last.mark) === JSON.stringify(run.mark)
    )
      last.text += run.text;
    else merged.push({ ...run });
  }
  return merged;
}

function $blockView(node: LexicalNode): BlockView {
  const text = node.getTextContent();
  if (!$isElementNode(node)) return { type: node.getType(), text };
  const children = node.getChildren();
  if (children.some((child) => $isElementNode(child) && !child.isInline()))
    return { type: node.getType(), text, children: children.map($blockView) };
  return { type: node.getType(), text, runs: $runsOf(node, {}) };
}

export const $viewDocument = (): DocumentView => ({
  describe: $describe(true),
  blocks: $getRoot().getChildren().map($blockView),
});
