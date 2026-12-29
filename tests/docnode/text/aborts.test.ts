import { expect, test } from "vitest";
import { reloaded } from "../utils.js";
import { paragraph, textDoc, texts } from "./utils.js";

test("an abort leaves a node that it made with what was typed in it, not what was moved there", () => {
  const doc = textDoc();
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
});
