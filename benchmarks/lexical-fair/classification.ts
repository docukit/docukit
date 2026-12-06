// How each case counts in the report (filled by hand). Every case id of the races, the battery and the Peritext cases is here.
//   objective   the expected result is the only reasonable one: counted as pass / fail.
//   subjective  more than one result is reasonable: shown in the report, never counted.
//   not-base    the case does not apply to Base mode (one central server): shown, never counted.
// A case id missing from this file counts as objective, and the report warns about it.
export type CaseKind = "objective" | "subjective" | "not-base";

export const classification: Record<string, { kind: CaseKind; why: string }> = {
  "races/link-type-inside": {
    kind: "objective",
    why: "Each user's edit is compatible with the other's; the only reasonable result keeps both.",
  },
  "races/unlink-type": {
    kind: "objective",
    why: "Each user's edit is compatible with the other's; the only reasonable result keeps both.",
  },
  "races/link-type-after": {
    kind: "objective",
    why: "Each user's edit is compatible with the other's; the only reasonable result keeps both.",
  },
  "races/undo-link-after-peer-typed": {
    kind: "subjective",
    why: "Undo against a peer's edit: undo-vs-peer intent never decides (owner rule, 2026-11).",
  },
  "races/bold-italic-overlap": {
    kind: "objective",
    why: "Each user's edit is compatible with the other's; the only reasonable result keeps both.",
  },
  "races/heading-type": {
    kind: "objective",
    why: "Each user's edit is compatible with the other's; the only reasonable result keeps both.",
  },
  "races/quote-type": {
    kind: "objective",
    why: "Each user's edit is compatible with the other's; the only reasonable result keeps both.",
  },
  "races/enter-type-in-tail": {
    kind: "objective",
    why: "Each user's edit is compatible with the other's; the only reasonable result keeps both.",
  },
  "races/backspace-join-type-second-line": {
    kind: "objective",
    why: "Each user's edit is compatible with the other's; the only reasonable result keeps both.",
  },
  "races/list-indent-type": {
    kind: "objective",
    why: "Each user's edit is compatible with the other's; the only reasonable result keeps both.",
  },
  "races/list-type-type": {
    kind: "objective",
    why: "Each user's edit is compatible with the other's; the only reasonable result keeps both.",
  },
  "races/enter-in-list-item-type": {
    kind: "objective",
    why: "Each user's edit is compatible with the other's; the only reasonable result keeps both.",
  },
  "races/move-type": {
    kind: "objective",
    why: "Each user's edit is compatible with the other's; the only reasonable result keeps both.",
  },
  "races/move-move": {
    kind: "objective",
    why: "The check is only that each paragraph appears once; the order may be either.",
  },
  "races/rows-inserted-then-typing-in-cells": {
    kind: "objective",
    why: "Each user's edit is compatible with the other's; the only reasonable result keeps both.",
  },
  "races/typing-in-cells-both": {
    kind: "objective",
    why: "Every typed letter is kept; the order of the two letters in one cell may be either.",
  },
  "races/row-insert-column-insert": {
    kind: "subjective",
    why: "No good result without table-aware merging: even the expected table is ragged (the new row misses the new column).",
  },
  "races/marknode-comment-type": {
    kind: "objective",
    why: "Each user's edit is compatible with the other's; the only reasonable result keeps both.",
  },
  "races/type-type-same-paragraph": {
    kind: "objective",
    why: "Each user's edit is compatible with the other's; the only reasonable result keeps both.",
  },
  "races/agent-rewrites-word-person-types": {
    kind: "objective",
    why: "Each user's edit is compatible with the other's; the only reasonable result keeps both.",
  },
  "races/bold-word-type-elsewhere": {
    kind: "objective",
    why: "Each user's edit is compatible with the other's; the only reasonable result keeps both.",
  },
  "races/both-fix-same-typo": {
    kind: "subjective",
    why: "Two users typing the same letter is two inserts; 'world' and 'woorld' are both defensible.",
  },
  "races/undo-own-typing-after-peer-typed": {
    kind: "subjective",
    why: "Undo against a peer's edit: undo-vs-peer intent never decides (owner rule, 2026-11).",
  },
  "races/offline-two-sentences-peer-edits": {
    kind: "objective",
    why: "Each user's edit is compatible with the other's; the only reasonable result keeps both.",
  },
  "races/delete-paragraph-type-in-it": {
    kind: "subjective",
    why: "Accepted DocNode case: text typed inside a range another user deletes is lost. The race page never counts it either.",
  },
  "races/wrap-in-quote-type": {
    kind: "objective",
    why: "Each user's edit is compatible with the other's; the only reasonable result keeps both.",
  },
  "battery/copy-ahead-while-insert-between-words": {
    kind: "objective",
    why: "Each user's edit is compatible with the other's; the only reasonable result keeps both.",
  },
  "battery/copy-behind-while-insert-between-words": {
    kind: "objective",
    why: "Each user's edit is compatible with the other's; the only reasonable result keeps both.",
  },
  "battery/delete-a-insert-around-it": {
    kind: "objective",
    why: "Each user's edit is compatible with the other's; the only reasonable result keeps both.",
  },
  "battery/identical-rows-in-paragraph": {
    kind: "objective",
    why: "Each user's edit is compatible with the other's; the only reasonable result keeps both.",
  },
  "battery/identical-rows-with-line-breaks": {
    kind: "objective",
    why: "Each user's edit is compatible with the other's; the only reasonable result keeps both.",
  },
  "battery/identical-rows-as-paragraphs": {
    kind: "objective",
    why: "Each user's edit is compatible with the other's; the only reasonable result keeps both.",
  },
  "battery/backward-typing-three-replicas": {
    kind: "objective",
    why: "Each user's edit is compatible with the other's; the only reasonable result keeps both.",
  },
  "battery/typing-at-existing-link-edges": {
    kind: "objective",
    why: "Each user's edit is compatible with the other's; the only reasonable result keeps both.",
  },
  "battery/create-link-while-typing-at-edges": {
    kind: "subjective",
    why: "Whether text typed right at the edge of a new link joins the link is a convention, not a lost edit.",
  },
  "battery/typing-at-link-edge-while-bold-later": {
    kind: "objective",
    why: "Each user's edit is compatible with the other's; the only reasonable result keeps both.",
  },
  "battery/link-keeps-range-when-paragraph-bolded": {
    kind: "objective",
    why: "Each user's edit is compatible with the other's; the only reasonable result keeps both.",
  },
  "battery/bold-and-unbold-overlap": {
    kind: "objective",
    why: "The check leaves the overlap free; the rest is unambiguous.",
  },
  "battery/unbold-and-italic-overlap": {
    kind: "objective",
    why: "Each user's edit is compatible with the other's; the only reasonable result keeps both.",
  },
  "battery/two-overlapping-bolds": {
    kind: "objective",
    why: "Each user's edit is compatible with the other's; the only reasonable result keeps both.",
  },
  "battery/emoji-insert-around-and-delete": {
    kind: "objective",
    why: "Each user's edit is compatible with the other's; the only reasonable result keeps both.",
  },
  "battery/zwj-emoji-stays-whole": {
    kind: "objective",
    why: "Each user's edit is compatible with the other's; the only reasonable result keeps both.",
  },
  "battery/repeated-emoji-delete-one-insert-ahead": {
    kind: "objective",
    why: "Each user's edit is compatible with the other's; the only reasonable result keeps both.",
  },
  "battery/emoji-next-to-deleted-and-inserted": {
    kind: "objective",
    why: "Each user's edit is compatible with the other's; the only reasonable result keeps both.",
  },
  "battery/two-enters-same-place": {
    kind: "objective",
    why: "The check allows the empty paragraph and 'world' in either order.",
  },
  "battery/enter-while-typing-in-tail": {
    kind: "objective",
    why: "Each user's edit is compatible with the other's; the only reasonable result keeps both.",
  },
  "battery/enter-while-typing-in-head": {
    kind: "objective",
    why: "Each user's edit is compatible with the other's; the only reasonable result keeps both.",
  },
  "battery/text-typed-at-the-cut": {
    kind: "subjective",
    why: "Text typed exactly where Enter splits can end on either line; both keep every letter.",
  },
  "battery/backspace-join-while-typing-second-line": {
    kind: "objective",
    why: "Each user's edit is compatible with the other's; the only reasonable result keeps both.",
  },
  "battery/enter-then-join-while-typing-tail": {
    kind: "objective",
    why: "Each user's edit is compatible with the other's; the only reasonable result keeps both.",
  },
  "battery/offline-very-long": {
    kind: "objective",
    why: "Each user's edit is compatible with the other's; the only reasonable result keeps both.",
  },
  "battery/undo-insert-keeps-peer-typing-around": {
    kind: "subjective",
    why: "Undo against a peer's edit: undo-vs-peer intent never decides (owner rule, 2026-11).",
  },
  "battery/undo-delete-restores-in-place": {
    kind: "subjective",
    why: "Undo against a peer's edit: undo-vs-peer intent never decides (owner rule, 2026-11).",
  },
  "battery/undo-delete-does-not-revive-peer-delete": {
    kind: "subjective",
    why: "Undo against a peer's edit: undo-vs-peer intent never decides (owner rule, 2026-11).",
  },
  "battery/undo-redo-only-own": {
    kind: "subjective",
    why: "Undo against a peer's edit: undo-vs-peer intent never decides (owner rule, 2026-11).",
  },
  "battery/type-in-neighbour-while-block-moves": {
    kind: "objective",
    why: "Each user's edit is compatible with the other's; the only reasonable result keeps both.",
  },
  "battery/type-inside-moving-block": {
    kind: "objective",
    why: "Each user's edit is compatible with the other's; the only reasonable result keeps both.",
  },
  "battery/same-block-moved-to-two-places": {
    kind: "objective",
    why: "The check is only that the paragraph appears once.",
  },
  "battery/type-in-block-moved-into-cell": {
    kind: "objective",
    why: "Each user's edit is compatible with the other's; the only reasonable result keeps both.",
  },
  "battery/undo-move-out-of-container": {
    kind: "objective",
    why: "One user undoes their own move with no peer edit in between.",
  },
  "battery/delete-block-while-moved": {
    kind: "objective",
    why: "Deleting is an explicit intent; moving does not ask to keep the block.",
  },
  "battery/two-enters-different-places": {
    kind: "subjective",
    why: "A rare conflict: shown, not counted (owner rule, 2026-12-06).",
  },
  "battery/bold-in-paragraph-joined-with-previous": {
    kind: "subjective",
    why: "A rare conflict: shown, not counted (owner rule, 2026-12-06).",
  },
  "battery/bold-in-tail-while-enter": {
    kind: "subjective",
    why: "A rare conflict: shown, not counted (owner rule, 2026-12-06).",
  },
  "battery/two-words-formatted": {
    kind: "subjective",
    why: "A rare conflict: shown, not counted (owner rule, 2026-12-06).",
  },
  "peritext/handles-concurrent-deletion-and-insertion": {
    kind: "objective",
    why: "Concurrent edits with one reasonable result; no edit or format is lost.",
  },
  "peritext/merges-concurrent-overlapping-bold-and-italic": {
    kind: "objective",
    why: "Concurrent edits with one reasonable result; no edit or format is lost.",
  },
  "peritext/merges-insert-at-end-of-doc-and-italic-to-end-of-doc": {
    kind: "subjective",
    why: "Whether a format grows over text inserted at its end at the same time is a convention.",
  },
  "peritext/merges-concurrent-bold-and-unbold": {
    kind: "objective",
    why: "Concurrent edits with one reasonable result; no edit or format is lost.",
  },
  "peritext/merges-concurrent-bold-and-unbold-where-unbold-is-inside-the-bold":
    {
      kind: "objective",
      why: "Concurrent edits with one reasonable result; no edit or format is lost.",
    },
  "peritext/merges-concurrent-bold-and-unbold-where-unbold-is-one-character": {
    kind: "objective",
    why: "Concurrent edits with one reasonable result; no edit or format is lost.",
  },
  "peritext/span-growing-behavior-with-concurrent-edits-merges-concurrent-bold-and-insertion-at-the-mark-boundary":
    {
      kind: "subjective",
      why: "Text typed exactly at a format boundary that another user changes at the same time can take either side; nothing is lost.",
    },
  "peritext/span-growing-behavior-with-concurrent-edits-handles-insertion-where-one-mark-ends-and-another-begins":
    {
      kind: "subjective",
      why: "Text typed exactly at a format boundary that another user changes at the same time can take either side; nothing is lost.",
    },
  "peritext/span-growing-behavior-with-concurrent-edits-handles-an-insertion-at-a-boundary-between-bold-and-unbolded-spans":
    {
      kind: "subjective",
      why: "Text typed exactly at a format boundary that another user changes at the same time can take either side; nothing is lost.",
    },
  "peritext/span-growing-behavior-with-concurrent-edits-handles-an-insertion-at-boundary-between-unbolded-and-bold-spans":
    {
      kind: "subjective",
      why: "Text typed exactly at a format boundary that another user changes at the same time can take either side; nothing is lost.",
    },
  "peritext/span-growing-behavior-with-concurrent-edits-handles-concurrent-adjacent-formatting-ops":
    {
      kind: "objective",
      why: "Concurrent edits with one reasonable result; no edit or format is lost.",
    },
  "peritext/handles-an-addmark-boundary-that-is-a-tombstone": {
    kind: "subjective",
    why: "Text typed exactly at a format boundary that another user changes at the same time can take either side; nothing is lost.",
  },
  "peritext/handles-an-insertion-into-a-deleted-span-with-mark": {
    kind: "subjective",
    why: "Accepted DocNode case: text typed inside a range another user deletes is lost.",
  },
  "peritext/handles-formatting-on-a-deleted-span": {
    kind: "objective",
    why: "Concurrent edits with one reasonable result; no edit or format is lost.",
  },
  "peritext/handles-formatting-on-a-single-deleted-character": {
    kind: "objective",
    why: "Concurrent edits with one reasonable result; no edit or format is lost.",
  },
  "peritext/handles-adding-a-mark-which-starts-and-ends-after-the-visible-sequence":
    {
      kind: "objective",
      why: "Concurrent edits with one reasonable result; no edit or format is lost.",
    },
  "peritext/handles-adding-a-mark-which-starts-within-the-visible-sequence-but-ends-after-visible-sequence":
    {
      kind: "objective",
      why: "Concurrent edits with one reasonable result; no edit or format is lost.",
    },
  "peritext/comments-overlaps-two-comments-from-different-users": {
    kind: "objective",
    why: "Both users' comments must survive on the overlap; no edit is lost.",
  },
  "peritext/links-arbitrarily-chooses-one-link-as-the-winner-when-fully-overlapping":
    {
      kind: "subjective",
      why: "Overlapping links: one wins arbitrarily (tie-break in the Peritext suite).",
    },
  "peritext/links-arbitrarily-chooses-one-link-as-the-winner-when-partially-overlapping":
    {
      kind: "subjective",
      why: "Overlapping links: one wins arbitrarily (tie-break in the Peritext suite).",
    },
  "peritext/links-converges-when-two-concurrent-links-end-at-the-same-place": {
    kind: "subjective",
    why: "Overlapping links: one wins arbitrarily (tie-break in the Peritext suite).",
  },
};
