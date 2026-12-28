import { type Doc } from "@docukit/docnode";
import { describe, expect, test, vi } from "vitest";
import { crdtDoc } from "../utils.js";
import {
  abortedAndClean,
  abortsOf,
  Box,
  byText,
  config,
  errorsOf,
  exchange,
  failingNormalize,
  first,
  oneEdits,
  orderedServer,
  Pair,
  paragraph,
  Paragraph,
  paragraphs,
  textDoc,
  texts,
  withFailingRow,
} from "../../text/utils.js";
import { reloaded } from "../../utils.js";
import { seedCount, seedTimeout } from "../../../utils/seeds.js";

describe("crdt(), an aborted transaction", () => {
  const twoParagraphs = (doc: Doc) => {
    paragraph(doc, "ab");
    paragraph(doc, "c");
  };

  /** Every kind of edit, of nodes, values and letters. */
  const everyEdit = (doc: Doc) => {
    const [p, q] = paragraphs(doc);
    q!.move(doc.root, "prepend");
    p!.state.bold.set(true);
    p!.state.body.insert(1, "x");
    p!.state.body.delete(0, 1);
    p!.state.body.moveTo(0, 1, q!.state.body, 0);
    // Old letters into a new node, which goes away with them in it.
    const made = paragraph(doc, "new");
    q!.state.body.moveTo(1, 1, made.state.body, 0);
    made.delete();
    p!.delete();
  };

  test("leaves the document as it was", () => {
    expect(abortedAndClean(twoParagraphs, everyEdit)).toStrictEqual([
      "same",
      "same",
    ]);
  });

  test("of letters typed before others that it typed, one of them deleted", () => {
    const edit = (doc: Doc) => {
      const { body } = first(doc).state;
      body.insert(0, "abcd");
      body.insert(0, "z");
      body.delete(2, 1);
    };
    expect(abortedAndClean(twoParagraphs, edit)).toStrictEqual([
      "same",
      "same",
    ]);
  });

  test("of a move of letters of a circle, which a cut breaks", () => {
    const { replica, edit } = orderedServer((doc) => {
      paragraph(doc, "abcdef");
      paragraph(doc, "xyz");
    }, true);
    const [doc, other] = [replica(), replica()];
    // "x" goes after "b", and "abc" after "x", at once.
    edit(doc, (doc) => {
      const [p, q] = paragraphs(doc);
      q!.state.body.moveTo(0, 1, p!.state.body, 2);
    });
    const batches = edit(other, (doc) => {
      const [p, q] = paragraphs(doc);
      p!.state.body.moveTo(0, 3, q!.state.body, 1);
    });
    for (const batch of batches) doc.applyOperations(batch);
    doc.forceCommit();
    expect(texts(doc)).toStrictEqual(["def", "abxcyz"]);
    const before = doc.toJSON();
    const [p, q] = paragraphs(doc);
    q!.state.body.moveTo(0, 1, p!.state.body, 0);
    const error = vi.spyOn(console, "error");
    doc.abort();
    expect(error).not.toHaveBeenCalled();
    error.mockRestore();
    expect(doc.toJSON()).toStrictEqual(before);
  });

  test("of a box deleted after a node in it", () => {
    const setup = (doc: Doc) => {
      const box = doc.createNode(Box);
      doc.root.append(box);
      box.append(doc.createNode(Paragraph));
    };
    expect(
      abortedAndClean(setup, (doc) => {
        doc.root.first!.first!.delete();
        doc.root.first!.delete();
      }),
    ).toStrictEqual(["same", "same"]);
  });

  test("does what the others do to the letters as the others do", () => {
    const others = (doc: Doc) => {
      const [p, q] = paragraphs(doc);
      p!.state.body.delete(0, 1);
      p!.state.body.moveTo(0, 1, q!.state.body, 1);
      q!.state.bold.set(true);
    };
    expect(abortedAndClean(twoParagraphs, everyEdit, others)).toStrictEqual([
      "same",
      "same",
    ]);
  });

  // In parts of 500 seeds: a part lets the commits that wait run, and stays
  // short.
  const seeds = seedCount(300);
  const starts = Array.from(
    { length: Math.ceil(seeds / 500) },
    (_, i) => i * 500,
  );
  test.each(starts)(
    "random edits aborted here, or in a batch of others, leave nothing, seeds from %i",
    { timeout: seedTimeout(8000) },
    (from) => {
      const wrong: string[] = [];
      for (let seed = from + 1; seed <= Math.min(from + 500, seeds); seed++)
        for (const what of abortsOf(seed)) wrong.push(`${seed}: ${what}`);
      expect(wrong).toStrictEqual([]);
    },
  );

  test("of a batch of others that waited, and fails when the one it needs comes", () => {
    const { replica, edit } = orderedServer(twoParagraphs, true);
    const [other, doc, clean] = [replica(), replica(), replica()];
    // Values and clocks that it had before.
    for (const batch of edit(other, (doc) => first(doc).state.bold.set(true)))
      for (const each of [doc, clean]) each.applyOperations(batch);
    const [needed] = edit(other, (doc) => {
      first(doc).state.bold.set(false);
      first(doc).state.body.insert(0, "x");
    });
    const [waits] = edit(other, everyEdit);
    const bad = withFailingRow(waits!);
    doc.applyOperations(bad);
    // The one it needs applies, and the one that fails leaves: it does not
    // block the ones after it.
    expect(() => doc.applyOperations(needed!)).toThrow(
      "Attempted to create a node of type 'unregistered'",
    );
    clean.applyOperations(needed!);
    expect(doc.toJSON()).toStrictEqual(clean.toJSON());
    const [after] = edit(other, (doc) => first(doc).state.body.insert(0, "y"));
    for (const each of [doc, clean]) each.applyOperations(after!);
    expect(doc.toJSON()).toStrictEqual(clean.toJSON());
    // It can come again, as it is.
    for (const each of [doc, clean]) each.applyOperations(waits!);
    expect(doc.toJSON()).toStrictEqual(other.toJSON());
  });

  test("of a batch of others that waited, and fails when the first one of another peer comes", () => {
    const { replica, edit } = orderedServer(twoParagraphs, true);
    const [a, b, doc] = [replica(), replica(), replica()];
    // The first value and clock of peer `a` that `doc` gets: they stay.
    const [needed] = edit(a, (doc) => {
      first(doc).state.bold.set(true);
      first(doc).state.body.insert(0, "x");
    });
    b.applyOperations(needed!);
    const [waits] = edit(b, everyEdit);
    doc.applyOperations(withFailingRow(waits!));
    const clean = replica();
    expect(() => doc.applyOperations(needed!)).toThrow(
      "Attempted to create a node of type 'unregistered'",
    );
    clean.applyOperations(needed!);
    expect(doc.toJSON()).toStrictEqual(clean.toJSON());
  });

  test("of a box deleted with a node in it", () => {
    const boxWithParagraph = (doc: Doc) => {
      const box = doc.createNode(Box);
      doc.root.append(box);
      const p = paragraph(doc, "ab");
      p.move(box, "append");
    };
    expect(
      abortedAndClean(boxWithParagraph, (doc) => doc.root.first!.delete()),
    ).toStrictEqual(["same", "same"]);
  });

  test("of a delete and a write in the deleted node", () => {
    const edit = (doc: Doc) => {
      const node = first(doc);
      node.delete();
      node.state.body.insert(0, "w");
    };
    expect(abortedAndClean((doc) => paragraph(doc, "ab"), edit)).toStrictEqual([
      "same",
      "same",
    ]);
  });

  test("of a new node whose text nothing read", () => {
    const edit = (doc: Doc) => doc.root.append(doc.createNode(Paragraph));
    expect(abortedAndClean(twoParagraphs, edit)).toStrictEqual([
      "same",
      "same",
    ]);
  });

  test("of an undo that makes again a node that it deletes", () => {
    const { extension, fail } = failingNormalize();
    const doc = textDoc(
      {
        undoManager: { maxUndoSteps: 1 },
        extensions: [...config.extensions, extension],
      },
      true,
    );
    twoParagraphs(doc);
    doc.forceCommit();
    // Deleted and inserted again somewhere else, in one edit.
    const node = first(doc);
    node.delete();
    doc.root.append(node);
    doc.forceCommit();
    const before = doc.toJSON();
    fail(true);
    expect(() => doc.undoManager.undo()).toThrow("normalize fails");
    expect(doc.toJSON()).toStrictEqual(before);
  });

  test("of a batch of others that deletes a box with a node in it", () => {
    const { replica, edit } = orderedServer((doc) => {
      const box = doc.createNode(Box);
      doc.root.append(box);
      paragraph(doc, "ab").move(box, "append");
    }, true);
    const [other, doc] = [replica(), replica()];
    const before = doc.toJSON();
    const [batch] = edit(other, (doc) => {
      doc.root.first!.delete();
      // Only deletes take no id of their own, and no other row can go with them.
      paragraph(doc, "c");
    });
    expect(() => doc.applyOperations(withFailingRow(batch!))).toThrow(
      "Attempted to create a node of type 'unregistered'",
    );
    expect(doc.toJSON()).toStrictEqual(before);
    doc.applyOperations(batch!);
    expect(doc.toJSON()).toStrictEqual(other.toJSON());
  });

  test("of a normalize listener keeps the batches of others", () => {
    const { replica, edit } = orderedServer((doc) => {
      doc.root.append(doc.createNode(Box));
      paragraph(doc, "a");
    }, true);
    const { extension, fail } = failingNormalize();
    const [mover, deleter, killer, plain] = [1, 2, 3, 4].map(() => replica());
    const doc = replica({
      extensions: [{ nodes: [Paragraph, Box, Pair] }, extension],
    });
    // Its values, and it moves into a box that another deletes: hidden, and
    // then deleted.
    for (const batches of [
      edit(mover!, (doc) => byText(doc, "a").state.bold.set(true)),
      edit(mover!, (doc) => {
        byText(doc, "a").state.bold.set(false);
        byText(doc, "a").state.title.set("t");
      }),
      edit(mover!, (doc) => byText(doc, "a").move(doc.root.first!, "append")),
      edit(deleter!, (doc) => doc.root.first!.delete()),
      edit(killer!, (doc) => byText(doc, "a").delete()),
    ]) {
      fail(true);
      expect(errorsOf(doc, batches)).toStrictEqual(["Error: normalize fails"]);
      fail(false);
      exchange([plain!, batches]);
      expect(doc.toJSON()).toStrictEqual(plain!.toJSON());
    }
    expect(texts(doc)).toStrictEqual([]);
  });

  test("of a batch of others that fails: it can come again", () => {
    const { replica, edit } = orderedServer(twoParagraphs, true);
    const [other, doc] = [replica(), replica()];
    const before = doc.toJSON();
    const [batch] = edit(other, everyEdit);
    expect(() => doc.applyOperations(withFailingRow(batch!))).toThrow(
      "Attempted to create a node of type 'unregistered'",
    );
    expect(doc.toJSON()).toStrictEqual(before);
    doc.applyOperations(batch!);
    expect(doc.toJSON()).toStrictEqual(other.toJSON());
  });
});

