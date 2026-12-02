// The concurrent-formatting cases of the Peritext test suite (inkandswitch/peritext), as Lexical editor commands (bold,
// italic, link and comment with MarkNode). Ported from the research harness (fair-comparison/peritextLexical.ts).
// 21 of the 31 cases are kept (peritext-cases.json, fields unchanged); the 10 left out have one user only and test
// Lexical's own behavior, not merging (README, "Peritext cases"). The expectations are the Peritext repo's, unchanged.
//
// Insert: the cursor sits at the end of the left TextNode, with its format, as when typing after a letter. That way
// Lexical itself decides whether the new text goes into a bold run, a link or a comment.
import { $toggleLink } from "@lexical/link";
import { $wrapSelectionInMarkNode } from "@lexical/mark";
import {
  $createParagraphNode,
  $createRangeSelection,
  $createTextNode,
  $getRoot,
  $isElementNode,
  $isTextNode,
  $setSelection,
  type ElementNode,
  type TextFormatType,
} from "lexical";

import {
  $alignSelectionFormat,
  type DocumentView,
  type Edit,
  type Step,
} from "./editing.ts";
import rawCases from "./peritext-cases.json" with { type: "json" };
import type { CaseDefinition } from "./types.ts";

type Op =
  | { action: "insert"; index: number; values: string[] }
  | { action: "delete"; index: number; count: number }
  | {
      action: "addMark";
      startIndex: number;
      endIndex: number;
      markType: string;
      attrs?: Record<string, string>;
    }
  | {
      action: "removeMark";
      startIndex: number;
      endIndex: number;
      markType: string;
    };

type Span = { marks: Record<string, unknown>; text: string };

type PeritextCase = {
  title: string;
  initialText: string;
  preOps: Op[];
  inputOps1: Op[];
  inputOps2: Op[];
  expectedResult: Span[];
  tieBreak: boolean;
};

const paragraph = (): ElementNode => {
  const block = $getRoot().getFirstChild();
  if (!$isElementNode(block)) throw new Error("no paragraph");
  return block;
};

function $range(from: number, to: number) {
  const texts = paragraph().getAllTextNodes();
  const point = (offset: number, preferLeft: boolean) => {
    let acc = 0;
    for (const [i, node] of texts.entries()) {
      const size = node.getTextContentSize();
      const inside = preferLeft
        ? offset <= acc + size && offset > acc
        : offset < acc + size;
      if (inside || (i === texts.length - 1 && offset <= acc + size))
        return {
          key: node.getKey(),
          offset: offset - acc,
          format: node.getFormat(),
        };
      acc += size;
    }
    const first = texts[0]!;
    return { key: first.getKey(), offset: 0, format: first.getFormat() };
  };
  const collapsed = from === to;
  const start = point(from, collapsed && from > 0);
  const end = collapsed ? start : point(to, true);
  const selection = $createRangeSelection();
  selection.anchor.set(start.key, start.offset, "text");
  selection.focus.set(end.key, end.offset, "text");
  if (collapsed) selection.setFormat(start.format);
  $setSelection(selection);
  return selection;
}

const FORMAT: Record<string, TextFormatType> = { strong: "bold", em: "italic" };
const FLAG: Record<string, number> = { strong: 1, em: 2 };

function $setFormat(from: number, to: number, mark: string, on: boolean) {
  // formatText toggles: repeat until the whole range is as asked.
  for (let attempt = 0; attempt < 2; attempt++) {
    const selection = $alignSelectionFormat($range(from, to));
    const all = (selection.format & FLAG[mark]!) !== 0;
    if (all === on) {
      const anyOn = selection
        .getNodes()
        .some(
          (node) => $isTextNode(node) && (node.getFormat() & FLAG[mark]!) !== 0,
        );
      if (on || !anyOn) return;
    }
    selection.formatText(FORMAT[mark]!);
  }
}

function toEdit(op: Op): Edit {
  return () => {
    if (op.action === "insert") {
      $range(op.index, op.index).insertText(op.values.join(""));
    } else if (op.action === "delete") {
      $range(op.index, op.index + op.count).removeText();
    } else if (op.markType === "strong" || op.markType === "em") {
      $setFormat(
        op.startIndex,
        op.endIndex,
        op.markType,
        op.action === "addMark",
      );
    } else if (op.markType === "link") {
      $range(op.startIndex, op.endIndex);
      $toggleLink(op.action === "addMark" ? (op.attrs?.url ?? "") : null);
    } else if (op.markType === "comment" && op.action === "addMark") {
      const selection = $range(op.startIndex, op.endIndex);
      $wrapSelectionInMarkNode(selection, false, op.attrs?.id ?? "c");
    } else {
      throw new Error(`not supported: ${op.action} ${op.markType}`);
    }
  };
}

type CharView = {
  ch: string;
  bold: boolean;
  italic: boolean;
  link: string | null;
  comments: string;
};

function expectedChars(spans: Span[]): CharView[] {
  return spans.flatMap((span) => {
    const marks = span.marks as {
      strong?: unknown;
      em?: unknown;
      link?: { url?: string };
      comment?: { id: string }[];
    };
    return [...span.text].map((ch) => ({
      ch,
      bold: Boolean(marks.strong),
      italic: Boolean(marks.em),
      link: marks.link?.url ?? null,
      comments: (marks.comment ?? [])
        .map((c) => c.id)
        .sort()
        .join(","),
    }));
  });
}

