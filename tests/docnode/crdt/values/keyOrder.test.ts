import {
  crdt,
  defineNode,
  defineState,
  Doc,
  type Json,
} from "@docukit/docnode";
import { describe, expect, test, vi } from "vitest";
import {
  batchesOf,
  config,
  exchange,
  loading,
  textDoc,
} from "../../text/utils.js";
import { reloaded } from "../../utils.js";

type Point = { x: number; y: number };

const isPoint = (json: unknown): json is Point =>
  typeof json === "object" && json !== null && "x" in json && "y" in json;

describe("crdt(), values with the same keys in another order", () => {
  const Sized = defineNode({
    type: "sized",
    state: {
      size: defineState({
        fromJSON: (json) =>
          Object.fromEntries(
            Object.entries(json ?? {}).filter(
              (entry): entry is [string, number] =>
                typeof entry[1] === "number",
            ),
          ),
      }),
    },
  });
  const saved = (doc: Doc) => JSON.stringify(doc.toJSON());

  /** Two replicas with a node, and what sets its values in one edit. */
  const twoSized = () => {
    const extensions = [{ nodes: [Sized] }];
    const a = textDoc({ extensions }, true);
    a.root.append(a.createNode(Sized));
    a.forceCommit();
    const set = (doc: Doc, ...sizes: Record<string, number>[]) =>
      batchesOf(doc, () => {
        const node = doc.root.first!;
        if (!node.is(Sized)) throw new Error("not that node");
        for (const size of sizes) node.state.size.set(size);
      });
    return { a, b: reloaded(a), set, extensions };
  };

  test.each(["edits", "states"])(
    "set at once, end as the newest one on both, by their %s",
    (by) => {
      const { a, b, set, extensions } = twoSized();
      const byA = set(a, { w: 1, h: 2 });
      const byB = set(b, { h: 2, w: 1 });
      const [stateA, stateB] = [a, b].map(
        (doc) => loading(doc, { extensions }).sent,
      );
      if (by === "edits") exchange([a, byB], [b, byA]);
      else exchange([a, stateB!], [b, stateA!]);
      expect(saved(a)).toBe(saved(b));
    },
  );

  test("set back in an edit, are sent", () => {
    const { a, b, set } = twoSized();
    exchange([b, set(a, { w: 1, h: 2 })]);
    exchange([b, set(a, { w: 5 }, { h: 2, w: 1 })]);
    expect(saved(a)).toBe(saved(b));
    expect(saved(b)).toContain('{"h":2,"w":1}');
  });
});

