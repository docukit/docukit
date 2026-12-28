import {
  crdt,
  defineNode,
  defineState,
  Doc,
  type JsonDoc,
} from "@docukit/docnode";
import { describe, expect, test } from "vitest";
import {
  batchesOf,
  Box,
  config,
  exchange,
  first,
  loading,
  normalizing,
  orderedServer,
  paragraph,
  Paragraph,
  texts,
} from "../../text/utils.js";
import { reloaded } from "../../utils.js";

describe("crdt(), values that others set", () => {
  test("keep their stamps after a reload: an older one loses", () => {
    const { replica, edit } = orderedServer((doc) => paragraph(doc, "a"), true);
    const [older, newer, doc] = [replica(), replica(), replica()];
    const fromOlder = edit(older, (doc) => first(doc).state.title.set("old"));
    const fromNewer = edit(newer, (doc) => {
      first(doc).state.bold.set(true);
      first(doc).state.title.set("new");
    });
    for (const batch of fromNewer) doc.applyOperations(batch);
    const loaded = reloaded(doc);
    for (const batch of fromOlder) loaded.applyOperations(batch);
    expect(first(loaded).state.title.get()).toBe("new");
    for (const batch of [...fromNewer, ...fromOlder])
      older.applyOperations(batch);
    expect(older.toJSON()).toStrictEqual(loaded.toJSON());
  });
});

describe("crdt(), a state patch", () => {
  test("does not set a text", () => {
    const { replica, edit } = orderedServer(
      (doc) => paragraph(doc, "ab"),
      true,
    );
    const [author, doc] = [replica(), replica()];
    const [batch] = edit(author, (doc) => first(doc).state.title.set("t"));
    const node = first(doc).id;
    doc.applyOperations([
      batch![0],
      [3, node, "body", "x", node, "title", "t"],
    ]);
    expect(texts(doc)).toStrictEqual(["ab"]);
    expect(first(doc).state.title.get()).toBe("t");
  });
});

