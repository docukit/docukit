import {
  Doc,
  type DocConfig,
  type DocNode,
  type JsonDoc,
  type Operations,
  boolean,
  defineNode,
  string,
  text,
  ordered,
  crdt,
} from "@docukit/docnode";
import { expect, vi } from "vitest";
import { listening } from "../utils.js";

/** A paragraph: a text and a flag. */
export const Paragraph = defineNode({
  type: "p",
  state: { body: text(), bold: boolean(false), title: string("") },
});

/** A node without texts, that holds others. */
export const Box = defineNode({ type: "box", state: {} });

/** A node with two texts. */
export const Pair = defineNode({
  type: "pair",
  state: { a: text(), b: text() },
});

export const config: DocConfig = {
  type: "root",
  mode: ordered(),
  extensions: [{ nodes: [Paragraph, Box, Pair] }],
};

/** An empty document of paragraphs. */
export const textDoc = (options?: Partial<DocConfig>, isCrdt = false) => {
  const own = { ...config, ...options };
  return new Doc(isCrdt ? { ...own, mode: crdt() } : own);
};

/** A root with a text. */
export const RootWithText = defineNode({
  type: "root",
  state: { title: text() },
});

/** An empty document whose root has a text, with undo. */
export const rootTextDoc = (isCrdt = false) => {
  const own = {
    type: "root",
    mode: ordered(),
    extensions: [{ nodes: [RootWithText, Paragraph] }],
    undoManager: { maxUndoSteps: 100, mergeInterval: 0 },
  };
  return new Doc(isCrdt ? { ...own, mode: crdt() } : own);
};

/** The two modes, for tests that hold in each. */
export const modes = [
  ["ordered()", false],
  ["crdt()", true],
] as const;

/** The helpers above, with documents of one mode (see `modes`). */
export const inMode = (isCrdt: boolean) => ({
  mode: () => (isCrdt ? crdt() : ordered()),
  config: isCrdt ? { ...config, mode: crdt() } : config,
  textDoc: (options?: Partial<DocConfig>) => textDoc(options, isCrdt),
  rootTextDoc: () => rootTextDoc(isCrdt),
  docWithParagraph: (mergeInterval = 0) =>
    docWithParagraph(mergeInterval, isCrdt),
});

/** A paragraph with `value`, appended to the root of `doc`. */
export function paragraph(doc: Doc, value = "") {
  const node = doc.createNode(Paragraph);
  node.state.body.insert(0, value);
  doc.root.append(node);
  return node;
}

/**
 * A document with undo (steps merged within `mergeInterval`) and one empty
 * paragraph, committed.
 */
export function docWithParagraph(mergeInterval = 0, isCrdt = false) {
  const doc = textDoc(
    { undoManager: { maxUndoSteps: 100, mergeInterval } },
    isCrdt,
  );
  const node = paragraph(doc);
  doc.forceCommit();
  return { doc, node, body: node.state.body };
}

/** The batches `doc` writes while `edit` runs, one per commit. */
export function batchesOf(doc: Doc, edit: () => void) {
  doc.forceCommit();
  const batches: Operations[] = [];
  const stop = doc.onChange(({ operations }) => batches.push(operations));
  edit();
  doc.forceCommit();
  stop();
  return batches;
}

/** The one batch `doc` writes while `edit` runs. */
export function batchOf(doc: Doc, edit: () => void) {
  const batches = batchesOf(doc, edit);
  if (batches.length !== 1) throw new Error(`${batches.length} batches`);
  return batches[0]!;
}

/**
 * A replica of `crdt()` that loads `doc`, with `options`, and then makes
 * `edit`; its config, and what it sends: first the state that it loaded.
 */