describe("crdt(), an abort", () => {
  test.each([
    ["ordered", false],
    ["crdt", true],
  ])(
    "in %s, leaves a node that it made with what was typed in it, not what was moved there",
    (_, isCrdt) => {
      const doc = textDoc({}, isCrdt);
      const old = paragraph(doc, "old");
      doc.forceCommit();
      const before = doc.toJSON();
      const [typed, moved] = [paragraph(doc, "abc"), paragraph(doc)];
      typed.state.body.insert(3, "d");
      typed.state.title.set("t");
      old.state.body.moveTo(1, 2, moved.state.body, 0);
      doc.abort();
      expect(doc.toJSON()).toStrictEqual(before);
      // The app inserts them again.
      doc.root.append(typed, moved);
      doc.forceCommit();
      expect(typed.state.title.get()).toBe("t");
      expect(texts(doc)).toStrictEqual(["old", "abcd", ""]);
      expect(texts(reloaded(doc))).toStrictEqual(["old", "abcd", ""]);
    },
  );

  test("of a move of letters puts them back", () => {
    const doc = crdtDoc();
    const [a, b] = [paragraph(doc, "ab"), paragraph(doc, "cd")];
    doc.forceCommit();
    a.state.body.moveTo(0, 1, b.state.body, 1);
    doc.abort();
    expect(texts(doc)).toStrictEqual(["ab", "cd"]);
    expect(texts(reloaded(doc))).toStrictEqual(["ab", "cd"]);
  });

  test("of letters typed backwards at the start of a text drops them all", () => {
    const doc = crdtDoc();
    const body = paragraph(doc).state.body;
    doc.forceCommit();
    // "a", then "b" and "c" right before it: they hang before "a".
    body.insert(0, "a");
    body.insert(0, "b");
    body.insert(0, "c");
    expect(body.get()).toBe("cba");
    doc.abort();
    expect(texts(doc)).toStrictEqual([""]);
    expect(texts(reloaded(doc))).toStrictEqual([""]);
  });
});

describe("crdt(), a transaction that throws", () => {
  test("is undone: a delete after it is as one without it", () => {
    const texts = oneEdits(
      (doc) => paragraph(doc, "f"),
      (doc) => {
        const body = first(doc).state.body;
        expect(() =>
          doc.forceCommit(() => {
            body.delete(0, 1);
            throw new Error("rolled back");
          }, {}),
        ).toThrow("rolled back");
        body.delete(0, 1);
      },
      true,
    );
    expect(texts).toStrictEqual([[""], [""]]);
  });
});
