import {
  Doc,
  type ChangeEvent,
  type DocConfig,
  type Diff,
  type Extension,
} from "@docukit/docnode";
import { describe, expect, test, vi } from "vitest";
import {
  expectChange,
  idsOf,
  text,
  textDoc,
  textDocConfig as config,
  TextExtension,
  assertDoc,
  listening,
} from "../utils.js";
import { isCrdt, only } from "../../utils/mode.js";
import { ROOT_ID, withId } from "./utils.js";

describe("loading a stored document is a transaction that inserts it", () => {
  /** "1" with "1.1" and "1.2" in it, an empty "2", and "3", stored. */
  const storedTree = () => {
    const doc = textDoc();
    doc.root.append(...text(doc, "1", "", "3"));
    doc.root.first!.append(...text(doc, "1.1", "1.2"));
    doc.forceCommit();
    return doc.toJSON();
  };

  test("normalize and change see the loaded nodes when fromJSON commits", () => {
    const normalized: string[][] = [];
    const Normalize: Extension = {
      register: (doc) =>
        doc.onNormalize(({ diff }) => normalized.push([...diff.inserted])),
    };
    const events: ChangeEvent[] = [];
    const docConfig = listening(
      { ...config, strictMode: false, extensions: [TextExtension, Normalize] },
      (event) => events.push(event),
    );
    const doc = Doc.fromJSON(withId(docConfig), storedTree());
    const ids: string[] = [];
    doc.root.descendants().forEach((node) => ids.push(node.id));
    // The document's creation, that crdt() does not normalize, and the load.
    expect(normalized).toStrictEqual(isCrdt() ? [ids] : [[], ids]);
    expect(events).toHaveLength(1);
    expect(events[0]!.diff.inserted).toStrictEqual(new Set(ids));
    // The load of crdt() is one row: the stored document.
    if (isCrdt()) return;
    expectChange(doc, events[0]!, {
      operations: [
        "INSERT: undefined --> 1 -  - 3 <-- undefined | PARENT: ROOT",
        "INSERT: undefined --> 1.1 - 1.2 <-- undefined | PARENT: 1",
        'UPDATE: {"1":{"value":"1"},"3":{"value":"3"},"1.1":{"value":"1.1"},"1.2":{"value":"1.2"}}',
      ],
      inverseOperations: ["DELETE: from 1 to 3"],
      diff: {
        deleted: {},
        inserted: new Set(["1", "1.1", "1.2", "", "3"]),
        moved: new Set(),
        updated: new Set(),
      },
    });
  });

  test("an edit right after fromJSON is a batch of its own, without the load", () => {
    const doc = Doc.fromJSON(withId(config), storedTree());
    const events: ChangeEvent[] = [];
    doc.onChange((event) => events.push(event));
    doc.root.append(...text(doc, "4"));
    doc.forceCommit();
    expect(events).toHaveLength(1);
    expectChange(doc, events[0]!, {
      operations: [
        "INSERT: 3 --> 4 <-- undefined | PARENT: ROOT",
        'UPDATE: {"4":{"value":"4"}}',
      ],
      inverseOperations: ["DELETE: from 4 to 4"],
      diff: {
        deleted: {},
        inserted: new Set(["4"]),
        moved: new Set(),
        updated: new Set(),
      },
    });
  });

  test("its operations build the same document from an empty one", () => {
    const json = storedTree();
    const events: ChangeEvent[] = [];
    Doc.fromJSON(
      withId(listening(config, (event) => events.push(event))),
      json,
    );
    const replica = new Doc({ ...config, id: ROOT_ID });
    replica.applyOperations(events[0]!.operations);
    replica.forceCommit();
    expect(replica.toJSON()).toStrictEqual(json);
  });

  test("a delete right after fromJSON reaches the other replicas", () => {
    const json = storedTree();
    const doc = Doc.fromJSON(withId(config), json);
    const replica = Doc.fromJSON(withId(config), json);
    const events: ChangeEvent[] = [];
    doc.onChange((event) => events.push(event));
    doc.root.deleteChildren();
    doc.forceCommit();
    for (const event of events) replica.applyOperations(event.operations);
    replica.forceCommit();
    assertDoc(replica, []);
  });
});

