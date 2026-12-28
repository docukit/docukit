import { type Doc } from "@docukit/docnode";
import { describe, expect, test } from "vitest";
import {
  Box,
  exchange,
  first,
  loadWithNodeLinks,
  orderedServer,
  paragraph,
  Paragraph,
  paragraphs,
  rootTextDoc,
  RootWithText,
  textDoc,
  texts,
} from "../../text/utils.js";
import { column, loadAndSave, reloaded, signedColumn } from "../../utils.js";

/**
 * Two people edit at once from what `setup` made. The first one saves and
 * loads the document, and then gets the other's edits, which were made
 * before the save. Returns the texts of both, which must hold the same.
 */
function bothEditAndReload(
  setup: (doc: Doc) => void,
  a: (doc: Doc) => void,
  b: (doc: Doc) => void,
) {
  const { replica, edit } = orderedServer(setup, true);
  const [docA, docB] = [replica(), replica()];
  const [byA, byB] = [edit(docA, a), edit(docB, b)];
  const loaded = reloaded(docA);
  for (const batch of byB) loaded.applyOperations(batch);
  for (const batch of byA) docB.applyOperations(batch);
  loaded.forceCommit();
  docB.forceCommit();
  expect(loaded.toJSON()).toStrictEqual(docB.toJSON());
  return [texts(loaded), texts(docB)];
}

