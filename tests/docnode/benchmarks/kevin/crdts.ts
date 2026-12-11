import * as Y14 from "@y/y";
import {
  Doc,
  type JsonDoc,
  type Operations,
  defineNode,
  defineState,
  text,
} from "@docukit/docnode";
import * as Y13 from "yjs";

/**
 * The part of crdt-benchmarks' `AbstractCrdt` that the rows here use. One
 * replica: the rows deliver the updates it emits to the other replicas.
 */
export type Crdt = {
  getEncodedState(): Uint8Array;
  applyUpdate(update: Uint8Array): void;
  insertArray(index: number, elements: unknown[]): void;
  getArray(): unknown[];
  insertText(index: number, text: string): void;
  deleteText(index: number, length: number): void;
  getText(): string;
  setMap(key: string, value: unknown): void;
  getMap(): Record<string, unknown>;
  transact(change: () => void): void;
};

export type CrdtFactory = {
  name: string;
  create(onUpdate: (update: Uint8Array) => void): Crdt;
  load(onUpdate: (update: Uint8Array) => void, stored: Uint8Array): Crdt;
};

// Yjs client ids, drawn like lib0's `random.uint32()` (Yjs 13) and
// `random.uint53()` (Yjs 14), but from the global `crypto` at each call: lib0
// keeps its own reference to `getRandomValues` from when it loads, so
// `withSeededIds` could not make its ids the same in every run.
export const clientId13 = () => crypto.getRandomValues(new Uint32Array(1))[0]!;
export const clientId14 = () => {
  const [high, low] = crypto.getRandomValues(new Uint32Array(8));
  return (high! & 0x1fffff) * 2 ** 32 + (low! >>> 0);
};

// ----------------------------------------------------------------- Yjs 13

/** Upstream's Yjs factory (V2 updates). With `oneElementPerNumber`, row G. */
function yjs13(oneElementPerNumber: boolean): CrdtFactory {
  const create = (onUpdate: (update: Uint8Array) => void): Crdt => {
    const doc = new Y13.Doc();
    doc.clientID = clientId13();
    doc.on("updateV2", (update) => onUpdate(update));
    const map = doc.getMap<unknown>("map");
    const ytext = doc.getText("text");
    return {
      getEncodedState: () => Y13.encodeStateAsUpdateV2(doc),
      applyUpdate: (update) => Y13.applyUpdateV2(doc, update),
      ...(oneElementPerNumber ? xmlArray(doc) : array(doc)),
      insertText: (index, text) => ytext.insert(index, text),
      deleteText: (index, length) => ytext.delete(index, length),
      getText: () => ytext.toJSON(),
      setMap: (key, value) => map.set(key, value),
      getMap: () => Object.fromEntries(map.entries()),
      transact: (change) => doc.transact(change),
    };
  };
  return {
    name: oneElementPerNumber ? "yjs13xml" : "yjs13",
    create,
    load: (onUpdate, stored) => {
      const crdt = create(onUpdate);
      crdt.applyUpdate(stored);
      return crdt;
    },
  };
}

const array = (doc: Y13.Doc) => {
  const yarray = doc.getArray<unknown>("array");
  return {
    insertArray: (index: number, elements: unknown[]) =>
      yarray.insert(index, elements),
    getArray: () => yarray.toArray(),
  };
};

/** Row G: one `XmlElement` with an attribute `v` per number. */
const xmlArray = (doc: Y13.Doc) => {
  const fragment = doc.getXmlFragment("array");
  return {
    insertArray: (index: number, elements: unknown[]) => {
      const numbers = elements.map((value) => {
        if (typeof value !== "number") throw new Error("Row G has numbers");
        const element = new Y13.XmlElement<{ v: number }>("i");
        element.setAttribute("v", value);
        return element;
      });
      // Yjs 13's types let an XmlFragment hold only elements whose
      // attributes are strings. At runtime any value works, and the variant
      // of `bench/kevin-fair` stores the number.
      Reflect.apply(fragment.insert.bind(fragment), undefined, [
        index,
        numbers,
      ]);
    },
    getArray: () =>
      fragment
        .toArray()
        .map((element) =>
          element instanceof Y13.XmlElement
            ? element.getAttribute("v")
            : undefined,
        ),
  };
};

// ----------------------------------------------------------------- Yjs 14

/**
 * The Yjs 14 (`@y/y`) factory of `bench/kevin-fair`: upstream's Yjs 13 one
 * with the new API (every shared type is a node). With `oneElementPerNumber`,
 * row G.
 */
function yjs14(oneElementPerNumber: boolean): CrdtFactory {
  const create = (onUpdate: (update: Uint8Array) => void): Crdt => {
    const doc = new Y14.Doc();
    doc.clientID = clientId14();
    doc.on("updateV2", (update) => onUpdate(update));
    const array = doc.get("array");
    const map = doc.get("map");
    const ytext = doc.get("text");
    return {
      getEncodedState: () => Y14.encodeStateAsUpdateV2(doc),
      applyUpdate: (update) => Y14.applyUpdateV2(doc, update),
      insertArray: (index, elements) =>
        array.insert(
          index,
          oneElementPerNumber
            ? elements.map((value) => {
                const node = new Y14.Node("i");
                node.setAttr("v", value);
                return node;
              })
            : elements,
        ),
      getArray: (): unknown[] =>
        oneElementPerNumber
          ? array
              .toArray()
              .map((node): unknown =>
                node instanceof Y14.Node ? node.getAttr("v") : undefined,
              )
          : array.toArray(),
      insertText: (index, text) => ytext.insert(index, text),
      deleteText: (index, length) => ytext.delete(index, length),
      getText: () => ytext.toString(),
      setMap: (key, value) => map.setAttr(key, value),
      getMap: (): Record<string, unknown> => map.getAttrs(),
      transact: (change) => doc.transact(change),
    };
  };
  return {
    name: oneElementPerNumber ? "yjs14node" : "yjs14",
    create,
    load: (onUpdate, stored) => {
      const crdt = create(onUpdate);
      crdt.applyUpdate(stored);
      return crdt;
    },
  };
}