export function loading(
  doc: Doc,
  options: Partial<DocConfig> = {},
  edit: (doc: Doc) => void = () => undefined,
) {
  const sent: Operations[] = [];
  const own = { ...config, ...options, mode: crdt(), id: doc.root.id };
  const loaded = Doc.fromJSON(
    listening(own, ({ operations }) => sent.push(operations)),
    doc.toJSON(),
  );
  edit(loaded);
  loaded.forceCommit();
  return { own, sent, loaded };
}

/** The texts of the root's children. */
export function bodies(doc: Doc) {
  const texts: string[] = [];
  doc.root.children().forEach((node) => {
    if (node.is(Paragraph)) texts.push(node.state.body.get());
  });
  return texts;
}

/** The paragraphs of the root of `doc`, in order. */
export function paragraphs(doc: Doc) {
  const nodes: DocNode<typeof Paragraph>[] = [];
  doc.root.children().forEach((node) => {
    if (node.is(Paragraph)) nodes.push(node);
  });
  return nodes;
}

/** Every text of `doc` in document order: its nodes in preorder. */
export function texts(doc: Doc) {
  const all: string[] = [];
  doc.root.descendants().forEach((node) => {
    if (node.is(Paragraph)) all.push(node.state.body.get());
    if (node.is(Pair)) all.push(node.state.a.get(), node.state.b.get());
  });
  return all;
}

/**
 * The tree of `doc`: each paragraph as its text, each box as the list of
 * what is in it.
 */
export function treeOf(doc: Doc) {
  type Tree = (string | Tree)[];
  const of = (node: DocNode): Tree => {
    const kids: Tree = [];
    node.children().forEach((kid) => {
      if (kid.is(Paragraph)) kids.push(kid.state.body.get());
      else kids.push(of(kid));
    });
    return kids;
  };
  return of(doc.root);
}

/**
 * Two replicas, without a server, of what `setup` made: each makes its edit
 * at once, then each gets the other's. Returns both.
 */
export function atOnce(
  setup: (doc: Doc) => void,
  editA: (doc: Doc) => void,
  editB: (doc: Doc) => void,
) {
  const { replica, edit } = orderedServer(setup, true);
  const [a, b] = [replica(), replica()];
  const [byA, byB] = [edit(a, editA), edit(b, editB)];
  exchange([a, byB], [b, byA]);
  return [a, b] as const;
}

/**
 * Two people of `crdt()` edit at once from what `setup` made, in rounds:
 * after each one, they get each other's edits. Their documents must end the
 * same: returns the texts.
 */
export function exchangeRounds(
  setup: (doc: Doc) => void,
  ...rounds: [(a: Doc) => void, (b: Doc) => void][]
) {
  const { replica, edit } = orderedServer(setup, true);
  const [docA, docB] = [replica({ undoManager }), replica({ undoManager })];
  for (const [a, b] of rounds) {
    const [byA, byB] = [edit(docA, a), edit(docB, b)];
    for (const batch of byB) docA.applyOperations(batch);
    for (const batch of byA) docB.applyOperations(batch);
    docA.forceCommit();
    docB.forceCommit();
  }
  expect(docA.toJSON()).toStrictEqual(docB.toJSON());
  return texts(docA);
}

/** What `act` throws, as text: each error if they are several. */
export function thrownBy(act: () => void) {
  try {
    act();
    return [];
  } catch (error) {
    const errors: unknown[] =
      error instanceof AggregateError ? error.errors : [error];
    return errors.map(String);
  }
}

/** Gives `batches` to `doc`, one by one: returns what each one throws. */
export const errorsOf = (doc: Doc, batches: Operations[]) =>
  batches.flatMap((batch) => thrownBy(() => doc.applyOperations(batch)));