describe("crdt(), values of others", () => {
  test("set and set back by normalize, in any order", () => {
    // A bold paragraph whose text is "one" gets its title set and set back,
    // and is not bold.
    const options = normalizing((doc) => {
      const node = doc.root.first;
      if (!node?.is(Paragraph)) return;
      const { body, bold, title } = node.state;
      if (!bold.get() || body.get() !== "one") return;
      const old = title.get();
      title.set("tmp");
      title.set(old);
      bold.set(false);
    });
    const { replica, edit } = orderedServer((doc) => paragraph(doc), true);
    const [a, b] = [replica(options), replica(options)];
    const [c, d] = [replica(), replica()];
    const [title] = edit(c, (doc) => first(doc).state.title.set("X"));
    const [bold] = edit(a, (doc) => {
      doc.applyOperations(title!);
      first(doc).state.bold.set(true);
    }).slice(-1);
    // Of another one: what normalize sends would wait for it.
    const typed = edit(d, (doc) => first(doc).state.body.insert(0, "one"));
    exchange([b, typed]);
    const normalized = edit(b, (doc) => doc.applyOperations(bold!));
    exchange([a, [...normalized, ...typed]], [b, [title!]]);
    expect(first(b).state.title.get()).toBe("X");
    expect(b.toJSON()).toStrictEqual(a.toJSON());
  });

  test("stay if normalize throws after them, without its own", () => {
    const options = normalizing((doc) => {
      const [node, last] = [doc.root.first, doc.root.last];
      if (!node?.is(Paragraph) || node.state.title.get() !== "bad") return;
      node.state.title.set("fixed");
      node.state.bold.set(true);
      if (last?.is(Paragraph)) last.state.bold.set(true);
      throw new Error("normalize fails");
    });
    const { replica, edit } = orderedServer((doc) => {
      paragraph(doc);
      paragraph(doc);
    }, true);
    const [a, b] = [replica(), replica(options)];
    const [bad] = edit(a, (doc) => first(doc).state.title.set("bad"));
    expect(() => b.applyOperations(bad!)).toThrowError("normalize fails");
    expect(b.toJSON()).toStrictEqual(a.toJSON());
  });

  test("have their previous value in getPrev", () => {
    const { replica, edit } = orderedServer((doc) => paragraph(doc), true);
    const [a, b] = [replica(), replica()];
    const prevs: unknown[] = [];
    b.onChange(() => prevs.push(first(b).state.title.getPrev()));
    exchange([b, edit(a, (doc) => first(doc).state.title.set("new"))]);
    expect(prevs).toStrictEqual([[true, ""]]);
  });

  test("that change nothing seen are in what a change listener saves", () => {
    const { replica, edit } = orderedServer((doc) => paragraph(doc), true);
    const [a, b, c] = [replica(), replica(), replica()];
    const jsons: JsonDoc[] = [];
    b.onChange(() => jsons.push(b.toJSON()));
    const [older] = edit(a, (doc) => first(doc).state.title.set("older"));
    exchange([c, [older!]]);
    const [latest] = edit(c, (doc) => first(doc).state.title.set(""));
    exchange([b, [latest!]]);
    const { own } = loading(b);
    const opened = Doc.fromJSON(own, jsons.at(-1)!);
    exchange([opened, [older!]], [b, [older!]]);
    expect(first(opened).state.title.get()).toBe("");
    // Only the first time: then there is nothing to save.
    const saves = jsons.length;
    exchange([b, [older!, latest!, ...loading(b).sent]]);
    expect(jsons).toHaveLength(saves);
  });

  test("that are null go back to the default", () => {
    const Task = defineNode({
      type: "task",
      state: {
        due: defineState({
          fromJSON: (json) =>
            typeof json === "string" || json === null ? json : "unset",
        }),
      },
    });
    const own = { ...config, extensions: [{ nodes: [Task] }], mode: crdt() };
    const doc = new Doc(own);
    const { due } = doc.createNode(Task).state;
    due.set(null);
    due.set("unset");
    expect(due.get()).toBe("unset");
    const task = doc.createNode(Task);
    doc.root.append(task);
    doc.forceCommit();
    const set = (value: string | null) =>
      batchesOf(doc, () => task.state.due.set(value));
    const other = new Doc({ ...own, id: doc.root.id });
    const [null1, unset] = [set(null), set("unset")];
    exchange([other, [...loading(doc, own).sent, ...null1, ...unset]]);
    expect(unset).toHaveLength(1);
    expect(set("unset")).toHaveLength(0);
    expect(other.toJSON()).toStrictEqual(doc.toJSON());
  });

  test("of a ghost are stored in the order of their keys", () => {
    const { replica, edit } = orderedServer((doc) => {
      const [full, empty] = [doc.createNode(Box), doc.createNode(Box)];
      full.append(doc.createNode(Paragraph));
      doc.root.append(full, empty);
    }, true);
    const [a, b, c] = [replica(), replica(), replica()];
    const inBox = (doc: Doc) => doc.root.first!.first!;
    const set = (key: "title" | "bold") => (doc: Doc) => {
      const node = inBox(doc);
      if (!node.is(Paragraph)) return;
      if (key === "title") node.state.title.set("t");
      else node.state.bold.set(true);
    };
    const [title, bold] = [edit(a, set("title")), edit(a, set("bold"))];
    // The paragraph goes into the empty box, which is deleted at the same time.
    const moved = edit(b, (doc) => inBox(doc).move(doc.root.last!, "append"));
    const deleted = edit(c, (doc) => doc.root.last!.delete());
    // Each one gets the values in another order, then the move and the delete.
    const [one, two] = [replica(), replica()];
    exchange([one, [...title, ...bold, ...moved, ...deleted]]);
    exchange([two, [...bold, ...title, ...moved, ...deleted]]);
    // The same text: an equal object with its keys in another order is not.
    expect(JSON.stringify(two.toJSON())).toBe(JSON.stringify(one.toJSON()));
  });
});
