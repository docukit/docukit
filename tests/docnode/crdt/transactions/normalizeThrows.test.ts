import { crdt, Doc, type Operations } from "@docukit/docnode";
import { describe, expect, test, vi } from "vitest";
import { crdtDoc, undoManager } from "../utils.js";
import {
  batchOf,
  config,
  errorsOf,
  exchange,
  first,
  normalizing,
  paragraph,
  paragraphs,
} from "../../text/utils.js";
import { listening } from "../../utils.js";

describe("crdt(), a normalize listener that throws or aborts", () => {
  /** A title without bold is not valid, nor a title or a text alone. */
  const check = (doc: Doc) =>
    paragraphs(doc).forEach(({ state }) => {
      if (state.bold.get() || !state.title.get() === !state.body.get()) return;
      state.body.insert(0, "of normalize ");
      throw new Error("not valid");
    });
  const abort = (doc: Doc) => {
    try {
      check(doc);
    } catch {
      doc.abort();
    }
  };
  /** An edit after the other of a paragraph, valid only at the end. */
  const makeSteps = () => {
    const doc = crdtDoc();
    const made = batchOf(doc, () => paragraph(doc));
    const { bold, title, body } = first(doc).state;
    const steps = [
      () => bold.set(true),
      () => title.set("Book"),
      () => bold.set(false),
      () => body.insert(0, "Text"),
    ].map((step) => batchOf(doc, step));
    const own = { ...config, mode: crdt(), id: doc.root.id };
    return { doc, own, steps: [made, ...steps] };
  };

  test.each([
    ["throws", check, ["Error: not valid"]],
    ["aborts", abort, []],
  ])("%s, keeps the batches of others, without its own", (_, on, errors) => {
    const { doc, own, steps } = makeSteps();
    const options = { ...own, ...normalizing(on) };
    const [live, late, plain] = [
      new Doc(options),
      new Doc(options),
      new Doc(own),
    ];
    const events: Operations[] = [];
    live.onChange(({ operations }) => events.push(operations));
    // Once: the ones that change nothing are not normalized.
    const unfinished = steps.slice(0, 4);
    expect(errorsOf(live, [...unfinished, ...unfinished])).toStrictEqual(
      errors,
    );
    exchange([plain, unfinished]);
    expect(live.toJSON()).toStrictEqual(plain.toJSON());
    // It is normalized once more: a replica saves each one, and sends none.
    expect(events.map((batch) => batch.slice(1))).toStrictEqual([
      ...[[], [], [], []],
    ]);
    errorsOf(late, [...steps, ...steps].reverse());
    exchange([live, steps]);
    for (const each of [live, late])
      expect(each.toJSON()).toStrictEqual(doc.toJSON());
    paragraph(live, "it can still change").state.title.set("T");
    live.forceCommit();
    expect(live.root.last).not.toBe(live.root.first);
  });

  test("opens a load, which a change listener gets, and refuses the edits that do not fix it", () => {
    const { own, steps } = makeSteps();
    const doc = new Doc(own);
    exchange([doc, steps.slice(0, 4)]);
    const sent: Operations[] = [];
    const strict = listening({ ...own, ...normalizing(check) }, (event) =>
      sent.push(event.operations),
    );
    const opened = Doc.fromJSON(strict, doc.toJSON());
    expect(opened.toJSON()).toStrictEqual(doc.toJSON());
    const other = new Doc({ ...own, ...normalizing(check) });
    expect(errorsOf(other, sent)).toStrictEqual(["Error: not valid"]);
    expect(other.toJSON()).toStrictEqual(doc.toJSON());
    const { title, body } = first(opened).state;
    expect(() => {
      title.set("Other");
      opened.forceCommit();
    }).toThrow("not valid");
    expect(title.get()).toBe("Book");
    body.insert(0, "Text");
    opened.forceCommit();
    expect(body.get()).toBe("Text");
  });

  test("and a change listener that throws: both are thrown, and nothing is lost", () => {
    const { doc, own, steps } = makeSteps();
    const [made, bold, title, off, text] = steps;
    const other = new Doc({ ...own, ...normalizing(check) });
    exchange([other, [text!, off!, title!, bold!]]);
    const stop = other.onChange(() => {
      throw new Error("not saved");
    });
    const thrown = ["Error: not valid", ...steps.map(() => "Error: not saved")];
    expect(errorsOf(other, [made!]).sort()).toStrictEqual(thrown.sort());
    stop();
    expect(other.toJSON()).toStrictEqual(doc.toJSON());
  });

  test("stops an edit of this replica that is not made yet, but not the batch after it", () => {
    const { own, steps } = makeSteps();
    const doc = new Doc({ ...own, ...normalizing(check) });
    exchange([doc, steps.slice(0, 1)]);
    first(doc).state.title.set("mine");
    expect(errorsOf(doc, [steps[1]!])).toStrictEqual(["Error: not valid"]);
    expect(first(doc).state.title.get()).toBe("");
    expect(first(doc).state.bold.get()).toBe(true);
  });

  test("that changes the document and aborts, does it once per edit", () => {
    const { doc, own, steps } = makeSteps();
    let count = 0;
    const aborting = normalizing((doc) => {
      if (!doc.root.first) return;
      count++;
      first(doc).state.title.set("");
      doc.abort();
    });
    const other = new Doc({ ...own, ...aborting });
    exchange([other, steps]);
    expect(other.toJSON()).toStrictEqual(doc.toJSON());
    expect(count).toBe(steps.length);
    first(other).state.body.insert(0, "mine");
    other.forceCommit();
    expect(other.toJSON()).toStrictEqual(doc.toJSON());
    const loaded = Doc.fromJSON({ ...own, ...aborting }, doc.toJSON());
    expect(loaded.toJSON()).toStrictEqual(doc.toJSON());
  });

  const isBold = (doc: Doc) => doc.root.first && first(doc).state.bold.get();
  const refuse = (doc: Doc) => isBold(doc) && doc.abort();
  const write = (doc: Doc) => isBold(doc) && paragraph(doc, "of normalize");
  /** Refuses the document, and then `act` still changes it. */
  const refuseAnd = (act: (doc: Doc) => void) => (doc: Doc) => {
    if (!isBold(doc)) return;
    doc.abort();
    act(doc);
  };
  test.each<[string, ((doc: Doc) => void)[]]>([
    ["the next one writes", [refuse, write]],
    [
      "the next one would throw",
      [
        refuse,
        (doc) => {
          if (isBold(doc)) throw new Error("not called");
        },
      ],
    ],
    ["the one before it wrote", [write, refuse]],
    ["it writes", [refuseAnd((doc) => paragraph(doc, "of normalize"))]],
  ])("that aborts, and %s, keeps the batches of others", (_, listeners) => {
    const { doc, own, steps } = makeSteps();
    const options = { ...own, ...normalizing(...listeners) };
    const [plain, live, merged] = [
      new Doc(own),
      new Doc(options),
      new Doc(options),
    ];
    exchange([plain, steps.slice(0, 3)]);
    const bold = plain.toJSON();
    const byLoad: Operations[] = [];
    const saving = listening(options, (event) => byLoad.push(event.operations));
    const loaded = Doc.fromJSON(saving, bold);
    exchange([live, steps.slice(0, 3)]);
    exchange([merged, [steps[0]!, byLoad[0]!]]);
    for (const each of [live, merged, loaded]) {
      expect(each.toJSON()).toStrictEqual(bold);
      exchange([each, steps.slice(3)]);
      expect(each.toJSON()).toStrictEqual(doc.toJSON());
    }
  });

  // It would be sent, and the listener can refuse it still.
  test.each<[string, (doc: Doc) => void]>([
    ["forceCommit", (doc) => doc.forceCommit()],
    ["exportHistory", (doc) => doc.undoManager.exportHistory()],
    ["undo", (doc) => doc.undoManager.undo()],
  ])("cannot commit what it changes, with %s", (_, commit) => {
    const { doc, own, steps } = makeSteps();
    const bold = steps.slice(0, 2);
    const loaded = new Doc(own);
    exchange([loaded, bold]);
    const sent: Operations[] = [];
    const options = listening(
      {
        ...own,
        ...normalizing((doc) => {
          if (!isBold(doc)) return;
          first(doc).state.title.set("of normalize");
          commit(doc);
        }),
      },
      (event) => sent.push(event.operations),
    );
    const live = new Doc(options);
    const byLoad = { ...options, id: doc.root.id };
    const error = /a normalize listener cannot commit/;
    expect(errorsOf(live, bold)).toStrictEqual([expect.stringMatching(error)]);
    expect(sent).toStrictEqual([[""], [""]]);
    expect(live.toJSON()).toStrictEqual(loaded.toJSON());
    expect(Doc.fromJSON(byLoad, loaded.toJSON()).toJSON()).toStrictEqual(
      loaded.toJSON(),
    );
    const merged = new Doc(own);
    exchange([merged, sent.slice(2)]);
    expect(merged.toJSON()).toStrictEqual(loaded.toJSON());
    errorsOf(live, steps);
    expect(live.toJSON()).toStrictEqual(doc.toJSON());
  });

  test.each(["undo", "redo"] as const)(
    "puts back an %s that it refuses",
    (type) => {
      const { own, steps } = makeSteps();
      const doc = new Doc({ ...own, undoManager, ...normalizing(refuse) });
      exchange([doc, steps.slice(0, 1)]);
      const { body } = first(doc).state;
      body.insert(0, "mine");
      doc.forceCommit();
      if (type === "redo") doc.undoManager.undo();
      const before = body.get();
      exchange([doc, steps.slice(1, 3)]);
      const popped = vi.fn();
      doc.undoManager.onPop(popped);
      doc.undoManager[type]();
      expect(body.get()).toBe(before);
      expect(popped).not.toHaveBeenCalled();
      exchange([doc, steps.slice(3, 4)]);
      doc.undoManager[type]();
      expect(body.get()).toBe(type === "redo" ? "mine" : "");
      expect(popped).toHaveBeenCalledOnce();
    },
  );

  test("can refuse an undo, and then fix the document: that is an edit", () => {
    const { own, steps } = makeSteps();
    const doc = new Doc({ ...own, undoManager, ...normalizing(refuse, write) });
    exchange([doc, steps.slice(0, 1)]);
    paragraph(doc, "mine");
    doc.forceCommit();
    exchange([doc, steps.slice(1, 2)]);
    const texts = () => paragraphs(doc).map(({ state }) => state.body.get());
    const popped = vi.fn();
    doc.undoManager.onPop(popped);
    doc.undoManager.undo();
    expect(popped).not.toHaveBeenCalled();
    expect(texts()).toStrictEqual(["", "mine", "of normalize"]);
    expect(doc.undoManager.canRedo()).toBe(false);
  });

  test("can refuse an edit of a document that it refused, and then fix it", () => {
    const { own, steps } = makeSteps();
    const doc = new Doc({ ...own, ...normalizing(refuse, write) });
    exchange([doc, steps.slice(0, 2)]);
    first(doc).state.title.set("refused");
    doc.forceCommit();
    expect(first(doc).state.title.get()).toBe("");
    expect(paragraphs(doc)[1]!.state.body.get()).toBe("of normalize");
  });

  test("cannot apply batches: its own edits would not be sent", () => {
    const { own, steps } = makeSteps();
    const apply = (doc: Doc) => doc.applyOperations(steps[0]!);
    const error = "a normalize listener cannot commit";
    expect(() => new Doc({ ...own, ...normalizing(apply) })).toThrow(error);
    const doc = new Doc({ ...own, ...normalizing(refuseAnd(apply)) });
    const [thrown] = errorsOf(doc, steps.slice(0, 2));
    expect(thrown).toContain(error);
    expect(first(doc).state.bold.get()).toBe(true);
  });
});