function viewChars(view: DocumentView): CharView[] {
  if (view.blocks.length !== 1) return [];
  return (view.blocks[0]!.runs ?? []).flatMap((run) =>
    [...run.text].map((ch) => ({
      ch,
      bold: (run.format & 1) !== 0,
      italic: (run.format & 2) !== 0,
      link: run.link ?? null,
      comments: [...(run.mark ?? [])].sort().join(","),
    })),
  );
}

const key = (c: CharView) =>
  `${c.ch}${c.bold ? "B" : ""}${c.italic ? "I" : ""}${c.link ? `<${c.link}>` : ""}${c.comments ? `[${c.comments}]` : ""}`;

const render = (chars: CharView[]) => {
  let out = "";
  let last = "";
  for (const c of chars) {
    const marks = key(c).slice(c.ch.length);
    if (marks !== last) out += marks === "" ? "|" : `|${marks}:`;
    out += c.ch;
    last = marks;
  }
  return out;
};

/**
 * What Peritext decides only by the tie-break between operation ids: bold against unbold (in the common part, the other
 * value) and two inserts in the same place (the other order). Either winner is accepted, for every subject alike (the
 * same rule as the research's public-benchmarks/.test-results/text/peritext.ts).
 */
function otherWinners(
  testCase: PeritextCase,
  expected: CharView[],
): CharView[][] {
  const out: CharView[][] = [];
  const ops = [testCase.inputOps1, testCase.inputOps2];
  for (const [mine, theirs] of [ops, [ops[1]!, ops[0]!]]) {
    for (const add of mine!) {
      if (add.action !== "addMark" || add.markType !== "strong") continue;
      for (const remove of theirs!) {
        if (remove.action !== "removeMark" || remove.markType !== "strong")
          continue;
        const from = Math.max(add.startIndex, remove.startIndex);
        const to = Math.min(add.endIndex, remove.endIndex);
        if (to <= from) continue;
        out.push(
          expected.map((c, i) =>
            i >= from && i < to ? { ...c, bold: !c.bold } : c,
          ),
        );
      }
    }
  }
  if (testCase.title === "handles concurrent deletion and insertion")
    out.push([..."abradacabra"].map((ch) => ({ ...expected[0]!, ch })));
  return out;
}

function matches(testCase: PeritextCase, view: DocumentView) {
  const expected = expectedChars(testCase.expectedResult);
  const got = viewChars(view);
  const same = (want: CharView[]) =>
    want.length === got.length && got.every((c, i) => key(c) === key(want[i]!));
  if (same(expected) || otherWinners(testCase, expected).some(same))
    return true;
  if (got.length !== expected.length) return false;
  if (!testCase.tieBreak) return false;
  const urls = new Map<number, Set<string>>();
  for (const op of [...testCase.inputOps1, ...testCase.inputOps2]) {
    if (op.action !== "addMark" || op.markType !== "link") continue;
    for (let i = op.startIndex; i < op.endIndex; i++) {
      const set = urls.get(i) ?? new Set<string>();
      set.add(op.attrs?.url ?? "");
      urls.set(i, set);
    }
  }
  return got.every((c, i) => {
    if (c.ch !== expected[i]!.ch) return false;
    const allowed = urls.get(i);
    return allowed === undefined
      ? c.link === null
      : c.link !== null && allowed.has(c.link);
  });
}

const slug = (title: string) =>
  title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "");

const describeOp = (op: Op): string => {
  if (op.action === "insert")
    return `types "${op.values.join("")}" at ${op.index}`;
  if (op.action === "delete") return `deletes ${op.count} at ${op.index}`;
  const attrs =
    op.action === "addMark" ? Object.values(op.attrs ?? {}).join(" ") : "";
  return `${op.action === "addMark" ? "adds" : "removes"} ${op.markType}${attrs === "" ? "" : ` ${attrs}`} on ${op.startIndex}-${op.endIndex}`;
};

const describeOps = (ops: Op[]) => ops.map(describeOp).join(", ");

function toCaseDefinition(testCase: PeritextCase): CaseDefinition {
  const edits: Record<string, Edit> = {};
  const steps: Step[] = [];
  testCase.preOps.forEach((op, i) => {
    edits[`pre${i}`] = toEdit(op);
    steps.push({ peer: "a", edit: `pre${i}` });
  });
  steps.push("sync", "offline");
  testCase.inputOps1.forEach((op, i) => {
    edits[`a${i}`] = toEdit(op);
    steps.push({ peer: "a", edit: `a${i}` });
  });
  testCase.inputOps2.forEach((op, i) => {
    edits[`b${i}`] = toEdit(op);
    steps.push({ peer: "b", edit: `b${i}` });
  });
  steps.push("sync");
  const before =
    testCase.preOps.length > 0
      ? `A first ${describeOps(testCase.preOps)}, sync; `
      : "";
  return {
    id: `peritext/${slug(testCase.title)}`,
    suite: "peritext",
    title: testCase.title,
    source: "Peritext repo (inkandswitch/peritext test suite)",
    story: `"${testCase.initialText}": ${before}A ${describeOps(testCase.inputOps1)} while B ${describeOps(testCase.inputOps2)}`,
    init: () => {
      $getRoot().append(
        $createParagraphNode().append($createTextNode(testCase.initialText)),
      );
    },
    edits,
    peers: ["a", "b"],
    steps,
    expected: {
      kind: "check",
      description: render(expectedChars(testCase.expectedResult)),
      test: (view) => matches(testCase, view),
    },
  };
}

export const PERITEXT_CASES: CaseDefinition[] = (
  rawCases as PeritextCase[]
).map(toCaseDefinition);
