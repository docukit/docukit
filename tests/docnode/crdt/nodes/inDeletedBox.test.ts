import { type Doc, type DocNode } from "@docukit/docnode";
import { describe, expect, test } from "vitest";
import { boxOf, boxWith } from "./utils.js";
import { undoManager } from "../utils.js";
import {
  Box,
  byText,
  exchange,
  first,
  normalizing,
  orderedServer,
  paragraph,
  Paragraph,
  texts,
} from "../../text/utils.js";

describe("crdt(), a node in a box that others deleted", () => {
  const refused: DocNode<typeof Paragraph>[] = [];
  const noTitles = normalizing((doc) => {
    if (!doc.root.first?.is(Paragraph)) return;
    refused.push(first(doc));
    first(doc).state.title.set("no");
    throw new Error("refused");
  });
  test.each<[string, (doc: Doc, node: DocNode<typeof Paragraph>) => void]>([
    [
      "changed where the app still has it",
      (doc, node) => {
        node.state.title.set("mine");
        doc.forceCommit();
      },
    ],
    [
      "inserted again and changed, in an edit that aborts",
      (doc, node) => {
        doc.root.append(node);
        node.state.title.set("mine");
        doc.abort();
      },
    ],
    [
      "brought back by an undo, which normalize changes and refuses",
      (doc) => expect(() => doc.undoManager.undo()).toThrow("refused"),
    ],
    [
      "brought back by an undo that normalize refuses, and changed after it",
      (doc) => {
        expect(() => doc.undoManager.undo()).toThrow("refused");
        refused.at(-1)!.state.title.set("mine");
        doc.forceCommit();
      },
    ],
  ])("%s, is saved as before", (_, change) => {
    const { replica, edit } = orderedServer((doc) => {
      boxWith(doc, "x");
      paragraph(doc, "y");
    }, true);
    const [a, b] = [replica({ undoManager, ...noTitles }), replica()];
    const node = byText(a, "y");
    const byA = edit(a, () => node.move(boxOf(a, "x"), "append"));
    const byB = edit(b, (doc) => boxOf(doc, "x").delete());
    exchange([a, byB], [b, byA]);
    change(a, node);
    expect(a.toJSON()).toStrictEqual(b.toJSON());
  });

  test.each([
    ["changed where normalize still has it", false],
    ["changed by a normalize that then refuses it", true],
  ])("%s, comes back as it was in every replica", (_, refuses) => {
    const { replica, edit } = orderedServer(
      (doc) => doc.root.append(doc.createNode(Box)),
      true,
    );
    const seen: string[] = [];
    const clear = {
      nodes: [Paragraph, Box],
      register: (doc: Doc) =>
        doc.onNormalize(({ diff }) => {
          for (const node of diff.deleted.values()) {
            if (!node.is(Paragraph) || node.state.title.get() === "") continue;
            seen.push(node.state.title.get());
            node.state.title.set("");
            if (refuses) throw new Error("refused");
          }
        }),
    };
    const options = { undoManager, extensions: [clear] };
    const [a, b] = [replica(options), replica(options)];
    const deleted = edit(a, (doc) => doc.root.first!.delete());
    // At the same time, B puts a paragraph in the box.
    const put = edit(b, (doc) => {
      const node = doc.createNode(Paragraph);
      node.state.title.set("title");
      doc.root.first!.append(node);
    });
    exchange([a, put]);
    if (refuses) expect(() => exchange([b, deleted])).toThrowError("refused");
    else exchange([b, deleted]);
    expect(seen).toStrictEqual(["title"]);
    expect(a.toJSON()).toStrictEqual(b.toJSON());
    exchange([b, edit(a, (doc) => doc.undoManager.undo())]);
    const titles = [a, b].map((doc) => {
      const node = doc.root.first!.first!;
      return node.is(Paragraph) && node.state.title.get();
    });
    expect(titles).toStrictEqual(["title", "title"]);
  });

  test("is sent when an undo brings it back, and a redo deletes it again", () => {
    const { replica, edit } = orderedServer((doc) => {
      const box = doc.createNode(Box);
      box.append(doc.createNode(Box));
      doc.root.append(box);
    }, true);
    const [a, b] = [replica({ undoManager }), replica()];
    edit(a, (doc) => doc.root.first!.first!.delete());
    exchange([a, edit(b, (doc) => doc.root.first!.delete())]);
    expect(edit(a, (doc) => doc.undoManager.undo())).toHaveLength(1);
    expect(edit(a, (doc) => doc.undoManager.redo())).toHaveLength(1);
  });

  test("undone and redone, every replica saves the same", () => {
    const { replica, edit } = orderedServer((doc) => boxWith(doc, "x"), true);
    const [a, b] = [replica({ undoManager }), replica({ undoManager })];
    const deleted = edit(a, (doc) => boxOf(doc, "x").delete());
    // At the same time, B puts a new paragraph "y" into the box.
    const put = edit(b, (doc) =>
      paragraph(doc, "y").move(boxOf(doc, "x"), "append"),
    );
    exchange([a, put], [b, deleted]);
    // The undo takes "y" out of the deleted box and deletes it: the others
    // keep its text, and so does B. The redo puts it back in the deleted box,
    // where it is not seen.
    const undone = edit(b, (doc) => doc.undoManager.undo());
    const redone = edit(b, (doc) => doc.undoManager.redo());
    exchange([a, [...undone, ...redone]]);
    expect(texts(b)).toStrictEqual([]);
    expect(a.toJSON()).toStrictEqual(b.toJSON());
  });
});
