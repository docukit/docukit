import type { Doc, DocNode } from "@docukit/docnode";
import { type Box, type Pair, type Paragraph } from "../../text/utils.js";

/** The node at `index` of the root of `doc`, of the type of `definition`. */
export function nodeAt<T extends typeof Paragraph | typeof Pair | typeof Box>(
  doc: Doc,
  index: number,
  definition: T,
) {
  let found: DocNode<T> | undefined;
  let at = 0;
  doc.root.children().forEach((node) => {
    if (at++ === index && node.is(definition)) found = node;
  });
  if (!found) throw new Error(`no ${definition.type} at ${index}`);
  return found;
}