describe("crdt(), a value whose keys are not in the order of its type", () => {
  /** Written as what it says, not by its key. */
  class Money {
    constructor(readonly x: number) {}
    toJSON() {
      return { amount: this.x };
    }
  }
  class Total extends Array<number> {
    toJSON() {
      return ["total"];
    }
  }
  /** Written by the key that it is in. */
  class Amount {
    toJSON(key: string) {
      return key === "amount" ? 7 : {};
    }
  }
  class Amounts extends Array<number> {
    toJSON(key: string) {
      return key === "0" ? [7] : [];
    }
  }
  class Turned {
    x = 0;
    y = 0;
    toJSON(key: string) {
      return key ? { y: 0, x: 0 } : { x: 0, y: 0 };
    }
  }
  /** It has a `toJSON` only when it is read. */
  const proxyOf = (target: object) =>
    new Proxy(target, {
      get: (target, key): unknown =>
        key === "toJSON" ? () => 7 : Reflect.get(target, key),
    });
  const boxed = Object.defineProperty(new Number(7), "constructor", {
    value: Object,
  });
  /** `value` with a hidden `toJSON` that writes `json`. */
  const writtenAs = (value: object, json: unknown) =>
    Object.defineProperty(value, "toJSON", { value: () => json });
  const cycle: { next?: unknown } = {};
  cycle.next = [cycle, new Date(0)];
  class Link {
    constructor(readonly next: unknown) {}
  }
  /** Its key is not its own, so it is not written. */
  class Origin {}
  Object.assign(Origin.prototype, { x: 0, constructor: Object });

  const Pin = defineNode({
    type: "pin",
    state: {
      at: defineState({
        fromJSON: (json) => (isPoint(json) ? json : { x: 0, y: 0 }),
      }),
    },
    additionalState: defineState({
      fromJSON: (json) => (isPoint(json) ? json : { x: 0, y: 0 }),
    }),
  });
  const extensions = [{ nodes: [Pin] }];

  /** A document with a pin, committed, and a replica that gets its edits. */
  const pinned = () => {
    const doc = new Doc({ ...config, extensions, mode: crdt() });
    const pin = doc.createNode(Pin);
    doc.root.append(pin);
    doc.forceCommit();
    const { own, loaded } = loading(doc, { extensions });
    doc.onChange(({ operations }) => loaded.applyOperations(operations));
    return { doc, pin, own, other: loaded };
  };
  const pinOf = (doc: Doc) => JSON.stringify(doc.root.first!.toJSON()[2]);

  test("the default otherwise, is the same in a load", () => {
    const { doc, pin, own, other } = pinned();
    pin.state.at.set({ y: 0, x: 0 });
    pin.additionalState.set("to", { y: 0, x: 0 });
    doc.forceCommit();
    expect(pinOf(doc)).toBe('{"at":{"y":0,"x":0},"to":{"y":0,"x":0}}');
    for (const saved of [doc, other])
      expect(pinOf(Doc.fromJSON(own, saved.toJSON()))).toBe(pinOf(doc));
  });

  test("the default, set again, is not saved", () => {
    const { doc, pin } = pinned();
    const before = doc.toJSON();
    pin.state.at.set({ y: 1, x: 1 });
    doc.forceCommit();
    pin.state.at.set({ x: 0, y: 0 });
    doc.forceCommit();
    const [, root, types] = doc.toJSON();
    expect([root, types]).toStrictEqual([before[1], before[2]]);
    expect(JSON.stringify(doc.toJSON())).not.toContain('"x"');
  });

  test.each([
    ["the same", { a: [{ x: 0, y: 0 }], b: null }, false],
    ["with a key less", { a: [{ x: 0, y: 0 }] }, true],
    ["with a key more", { a: [{ x: 0, y: 0 }], b: null, c: 0 }, true],
    [
      "with a key more, undefined",
      { a: [{ x: 0, y: 0 }], b: null, c: undefined },
      false,
    ],
    ["in another order", { b: null, a: [{ x: 0, y: 0 }] }, true],
    ["in another order inside", { a: [{ y: 0, x: 0 }], b: null }, true],
    ["with a longer list", { a: [{ x: 0, y: 0 }, 1], b: null }, true],
    ["with an object, not a list", { a: { 0: 1 }, b: null }, true],
    ["with a list, not null", { a: [{ x: 0, y: 0 }], b: [] }, true],
    ["a list, not an object", [], true],
  ])("a value %s is saved only if it is not the default", (_, value, saved) => {
    const Page = defineNode({
      type: "page",
      state: {
        at: defineState({
          fromJSON: (json) => json ?? { a: [{ x: 0, y: 0 }], b: null },
        }),
      },
    });
    const doc = new Doc({
      ...config,
      extensions: [{ nodes: [Page] }],
      mode: crdt(),
    });
    const page = doc.createNode(Page);
    page.state.at.set(value);
    doc.root.append(page);
    doc.forceCommit();
    expect(JSON.stringify(doc.toJSON()).includes(JSON.stringify(value))).toBe(
      saved,
    );
  });

  test.each([
    ["a Date in an object", { when: {} }, { when: new Date(0) }],
    ["a Date in a list", [{}], [new Date(0)]],
    ["a Date", {}, new Date(0)],
    ["an object with toJSON", { x: 0 }, new Money(0)],
    ["a list with toJSON", { all: [] }, { all: new Total() }],
    ["what inherits its keys", { at: { x: 0 } }, { at: new Origin() }],
    ["a toJSON by its key", { amount: {} }, { amount: new Amount() }],
    ["a toJSON by its place", { all: [[]] }, { all: [new Amounts()] }],
    ["a toJSON in order", { at: { x: 0, y: 0 } }, { at: new Turned() }],
    ["a toJSON of a proxy", { amount: {} }, { amount: proxyOf({}) }],
    ["a toJSON of a proxy of a list", { all: [] }, { all: proxyOf([]) }],
    ["a toJSON of a proxy, as a whole", {}, proxyOf({})],
    ["a boxed number", { amount: {} }, { amount: boxed }],
  ])("%s, with the keys of the default, is saved and sent", (_, no, value) => {
    const Page = defineNode({
      type: "page",
      state: { at: defineState({ fromJSON: (json): unknown => json ?? no }) },
    });
    const extensions = [{ nodes: [Page] }];
    const doc = new Doc({ ...config, extensions, mode: crdt() });
    const { own, loaded } = loading(doc, { extensions });
    doc.onChange(({ operations }) => loaded.applyOperations(operations));
    const page = doc.createNode(Page);
    page.state.at.set(value);
    doc.root.append(page);
    doc.forceCommit();
    const reloaded = Doc.fromJSON(own, doc.toJSON());
    for (const each of [doc, loaded, reloaded])
      expect(pinOf(each)).toBe(JSON.stringify({ at: value }));
  });

  test.each([
    ["a list with its own toJSON", [0], () => writtenAs([0], [0])],
    ["an object with its own toJSON", { x: 0 }, () => writtenAs({}, { x: 0 })],
    [
      "a value with a toJSON inside",
      { a: [] },
      () => ({ a: writtenAs([], []) }),
    ],
    ["a number with a toJSON", 7, () => writtenAs({}, 7)],
    ["a key that is undefined", {}, () => ({ x: undefined })],
    ["a list with undefined", [null], () => [undefined]],
    ["a list with NaN", [null], () => [NaN]],
  ])(
    "%s, written as the default, is the default for each replica",
    (_, no, write) => {
      const extra = defineState({
        fromJSON: (json): unknown => json ?? no,
        toJSON: write,
      });
      const Page = defineNode({ type: "page", additionalState: extra });
      const extensions = [{ nodes: [Page] }];
      const doc = new Doc({ ...config, extensions, mode: crdt() });
      const { own, loaded } = loading(doc, { extensions });
      doc.onChange(({ operations }) => loaded.applyOperations(operations));
      const page = doc.createNode(Page);
      page.additionalState.set("k", "any");
      doc.root.append(page);
      doc.forceCommit();
      for (const each of [doc, loaded, Doc.fromJSON(own, doc.toJSON())]) {
        const page = each.root.first!;
        expect(page.is(Page) && page.additionalState.keys()).toStrictEqual([]);
        expect(JSON.stringify(each.toJSON())).not.toContain('"k"');
      }
    },
  );

  test("a toJSON that saves another document does not change what it is compared with", () => {
    /** A page whose key "k" has `no` by default, and is written by `write`. */
    const pageWith = (no: Json, write: (value: unknown) => object) => {
      const extra = defineState({
        fromJSON: (json): unknown => json ?? no,
        toJSON: write,
      });
      const Page = defineNode({ type: "page", additionalState: extra });
      const extensions = [{ nodes: [Page] }];
      const doc = new Doc({ ...config, extensions, mode: crdt() });
      const page = doc.createNode(Page);
      return { doc, page, extensions };
    };
    const inner = pageWith([1], (value) => writtenAs([], value));
    inner.page.additionalState.set("k", [2]);
    const saving = (value: unknown) =>
      Object.defineProperty([value].flat(), "toJSON", {
        value: () => {
          expect(inner.page.additionalState.keys()).toStrictEqual(["k"]);
          return value;
        },
      });
    const { doc, page, extensions } = pageWith([0], saving);
    const { own, loaded } = loading(doc, { extensions });
    doc.onChange(({ operations }) => loaded.applyOperations(operations));
    page.additionalState.set("same", [0]);
    page.additionalState.set("other", [1]);
    doc.root.append(page);
    doc.forceCommit();
    for (const each of [doc, loaded, Doc.fromJSON(own, doc.toJSON())])
      expect(pinOf(each)).toBe('{"other":[1]}');
  });

  test("each default is written as text once, whatever the order of the nodes", () => {
    const pageOf = (type: string) => {
      const no = { when: {}, type };
      const at = defineState({ fromJSON: (json): unknown => json ?? no });
      return defineNode({ type, state: { at } });
    };
    const types = [pageOf("one"), pageOf("two")];
    const extensions = [{ nodes: types }];
    const doc = new Doc({ ...config, extensions, mode: crdt() });
    for (let i = 0; i < 20; i++) {
      const page = doc.createNode(types[i % 2]!);
      page.state.at.set({ when: new Date(i) });
      doc.root.append(page);
    }
    doc.forceCommit();
    const stringify = vi.spyOn(JSON, "stringify");
    doc.toJSON();
    const { length } = stringify.mock.calls;
    stringify.mockRestore();
    // 20 values and 2 defaults.
    expect(length).toBeLessThanOrEqual(22);
  });

  test("a getter that is not written does not run", () => {
    const meta = Object.defineProperties(
      {},
      Object.fromEntries(
        ["valueOf", "constructor", "x"].map((key) => [
          key,
          {
            get: () => {
              throw new Error(`${key} was read`);
            },
          },
        ]),
      ),
    );
    const Page = defineNode({
      type: "page",
      state: {
        at: defineState({
          fromJSON: (json) => ({ meta, n: isPoint(json) ? json.x : 0 }),
        }),
      },
    });
    const extensions = [{ nodes: [Page] }];
    const doc = new Doc({ ...config, extensions, mode: crdt() });
    const page = doc.createNode(Page);
    page.state.at.set({ meta, n: 1 });
    doc.root.append(page);
    doc.forceCommit();
    page.state.at.set({ meta, n: 2 });
    doc.forceCommit();
    expect(JSON.stringify(doc.toJSON())).toContain('{"meta":{},"n":2}');
  });

  test("a value that is not JSON throws where it is written, not before", () => {
    const Page = defineNode({
      type: "page",
      state: {
        at: defineState({ fromJSON: (json): unknown => json ?? { next: [] } }),
      },
    });
    const extensions = [{ nodes: [Page] }];
    const doc = new Doc({ ...config, extensions, mode: crdt() });
    const page = doc.createNode(Page);
    page.state.at.set({ next: new Set([1]), cycle });
    doc.root.append(page);
    doc.forceCommit();
    const saved = doc.toJSON();
    expect(() => JSON.stringify(saved)).toThrowError("circular");
  });

  test.each([
    ["toJSON", (next: unknown) => ({ toJSON: 0, next })],
    ["constructor", (next: unknown) => ({ constructor: next })],
    ["valueOf", (next: unknown) => ({ valueOf: next })],
    ["a class", (next: unknown) => new Link(next)],
  ])(
    "a deep value with %s is written as text once, or not at all",
    (_, link) => {
      const deep = () => {
        let value: unknown = null;
        for (let i = 0; i < 1_000; i++) value = link(value);
        return { value };
      };
      const no = deep();
      const Page = defineNode({
        type: "page",
        state: { at: defineState({ fromJSON: (json): unknown => json ?? no }) },
      });
      const extensions = [{ nodes: [Page] }];
      const doc = new Doc({ ...config, extensions, mode: crdt() });
      const page = doc.createNode(Page);
      page.state.at.set(deep());
      doc.root.append(page);
      doc.forceCommit();
      const stringify = vi.spyOn(JSON, "stringify");
      const saved = doc.toJSON();
      const { length } = stringify.mock.calls;
      stringify.mockRestore();
      expect(length).toBeLessThanOrEqual(2);
      expect(JSON.stringify(saved)).not.toContain('"value"');
    },
  );

  test("a save does not walk a default with many keys for each value", () => {
    const count = 8_000;
    const wide = Object.fromEntries(
      Array.from({ length: count }, (__, i) => [`key${i}`, i]),
    );
    const Page = defineNode({
      type: "page",
      state: { at: defineState({ fromJSON: (json) => json ?? wide }) },
    });
    const extensions = [{ nodes: [Page] }];
    const doc = new Doc({ ...config, extensions, mode: crdt() });
    const pages = Array.from({ length: count }, () => doc.createNode(Page));
    for (const page of pages) page.state.at.set({ x: 1 });
    doc.root.append(...pages);
    doc.forceCommit();
    const start = performance.now();
    doc.toJSON();
    // About 2 ms, and 800 ms when it read the keys of the default for each.
    expect(performance.now() - start).toBeLessThan(300);
  });

  test("a long default that no node changed takes no time in a save", () => {
    const words = Array.from({ length: 20_000 }, (_, i) => `word${i}`);
    const Page = defineNode({
      type: "page",
      state: { words: defineState({ fromJSON: () => words }) },
    });
    const doc = new Doc({
      ...config,
      extensions: [{ nodes: [Page] }],
      mode: crdt(),
    });
    doc.root.append(doc.createNode(Page));
    doc.forceCommit();
    const start = performance.now();
    doc.toJSON();
    // Less than 1 ms, and 1,800 ms when it was read once for each word.
    expect(performance.now() - start).toBeLessThan(500);
  });

  test("the default otherwise, set while its node is out, is updated in the event, and the others get it", () => {
    const { doc, pin, other } = pinned();
    const updated: boolean[] = [];
    doc.onChange(({ diff }) => updated.push(diff.updated.has(pin.id)));
    pin.delete();
    pin.state.at.set({ y: 0, x: 0 });
    doc.root.append(pin);
    doc.forceCommit();
    expect(updated).toStrictEqual([true]);
    expect(pinOf(other)).toBe('{"at":{"y":0,"x":0}}');
  });
});
