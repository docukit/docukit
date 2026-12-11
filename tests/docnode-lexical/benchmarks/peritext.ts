import { readFileSync } from "node:fs";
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
  type TextFormatType,
} from "lexical";
import * as v from "valibot";
import type { CaseDefinition } from "./cases.js";
import {
  $alignSelectionFormat,
  type DocumentView,
  type Edit,
  type Step,
} from "./editing.js";

/**
 * 21 of the 31 concurrent-formatting cases of the Peritext test suite
 * (inkandswitch/peritext), as Lexical editor commands: bold, italic, link,
 * and comment with `MarkNode`. `peritext-cases.json` keeps the suite's
 * fields as they are. The 10 left out have one user only: they test
 * Lexical's own behavior, not merging. The expected results are the
 * Peritext repo's.
 *
 * An insert puts the caret at the end of the text node on its left, with
 * its format, as when typing after a letter: Lexical itself decides whether
 * the new text joins a bold run, a link or a comment.
 */
const Range = { startIndex: v.number(), endIndex: v.number() };
const Op = v.variant("action", [
  v.object({
    action: v.literal("insert"),
    index: v.number(),
    values: v.array(v.string()),
  }),
  v.object({
    action: v.literal("delete"),
    index: v.number(),
    count: v.number(),
  }),
  v.object({
    action: v.literal("addMark"),
    ...Range,
    markType: v.string(),
    attrs: v.optional(
      v.object({ url: v.optional(v.string()), id: v.optional(v.string()) }),
    ),
  }),
  v.object({ action: v.literal("removeMark"), ...Range, markType: v.string() }),
]);
type Op = v.InferOutput<typeof Op>;
const PeritextCase = v.object({
  title: v.string(),
  initialText: v.string(),
  preOps: v.array(Op),
  inputOps1: v.array(Op),
  inputOps2: v.array(Op),
  expectedResult: v.array(
    v.object({
      marks: v.object({
        strong: v.optional(v.unknown()),
        em: v.optional(v.unknown()),
        link: v.optional(v.object({ url: v.string() })),
        comment: v.optional(v.array(v.object({ id: v.string() }))),
      }),
      text: v.string(),
    }),
  ),
  tieBreak: v.boolean(),
});
type PeritextCase = v.InferOutput<typeof PeritextCase>;

const paragraph = () => {
  const block = $getRoot().getFirstChild();
  if (!$isElementNode(block)) throw new Error("no paragraph");
  return block;
};

function $range(from: number, to: number) {
  const texts = paragraph().getAllTextNodes();
  const point = (offset: number, preferLeft: boolean) => {
    let before = 0;
    for (const [i, node] of texts.entries()) {
      const size = node.getTextContentSize();
      const inside = preferLeft
        ? offset <= before + size && offset > before
        : offset < before + size;
      if (inside || (i === texts.length - 1 && offset <= before + size))
        return { node, offset: offset - before };
      before += size;
    }
    return { node: texts[0]!, offset: 0 };
  };
  const collapsed = from === to;
  const start = point(from, collapsed && from > 0);
  const end = collapsed ? start : point(to, true);
  const selection = $createRangeSelection();
  selection.anchor.set(start.node.getKey(), start.offset, "text");
  selection.focus.set(end.node.getKey(), end.offset, "text");
  if (collapsed) selection.setFormat(start.node.getFormat());
  $setSelection(selection);
  return selection;
}

type FormatMark = "strong" | "em";
const FORMATS: Record<FormatMark, { format: TextFormatType; flag: number }> = {
  strong: { format: "bold", flag: 1 },
  em: { format: "italic", flag: 2 },
};
const isFormat = (mark: string): mark is FormatMark =>
  mark === "strong" || mark === "em";

function $setFormat(from: number, to: number, mark: FormatMark, on: boolean) {
  const { format, flag } = FORMATS[mark];
  // `formatText` toggles: repeat until the whole range is as asked.
  for (let attempt = 0; attempt < 2; attempt++) {
    const selection = $alignSelectionFormat($range(from, to));
    if (((selection.format & flag) !== 0) === on) {
      const anyOn = selection
        .getNodes()
        .some((node) => $isTextNode(node) && (node.getFormat() & flag) !== 0);
      if (on || !anyOn) return;
    }
    selection.formatText(format);
  }
}

function toEdit(op: Op): Edit {
  return () => {
    if (op.action === "insert")
      $range(op.index, op.index).insertText(op.values.join(""));
    else if (op.action === "delete")
      $range(op.index, op.index + op.count).removeText();
    else if (isFormat(op.markType))
      $setFormat(
        op.startIndex,
        op.endIndex,
        op.markType,
        op.action === "addMark",
      );
    else if (op.markType === "link") {
      $range(op.startIndex, op.endIndex);
      $toggleLink(op.action === "addMark" ? (op.attrs?.url ?? "") : null);
    } else if (op.markType === "comment" && op.action === "addMark")
      $wrapSelectionInMarkNode(
        $range(op.startIndex, op.endIndex),
        false,
        op.attrs?.id ?? "c",
      );
    else throw new Error(`not supported: ${op.action} ${op.markType}`);
  };
}

type Letter = {
  ch: string;
  bold: boolean;
  italic: boolean;
  link: string | undefined;
  comments: string;
};

const expectedLetters = (testCase: PeritextCase): Letter[] =>
  testCase.expectedResult.flatMap(({ marks, text }) =>
    [...text].map((ch) => ({
      ch,
      bold: Boolean(marks.strong),
      italic: Boolean(marks.em),
      link: marks.link?.url,
      comments: (marks.comment ?? [])
        .map(({ id }) => id)
        .sort()
        .join(","),
    })),
  );

