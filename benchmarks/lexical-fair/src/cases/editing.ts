// Editor commands and document views shared by every case. Every case is data (named edits and steps), because each
// peer runs its own Lexical editor: an edit has to run inside that peer's editor.
//
// Ported from the research harness (race-scoreboard/cases.ts and fair-comparison/battery.ts), unchanged in behavior.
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
export type Edit = () => void;
export type Step =
  | "offline"
  | "sync"
  | { peer: PeerName; edit: string }
  | { peer: PeerName; undo: true }
  | { peer: PeerName; redo: true };

// ---------------------------------------------------------------- selection helpers

export function $child(parent: LexicalNode, index: number): LexicalNode {
  if (!$isElementNode(parent)) throw new Error("expected an element");
  const child = parent.getChildAtIndex(index);
  if (child === null) throw new Error(`no child at ${index}`);
  return child;
}

export function $block(path: number[]): ElementNode {
  let node: LexicalNode = $getRoot();
  for (const index of path) node = $child(node, index);
  if (!$isElementNode(node)) throw new Error("expected an element");
  return node;
}

export function $locateIn(
  block: ElementNode,
  offset: number,
): [TextNode, number] | null {
  const texts = block.getAllTextNodes();
  let accumulated = 0;
  for (const [index, text] of texts.entries()) {
    const size = text.getTextContentSize();
    if (
      offset < accumulated + size ||
      (offset === accumulated + size && index === texts.length - 1)
    ) {
      return [text, offset - accumulated];
    }
    accumulated += size;
  }
  return null;
}

export function $selectIn(path: number[], start: number, end: number = start) {
  const block = $block(path);
  const from = $locateIn(block, start);
  const to = $locateIn(block, end);
  if (from === null || to === null)
    throw new Error(`offset ${start}-${end} out of range`);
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
 * Lexical 0.53 decides whether to set or remove a format from `selection.format`. In a real editor that field
 * reflects the selected text; a selection made by hand starts at 0 and would always set the format. This leaves the
 * selection as the browser would: the format common to the whole range. Same for every subject.
 */
export function $alignSelectionFormat(
  selection: RangeSelection,
): RangeSelection {
  let common: number | undefined;
  for (const node of selection.getNodes()) {
    if ($isTextNode(node)) {
      common =
        common === undefined ? node.getFormat() : common & node.getFormat();
    }
  }
  selection.setFormat(common ?? 0);
  return selection;
}

// ---------------------------------------------------------------- the race notation (raw)

function $describeNode(node: LexicalNode, merge: boolean): string {
  if ($isTextNode(node)) {
    const format = node.getFormat();
    return (
      JSON.stringify(node.getTextContent()) + (format ? `{${format}}` : "")
    );
  }
  if ($isLineBreakNode(node)) return "br";
  if (!$isElementNode(node)) return node.getType();
  let label = node.getType();
  if ($isHeadingNode(node)) {
    label += `[${node.getTag()}]`;
  } else if ($isListNode(node)) {
    const start = node.getStart();
    label += `[${node.getListType()}${start !== 1 ? "," + start : ""}]`;
  } else if ($isLinkNode(node)) {
    label += `<${node.getURL()}>`;
  } else if ($isMarkNode(node)) {
    label += `<${node.getIDs().join(",")}>`;
  }
  if ($isListItemNode(node) && node.getChecked() !== undefined) {
    label += node.getChecked() ? "[x]" : "[ ]";
  }
  const inner = merge
    ? $describeMergedChildren(node)
    : node
        .getChildren()
        .map((child) => $describeNode(child, false))
        .join(" ");
  return `${label}(${inner})`;
}

/** Neighbour TextNodes with the same format joined: Lexical may leave two equal ones in a row, the user sees one. */
function $describeMergedChildren(element: ElementNode): string {
  const parts: string[] = [];
  let pending: { text: string; format: number } | undefined;
  const flush = () => {
    if (pending === undefined) return;
    parts.push(
      JSON.stringify(pending.text) +
        (pending.format ? `{${pending.format}}` : ""),
    );
    pending = undefined;
  };
  for (const child of element.getChildren()) {
    if ($isTextNode(child)) {
      const format = child.getFormat();
      if (pending !== undefined && pending.format === format) {
        pending.text += child.getTextContent();
      } else {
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

/** The notation of the published race page (tables as in Lexical's Races.test.ts). */
export const $describeDocument = (): string => $describe(false);

// ---------------------------------------------------------------- the battery view (normalized)

/** A run of text with the same style inside a block. */
export type RunView = {
  text: string;
  format: number;
  link?: string;
  mark?: string[];
};
export type BlockView = {
  type: string;
  text: string;
  runs?: RunView[];
  children?: BlockView[];
};
export type DocumentView = { describe: string; blocks: BlockView[] };

function $runsOf(node: ElementNode, inherited: Partial<RunView>): RunView[] {
  const runs: RunView[] = [];
  for (const child of node.getChildren()) {
    if ($isTextNode(child)) {
      runs.push({
        ...inherited,
        text: child.getTextContent(),
        format: child.getFormat(),
      });
    } else if ($isLineBreakNode(child)) {
      runs.push({ ...inherited, text: "\n", format: 0 });
    } else if ($isElementNode(child) && child.isInline()) {
      const extra: Partial<RunView> = { ...inherited };
      if ($isLinkNode(child)) extra.link = child.getURL();
      if ($isMarkNode(child)) extra.mark = child.getIDs();
      runs.push(...$runsOf(child, extra));
    }
  }
  const merged: RunView[] = [];
  for (const run of runs) {
    const last = merged.at(-1);
    if (
      last !== undefined &&
      last.format === run.format &&
      last.link === run.link &&
      JSON.stringify(last.mark) === JSON.stringify(run.mark)
    )
      last.text += run.text;
    else merged.push({ ...run });
  }
  return merged;
}

function $blockView(node: LexicalNode): BlockView {
  if (!$isElementNode(node))
    return { type: node.getType(), text: node.getTextContent() };
  const children = node.getChildren();
  if (children.some((child) => $isElementNode(child) && !child.isInline())) {
    return {
      type: node.getType(),
      text: node.getTextContent(),
      children: children.map($blockView),
    };
  }
  return {
    type: node.getType(),
    text: node.getTextContent(),
    runs: $runsOf(node, {}),
  };
}

/** The race notation with neighbour TextNodes of the same format joined, plus a structured view for checks. */
export function $viewDocument(): DocumentView {
  return {
    describe: $describe(true),
    blocks: $getRoot().getChildren().map($blockView),
  };
}