export const YJS13 = yjs13(false);
export const YJS13_XML = yjs13(true);
export const YJS14 = yjs14(false);
export const YJS14_NODE = yjs14(true);

// ----------------------------------------------------------------- DocNode

// Array = children of the root (state `v` of each item). Map = root state `b`.
// Text = root state `t`.
const value = defineState({ fromJSON: (json): unknown => json ?? null });
const Item = defineNode({ type: "i", state: { v: value } });
const Root = defineNode({ type: "root", state: { b: value, t: text() } });
const ROOT_ID = "01kc52hq510g6y44jhq0wqrjb3";
const config = () => ({
  type: "root",
  id: ROOT_ID,
  extensions: [{ nodes: [Root, Item] }],
});

const encoder = new TextEncoder();
const encode = (json: unknown) => encoder.encode(JSON.stringify(json));

/**
 * DocNode in Base mode: a central server orders every update. The harness is
 * the network, so the server is the counter below: each update gets the next
 * number when it is emitted. The number travels out of band (it is not
 * counted in bytes). A replica that receives a foreign update while it has
 * own updates the server ordered later rebases: it rebuilds from the server's
 * state, applies the server's updates up to the foreign one, then its own
 * again.
 *
 * Updates and stored documents are their JSON as bytes, which is what is
 * counted. Each keeps a copy of the JSON it encodes, so a replica reads it
 * back without an untyped `JSON.parse`.
 */
type Update = { seq: number; author: object; operations: Operations };

/** A new factory for each row, so each row gets its own server. */
export function docNode(): CrdtFactory {
  const log: Update[] = [];
  const updates = new WeakMap<Uint8Array, Update>();
  const storedDocs = new WeakMap<Uint8Array, JsonDoc>();

  const create = (
    onUpdate: (update: Uint8Array) => void,
    stored?: JsonDoc,
  ): Crdt => {
    const author = {};
    const load = (json: JsonDoc | undefined) => {
      const doc =
        json === undefined
          ? new Doc(config())
          : Doc.fromJSON(config(), structuredClone(json));
      doc.forceCommit();
      return doc;
    };
    let doc = load(stored);
    // The server's state up to `confirmedUpTo` (exclusive).
    let confirmed = stored;
    let confirmedUpTo = log.length;
    let pending: Update[] = [];
    let applying = false;
    let inTransaction = false;

    const listen = () =>
      doc.onChange(({ operations }) => {
        if (applying) return;
        const update = { seq: log.length, author, operations };
        const bytes = encode(operations);
        updates.set(bytes, update);
        log.push(update);
        pending.push(update);
        onUpdate(bytes);
      });
    const applyRemote = ({ operations }: Update) => {
      applying = true;
      try {
        doc.applyOperations(structuredClone(operations), { skipUndo: true });
        doc.forceCommit();
      } finally {
        applying = false;
      }
    };
    const commit = () => {
      if (!inTransaction) doc.forceCommit();
    };
    const root = () => {
      const node = doc.root;
      if (!node.is(Root)) throw new Error("The root is not a Root");
      return node;
    };
    const items = () => {
      const nodes = [];
      for (let node = doc.root.first; node; node = node.next)
        if (node.is(Item)) nodes.push(node);
      return nodes;
    };
    listen();

    return {
      getEncodedState: () => {
        const json = doc.toJSON();
        const bytes = encode(json);
        storedDocs.set(bytes, json);
        return bytes;
      },
      applyUpdate: (bytes) => {
        const update = updates.get(bytes);
        if (!update) throw new Error("An update the server never ordered");
        // In-order delivery: everything this replica sent before is acked.
        pending = pending.filter(({ seq }) => seq > update.seq);
        if (update.author === author) return;
        if (pending.length === 0) return applyRemote(update);
        doc = load(confirmed);
        for (let seq = confirmedUpTo; seq < update.seq; seq++)
          applyRemote(log[seq]!);
        applyRemote(update);
        confirmed = doc.toJSON();
        confirmedUpTo = update.seq + 1;
        for (const own of pending) applyRemote(own);
        listen();
      },
      insertArray: (index, elements) => {
        const nodes = elements.map((element) => {
          const node = doc.createNode(Item);
          node.state.v.set(element);
          return node;
        });
        if (index === 0) doc.root.prepend(...nodes);
        else items()[index - 1]!.insertAfter(...nodes);
        commit();
      },
      getArray: () => items().map((node) => node.state.v.get()),
      insertText: (index, text) => {
        root().state.t.insert(index, text);
        commit();
      },
      deleteText: (index, length) => {
        root().state.t.delete(index, length);
        commit();
      },
      getText: () => root().state.t.get(),
      setMap: (_key, value) => {
        root().state.b.set(value);
        commit();
      },
      getMap: () => {
        const value = root().state.b.get();
        return value === null ? {} : { v: value };
      },
      transact: (change) => {
        inTransaction = true;
        try {
          change();
        } finally {
          inTransaction = false;
        }
        doc.forceCommit();
      },
    };
  };

  return {
    name: "docnode",
    create: (onUpdate) => create(onUpdate),
    load: (onUpdate, bytes) => {
      const json = storedDocs.get(bytes);
      if (!json) throw new Error("A document this factory never saved");
      return create(onUpdate, json);
    },
  };
}
