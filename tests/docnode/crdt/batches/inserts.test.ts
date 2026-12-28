import { describe, expect, test } from "vitest";
import { batch } from "../utils.js";
import {
  orderedServer,
  paragraph,
  paragraphs,
  texts,
} from "../../text/utils.js";
import { reloaded } from "../../utils.js";

describe("a crdt() insert of letters", () => {
  test("into a key that is not a text, or after a node, throws, and of a missing node waits", () => {
    const { replica } = orderedServer((doc) => paragraph(doc, "ab"), true);
    const doc = replica();
    const node = doc.root.first!.id;
    const insert = (row: string) => () => doc.applyOperations(["a.1,", row]);
    expect(insert(`@${node},title|x`)).toThrow("'title' is not a text");
    expect(insert("@0,body|x")).toThrow("'body' is not a text");
    expect(insert(`${node}|x`)).toThrow(`'${node}' is not a letter`);
    insert("@b.1,body|x")();
    doc.forceCommit();
    expect(paragraphs(doc).map((p) => p.state.body.get())).toStrictEqual([
      "ab",
    ]);
    expect(paragraphs(doc)[0]!.state.title.get()).toBe("");
  });

  test("of which some are here already puts back only the others", () => {
    const { replica } = orderedServer((doc) => paragraph(doc), true);
    const doc = replica();
    const node = doc.root.first!.id;
    // Letters q.0 to q.3: the first and the last are new.
    const rows = [`q.1>@${node},body|bc`, `q.0>@${node},body|abcd`];
    doc.applyOperations(["q.0,", ...rows]);
    doc.forceCommit();
    // "a" and "b" hang from the start of the text: the newer goes first.
    expect(paragraphs(doc).map((p) => p.state.body.get())).toStrictEqual([
      "bcda",
    ]);
  });
});

describe("a crdt() insert from a replica that no one knows", () => {
  test("of nodes whose ids do not follow each other puts them as they come", () => {
    const { server } = orderedServer(() => undefined, true);
    server.applyOperations(
      batch("zz.9,", 7, [
        ["zz.F", "box"],
        ["zz.A", "p"],
        ["zz.B", "pair"],
      ]),
    );
    const types: string[] = [];
    server.root.children().forEach(({ type }) => types.push(type));
    expect(types).toStrictEqual(["box", "p", "pair"]);
  });

  test("of a node that is here already puts only the others", () => {
    const { replica } = orderedServer((doc) => paragraph(doc, "ab"), true);
    const doc = replica();
    const left = doc.root.first!.id;
    const insert = (...ids: string[]) => [7, ids.map((id) => [id, "p"]), left];
    const rows = [insert("q.2"), insert("q.2"), insert("q.0", "q.1", "q.2")];
    doc.applyOperations(batch("q.0,", ...rows));
    expect(texts(doc)).toStrictEqual(["ab", "", "", ""]);
  });

  test("of a letter that comes back with the id of an edit does nothing", () => {
    const { replica } = orderedServer((doc) => paragraph(doc, "ab"), true);
    const doc = replica();
    const node = doc.root.first!.id;
    doc.applyOperations(batch("q.1,", [3, node, "title", "t"]));
    doc.applyOperations(batch("zy.9,", "q.1+1>|x"));
    expect(texts(doc)).toStrictEqual(["ab"]);
    expect(texts(reloaded(doc))).toStrictEqual(["ab"]);
  });
});
