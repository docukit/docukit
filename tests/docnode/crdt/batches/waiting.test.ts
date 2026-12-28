import { crdt, Doc, type DocNode, type JsonDoc } from "@docukit/docnode";
import { describe, expect, test } from "vitest";
import { crdtDoc, reloadedWith } from "../utils.js";
import {
  batchesOf,
  Box,
  config,
  errorsOf,
  exchange,
  first,
  inEveryOrder,
  loading,
  orderedServer,
  paragraph,
  type Paragraph,
  texts,
} from "../../text/utils.js";
import { listening } from "../../utils.js";

describe("crdt(), a batch that waits and is ready", () => {
  /** "B", and then what each edit of it sends. */
  const makeAnd = (...edits: ((node: DocNode<typeof Paragraph>) => void)[]) => {
    const doc = crdtDoc();
    // The clocks after it are 63 and 64, whose text sorts the other way.
    const [made] = batchesOf(doc, () => paragraph(doc, "B".repeat(62)));
    const batches = edits.flatMap((edit) =>
      batchesOf(doc, () => edit(first(doc))),
    );
    const own = { ...config, mode: crdt(), id: doc.root.id };
    return { doc, own, made: made!, batches };
  };
  const setBold = ({ state }: DocNode<typeof Paragraph>) =>
    state.bold.set(true);
  const setTitle = ({ state }: DocNode<typeof Paragraph>) =>
    state.title.set("T");
  const saved = (doc: Doc) => JSON.stringify(doc.toJSON());

  test("is stored in the order that it was made in", () => {
    const { own, batches } = makeAnd(setBold, setTitle);
    const doc = new Doc(own);
    exchange([doc, batches.toReversed()]);
    expect(doc.toJSON()[12]?.[9]).toStrictEqual(batches);
  });

  test("waits for the ones before it of its session, also saved", () => {
    const { doc, own, made, batches } = makeAnd(
      setBold,
      (node) => node.insertAfter(node.doc.createNode(Box)),
      setTitle,
    );
    const other = new Doc(own);
    exchange([other, [made, batches[2]!, batches[1]!]]);
    // Nothing that they name is missing, but one of them.
    expect(other.root.first!.next).toBeUndefined();
    const opened = Doc.fromJSON(own, other.toJSON());
    for (const each of [other, opened]) {
      exchange([each, [batches[0]!, ...batches, made]]);
      expect(saved(each)).toBe(saved(doc));
    }
  });

  test("waits for the ones before it, also across what its session got meanwhile", () => {
    const { server, replica, edit } = orderedServer(
      (doc) => paragraph(doc, "a"),
      true,
    );
    const [a, b] = [replica(), replica()];
    const one = edit(a, (doc) => first(doc).state.body.insert(1, "bcd"));
    exchange([b, one]);
    const other = edit(b, (doc) => first(doc).state.body.insert(4, "efg"));
    // The clock of the next letter is past the ones of "efg", next to it.
    exchange([a, other]);
    const two = edit(a, (doc) => {
      first(doc).state.body.insert(7, "h");
      first(doc).state.bold.set(true);
    });
    const three = edit(a, (doc) => first(doc).state.title.set("T"));
    const batches = [...one, ...other, ...two, ...three];
    expect(batches.map(([head]) => head.split(",")[1])).toStrictEqual([
      ...["", "", "2:4", undefined],
    ]);
    const late = replica();
    exchange([late, [...three, ...two, ...other]]);
    expect(first(late).state.bold.get()).toBe(false);
    expect(first(late).state.title.get()).toBe("");
    expect(inEveryOrder(server, batches)).toStrictEqual([a.toJSON()]);
  });

  // Each letter is put before the last one: the first one needs all the others.
  test("is of a long text that two people wrote in turns at its start, in a state for another one", () => {
    const { replica, edit } = orderedServer((doc) => paragraph(doc, "a"), true);
    const [ana, bob, late] = [replica(), replica(), replica()];
    const type = (doc: Doc, other: Doc, text: string) =>
      exchange([other, edit(doc, () => first(doc).state.body.insert(0, text))]);
    for (let i = 0; i < 4_000; i++) {
      type(ana, bob, "b");
      type(bob, ana, "c");
    }
    exchange([late, loading(ana).sent]);
    expect(texts(late)).toStrictEqual(texts(bob));
    expect(saved(late)).toBe(saved(ana));
  });

  test("does not wait for the ones that a load had", () => {
    const { doc, own, made, batches } = makeAnd(setBold, setTitle);
    const { sent } = loading(reloadedWith(doc, {}));
    const last = batchesOf(doc, () => paragraph(doc, "last"));
    const other = new Doc(own);
    exchange([other, [...last, batches[1]!, ...sent]]);
    expect(saved(other)).toBe(saved(doc));
    exchange([other, [made, ...batches, ...last]]);
    expect(saved(other)).toBe(saved(doc));
  });

  test.each(["zz.1,!", "zz.1,9", "zz.1,,"])(
    "whose head '%s' says an earlier one that cannot be throws",
    (head) => {
      const doc = crdtDoc();
      expect(() => doc.applyOperations([head, 7, "p"])).toThrow(
        `'${head}' is not the id of an edit`,
      );
    },
  );

  test("and a change listener that throws, do not stop the next ones", () => {
    const { doc, own, made, batches } = makeAnd(setBold, setTitle);
    const other = new Doc(own);
    exchange([other, batches]);
    const stop = other.onChange(() => {
      throw new Error("not saved");
    });
    const thrown = ["Error: not saved", "Error: not saved", "Error: not saved"];
    expect(errorsOf(other, [made])).toStrictEqual(thrown);
    stop();
    expect(saved(other)).toBe(saved(doc));
    paragraph(other, "it can still change");
    other.forceCommit();
    expect(texts(other)).toHaveLength(2);
  });

  test("is in the load, which is one change, also if a change listener throws", () => {
    const { doc, own, made, batches } = makeAnd(setBold, setTitle);
    const other = new Doc(own);
    exchange([other, batches]);
    const jsons: JsonDoc[] = [];
    other.onChange(() => jsons.push(other.toJSON()));
    exchange([other, [made]]);
    let count = 0;
    const load = (listener: () => void) =>
      Doc.fromJSON(listening(own, listener), jsons[0]!);
    expect(saved(load(() => count++))).toBe(saved(doc));
    const fails = () => {
      count++;
      throw new Error("not saved");
    };
    expect(() => load(fails)).toThrow("not saved");
    expect(count).toBe(2);
  });
});
