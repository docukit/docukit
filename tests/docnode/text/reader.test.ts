import type { Doc } from "@docukit/docnode";
import {
  _INTERNAL_changedKeys as changedKeys,
  _INTERNAL_isChanging as isChanging,
  _INTERNAL_keepsDeleted as keepsDeleted,
  _INTERNAL_letterCodeAt as letterCodeAt,
  _INTERNAL_letterId as letterId,
  _INTERNAL_nextStep as nextStep,
  _INTERNAL_parseLetterId as parseLetterId,
  _INTERNAL_runAt as runAt,
  _INTERNAL_textChanges as textChanges,
} from "@docukit/docnode/internal";
import { describe, expect, test } from "vitest";
import { byMode, isCrdt } from "../../utils/mode.js";
import { checkUndoManager } from "../utils.js";
import {
  atOnce,
  docWithParagraph,
  first,
  orderedServer,
  paragraph,
} from "./utils.js";

// What an editor binding reads of the texts of a document.

/** What `read` gives in each change event of `doc` while `act` runs. */
function onEachChange<T>(doc: Doc, read: () => T, act: () => void) {
  const all: T[] = [];
  const stop = doc.onChange(() => all.push(read()));
  act();
  doc.forceCommit();
  stop();
  return all;
}

describe("the letters", () => {
  test("a run has the ids of the letters typed one after the other", () => {
    const { doc, body } = docWithParagraph();
    checkUndoManager(2, doc, () => {
      body.insert(0, "abcd");
      doc.forceCommit();
      body.insert(2, "XY");
      doc.forceCommit();
      const runs = [0, 1, 2, 3, 4, 5].map((index) => {
        const { session, clock, text } = runAt(body, index)!;
        expect(letterId(session, clock)).toBe(body.idAt(index));
        return text;
      });
      expect(runs).toStrictEqual(["ab", "b", "XY", "Y", "cd", "d"]);
      expect(runAt(body, 6)).toBeUndefined();
    });
  });

  test("an id is a session and a clock", () => {
    const { body } = docWithParagraph();
    body.insert(0, "ab");
    const { session, clock } = runAt(body, 1)!;
    expect(parseLetterId(body.idAt(1))).toStrictEqual([session, clock]);
    // A session can have a dot too.
    expect(parseLetterId(letterId("a.b", 70))).toStrictEqual(["a.b", 70]);
  });

  test("a letter by its code unit, without the string of the text", () => {
    const { body } = docWithParagraph();
    expect(letterCodeAt(body, 0)).toBeNaN();
    body.insert(0, "a😀");
    const codes = [0, 1, 2].map((index) => letterCodeAt(body, index));
    expect(String.fromCharCode(...codes)).toBe("a😀");
  });
});

test("whether the document tells its listeners about a change now", () => {
  const { doc, body } = docWithParagraph();
  const all = onEachChange(
    doc,
    () => isChanging(doc),
    () => {
      body.insert(0, "a");
      expect(isChanging(doc)).toBe(false);
    },
  );
  expect(all).toStrictEqual([true]);
  expect(isChanging(doc)).toBe(false);
});

describe("what a transaction changed", () => {
  test("the edits of each text, in order", () => {
    const { doc, node, body } = docWithParagraph();
    const other = paragraph(doc, "other");
    doc.forceCommit();
    const read = () => textChanges(doc);
    const [changes, ...none] = onEachChange(doc, read, () => {
      body.insert(0, "abc");
      body.delete(1, 1);
      other.state.body.insert(5, "!");
    });
    expect(none).toStrictEqual([]);
    expect(changes).toStrictEqual({
      texts: [
        {
          node,
          key: "body",
          splices: [
            [0, "", "abc"],
            [1, "b", ""],
          ],
        },
        { node: other, key: "body", splices: [[5, "", "!"]] },
      ],
      moved: [],
    });
  });

  test("nothing, in a change of something else", () => {
    const { doc, node } = docWithParagraph();
    const read = () => textChanges(doc);
    const changes = onEachChange(doc, read, () => node.state.bold.set(true));
    expect(changes).toStrictEqual([{ texts: [], moved: [] }]);
  });

  test("the letters that moved, also if the text is the same", () => {
    const { doc, body } = docWithParagraph();
    body.insert(0, "aa");
    doc.forceCommit();
    const second = body.idAt(1);
    const read = () => textChanges(doc).moved;
    const [moved] = onEachChange(doc, read, () => body.moveTo(1, 1, body, 0));
    // `ordered()` has them in the edits.
    expect(moved).toStrictEqual(byMode({ ordered: [], crdt: [[second, 1]] }));
    expect(body.idAt(0)).toBe(second);
  });

  test("no edits of a text that went and came back", () => {
    const { doc, node, body } = docWithParagraph();
    body.insert(0, "abc");
    doc.forceCommit();
    const id = body.idAt(2);
    const [splices] = onEachChange(
      doc,
      () => textChanges(doc).texts.map((text) => text.splices),
      () => {
        body.insert(3, "d");
        node.delete();
        doc.root.append(node);
        body.delete(0, 1);
      },
    );
    // In `ordered()` its letters are the same ones.
    const edits = [
      [3, "", "d"],
      [0, "a", ""],
    ];
    expect(body.get()).toBe("bcd");
    expect(body.idAt(1)).toBe(id);
    expect(splices).toStrictEqual(
      byMode({ ordered: [edits], crdt: [undefined] }),
    );
  });

  test("the keys that it set in a node", () => {
    const { doc, node } = docWithParagraph();
    const read = () => [...changedKeys(node)];
    const keys = onEachChange(doc, read, () => {
      node.state.bold.set(true);
      node.state.title.set("t");
      doc.forceCommit();
      node.state.bold.set(false);
      doc.forceCommit();
      paragraph(doc, "other");
    });
    expect(keys).toStrictEqual([["bold", "title"], ["bold"], []]);
  });

  test("the keys that somebody else set", () => {
    const { replica, edit } = orderedServer((doc) => void paragraph(doc, "a"));
    const [a, b] = [replica(), replica()];
    const byB = edit(b, (doc) => first(doc).state.title.set("t"));
    const read = () => [...changedKeys(first(a))];
    const keys = onEachChange(a, read, () => {
      for (const batch of byB) a.applyOperations(batch);
    });
    expect(keys).toStrictEqual([["title"]]);
  });
});

test("`crdt()` keeps what is typed in what somebody else deletes", () => {
  const [a, b] = atOnce(
    (doc) => void paragraph(doc, "abc"),
    (doc) => first(doc).state.body.delete(0, 3),
    (doc) => first(doc).state.body.insert(1, "x"),
  );
  for (const doc of [a, b]) {
    expect(keepsDeleted(doc)).toBe(isCrdt());
    expect(first(doc).state.body.get()).toBe(keepsDeleted(doc) ? "x" : "");
  }
});

test("the data of the step that the next undo or redo does", () => {
  const { doc, body } = docWithParagraph();
  const { undoManager } = doc;
  let count = 0;
  undoManager.onPush(({ meta }) => meta.set("count", ++count));
  const counts = () =>
    (["undo", "redo"] as const).map((type) =>
      nextStep(doc, type)?.get("count"),
    );
  const before = counts();
  body.insert(0, "ab");
  doc.forceCommit();
  expect(counts()).toStrictEqual([1, undefined]);
  undoManager.undo();
  expect(counts()).toStrictEqual([before[0], 2]);
});