/** The parts of what `doc` stores that are not empty, but the waiting batches. */
function storedOf(doc: Doc) {
  const [type, state, ...columns] = doc.toJSON();
  const links = columns.splice(10).flat();
  const parts = [...columns, ...links.toSpliced(11, 1)];
  const full = parts.filter((part) => /[^-,"[\]]/.test(JSON.stringify(part)));
  return JSON.stringify([type, state, ...full]);
}

/**
 * `doc` gets `batch`, and fires a change event if what it stores changes, and
 * only then: what a change listener saves is all that there is. Not for the
 * batches that wait: they fire none.
 */
export function receiveSaving(doc: Doc, batch: Operations) {
  doc.forceCommit();
  const before = storedOf(doc);
  let count = 0;
  const stop = doc.onChange(() => count++);
  try {
    doc.applyOperations(batch);
  } finally {
    stop();
    expect(count > 0).toBe(storedOf(doc) !== before);
  }
}

/** `text` with `delta` applied, as an editor would apply it. */
export function applyDelta(
  text: string,
  delta: ({ retain: number } | { insert: string } | { delete: number })[],
) {
  let out = "";
  let at = 0;
  for (const op of delta) {
    if ("retain" in op) out += text.slice(at, (at += op.retain));
    else if ("insert" in op) out += op.insert;
    else at += op.delete;
  }
  return out + text.slice(at);
}

/** The values of `node`, before the transaction too if `isPrev`. */
function valuesOf(node: DocNode, isPrev = false) {
  if (!node.is(Paragraph)) return "";
  const { body, bold, title } = node.state;
  const now = [body.get(), bold.get(), title.get()];
  if (!isPrev) return JSON.stringify(now);
  const prev = [body.getPrev(), bold.getPrev(), title.getPrev()];
  // Each one says too whether it changed.
  prev.forEach(([isChanged, value], i) =>
    expect(isChanged).toBe(value !== now[i]),
  );
  return JSON.stringify(prev.map(([, value]) => value));
}

/** The nodes of `doc` by id, in preorder: where each one is, and its values. */
function nodesById(doc: Doc) {
  const nodes = new Map<string, { parent: string; values: string }>();
  doc.root.descendants().forEach((node) => {
    nodes.set(node.id, { parent: node.parent!.id, values: valuesOf(node) });
  });
  return nodes;
}

/**
 * Checks that each change event of `doc` says what changed since the last
 * one, and no more: the nodes inserted, deleted, moved and updated, their
 * values before and the changes of their texts.
 */
export function checkingEvents(doc: Doc) {
  let before = nodesById(doc);
  doc.onChange(({ diff }) => {
    const after = nodesById(doc);
    const { inserted, deleted, moved, updated } = diff;
    const wrong: string[] = [];
    const check = (is: boolean, what: string) => is || wrong.push(what);
    for (const id of new Set([...before.keys(), ...after.keys()])) {
      const [old, now] = [before.get(id), after.get(id)];
      check(inserted.has(id) === !old, `inserted ${id}`);
      check(deleted.has(id) === !now, `deleted ${id}`);
      check((!!old && !!now) || !moved.has(id), `moved ${id}`);
      check((!!old && !!now) || !updated.has(id), `updated ${id}`);
      if (!old || !now) continue;
      const node = doc.getNodeById(id)!;
      const isUpdated = updated.has(id);
      const prev = isUpdated ? valuesOf(node, true) : now.values;
      check(prev === old.values, `values of ${id}`);
      if (!isUpdated || !node.is(Paragraph)) continue;
      const { body } = node.state;
      const text = applyDelta(body.getPrev()[1], body.changes());
      check(text === body.get(), `changes of ${id}`);
    }
    for (const id of [...inserted, ...deleted.keys(), ...moved, ...updated])
      check(before.has(id) || after.has(id), `${id}, which was not there`);
    /** The nodes that stayed, by the one they are in. */
    const orderOf = (nodes: typeof before) => {
      const kids: Record<string, string> = {};
      for (const [id, { parent }] of nodes)
        if (before.has(id) && after.has(id) && !moved.has(id))
          kids[parent] = `${kids[parent] ?? ""} ${id}`;
      return Object.entries(kids).sort().join();
    };
    check(orderOf(after) === orderOf(before), "the order");
    expect(wrong).toStrictEqual([]);
    before = after;
  });
  return doc;
}

/** Each document gets its batches, in order. */
export function exchange(...pairs: [Doc, Operations[]][]) {
  for (const [doc, batches] of pairs) {
    for (const batch of batches) doc.applyOperations(batch);
    doc.forceCommit();
  }
}

/**
 * Like `concurrent`, for edits anywhere in the document: the server gets `a`
 * first, then `b`. Returns `texts` of the server and both replicas.
 */
export function race(
  setup: (doc: Doc) => void,
  a: (doc: Doc) => void,
  b: (doc: Doc) => void,
) {
  const { server, replica, edit, send, rebase } = orderedServer(setup);
  const [docA, docB] = [replica(), replica()];
  const batchesA = edit(docA, a);
  const batchesB = edit(docB, b);
  send(batchesA);
  send(batchesB);
  for (const batch of batchesB) docA.applyOperations(batch);
  docA.forceCommit();
  return [server, docA, rebase(batchesB)].map(texts);
}

/** Enter at `caret` of `node`: the letters after it go to a new paragraph. */
export function enter(
  doc: Doc,
  node: DocNode<typeof Paragraph>,
  caret: number,
) {
  const next = doc.createNode(Paragraph);
  node.insertAfter(next);
  const body = node.state.body;
  body.moveTo(caret, body.length - caret, next.state.body, 0);
  return next;
}

/** Backspace at the start of `node`: its letters go to the one before. */
export function backspace(node: DocNode<typeof Paragraph>) {
  const prev = node.prev as DocNode<typeof Paragraph>;
  const body = node.state.body;
  body.moveTo(0, body.length, prev.state.body, prev.state.body.length);
  node.delete();
}

/** The first paragraph of `doc`. */
export const first = (doc: Doc) => doc.root.first as DocNode<typeof Paragraph>;

const isBracketed = (
  batch: Operations,
): batch is Extract<
  Operations,
  readonly [string, ...(string | readonly unknown[])[]]
> => batch.slice(1).every((row) => typeof row !== "number");

/** Whether `batch` is a delete of the head's item, as `ordered()` writes it. */
const isDeleteOfHead = (
  batch: Operations,
): batch is Extract<Operations, readonly [string, 1]> =>
  batch.length === 2 && batch[1] === 1;

/**
 * `batch` with a last row that fails: an insert of a node of a type that no
 * replica registered. The short forms are written out first: the head alone
 * (a delete of its item), `1` alone, or one row without brackets.
 */
export function withFailingRow(batch: Operations): Operations {
  // An id of the batch, which it does not take.
  const session = batch[0].slice(0, batch[0].lastIndexOf("."));
  const fail = [7, [[`${session}.zzzz`, "unregistered"]]] as const;
  if (batch.length === 1) return [batch[0], [8, 1], fail];
  if (isBracketed(batch)) return [...batch, fail];
  if (isDeleteOfHead(batch)) return [batch[0], [1, 1], fail];
  const [head, ...row] = batch;
  return [head, row, fail];
}

/** The options of a replica with these normalize listeners, in this order. */
export const normalizing = (...listeners: ((doc: Doc) => void)[]) => ({
  extensions: [
    { nodes: [Paragraph, Box, Pair] },
    ...listeners.map((normalize) => ({
      register: (doc: Doc) => doc.onNormalize(() => normalize(doc)),
    })),
  ],
});

/** An extension whose normalize listener throws while `fail(true)`. */
export function failingNormalize() {
  let fails = false;
  return {
    extension: {
      register: (doc: Doc) =>
        doc.onNormalize(() => {
          if (fails) throw new Error("normalize fails");
        }),
    },
    fail: (value: boolean) => (fails = value),
  };
}

/** The paragraph of `doc` with the text `text`, in the root or in a box. */
export function byText(doc: Doc, text: string) {
  const found: DocNode<typeof Paragraph>[] = [];
  doc.root.descendants().forEach((node) => {
    if (node.is(Paragraph) && node.state.body.get() === text) found.push(node);
  });
  return found[0]!;
}

/**
 * The nodes of `doc` by the text that each one had in `start`: `box(a b=bx)
 * c*` is a box with "a" and "b", whose text is "bx" now, and then "c", in
 * bold. A node that `start` does not have is `new`.
 */
export function namesOf(doc: Doc, start: Doc) {
  const names = new Map<string, string>();
  start.root.descendants().forEach((node) => {
    names.set(node.id, node.is(Paragraph) ? node.state.body.get() : node.type);
  });
  const of = (node: DocNode): string => {
    const kids: string[] = [];
    node.children().forEach((kid) => kids.push(of(kid)));
    const inside = kids.length > 0 ? `(${kids.join(" ")})` : "";
    const name = names.get(node.id) ?? "new";
    if (!node.is(Paragraph)) return name + inside;
    const text = node.state.body.get();
    const now = text === name ? name : `${name}=${text}`;
    return `${now}${node.state.bold.get() ? "*" : ""}${inside}`;
  };
  const tops: string[] = [];
  doc.root.children().forEach((node) => tops.push(of(node)));
  return tops.join(" ");
}

/** Every order of `items`. */
export function ordersOf<T>(items: T[]): T[][] {
  if (items.length <= 1) return [items];
  return items.flatMap((item, i) =>
    ordersOf(items.toSpliced(i, 1)).map((rest) => [item, ...rest]),
  );
}

/**
 * The documents, without repeats, of replicas of `server` that get `batches`
 * in every order: once, and once more all of them again at the end, saved and
 * loaded after a batch that is not the same in all the orders (a load reads
 * again the ones that wait). One if they converge. With `error`, one of the
 * batches is refused with it in all of them.
 */
export function inEveryOrder(
  server: Doc,
  batches: Operations[],
  error?: string,
  extensions = config.extensions,
) {
  const ends = new Map<string, JsonDoc>();
  const own = { ...config, extensions, mode: crdt(), id: server.root.id };
  const load = (json: JsonDoc) => Doc.fromJSON(own, json);
  const start = server.toJSON();
  for (const [at, order] of ordersOf(batches).entries())
    for (const isReloaded of [false, true]) {
      let doc = load(start);
      const errors = new Set<string | undefined>();
      const received = isReloaded ? [...order, ...order] : order;
      for (const [i, batch] of received.entries()) {
        try {
          doc.applyOperations(batch);
        } catch (thrown) {
          errors.add(String(thrown));
        }
        if (isReloaded && i === at % batches.length) doc = load(doc.toJSON());
      }
      expect([...errors]).toStrictEqual(error ? [`Error: ${error}`] : []);
      const json = doc.toJSON();
      ends.set(JSON.stringify(json), json);
    }
  return [...ends.values()];
}

/** What `make` makes, whose session has only `value` as its random values. */
export function withSession<T>(value: number, make: () => T) {
  const random = vi
    .spyOn(crypto, "getRandomValues")
    .mockImplementation((array) => {
      if (array instanceof Uint32Array) array.fill(value);
      return array;
    });
  try {
    return make();
  } finally {
    random.mockRestore();
  }
}

/**
 * A server that orders batches, as DocSync's: it applies each batch it
 * receives in order and keeps them. A replica is a document loaded from the
 * server's document as it is now, as DocSync loads a snapshot.
 */
export function orderedServer(setup: (doc: Doc) => void, isCrdt = false) {
  /** The config of a replica: without a server, if `isCrdt`. */
  const configOf = <O extends Partial<DocConfig>>(options: O) => {
    const own = { ...config, ...options };
    return isCrdt ? { ...own, mode: crdt() } : own;
  };
  // The server's session is the lowest one, and each replica's is after it:
  // no replica gets the server's session, and without a server what its
  // setup made loses every tie.
  const server = withSession(0, () => new Doc(configOf({})));
  const log: Operations[] = [];
  server.forceCommit();
  log.push(...batchesOf(server, () => setup(server)));
  let replicas = 0;
  // Each replica's session is after the one of the replica made before it:
  // when two concurrent edits tie on their clocks, the one of the replica
  // made later is the newer one.
  const replica = (options?: Partial<DocConfig>) =>
    withSession(++replicas, () => {
      const doc = Doc.fromJSON(
        configOf({ ...options, id: server.root.id }),
        server.toJSON(),
      );
      doc.forceCommit();
      return doc;
    });
  return {
    server,
    log,
    replica,
    /** The batches of `edit` on `doc`, not sent yet. */
    edit: (doc: Doc, edit: (doc: Doc) => void) =>
      batchesOf(doc, () => edit(doc)),
    /** The server applies `batches` and keeps them. */
    send: (batches: Operations[]) => {
      for (const batch of batches) server.applyOperations(batch);
      server.forceCommit();
      log.push(...batches);
    },
    /**
     * A replica whose pending `batches` are applied over what the server has
     * now: how DocSync rebases them (`reconcileSyncResponse`).
     */
    rebase: (batches: Operations[]) => {
      const doc = replica();
      for (const batch of batches) doc.applyOperations(batch);
      doc.forceCommit();
      return doc;
    },
  };
}

/** Undo with a step per commit. */
const undoManager = { maxUndoSteps: 20, mergeInterval: 0 };

/**
 * One person edits what `setup` made (with a server, or without one if
 * `isCrdt`), and another replica gets the changes. Returns the texts of both.
 */
export function oneEdits(
  setup: (doc: Doc) => void,
  edit: (doc: Doc) => void,
  isCrdt = false,
) {
  const { replica, edit: record } = orderedServer(setup, isCrdt);
  const [doc, other] = [replica({ undoManager }), replica()];
  for (const batch of record(doc, () => edit(doc)))
    other.applyOperations(batch);
  other.forceCommit();
  return [texts(doc), texts(other)];
}

/**
 * Two people, A and B, edit what `setup` made with a server, in rounds of
 * what each does: the server gets A's changes first, then B's, and A gets
 * B's. Returns the texts of the server and of A.
 */
export function inRounds(
  setup: (doc: Doc) => void,
  ...rounds: [(a: Doc) => void, (b: Doc) => void][]
) {
  const { server, replica, edit, send } = orderedServer(setup);
  const [a, b] = [replica({ undoManager }), replica({ undoManager })];
  for (const [byA, byB] of rounds) {
    const batches = edit(b, byB);
    send(edit(a, byA));
    send(batches);
    // As DocSync: what others did is not undone here.
    for (const batch of batches) a.applyOperations(batch, { skipUndo: true });
    a.forceCommit();
  }
  return [texts(server), texts(a)];
}

type Body = DocNode<typeof Paragraph>["state"]["body"];

type Edit = (body: Body, doc: Doc) => void;

/**
 * `count` edits of `body` at seeded random places, which leave it in many
 * runs: inserts of 1-3 letters (some at the start, as typing backwards) and
 * deletes of 1-5. Returns the text they should give.
 */
export function randomEdits(body: Body, count: number, seed = 1) {
  let state = seed;
  const random = (n: number) => {
    state = (Math.imul(state, 1103515245) + 12345) >>> 0;
    return (state >>> 8) % n;
  };
  let expected = body.get();
  for (let i = 0; i < count; i++) {
    const kind = random(10);
    if (kind < 6 || expected.length === 0) {
      const index = kind === 0 ? 0 : random(expected.length + 1);
      const letters = "xyz".slice(0, 1 + random(3));
      body.insert(index, letters);
      expected = expected.slice(0, index) + letters + expected.slice(index);
    } else {
      const index = random(expected.length);
      const length = Math.min(1 + random(5), expected.length - index);
      body.delete(index, length);
      expected = expected.slice(0, index) + expected.slice(index + length);
    }
  }
  return expected;
}

/**
 * Two replicas edit the first paragraph at once from what `setup` made. The
 * server gets `a` first, then `b`. Replica A applies `b` over its state, and
 * replica B rebases its pending `b` over the server's state. Returns the
 * texts of the server and both replicas. With `isCrdt`, all of them work as
 * without a server: they keep the places of deleted letters.
 */
export function concurrent(
  setup: (doc: Doc) => void,
  a: Edit,
  b: Edit,
  isCrdt = false,
) {
  const { server, replica, edit, send, rebase } = orderedServer(setup, isCrdt);
  const [docA, docB] = [replica(), replica()];
  const batchesA = edit(docA, (doc) => a(first(doc).state.body, doc));
  const batchesB = edit(docB, (doc) => b(first(doc).state.body, doc));
  send(batchesA);
  send(batchesB);
  for (const batch of batchesB) docA.applyOperations(batch);
  docA.forceCommit();
  const rebased = rebase(batchesB);
  return [server, docA, rebased].map(bodies);
}

/**
 * Without a server: a replica of `setup` makes `edit` and aborts it. Then it
 * and a replica that did nothing get the edits that another one made with
 * `others` at the same time. Says, for the aborted one, whether it was as
 * before after the abort, and whether it ends as the other one.
 */
export function abortedAndClean(
  setup: (doc: Doc) => void,
  edit: (doc: Doc) => void,
  others: (doc: Doc) => void = () => undefined,
) {
  const { replica, edit: editOf } = orderedServer(setup, true);
  const [other, aborted, clean] = [replica(), replica(), replica()];
  const batches = editOf(other, others);
  const before = JSON.stringify(aborted.toJSON());
  edit(aborted);
  aborted.abort();
  aborted.forceCommit();
  const after = JSON.stringify(aborted.toJSON());
  for (const doc of [aborted, clean])
    for (const batch of batches) doc.applyOperations(batch);
  const end = [aborted, clean].map((doc) => JSON.stringify(doc.toJSON()));
  return [
    after === before ? "same" : after,
    end[0] === end[1] ? "same" : end[0],
  ];
}

/** Seeded random whole numbers below `n` (see `randomEdits`). */
export function randomBelow(seed: number) {
  let state = seed;
  return (n: number) => {
    state = (Math.imul(state, 1103515245) + 12345) >>> 0;
    return (state >>> 8) % n;
  };
}

/**
 * A random edit of `doc`, a document of paragraphs: of letters (insert,
 * delete, move to the same paragraph or another one), of values, or of
 * nodes (move, delete, delete and insert again, insert, or insert and take
 * letters in).
 */
export function randomEdit(doc: Doc, random: (n: number) => number) {
  const all = paragraphs(doc);
  const p = all[random(all.length)]!;
  const q = all[random(all.length)]!;
  const body = p.state.body;
  const { length } = body;
  const index = random(length + 1);
  const size = Math.min(1 + random(3), length - index);
  switch (random(9)) {
    case 0:
      body.insert(index, "xyz".slice(0, 1 + random(3)));
      return;
    case 1:
      if (size > 0) body.delete(index, size);
      return;
    case 2:
      if (size > 0)
        body.moveTo(
          index,
          size,
          q.state.body,
          q === p ? random(index + 1) : random(q.state.body.length + 1),
        );
      return;
    case 3:
      p.state.bold.set(random(2) === 0);
      return;
    case 4:
      q.move(doc.root, random(2) === 0 ? "prepend" : "append");
      return;
    case 5:
      if (all.length > 1) p.delete();
      return;
    case 6:
      paragraph(doc, "n");
      return;
    case 7:
      // A new node, which takes the place of the deleted one.
      if (all.length > 1) {
        p.delete();
        doc.root.append(p);
      }
      return;
    default:
      if (size > 0) body.moveTo(index, size, paragraph(doc, "m").state.body, 0);
  }
}

/**
 * Without a server, from three paragraphs: replica A gets a batch of B that
 * fails, and makes random edits that it aborts, while B edits too. Then the
 * batch comes again, A edits for real, and all get all. Returns what went
 * wrong: A not as before after an abort, or replicas that end apart.
 */
export function abortsOf(seed: number) {
  const random = randomBelow(seed);
  const edits = (doc: Doc) => {
    for (let i = random(3); i >= 0; i--) randomEdit(doc, random);
  };
  const { replica, edit } = orderedServer((doc) => {
    for (const value of ["abc", "de", "f"]) paragraph(doc, value);
  }, true);
  const [b, a, c] = [replica(), replica(), replica()];
  const wrong: string[] = [];
  const isAsBefore = (what: string, change: () => void) => {
    const before = JSON.stringify(a.toJSON());
    change();
    if (JSON.stringify(a.toJSON()) !== before) wrong.push(what);
  };
  const failing = edit(b, edits);
  isAsBefore("failed batch", () => {
    for (const batch of failing)
      try {
        a.applyOperations(withFailingRow(batch));
      } catch {
        // It throws, and leaves nothing.
      }
  });
  for (const doc of [a, c])
    for (const batch of failing) doc.applyOperations(batch);
  const fromB = edit(b, edits);
  isAsBefore("abort", () => {
    try {
      edits(a);
    } catch {
      // An edit that throws aborts the transaction.
    }
    if (a["_lifeCycleStage"] === "update") a.abort();
    a.forceCommit();
  });
  const fromA = edit(a, edits);
  for (const batch of [...fromB, ...fromA]) c.applyOperations(batch);
  for (const batch of fromB) a.applyOperations(batch);
  for (const batch of fromA) b.applyOperations(batch);
  const [ja, jb, jc] = [a, b, c].map((doc) => JSON.stringify(doc.toJSON()));
  if (ja !== jc || jb !== jc) wrong.push("apart");
  return wrong;
}

/**
 * Without a server, `edits` of the paragraphs "a" to "d", each in a step of
 * its own, then all undone and redone, twice: the texts after each undo and
 * redo (`seen`), and the ones they should be (`expected`).
 */
export function undoneAndRedone(edits: ((doc: Doc) => void)[]) {
  const doc = textDoc(
    { undoManager: { maxUndoSteps: 100, mergeInterval: 0 } },
    true,
  );
  for (const value of ["a", "b", "c", "d"]) paragraph(doc, value);
  doc.forceCommit();
  const states = [texts(doc)];
  for (const edit of edits) {
    edit(doc);
    doc.forceCommit();
    states.push(texts(doc));
  }
  const seen: string[][] = [];
  const expected: string[][] = [];
  for (let round = 0; round < 2; round++) {
    for (let i = edits.length - 1; i >= 0; i--) {
      doc.undoManager.undo();
      doc.forceCommit();
      seen.push(texts(doc));
      expected.push(states[i]!);
    }
    for (let i = 1; i <= edits.length; i++) {
      doc.undoManager.redo();
      doc.forceCommit();
      seen.push(texts(doc));
      expected.push(states[i]!);
    }
  }
  return { seen, expected };
}

/**
 * Loads, without a server, a document of two paragraphs whose stored node
 * links (field 13) are `links`.
 */
export function loadWithNodeLinks(links: unknown) {
  const doc = new Doc({ ...config, mode: crdt() });
  paragraph(doc, "a");
  paragraph(doc, "b");
  doc.forceCommit();
  const json = doc.toJSON();
  Reflect.set(json, 12, links);
  return Doc.fromJSON({ ...config, id: doc.root.id, mode: crdt() }, json);
}
