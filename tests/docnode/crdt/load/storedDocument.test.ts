import { crdt, defineNode, Doc, ordered, string } from "@docukit/docnode";
import { describe, expect, test } from "vitest";
import { crdtDoc, withHistory } from "../utils.js";
import {
  batchOf,
  Box,
  config,
  exchange,
  orderedServer,
  paragraph,
  Paragraph,
  paragraphs,
  rootTextDoc,
  RootWithText,
  textDoc,
  texts,
} from "../../text/utils.js";
import { reloaded } from "../../utils.js";

const NamedRoot = defineNode({ type: "root", state: { name: string("") } });

/** The config of a document with a text in its root, of `doc`'s id. */
const rootConfig = (doc: Doc) => ({
  type: "root",
  extensions: [{ nodes: [RootWithText, Paragraph] }],
  id: doc.root.id,
});

describe("crdt(), a stored document", () => {
  test("of nodes without texts: a replica that loads it makes newer moves", () => {
    const setup = (doc: Doc) => {
      for (let i = 0; i < 4; i++) doc.root.append(doc.createNode(Box));
    };
    const { replica, edit } = orderedServer(setup);
    const [a, b] = [replica(), replica()];
    const moved = a.root.last!.id;
    exchange([b, edit(a, (doc) => doc.root.last!.move(doc.root, "prepend"))]);
    expect(a.root.first!.id).toBe(moved);
    expect(b.toJSON()).toStrictEqual(a.toJSON());
  });

  test("of ordered() does not load, unless it is empty", () => {
    const refused = "A stored document of ordered() does not load in crdt().";
    const doc = textDoc({ mode: ordered() });
    paragraph(doc);
    doc.forceCommit();
    const load = () =>
      Doc.fromJSON({ ...config, id: doc.root.id }, doc.toJSON());
    expect(load).toThrowError(refused);
    const titled = rootTextDoc(ordered());
    if (titled.root.is(RootWithText)) titled.root.state.title.insert(0, "T");
    titled.forceCommit();
    const withTitle = { ...rootConfig(titled), mode: crdt() };
    expect(() => Doc.fromJSON(withTitle, titled.toJSON())).toThrowError(
      refused,
    );
    // Only a value of the root.
    const own = { type: "root", extensions: [{ nodes: [NamedRoot] }] };
    const named = new Doc({ ...own, mode: ordered() });
    named.forceCommit();
    const withName = { ...own, mode: crdt(), id: named.root.id };
    const empty = Doc.fromJSON(withName, named.toJSON());
    expect(empty.toJSON()).toStrictEqual(named.toJSON());
    if (named.root.is(NamedRoot)) named.root.state.name.set("N");
    named.forceCommit();
    expect(() => Doc.fromJSON(withName, named.toJSON())).toThrowError(refused);
  });

  test("with only a value of the root loads, also before an edit", () => {
    const setName = (doc: Doc) =>
      void (doc.root.is(NamedRoot) && doc.root.state.name.set("N"));
    const own = { type: "root", mode: crdt() };
    const nodes = [NamedRoot];
    const doc = new Doc({ ...own, extensions: [{ nodes, register: setName }] });
    doc.forceCommit();
    const json = doc.toJSON();
    const plain = { ...own, id: doc.root.id, extensions: [{ nodes }] };
    expect(Doc.fromJSON(plain, json).toJSON()).toStrictEqual(json);
  });

  test("does not load in ordered(), which would lose its links", () => {
    const doc = textDoc();
    paragraph(doc, "ab");
    doc.forceCommit();
    expect(() =>
      Doc.fromJSON(
        { ...config, mode: ordered(), id: doc.root.id },
        doc.toJSON(),
      ),
    ).toThrowError(
      "A stored document of crdt() does not load in ordered(): every copy of a document must use the same mode.",
    );
  });

  test("whose root type is not registered throws that first in ordered()", () => {
    const doc = textDoc({ type: "other" });
    paragraph(doc, "ab");
    doc.forceCommit();
    expect(() =>
      Doc.fromJSON(
        { ...config, mode: ordered(), id: doc.root.id },
        doc.toJSON(),
      ),
    ).toThrowError("'other' that was not registered");
  });

  test("of ordered() without nodes or letters loads", () => {
    const doc = textDoc({ mode: ordered() });
    doc.forceCommit();
    const loaded = Doc.fromJSON({ ...config, id: doc.root.id }, doc.toJSON());
    loaded.forceCommit();
    paragraph(loaded, "ab");
    loaded.forceCommit();
    expect(texts(reloaded(loaded))).toStrictEqual(["ab"]);
  });

  test("keeps the batches that wait, also with nothing else in it", () => {
    const { replica } = orderedServer(() => undefined);
    const [author, other] = [replica(), replica()];
    const insert = batchOf(author, () => paragraph(author, "a"));
    const remove = batchOf(author, () => author.root.first!.delete());
    exchange([other, [remove]]);
    const loaded = reloaded(other);
    exchange([loaded, [insert]]);
    expect(texts(loaded)).toStrictEqual([]);
    expect(loaded.toJSON()).toStrictEqual(author.toJSON());
  });

  test("with 257 runs: the last one, alone in a part of the index, goes and comes back", () => {
    const doc = crdtDoc();
    for (let i = 0; i < 127; i++) paragraph(doc, "x");
    paragraph(doc, "ab").state.body.delete(0, 1);
    doc.forceCommit();
    const loaded = withHistory(doc);
    // The index is made for the first insert of a node.
    paragraph(loaded, "end");
    loaded.forceCommit();
    paragraphs(loaded).at(-2)!.state.body.delete(0, 1);
    loaded.forceCommit();
    expect(texts(loaded).slice(-2)).toStrictEqual(["", "end"]);
    loaded.undoManager.undo();
    expect(texts(loaded).slice(-2)).toStrictEqual(["b", "end"]);
  });

  test("of nodes whose ids are not session.clock does not load", () => {
    let made = 0;
    const generate = () => `user-${made++}`;
    const doc = textDoc({
      mode: ordered(),
      nodeIdGenerator: { generate, validate: () => true, allNodes: true },
    });
    paragraph(doc, "ab");
    doc.forceCommit();
    // A generator that takes any id, only for the root.
    const nodeIdGenerator = { generate, validate: () => true };
    const load = () =>
      Doc.fromJSON(
        { ...config, id: doc.root.id, nodeIdGenerator },
        doc.toJSON(),
      );
    expect(load).toThrowError(
      "In crdt(), node ids must be of the form session.clock.",
    );
  });
});