describe("crdt(), saved and loaded", () => {
  /** A row of `width` columns: one number in each. */
  const row = (...numbers: number[]) =>
    numbers.map((number) => signedColumn([number])).join(",");
  // A clock of the first session.
  const own = column([9]);

  test.each([
    // The clocks it has of a session that is not there.
    [[column([9, 9])]],
    // A row of a link: not 6 columns.
    [[own, "-,-"]],
    // The link of a run past the last one.
    [[own, row(9, 2, 0, 0, 0, 0)]],
    // The stamp of a value whose key is not there.
    [[own, "", "", row(1, 0, 3, 1, 0), []]],
  ])("node links %j that do not fit throw", (links) => {
    expect(() => loadWithNodeLinks(links)).toThrowError(
      "Invalid stored document: its links are not valid.",
    );
  });

  test("nodes and letters with clocks past 30 bits come back after a reload", () => {
    const doc = textDoc({}, true);
    doc["_crdt"]!.ids.take(2 ** 31);
    paragraph(doc, "ab");
    paragraph(doc, "c");
    doc.forceCommit();
    const [p, q] = paragraphs(doc);
    q!.state.body.moveTo(0, 1, p!.state.body, 1);
    q!.move(p!, "before");
    doc.forceCommit();
    const loaded = reloaded(doc);
    expect(texts(loaded)).toStrictEqual(["", "acb"]);
    expect(loaded.toJSON()).toStrictEqual(doc.toJSON());
  });

  test("letters moved in the text of the root are stored the same after a reload", () => {
    const doc = rootTextDoc(true);
    const root = doc.root;
    if (!root.is(RootWithText)) throw new Error("The root has no text");
    root.state.title.insert(0, "abc");
    doc.forceCommit();
    root.state.title.moveTo(0, 1, root.state.title, 2);
    doc.forceCommit();
    expect(root.state.title.get()).toBe("bca");
    expect(loadAndSave(doc)).toStrictEqual(doc.toJSON());
  });

  test("letters typed and moved at the same time come after a reload", () => {
    const [a, b] = bothEditAndReload(
      (doc) => {
        paragraph(doc, "ab");
        paragraph(doc, "c");
      },
      // Types between "a" and "b", and Backspace at the start of "c".
      (doc) => {
        const [p, q] = paragraphs(doc);
        p!.state.body.insert(1, "x");
        q!.state.body.moveTo(0, 1, p!.state.body, 3);
        q!.delete();
      },
      // Types at the end of "ab" and at the start of "c".
      (doc) => {
        const [p, q] = paragraphs(doc);
        p!.state.body.insert(2, "y");
        q!.state.body.insert(0, "z");
      },
    );
    expect(a).toStrictEqual(b);
    expect(a).toStrictEqual(["axbyzc"]);
  });

  test("a node deleted at the same time hides the letters typed in it after a reload", () => {
    const [a, b] = bothEditAndReload(
      (doc) => paragraph(doc, "ab"),
      (doc) => first(doc).state.body.insert(1, "x"),
      (doc) => first(doc).delete(),
    );
    expect(a).toStrictEqual(b);
    expect(a).toStrictEqual([]);
  });

  test.each<[string, string[], [number, number, number][]]>([
    ["the next one of the same move stays", ["ab", "zc"], [[1, 2, 1]]],
    // Two moves: the second one puts "c" after "b", and it goes with it.
    [
      "one that another move put after it goes with it",
      ["abc", "z"],
      [
        [1, 1, 1],
        [1, 1, 2],
      ],
    ],
  ])(
    "after an undo of a moved letter, %s, also after a reload",
    (_, end, moves) => {
      const { replica, edit } = orderedServer((doc) => {
        const body = paragraph(doc, "a").state.body;
        paragraph(doc, "z");
        // "b" goes before "c".
        body.insert(1, "c");
        body.insert(1, "b");
      }, true);
      const undoManager = { maxUndoSteps: 20, mergeInterval: 0 };
      const [a, b] = [replica({ undoManager }), replica()];
      // The undo puts "b" back before "c", and B moves "c" with "b" or after it.
      const byA = edit(a, (a) => {
        const [from, to] = paragraphs(a);
        from!.state.body.moveTo(1, 1, to!.state.body, 1);
        a.forceCommit();
        a.undoManager.undo();
      });
      const byB = edit(b, (b) => {
        const [from, to] = paragraphs(b);
        for (const [start, length, index] of moves)
          from!.state.body.moveTo(start, length, to!.state.body, index);
      });
      exchange([a, byB], [b, byA]);
      expect(texts(a)).toStrictEqual(end);
      expect(b.toJSON()).toStrictEqual(a.toJSON());
      expect(reloaded(a).toJSON()).toStrictEqual(a.toJSON());
    },
  );

  test("an edit that came early waits in the saved document", () => {
    const { replica, edit } = orderedServer(
      (doc) => paragraph(doc, "ab"),
      true,
    );
    const [author, other] = [replica(), replica()];
    const body = () => first(author).state.body;
    const typed = edit(author, () => body().insert(2, "x"));
    const moved = edit(author, () => body().moveTo(2, 1, body(), 0));
    for (const batch of moved) other.applyOperations(batch);
    other.forceCommit();
    expect(texts(other)).toStrictEqual(["ab"]);
    const loaded = reloaded(other);
    for (const batch of typed) loaded.applyOperations(batch);
    loaded.forceCommit();
    expect(texts(loaded)).toStrictEqual(["xab"]);
    expect(loaded.toJSON()).toStrictEqual(author.toJSON());
  });

  test("a long text with letters typed before others keeps them after a reload", () => {
    const doc = textDoc({}, true);
    const body = paragraph(doc, "a".repeat(80)).state.body;
    doc.forceCommit();
    // Many runs: a letter between each two.
    for (let i = 0; i < 70; i++) {
      body.insert(1 + 2 * i, "b");
      doc.forceCommit();
    }
    // Before the first letter.
    body.insert(0, "c");
    doc.forceCommit();
    const loaded = reloaded(doc);
    expect(loaded.toJSON()).toStrictEqual(doc.toJSON());
    for (const each of [doc, loaded]) {
      first(each).state.body.insert(0, "d");
      each.forceCommit();
    }
    expect(texts(loaded)).toStrictEqual(texts(doc));
  });

  test("a node deleted alone is forgotten with its box, also after a reload", () => {
    const { replica, edit } = orderedServer((doc) => {
      const box = doc.createNode(Box);
      doc.root.append(box);
      box.append(doc.createNode(Paragraph));
    }, true);
    const [a, b] = [replica(), replica()];
    const deletesNode = edit(a, (doc) => doc.root.first!.first!.delete());
    const deletesBox = edit(b, (doc) => doc.root.first!.delete());
    const loaded = reloaded(a);
    for (const batch of deletesBox) loaded.applyOperations(batch);
    for (const batch of deletesNode) b.applyOperations(batch);
    loaded.forceCommit();
    b.forceCommit();
    expect(loaded.toJSON()).toStrictEqual(b.toJSON());
  });
  test("letters that undos put back in two places keep their lives after a reload", () => {
    const { replica, edit } = orderedServer(
      (doc) => paragraph(doc, "abcdefgh"),
      true,
    );
    const undoManager = { maxUndoSteps: 20, mergeInterval: 0 };
    const [a, b] = [replica({ undoManager }), replica()];
    const byA = edit(a, (doc) => {
      first(doc).state.body.delete(1, 1);
      doc.forceCommit();
      first(doc).state.body.delete(4, 1);
      doc.forceCommit();
      doc.undoManager.undo();
      doc.undoManager.undo();
    });
    // B deletes them in the life that A's deletes ended: they stay.
    const byB = edit(b, (doc) => {
      first(doc).state.body.delete(5, 1);
      first(doc).state.body.delete(1, 1);
    });
    const loaded = reloaded(a);
    exchange([loaded, byB], [b, byA]);
    expect(texts(loaded)).toStrictEqual(["abcdefgh"]);
    expect(loaded.toJSON()).toStrictEqual(b.toJSON());
  });
});
