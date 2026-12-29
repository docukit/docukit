import { type Doc, type DocNode } from "@docukit/docnode";
import { Box, Paragraph } from "../../text/utils.js";

/** A paragraph with the text `text`, not in the document yet. */
export const detached = (doc: Doc, text: string) => {
  const node = doc.createNode(Paragraph);
  node.state.body.insert(0, text);
  return node;
};

/** A box with a paragraph of the text `text`, at the end of the root. */
export const boxWith = (doc: Doc, text: string) => {
  const box = doc.createNode(Box);
  box.append(detached(doc, text));
  doc.root.append(box);
};

/** The paragraph with the text `text`, wherever it is. */
export const paragraphOf = (doc: Doc, text: string) => {
  let found: DocNode | undefined;
  doc.root.descendants().forEach((node) => {
    if (node.is(Paragraph) && node.state.body.get() === text) found = node;
  });
  return found!;
};

/** The box of the paragraph with the text `text`. */
export const boxOf = (doc: Doc, text: string) => paragraphOf(doc, text).parent!;
