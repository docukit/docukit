import { crdt, Doc, type Operations } from "@docukit/docnode";
import { describe, expect, test } from "vitest";
import { crdtDoc, undoManager } from "../utils.js";
import {
  batchesOf,
  batchOf,
  Box,
  byText,
  config,
  errorsOf,
  exchange,
  first,
  loading,
  normalizing,
  orderedServer,
  paragraph,
  textDoc,
  texts,
  thrownBy,
} from "../../text/utils.js";
import { reloaded } from "../../utils.js";

describe("crdt(), a change listener that throws", () => {
  const fails = (error: unknown) => () => {
    throw error;
  };

  test("does not stop the next one, which sends what normalize changes", () => {
    const [a, b] = [crdtDoc(), crdtDoc()];
    const made = batchOf(a, () => paragraph(a, "a"));
    const titled = new Doc({
      ...config,
      mode: crdt(),
      id: a.root.id,
      ...normalizing((doc) => {
        const title = doc.root.first && first(doc).state.title;
        if (title?.get() === "") title.set("of normalize");
      }),
    });
    const sent: Operations[] = [];
    const [one, two] = [new Error("one"), new Error("two")];
    titled.onChange(fails(one));
    titled.onChange(({ operations }) => sent.push(operations));
    expect(() => titled.applyOperations(made)).toThrow(one);
    expect(sent).toHaveLength(1);
    titled.onChange(fails(two));
    first(titled).state.body.insert(0, "b");
    expect(thrownBy(() => titled.forceCommit())).toStrictEqual([
      "Error: one",
      "Error: two",
    ]);
    exchange([a, sent], [b, [made, ...sent]]);
    expect(a.toJSON()).toStrictEqual(titled.toJSON());
    expect(b.toJSON()).toStrictEqual(titled.toJSON());
  });

  test("and a normalize listener that throws a symbol, give both", () => {
    const a = crdtDoc();
    const made = batchOf(a, () => paragraph(a, "a"));
    const refuse = fails(Symbol("refused"));
    const doc = new Doc({
      ...config,
      mode: crdt(),
      id: a.root.id,
      ...normalizing((doc) => doc.root.first && refuse()),
    });
    doc.onChange(fails(new Error("change")));
    expect(errorsOf(doc, [made])).toStrictEqual([
      "Symbol(refused)",
      "Error: change",
    ]);
    expect(doc.toJSON()).toStrictEqual(a.toJSON());
  });
});

describe("crdt(), applyOperations while the document cannot change", () => {
  test.each<[string, (doc: Doc, again: () => void) => void, string]>([
    [
      "in a change listener",
      (doc, again) => {
        doc.onChange(again);
        paragraph(doc, "a");
        doc.forceCommit();
      },
      "You can't trigger an update inside a change stage",
    ],
    [
      "in a forceCommit callback",
      (doc, again) => doc.forceCommit(again, {}),
      "You can't call forceCommit inside a forceCommit callback",
    ],
  ])("%s, throws, also with a batch that is ready", (_, run, error) => {
    const author = crdtDoc();
    const made = batchOf(author, () => paragraph(author, "B"));
    const titled = batchOf(author, () => first(author).state.title.set("T"));
    const doc = textDoc({ id: author.root.id }, true);
    exchange([doc, [titled]]);
    // It gets ready while the listeners of the one before it run.
    const errors: string[] = [];
    const stop = doc.onChange(() => errors.push(...errorsOf(doc, [[""]])));
    exchange([doc, [made]]);
    stop();
    run(doc, () => errors.push(...errorsOf(doc, [[""], made])));
    expect(errors).toStrictEqual([
      ...Array<string>(2).fill(
        "Error: You can't trigger an update inside a change stage",
      ),
      ...Array<string>(2).fill(`Error: ${error}`),
    ]);
    expect(byText(doc, "B").state.title.get()).toBe("T");
  });
});

describe("crdt(), what a change listener saves", () => {
  /** What is saved after `batches`, opened: it goes on like the document. */
  const expectSaved = (start: Doc, batches: Operations[], next: Operations) => {
    const { own, loaded } = loading(start);
    let json = loaded.toJSON();
    loaded.onChange(() => (json = loaded.toJSON()));
    exchange([loaded, batches]);
    const opened = Doc.fromJSON(own, json);
    exchange([loaded, [next]], [opened, [next]]);
    expect(JSON.stringify(opened.toJSON())).toBe(
      JSON.stringify(loaded.toJSON()),
    );
    return loaded;
  };

  test.each<[string, (doc: Doc) => void]>([
    ["node", (doc) => doc.root.first!.delete()],
    ["letter", (doc) => first(doc).state.body.delete(0, 1)],
  ])(
    "has the second delete of a %s, before the undo of the first",
    (_, del) => {
      const doc = crdtDoc();
      paragraph(doc, "X");
      doc.forceCommit();
      const start = reloaded(doc);
      const edits = [
        () => del(doc),
        () => doc.undoManager.undo(),
        () => del(doc),
      ];
      const [one, undo, two] = edits.flatMap((edit) => batchesOf(doc, edit));
      const end = expectSaved(start, [one!, two!], undo!);
      expect(end.toJSON()).toStrictEqual(doc.toJSON());
    },
  );

  test("has the delete of a node in a deleted box", () => {
    const { server, replica, edit } = orderedServer(
      (doc) => doc.root.append(doc.createNode(Box)),
      true,
    );
    const [a, b] = [replica(), replica({ undoManager })];
    const [added] = edit(a, (doc) =>
      doc.root.first!.append(doc.createNode(Box)),
    );
    const [inside] = edit(a, (doc) => doc.root.first!.first!.delete());
    const [box] = edit(b, (doc) => doc.root.first!.delete());
    const [undo] = edit(b, (doc) => doc.undoManager.undo());
    const end = expectSaved(server, [box!, added!, inside!], undo!);
    expect(end.root.first!.first).toBeUndefined();
  });

  test("has that an older value came, whose id a later delete goes over", () => {
    const { server, replica, edit } = orderedServer(
      (doc) => paragraph(doc),
      true,
    );
    const [a, b] = [replica(), replica()];
    const type = (at: number) =>
      edit(a, (doc) => first(doc).state.body.insert(at, "x"));
    const titled = (doc: Doc, title: string) =>
      edit(doc, (doc) => first(doc).state.title.set(title));
    const before = type(0);
    const older = titled(a, "older");
    const after = type(1);
    const deleted = edit(a, (doc) => first(doc).state.body.delete(0, 2));
    exchange([b, [...before, ...after]]);
    const newer = titled(b, "newer");
    const { own, loaded } = loading(server);
    let json = loaded.toJSON();
    loaded.onChange(() => (json = loaded.toJSON()));
    exchange([loaded, [...before, ...newer, ...older]]);
    const opened = Doc.fromJSON(own, json);
    exchange([opened, [...after, ...deleted]]);
    expect(texts(opened)).toStrictEqual([""]);
    expect(first(opened).state.title.get()).toBe("newer");
  });
});
