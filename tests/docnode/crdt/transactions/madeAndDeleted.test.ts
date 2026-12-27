import { describe, expect, test } from "vitest";
import {
  orderedServer,
  paragraph,
  paragraphs,
  texts,
} from "../../text/utils.js";

describe("crdt(), a node made and deleted in an edit", () => {
  test("keeps its link when the node it hangs from moves in the same edit", () => {
    const { replica, edit } = orderedServer((doc) => {
      paragraph(doc, "a");
      paragraph(doc, "b");
    }, true);
    const [author, other] = [replica(), replica()];
    const batches = edit(author, (doc) => {
      paragraph(doc, "new").delete();
      paragraphs(doc)[1]!.move(doc.root, "prepend");
    });
    for (const batch of batches) other.applyOperations(batch);
    expect(texts(other)).toStrictEqual(["b", "a"]);
    expect(other.toJSON()).toStrictEqual(author.toJSON());
  });
});
