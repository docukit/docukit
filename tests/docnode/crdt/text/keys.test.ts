import { crdt, defineNode, Doc, type DocNode, text } from "@docukit/docnode";
import { describe, expect, test } from "vitest";
import {
  batchesOf,
  batchOf,
  config,
  exchange,
  inEveryOrder,
  loading,
} from "../../text/utils.js";

describe("crdt(), a text with the key ''", () => {
  test("of a deleted node is stored apart from its children, in any order", () => {
    const Bare = defineNode({ type: "bare", state: { "": text() } });
    const extensions = [{ nodes: [Bare] }];
    const doc = new Doc({ ...config, extensions, mode: crdt() });
    doc.root.append(doc.createNode(Bare));
    doc.forceCommit();
    const edits: ((node: DocNode) => void)[] = [
      (node) => node.delete(),
      (node) => node.append(node.doc.createNode(Bare)),
      (node) => node.is(Bare) && node.state[""].insert(0, "x"),
    ];
    const batches = edits.flatMap((edit) => {
      const { loaded } = loading(doc, { extensions });
      return batchesOf(loaded, () => edit(loaded.root.first!));
    });
    expect(inEveryOrder(doc, batches, undefined, extensions)).toHaveLength(1);
  });
});

describe("crdt(), a text key with a ^", () => {
  test("reaches the others", () => {
    const Hat = defineNode({ type: "hat", state: { "a^b": text() } });
    const hats = { type: "root", mode: crdt(), extensions: [{ nodes: [Hat] }] };
    const a = new Doc(hats);
    const hat = a.createNode(Hat);
    a.root.append(hat);
    a.forceCommit();
    const b = Doc.fromJSON({ ...hats, id: a.root.id }, a.toJSON());
    exchange([b, [batchOf(a, () => hat.state["a^b"].insert(0, "x"))]]);
    expect(b.toJSON()).toStrictEqual(a.toJSON());
  });
});