const lettersOf = (view: DocumentView): Letter[] =>
  view.blocks.length !== 1
    ? []
    : (view.blocks[0]!.runs ?? []).flatMap((run) =>
        [...run.text].map((ch) => ({
          ch,
          bold: (run.format & 1) !== 0,
          italic: (run.format & 2) !== 0,
          link: run.link,
          comments: [...(run.mark ?? [])].sort().join(","),
        })),
      );

const marksOf = (letter: Letter) =>
  `${letter.bold ? "B" : ""}${letter.italic ? "I" : ""}${letter.link ? `<${letter.link}>` : ""}${letter.comments ? `[${letter.comments}]` : ""}`;
const keyOf = (letter: Letter) => letter.ch + marksOf(letter);

/** The expected result in one line: `|B:bold|plain|I:italic`. */
const render = (letters: Letter[]) => {
  let out = "";
  let last = "";
  for (const letter of letters) {
    const marks = marksOf(letter);
    if (marks !== last) out += marks === "" ? "|" : `|${marks}:`;
    out += letter.ch;
    last = marks;
  }
  return out;
};

/**
 * What Peritext decides only by the tie-break between operation ids: bold
 * against unbold (the other value in the common part) and two inserts in
 * the same place (the other order). Either winner is accepted.
 */
function otherWinners(testCase: PeritextCase, expected: Letter[]) {
  const out: Letter[][] = [];
  const { inputOps1: one, inputOps2: two } = testCase;
  const pairs: [Op[], Op[]][] = [
    [one, two],
    [two, one],
  ];
  for (const [mine, theirs] of pairs)
    for (const add of mine) {
      if (add.action !== "addMark" || add.markType !== "strong") continue;
      for (const remove of theirs) {
        if (remove.action !== "removeMark" || remove.markType !== "strong")
          continue;
        const from = Math.max(add.startIndex, remove.startIndex);
        const to = Math.min(add.endIndex, remove.endIndex);
        if (to > from)
          out.push(
            expected.map((letter, i) =>
              i >= from && i < to ? { ...letter, bold: !letter.bold } : letter,
            ),
          );
      }
    }
  if (testCase.title === "handles concurrent deletion and insertion")
    out.push([..."abradacabra"].map((ch) => ({ ...expected[0]!, ch })));
  return out;
}

function matches(testCase: PeritextCase, view: DocumentView) {
  const expected = expectedLetters(testCase);
  const got = lettersOf(view);
  const same = (want: Letter[]) =>
    want.length === got.length &&
    got.every((letter, i) => keyOf(letter) === keyOf(want[i]!));
  if (same(expected) || otherWinners(testCase, expected).some(same))
    return true;
  if (got.length !== expected.length || !testCase.tieBreak) return false;
  // Overlapping links: either link may win each letter.
  const urls = new Map<number, Set<string>>();
  for (const op of [...testCase.inputOps1, ...testCase.inputOps2]) {
    if (op.action !== "addMark" || op.markType !== "link") continue;
    for (let i = op.startIndex; i < op.endIndex; i++)
      urls.set(i, (urls.get(i) ?? new Set()).add(op.attrs?.url ?? ""));
  }
  return got.every((letter, i) => {
    if (letter.ch !== expected[i]!.ch) return false;
    const allowed = urls.get(i);
    return allowed
      ? letter.link !== undefined && allowed.has(letter.link)
      : letter.link === undefined;
  });
}

const slug = (title: string) =>
  title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "");

const describeOp = (op: Op) => {
  if (op.action === "insert")
    return `types "${op.values.join("")}" at ${op.index}`;
  if (op.action === "delete") return `deletes ${op.count} at ${op.index}`;
  const attrs =
    op.action === "addMark" ? Object.values(op.attrs ?? {}).join(" ") : "";
  return `${op.action === "addMark" ? "adds" : "removes"} ${op.markType}${attrs ? ` ${attrs}` : ""} on ${op.startIndex}-${op.endIndex}`;
};
const describeOps = (ops: Op[]) => ops.map(describeOp).join(", ");

function toCaseDefinition(testCase: PeritextCase): CaseDefinition {
  const edits: Record<string, Edit> = {};
  const steps: Step[] = [];
  const add = (peer: "a" | "b", prefix: string, ops: Op[]) =>
    ops.forEach((op, i) => {
      edits[`${prefix}${i}`] = toEdit(op);
      steps.push({ peer, edit: `${prefix}${i}` });
    });
  add("a", "pre", testCase.preOps);
  steps.push("sync", "offline");
  add("a", "a", testCase.inputOps1);
  add("b", "b", testCase.inputOps2);
  steps.push("sync");
  const before = testCase.preOps.length
    ? `A first ${describeOps(testCase.preOps)}, sync; `
    : "";
  return {
    id: `peritext/${slug(testCase.title)}`,
    story: `"${testCase.initialText}": ${before}A ${describeOps(testCase.inputOps1)} while B ${describeOps(testCase.inputOps2)}`,
    init: () =>
      void $getRoot().append(
        $createParagraphNode().append($createTextNode(testCase.initialText)),
      ),
    edits,
    peers: ["a", "b"],
    steps,
    expected: {
      kind: "check",
      description: render(expectedLetters(testCase)),
      test: (view) => matches(testCase, view),
    },
  };
}

const json: unknown = JSON.parse(
  readFileSync(new URL("peritext-cases.json", import.meta.url), "utf8"),
);
export const PERITEXT_CASES = v
  .parse(v.array(PeritextCase), json)
  .map(toCaseDefinition);
