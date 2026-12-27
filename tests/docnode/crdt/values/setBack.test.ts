import { type Doc, type Operations } from "@docukit/docnode";
import { describe, expect, test } from "vitest";
import {
  exchange,
  first,
  orderedServer,
  paragraph,
  paragraphs,
} from "../../text/utils.js";

describe("crdt(), a value set back in an edit", () => {
  test("is not sent, and an older value of another replica wins on all", () => {
    const { replica, edit } = orderedServer((doc) => {
      paragraph(doc, "a");
      paragraph(doc, "b");
    }, true);
    const [older, author] = [replica(), replica()];
    const fromOlder = edit(older, (doc) => first(doc).state.bold.set(true));
    const fromAuthor = edit(author, (doc) => {
      first(doc).state.bold.set(true);
      first(doc).state.bold.set(false);
      paragraphs(doc)[1]!.move(doc.root, "prepend");
    });
    for (const batch of fromOlder) author.applyOperations(batch);
    for (const batch of fromAuthor) older.applyOperations(batch);
    expect(author.toJSON()).toStrictEqual(older.toJSON());
    expect(paragraphs(author).map((p) => p.state.bold.get())).toStrictEqual([
      false,
      true,
    ]);
  });

  test("is not sent, and the other ones are", () => {
    const { replica, edit } = orderedServer(paragraph, true);
    const batches = edit(replica(), (doc) => {
      first(doc).state.bold.set(true);
      first(doc).state.title.set("new");
      first(doc).state.bold.set(false);
    });
    expect(JSON.stringify(batches)).not.toContain("bold");
    expect(JSON.stringify(batches)).toContain("new");
  });

  describe("of a node that is inserted again", () => {
    /** A deleted paragraph with the title "one", and what `edit` sends. */
    const again = (
      edit: (doc: Doc, node: ReturnType<typeof first>) => void,
    ) => {
      const base = orderedServer((doc) => {
        paragraph(doc).state.title.set("one");
      }, true);
      const doc = base.replica();
      const node = first(doc);
      const peer = base.replica();
      exchange([peer, base.edit(doc, () => node.delete())]);
      const inverses: Operations[] = [];
      doc.onChange((event) => inverses.push(event.inverseOperations));
      exchange([peer, base.edit(doc, () => edit(doc, node))]);
      return { doc, peer, inverses };
    };

    test("is sent: the other replicas have it deleted", () => {
      const { doc, peer } = again((doc, node) => {
        doc.root.append(node);
        node.state.title.set("two");
        node.state.title.set("one");
      });
      expect(first(peer).state.title.get()).toBe("one");
      expect(peer.toJSON()).toStrictEqual(doc.toJSON());
    });

    test("has the same inverse as one that is set before it: a delete", () => {
      const after = again((doc, node) => {
        doc.root.append(node);
        node.state.title.set("two");
      });
      const before = again((doc, node) => {
        node.state.title.set("two");
        doc.root.append(node);
      });
      for (const { doc, inverses } of [after, before])
        expect(inverses).toStrictEqual([[`~${first(doc).id}`]]);
    });
  });
});
