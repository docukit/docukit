import { Doc, defineNode, string } from "@docukit/docnode";
import { describe, expect, test } from "vitest";
import { checkUndoManager } from "../utils.js";
import {
  backspace,
  enter,
  first,
  inMode,
  modes,
  orderedServer,
  Pair,
  Paragraph,
  paragraph,
} from "./utils.js";

// `idAt` and `doc.getLetterById`: a place in a text kept by the id of a
// letter, as a cursor that edits of other people around it do not shift.

/** Where the letter `id` is in `doc`: the text it is in, its key and index. */
function placeOf(doc: Doc, id: string) {
  const letter = doc.getLetterById(id);
  if (!letter) return undefined;
  const { node, key, index } = letter;
  const text = node.is(Pair)
    ? node.state.a.get() + "|" + node.state.b.get()
    : "";
  return [node.is(Paragraph) ? node.state.body.get() : text, key, index];
}

/**
 * Two replicas of a paragraph of `text`: `a` takes the id of its letter at
 * `index`, `b` makes `edit`, and `a` gets it through the server. Returns
 * where the letter is on `a` then.
 */
function afterRemoteEdit(
  text: string,
  index: number,
  edit: (doc: Doc) => void,
  isCrdt: boolean,
) {
  const { replica, edit: editOf } = orderedServer(
    (doc) => void paragraph(doc, text),
    isCrdt,
  );
  const [a, b] = [replica(), replica()];
  const id = first(a).state.body.idAt(index);
  for (const batch of editOf(b, edit)) a.applyOperations(batch);
  a.forceCommit();
  return placeOf(a, id);
}

describe.each(modes)("idAt and getLetterById in %s", (_, isCrdt) => {
  const { docWithParagraph, mode, textDoc } = inMode(isCrdt);

  test("give the id of a letter and find it", () => {
    const { doc, body } = docWithParagraph();
    body.insert(0, "Hello");
    doc.forceCommit();
    expect(placeOf(doc, body.idAt(1))).toStrictEqual(["Hello", "body", 1]);
    expect(body.idAt(1)).not.toBe(body.idAt(2));
  });

  test("the letter keeps its place when another person types before it", () => {
    const typeAtStart = (doc: Doc) => first(doc).state.body.insert(0, "Hey ");
    expect(afterRemoteEdit("world", 0, typeAtStart, isCrdt)).toStrictEqual([
      "Hey world",
      "body",
      4,
    ]);
  });

  test("the same letter typed right before or after it does not shift it", () => {
    // "aa": the first "a" is kept; the other person types "a" before it, and
    // "a" after it. A comparison of strings cannot tell them apart.
    const typeAround = (doc: Doc) => {
      const body = first(doc).state.body;
      body.insert(1, "a");
      body.insert(0, "a");
    };
    expect(afterRemoteEdit("aa", 0, typeAround, isCrdt)).toStrictEqual([
      "aaaa",
      "body",
      1,
    ]);
  });

  test("follow the letter to another text and back", () => {
    const doc = textDoc({
      undoManager: { maxUndoSteps: 100, mergeInterval: 0 },
    });
    checkUndoManager(3, doc, () => {
      const node = paragraph(doc, "Hello");
      doc.forceCommit();
      const id = node.state.body.idAt(3);
      const next = enter(doc, node, 2);
      doc.forceCommit();
      expect(placeOf(doc, id)).toStrictEqual(["llo", "body", 1]);
      backspace(next);
      doc.forceCommit();
      expect(placeOf(doc, id)).toStrictEqual(["Hello", "body", 3]);
    });
  });

  test("follow the letter that another person moves to another text", () => {
    const pressEnter = (doc: Doc) => void enter(doc, first(doc), 1);
    expect(afterRemoteEdit("abc", 2, pressEnter, isCrdt)).toStrictEqual([
      "bc",
      "body",
      1,
    ]);
  });

  test("a deleted letter is not found, until an undo puts it back", () => {
    const { doc, body } = docWithParagraph();
    body.insert(0, "abc");
    doc.forceCommit();
    const id = body.idAt(1);
    body.delete(1, 1);
    doc.forceCommit();
    expect(doc.getLetterById(id)).toBeUndefined();
    doc.undoManager.undo();
    expect(placeOf(doc, id)).toStrictEqual(["abc", "body", 1]);
  });

  test("a letter of a deleted node is not found", () => {
    const { doc, node, body } = docWithParagraph();
    body.insert(0, "abc");
    doc.forceCommit();
    const id = body.idAt(0);
    node.delete();
    doc.forceCommit();
    expect(doc.getLetterById(id)).toBeUndefined();
  });

  test("find the letters of each text key of a node", () => {
    const doc = textDoc();
    const pair = doc.createNode(Pair);
    doc.root.append(pair);
    pair.state.a.insert(0, "ab");
    pair.state.b.insert(0, "cd");
    doc.forceCommit();
    expect(placeOf(doc, pair.state.b.idAt(1))).toStrictEqual(["ab|cd", "b", 1]);
  });

  test("ids that are not of a letter find nothing", () => {
    const { doc, node, body } = docWithParagraph();
    body.insert(0, "abc");
    doc.forceCommit();
    const [session] = body.idAt(0).split(".");
    for (const id of [
      "",
      "abc",
      "constructor",
      ".1",
      `${session}.`,
      `${session}.zzzzzzzzz`,
      // An id of a node: nodes and letters take ids of the same clock.
      node.id,
      // A letter not made yet, and one of a session it does not know.
      `${session}.zzz`,
      "someone.1",
    ])
      expect(doc.getLetterById(id)).toBeUndefined();
  });

  test("a document without texts has no letters", () => {
    const Title = defineNode({ type: "title", state: { value: string("") } });
    const doc = new Doc({
      type: "root",
      mode: mode(),
      extensions: [{ nodes: [Title] }],
    });
    expect(doc.getLetterById("abc.1")).toBeUndefined();
  });

  test("idAt throws out of the text, and for a node not in the document", () => {
    const { doc, node, body } = docWithParagraph();
    expect(() => body.idAt(0)).toThrowError(
      "The index 0 is out of the range of a text of length 0.",
    );
    body.insert(0, "abc");
    doc.forceCommit();
    for (const index of [-1, 3, 1.5])
      expect(() => body.idAt(index)).toThrowError(
        `The index ${index} is out of the range of a text of length 3.`,
      );
    const loose = doc.createNode(Paragraph);
    loose.state.body.insert(0, "x");
    node.delete();
    doc.forceCommit();
    for (const text of [loose.state.body, body])
      expect(() => text.idAt(0)).toThrowError(
        "Only the letters of a node in the document have ids.",
      );
  });
});