describe("the load is recorded only if someone will use it", () => {
  /** "1" with "1.1" in it, and "2", stored. */
  const stored = () => {
    const doc = textDoc();
    doc.root.append(...text(doc, "1", "2"));
    doc.root.first!.append(...text(doc, "1.1"));
    doc.forceCommit();
    return doc.toJSON();
  };

  /** `Doc.fromJSON`, counting how many times it records the load. */
  const load = (docConfig: DocConfig = config) => {
    const record = vi.spyOn(docConfig.mode["_engine"], "recordLoad");
    const json = stored();
    record.mockClear();
    const doc = Doc.fromJSON(withId(docConfig), json);
    return { doc, records: () => record.mock.calls.length };
  };

  const loaded = ["1", "__1.1", "2"];

  /** The document that `events` of `doc` build, from an empty one. */
  const built = (doc: Doc, events: ChangeEvent[]) => {
    const replica = new Doc({ ...config, id: doc.root.id });
    for (const { operations } of events) replica.applyOperations(operations);
    return replica;
  };

  test("nobody listening: nothing is recorded", () => {
    const { doc, records } = load();
    expect(records()).toBe(0);
    expect(doc["_operations"]).toStrictEqual([[], new Map()]);
    expect(doc["_diff"].inserted.size).toBe(0);
    // Nothing of the load leaks into the next transaction.
    const events: ChangeEvent[] = [];
    doc.onChange((event) => events.push(event));
    doc.root.append(...text(doc, "3"));
    doc.forceCommit();
    expect(events.map(({ diff }) => [...diff.inserted])).toStrictEqual([
      [doc.root.last!.id],
    ]);
  });

  test("a change listener of an extension sees them", () => {
    const events: ChangeEvent[] = [];
    const { doc, records } = load(
      listening(config, (event) => events.push(event)),
    );
    expect(records()).toBe(1);
    expect(events).toHaveLength(1);
    assertDoc(built(doc, events), loaded);
    expect(events[0]!.diff.inserted.size).toBe(3);
  });

  test("reading the load's event does not load the document again", () => {
    let registers = 0;
    const Counted: Extension = { register: () => void registers++ };
    const sizes: number[] = [];
    const events: ChangeEvent[] = [];
    const { doc } = load(
      listening(
        listening(
          { ...config, extensions: [TextExtension, Counted] },
          (event) => sizes.push(event.diff.inserted.size),
        ),
        (event) => events.push(event),
      ),
    );
    assertDoc(built(doc, events), loaded);
    expect(sizes).toStrictEqual([3]);
    expect(registers).toBe(1);
  });

  test("an event read after the document changed shows the load as it was", () => {
    const events: ChangeEvent[] = [];
    const { doc, records } = load(
      listening(config, (event) => events.push(event)),
    );
    doc.root.append(...text(doc, "3"));
    doc.forceCommit();
    expect(records()).toBe(1);
    expect(events).toHaveLength(2);
    assertDoc(built(doc, events.slice(0, 1)), loaded);
    assertDoc(built(doc, events), [...loaded, "3"]);
  });

  test("a normalize event read after a later commit shows the load as it was", () => {
    const events: { diff: Diff }[] = [];
    const { doc } = load({
      ...config,
      strictMode: false,
      extensions: [
        TextExtension,
        { register: (doc) => doc.onNormalize((event) => events.push(event)) },
      ],
    });
    doc.root.append(...text(doc, "3"));
    doc.forceCommit();
    const sizes = events.map(({ diff }) => diff.inserted.size);
    // Empty at the document's first commit, that crdt() does not normalize;
    // then the load, then "3".
    expect(sizes).toStrictEqual(isCrdt() ? [3, 1] : [0, 3, 1]);
  });

  // A load of crdt() opens: see `crdt/transactions/normalizeThrows.test.ts`.
  test.runIf(only("ordered", "in crdt() a listener cannot reject a load"))(
    "fromJSON throws the error of a normalize listener that rejects the load",
    () => {
      expect(() =>
        load({
          ...config,
          extensions: [
            ...config.extensions,
            {
              register: (doc) =>
                doc.onNormalize(() => {
                  if (doc.root.first) throw new Error("not valid");
                }),
            },
          ],
        }),
      ).toThrowError("not valid");
    },
  );

  test("a normalize callback sees the loaded nodes", () => {
    const normalized: string[][] = [];
    const Normalize: Extension = {
      register: (doc) =>
        doc.onNormalize(({ diff }) => normalized.push([...diff.inserted])),
    };
    const { doc, records } = load({
      ...config,
      strictMode: false,
      extensions: [TextExtension, Normalize],
    });
    expect(records()).toBe(1);
    const ids: string[] = [];
    doc.root.descendants().forEach((node) => ids.push(node.id));
    expect(normalized.at(-1)).toStrictEqual(ids);
  });

  test("a change listener that reads nothing still records it", () => {
    const { records } = load(listening(config, () => undefined));
    expect(records()).toBe(1);
  });

  test("a change listener added after fromJSON does not see the load", () => {
    const { doc, records } = load();
    const events: ChangeEvent[] = [];
    doc.onChange((event) => events.push(event));
    doc.forceCommit();
    expect(records()).toBe(0);
    expect(events).toHaveLength(0);
  });

  test("an undo manager alone does not record it: the load skips undo", async () => {
    const { doc, records } = load({
      ...config,
      undoManager: { maxUndoSteps: 10 },
    });
    expect(doc["_undoListener"]).toBeDefined();
    expect(doc["_changeListeners"].size).toBe(0);
    expect(records()).toBe(0);
    expect(doc["_unrecordedLoad"]).toBe(false);
    expect(doc.undoManager.canUndo()).toBe(false);
    // After the microtask of the load, a change is undoable, and its undo
    // leaves the load.
    await Promise.resolve();
    const loaded = idsOf(doc);
    doc.root.append(...text(doc, "3"));
    doc.forceCommit();
    doc.undoManager.undo();
    expect(idsOf(doc)).toStrictEqual(loaded);
    expect(records()).toBe(0);
  });
});
