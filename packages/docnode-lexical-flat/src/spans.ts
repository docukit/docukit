import { $isElementNode, type ElementNode, type LexicalNode } from "lexical";
import { without, type Attrs } from "./attrs.js";
import type { Binding } from "./binding.js";
import type { Holder } from "./config.js";
import { findLetter, readLines } from "./docLines.js";
import { pieceStart } from "./marks.js";

// A merged cell says how many rows it goes over. If one person merges two cells
// and another one deletes the second row, it says more rows than there are, and
// the commands of Lexical throw in that table. The editor shows the cell only
// until the last row. The document stays as it is: two people would repair it
// twice, and an undo gives the row back. Who adds or deletes a row then writes
// what they see (see `_$setSpans`).

/** The prop of a cell with the rows that it goes over (see `Attrs`). */
export const ROW_SPAN = "p:rowSpan";

function spanOf({ additionalState }: Holder) {
  const span = additionalState.get(ROW_SPAN);
  return typeof span === "number" ? span : 1;
}

/** The props of a container as the editor shows them. */
export function shownAttrs(attrs: Attrs, holder: Holder, binding: Binding) {
  const span = spanOf(holder);
  if (span <= 1) return attrs;
  const rows = rowsFrom(holder, binding);
  if (rows >= span) return attrs;
  // A prop with its default value is not there.
  const others = without(attrs, (name) => name === ROW_SPAN);
  return rows > 1 ? { ...others, [ROW_SPAN]: rows } : others;
}

/** How many rows its table has from the one of a cell on, with that one. */
function rowsFrom(cell: Holder, binding: Binding) {
  const row = findLetter(binding, cell.state.l.get())?.holder;
  if (!row || row === binding.root) return Infinity;
  const line = findLetter(binding, row.state.l.get());
  if (!line) return Infinity;
  const { t } = line.holder.state;
  const from = pieceStart(t, line.index);
  const rows = readLines(binding, line.holder, from, t.length);
  return rows.length - rows.findIndex(({ container }) => container === row);
}

/** The cells of a table that go over more than one row in the document. */
export function $spansIn(table: ElementNode, binding: Binding) {
  const cells: { node: LexicalNode; holder: Holder }[] = [];
  for (const row of table.getChildren())
    for (const node of $isElementNode(row) ? row.getChildren() : []) {
      const holder = binding.holderOf(node.getKey());
      if (holder && spanOf(holder) > 1) cells.push({ node, holder });
    }
  return cells;
}
