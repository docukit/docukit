import {
  type ChangeEvent,
  crdt,
  defineNode,
  Doc,
  type DocConfig,
  type JsonDoc,
  type Operations,
  string,
  text,
} from "@docukit/docnode";
import { describe, expect, test } from "vitest";
import {
  crdtDoc,
  nodesOf,
  reloadedWith,
  titled,
  undoManager,
} from "../utils.js";
import {
  batchesOf,
  Box,
  byText,
  config,
  exchange,
  failingNormalize,
  first,
  loading,
  normalizing,
  orderedServer,
  paragraph,
  Paragraph,
  RootWithText,
  textDoc,
  texts,
  treeOf,
} from "../../text/utils.js";
import { listening, reloaded } from "../../utils.js";

describe("crdt(), a load", () => {
  test("of a node in one that was put after it", () => {
    const { replica } = orderedServer((doc) => {
      for (let i = 0; i < 4; i++) doc.root.append(doc.createNode(Box));
    }, true);
    const doc = replica();
    const [box, p, , r] = nodesOf(doc).map((node) => node.id);
    // The three after the first one go in it, and then "p", with the one after
    // it, in "r".
    exchange([
      doc,
      [
        ["zz.A,", 9, [p!, 3], [box!]],
        ["yy.B,", 9, [p!, 2], [r!]],
      ],
    ]);
    expect(treeOf(doc)).toStrictEqual([[[[], []]]]);
    const empty = textDoc({ id: doc.root.id }, true);
    exchange([empty, loading(doc).sent]);
    expect(empty.toJSON()).toStrictEqual(doc.toJSON());
  });

  test("an edit right after it is newer than what it loaded", () => {
    const { replica, edit } = orderedServer(titled, true);
    const a = replica();
    const sent: Operations[] = [];
    const listen = listening({ ...config, mode: crdt() }, ({ operations }) =>
      sent.push(operations),
    );
    const b = Doc.fromJSON({ ...listen, id: a.root.id }, a.toJSON());
    first(b).state.bold.set(true);
    b.forceCommit();
    exchange(
      [a, sent],
      [b, edit(a, (doc) => first(doc).state.title.set("new"))],
    );
    expect(first(b).state.title.get()).toBe("new");
    expect(b.toJSON()).toStrictEqual(a.toJSON());
  });

  test("what normalize changes in it is newer than what it loaded", () => {
    const { replica } = orderedServer(titled, true);
    const a = replica();
    const sent: Operations[] = [];
    const fixed = normalizing((doc) => {
      const node = doc.root.first;
      if (node?.is(Paragraph) && node.state.title.get() === "orig")
        node.state.title.set("fixed");
    });
    const listen = listening({ ...config, mode: crdt(), ...fixed }, (event) =>
      sent.push(event.operations),
    );
    const b = Doc.fromJSON({ ...listen, id: a.root.id }, a.toJSON());
    exchange([a, sent]);
    expect(first(a).state.title.get()).toBe("fixed");
    expect(b.toJSON()).toStrictEqual(a.toJSON());
  });

  test("of an empty document is normalized, and the others get what it adds", () => {
    const doc = crdtDoc();
    const fixed = normalizing((doc) => {
      if (!doc.root.first) paragraph(doc, "default");
    });
    const { sent, loaded } = loading(doc, fixed);
    expect(texts(loaded)).toStrictEqual(["default"]);
    exchange([doc, sent]);
    expect(doc.toJSON()).toStrictEqual(loaded.toJSON());
  });

  test("what normalize changes in it is newer than the stamps of its links", () => {
    const a = textDoc({}, true);
    const node = paragraph(a);
    a.forceCommit();
    for (const title of ["one", "two", "three", "four"]) {
      node.state.title.set(title);
      a.forceCommit();
    }
    const sent: Operations[] = [];
    const fixed = normalizing((doc) => {
      const node = doc.root.first;
      if (node?.is(Paragraph) && node.state.title.get() === "four")
        node.state.title.set("fixed");
    });
    const listen = listening({ ...config, mode: crdt(), ...fixed }, (event) =>
      sent.push(event.operations),
    );
    const b = Doc.fromJSON({ ...listen, id: a.root.id }, a.toJSON());
    exchange([a, sent]);
    expect(first(a).state.title.get()).toBe("fixed");
    expect(JSON.stringify(a.toJSON())).toBe(JSON.stringify(b.toJSON()));
  });

  test("with an edit of normalize does not set again what it loaded", () => {
    const { replica, edit } = orderedServer(titled, true);
    const a = replica();
    const stale = a.toJSON();
    const renamed = edit(a, (doc) => first(doc).state.title.set("new"));
    // B loads the document as it was before, and normalize makes it bold.
    const bold = normalizing((doc) => {
      const node = doc.root.first;
      if (node?.is(Paragraph) && !node.state.bold.get())
        node.state.bold.set(true);
    });
    const sent: Operations[] = [];
    const listen = listening({ ...config, mode: crdt(), ...bold }, (event) =>
      sent.push(event.operations),
    );
    const b = Doc.fromJSON({ ...listen, id: a.root.id }, stale);
    exchange([a, sent], [b, renamed]);
    expect(first(a).state.title.get()).toBe("new");
    expect(b.toJSON()).toStrictEqual(a.toJSON());
  });

  test("with a delete of normalize undoes nothing newer", () => {
    const { replica, edit } = orderedServer((doc) => {
      paragraph(doc, "keep").state.title.set("keep");
      paragraph(doc, "drop").state.title.set("drop");
    }, true);
    const a = replica();
    const stale = a.toJSON();
    const renamed = edit(a, (doc) => first(doc).state.title.set("new"));
    const dropped = normalizing((doc) => {
      const node = doc.root.last;
      if (node?.is(Paragraph) && node.state.title.get() === "drop")
        node.delete();
    });
    const sent: Operations[] = [];
    const listen = listening({ ...config, mode: crdt(), ...dropped }, (event) =>
      sent.push(event.operations),
    );
    const b = Doc.fromJSON({ ...listen, id: a.root.id }, stale);
    exchange([a, sent], [b, renamed]);
    expect(texts(a)).toStrictEqual(["keep"]);
    expect(first(a).state.title.get()).toBe("new");
    expect(b.toJSON()).toStrictEqual(a.toJSON());
  });

  describe("sent to another replica", () => {
    /**
     * A document of two sessions with a deleted letter, one that came back, a
     * moved one and a deleted node, all that it sent, and what its load sends.
     */
    const loadOf = () => {
      const sent: Operations[] = [];
      const send = ({ operations }: ChangeEvent) => sent.push(operations);
      const doc = new Doc({ ...config, mode: crdt(), undoManager });
      doc.onChange(send);
      const { body, title } = paragraph(doc, "abcd").state;
      const steps = [
        () => paragraph(doc, "gone"),
        () => body.delete(3, 1),
        () => body.delete(1, 1),
        () => doc.undoManager.undo(),
        () => body.moveTo(0, 1, body, 2),
        () => title.set("T"),
        () => doc.root.last!.delete(),
      ];
      for (const step of [() => undefined, ...steps]) {
        step();
        doc.forceCommit();
      }
      const own = { ...config, mode: crdt(), id: doc.root.id };
      const second = reloaded(doc);
      sent.push(...batchesOf(second, () => typeAtEnd(second, "x")));
      const byLoad: Operations[] = [];
      const loaded = Doc.fromJSON(
        listening(own, ({ operations }) => byLoad.push(operations)),
        second.toJSON(),
      );
      return { own, sent, byLoad, loaded };
    };
    const typeAtEnd = (doc: Doc, text: string) => {
      const { body } = first(doc).state;
      body.insert(body.length, text);
    };

    test("without edits, makes it the same document, which can go on", () => {
      const { own, sent, byLoad, loaded } = loadOf();
      typeAtEnd(loaded, "!");
      paragraph(loaded, "after the deleted one");
      loaded.forceCommit();
      const [load, edit] = byLoad;
      const orders = [
        [load!, edit!],
        // What came before it waits for it.
        [edit!, load!],
        [load!, edit!, ...sent],
        [...sent, load!, edit!],
        [sent[0]!, load!, edit!, ...sent],
      ];
      for (const order of orders) {
        const doc = new Doc(own);
        const { root } = doc;
        exchange([doc, order]);
        expect(texts(doc)).toStrictEqual(["bcax!", "after the deleted one"]);
        expect(doc.toJSON()).toStrictEqual(loaded.toJSON());
        // The app has the root.
        expect(doc.root).toBe(root);
        expect(root.last!.parent).toBe(root);
      }
    });

    test("whose normalize throws, is kept, without what it changed", () => {
      const { own, sent, byLoad, loaded } = loadOf();
      const { extension, fail } = failingNormalize();
      const doc = new Doc({
        ...own,
        extensions: [...own.extensions, extension],
      });
      fail(true);
      expect(() => doc.applyOperations(byLoad[0]!)).toThrow("normalize fails");
      fail(false);
      expect(doc.toJSON()).toStrictEqual(loaded.toJSON());
      exchange([doc, sent]);
      expect(doc.toJSON()).toStrictEqual(loaded.toJSON());
    });

    const saved = (doc: Doc) => JSON.stringify(doc.toJSON());
    const withRootText = { extensions: [{ nodes: [RootWithText, Paragraph] }] };

    test.each<[string, (doc: Doc) => void, Partial<DocConfig>?]>([
      ["nothing", () => undefined],
      ["a paragraph of its own", (doc) => paragraph(doc, "B")],
      [
        "one of its own that it deleted",
        (doc) => {
          const node = paragraph(doc, "B");
          doc.forceCommit();
          node.delete();
        },
      ],
      [
        "one of its own that it undid",
        (doc) => {
          paragraph(doc, "B");
          doc.forceCommit();
          doc.undoManager.undo();
        },
      ],
      [
        "one that normalize makes",
        () => undefined,
        normalizing((doc) => {
          if (!doc.root.first) paragraph(doc, "B");
        }),
      ],
    ])("with %s, ends the same in any order", (_, edit, options) => {
      const doc = crdtDoc();
      paragraph(doc, "a");
      doc.forceCommit();
      for (const order of [
        [0, 1],
        [1, 0],
        [1, 0, 0, 1],
        [0, 1, 0],
      ]) {
        const { own, sent, loaded } = loading(doc, {}, (doc) => {
          typeAtEnd(doc, "!");
          doc.root.prepend(doc.createNode(Box));
        });
        const theirs: Operations[] = [];
        const listen = ({ operations }: ChangeEvent) => theirs.push(operations);
        const other = new Doc(
          listening({ ...own, ...options, undoManager }, listen),
        );
        edit(other);
        exchange([other, order.map((at) => sent[at]!)], [loaded, theirs]);
        expect(texts(other)).toContain("a!");
        expect(saved(other)).toBe(saved(loaded));
      }
    });

    test("and one of a later state, end the same in any order", () => {
      const doc = crdtDoc();
      paragraph(doc, "a");
      doc.forceCommit();
      const [before] = loading(doc).sent;
      typeAtEnd(doc, "!");
      doc.forceCommit();
      const { own, sent } = loading(doc);
      for (const order of [
        [before!, ...sent],
        [...sent, before!],
      ]) {
        const other = new Doc(own);
        exchange([other, order]);
        expect(saved(other)).toBe(saved(doc));
      }
    });

    test.each<[string, (doc: Doc) => void, Partial<DocConfig>?]>([
      [
        "what normalize changes in it",
        () => undefined,
        normalizing((doc) => {
          const node = doc.root.first;
          if (node?.is(Paragraph) && node.state.body.length === 1)
            node.state.body.insert(1, "n");
        }),
      ],
      [
        "what normalize sets as it was",
        () => undefined,
        {
          strictMode: false,
          ...normalizing((doc) => {
            const node = doc.root.first;
            if (node?.is(Paragraph)) node.state.title.set("");
          }),
        },
      ],
      ["only deleted nodes", (doc) => doc.root.first!.delete()],
      [
        "only a text in the root",
        (doc) => {
          doc.root.first!.delete();
          if (doc.root.is(RootWithText)) doc.root.state.title.insert(0, "T");
        },
        withRootText,
      ],
    ])("has all of it, with %s", (_, edit, options) => {
      const doc = textDoc(withRootText, true);
      const made = batchesOf(doc, () => paragraph(doc, "a"));
      edit(doc);
      doc.forceCommit();
      const { own, sent, loaded } = loading(doc, options);
      expect(sent).toHaveLength(1);
      const other = new Doc({ ...config, ...own });
      // What came before it brings nothing back.
      exchange([other, [...sent, ...made]]);
      expect(saved(other)).toBe(saved(loaded));
    });

    test("sends only what is in it, not what normalize made before", () => {
      const doc = crdtDoc();
      paragraph(doc, "a");
      doc.forceCommit();
      const calls: (string | undefined)[] = [];
      const { own, sent, loaded } = loading(
        doc,
        normalizing((doc) => {
          calls.push(doc.root.first?.id);
          if (!doc.root.first) paragraph(doc, "default");
        }),
      );
      const other = new Doc({ ...own, extensions: config.extensions });
      exchange([other, sent]);
      expect(texts(other)).toStrictEqual(["a"]);
      expect(saved(other)).toBe(saved(loaded));
      // Once, and once more in strict mode.
      expect(calls).toStrictEqual([doc.root.first!.id, doc.root.first!.id]);
    });

    /** A state with an edit that waits for `made`, which has "B". */
    const waiting = () => {
      const doc = crdtDoc();
      const [made] = batchesOf(doc, () => paragraph(doc, "B"));
      const typed = batchesOf(doc, () => typeAtEnd(doc, "!"));
      const other = textDoc({ id: doc.root.id }, true);
      paragraph(other, "A");
      exchange([other, typed]);
      return { made: made!, ...loading(other) };
    };

    test("keeps the edits that wait in it, in what a change listener saves", () => {
      const { made, own, sent } = waiting();
      const jsons: JsonDoc[] = [];
      const doc = new Doc(own);
      doc.onChange(() => jsons.push(doc.toJSON()));
      exchange([doc, sent]);
      const opened = Doc.fromJSON(own, jsons.at(-1)!);
      exchange([doc, [made]], [opened, [made]]);
      expect(texts(doc).sort()).toStrictEqual(["A", "B!"]);
      expect(saved(opened)).toBe(saved(doc));
    });

    test.each(["a load", "a batch"])(
      "after %s, what a change listener saves has the edits that were ready",
      (by) => {
        const doc = crdtDoc();
        const [made] = batchesOf(doc, () => paragraph(doc, "B"));
        const titled = (doc: Doc, title: string) =>
          batchesOf(doc, () => byText(doc, "B").state.title.set(title));
        // A clock that is newer than the next one of who gets only the first.
        const [old] = ["1", "2", "3"].flatMap((title) => titled(doc, title));
        const [last] = titled(reloaded(doc), "4");
        const other = textDoc({ id: doc.root.id }, true);
        const sender = textDoc({ id: doc.root.id }, true);
        exchange([sender, [made!]]);
        exchange([other, [last!]]);
        const jsons: JsonDoc[] = [];
        other.onChange(() => jsons.push(other.toJSON()));
        const { own, sent } = loading(sender);
        exchange([other, by === "a load" ? sent : [made!]]);
        // Before "4" is applied: the edit after it has to be newer.
        const opened = Doc.fromJSON(own, jsons[0]!);
        expect(byText(opened, "B").state.title.get()).toBe("4");
        titled(opened, "mine");
        exchange([opened, [old!]]);
        expect(byText(opened, "B").state.title.get()).toBe("mine");
      },
    );

    test("with a waiting edit that fails, has all but that one", () => {
      const doc = crdtDoc();
      const made = batchesOf(doc, () => paragraph(doc, "B"));
      const other = textDoc({ id: doc.root.id }, true);
      paragraph(other, "A");
      const node = doc.root.first!.id;
      exchange([other, [["zz.9,", `${node}|x`]]]);
      const { own, sent } = loading(other);
      const third = new Doc(own);
      exchange([third, made]);
      expect(() => third.applyOperations(sent[0]!)).toThrow("is not a letter");
      expect(texts(third).sort()).toStrictEqual(["A", "B"]);
    });

    test("whose normalize throws, is kept with the edits that wait in it", () => {
      const { made, own, sent } = waiting();
      const { extension, fail } = failingNormalize();
      const extensions = [...own.extensions, extension];
      const doc = new Doc({ ...own, extensions });
      fail(true);
      expect(() => doc.applyOperations(sent[0]!)).toThrow("normalize fails");
      fail(false);
      expect(texts(doc)).toStrictEqual(["A"]);
      exchange([doc, [made]]);
      expect(texts(doc).sort()).toStrictEqual(["A", "B!"]);
    });

    test("has the text and the values of the root", () => {
      const Root = defineNode({
        type: "root",
        state: { title: text(), name: string("") },
      });
      const base = {
        type: "root",
        mode: crdt(),
        extensions: [{ nodes: [Root, Paragraph] }],
      };
      const rootOf = ({ root }: Doc) => {
        if (!root.is(Root)) throw new Error("not that root");
        return root.state;
      };
      const doc = new Doc(base);
      rootOf(doc).title.insert(0, "ab");
      rootOf(doc).name.set("N");
      paragraph(doc, "c");
      doc.forceCommit();
      const own = { ...base, id: doc.root.id };
      const byLoad: Operations[] = [];
      const loaded = Doc.fromJSON(
        listening(own, ({ operations }) => byLoad.push(operations)),
        doc.toJSON(),
      );
      const other = new Doc(own);
      const { title, name } = rootOf(other);
      exchange([other, byLoad]);
      title.insert(2, "!");
      other.forceCommit();
      expect([title.get(), name.get()]).toStrictEqual(["ab!", "N"]);
      expect(rootOf(reloaded(other)).title.get()).toBe("ab!");
      expect(texts(loaded)).toStrictEqual(texts(other));
    });
  });

  test("drops the links of what normalize made before it", () => {
    // Before the load, normalize puts a paragraph in the empty document.
    const options = normalizing((doc) => {
      if (!doc.root.first) paragraph(doc, "new");
    });
    const { replica, edit } = orderedServer((doc) => {
      paragraph(doc, "a");
      paragraph(doc, "b");
    }, true);
    const a = replica(options);
    let b = replica(options);
    for (let i = 0; i < 3; i++) b = reloadedWith(b, options);
    exchange([b, edit(a, (doc) => doc.root.last!.move(doc.root, "prepend"))]);
    expect(texts(b)).toStrictEqual(["b", "a"]);
    expect(b.toJSON()).toStrictEqual(a.toJSON());
  });
});
