import {
  type ChangeEvent,
  Doc,
  type DocConfig,
  type DocNode,
  type JsonDoc,
  type Operations,
  operationsSince,
  versionOf,
} from "@docukit/docnode";
import { expect } from "vitest";
import { randomBelow } from "../../../../utils/random.js";
import { seedCount } from "../../../../utils/seeds.js";
import { listening, loadAndSave } from "../../../utils.js";
import {
  Box,
  Paragraph,
  checkingEvents,
  config,
  normalizing,
  orderedServer,
  paragraph,
  receiveSaving,
  textDoc,
  thrownBy,
  treeOf,
} from "../../../text/utils.js";
import { withSession } from "../../../../utils/session.js";

// The runs of the test files of this folder.
//
// Three people edit the same tree at once, without a server: they move
// nodes into each other's boxes, insert, delete and join them, move, type
// and delete letters, undo, redo and abort. After each round each one gets
// some of the others' batches, in any order; after the last, all of them.
// They must end with the same tree (one seed is one document). Once per
// seed, a replica must have the tree that a load makes: a load reads the order
// of all the nodes, and a new node of others is only put in its place.

/** A paragraph with some of "abcdef", not in the document yet. */
function paragraphOf(doc: Doc, random: (n: number) => number) {
  const node = doc.createNode(Paragraph);
  node.state.body.insert(0, "abcdef".slice(random(6)));
  return node;
}

/** Every node of `doc`, but the root. */
function nodesOf(doc: Doc) {
  const nodes: DocNode[] = [];
  doc.root.descendants().forEach((node) => nodes.push(node));
  return nodes;
}

/** `target` and what it is in are not in the nodes from `from` to `to`. */
const canGoTo = (target: DocNode, from: DocNode, to: DocNode) => {
  const inside = new Set<DocNode>();
  from.to(to).forEach((node) => inside.add(node));
  return !target
    .ancestors({ includeSelf: true })
    .find((node) => inside.has(node));
};

/** A random edit of `doc`, of values and of node ranges too if `withValues`. */
function edit(doc: Doc, random: (n: number) => number, withValues: boolean) {
  const nodes = nodesOf(doc);
  const paragraphs = nodes.filter((node) => node.is(Paragraph));
  const all = paragraphs.map((node) => node.state.body);
  const full = all.filter((text) => text.length > 0);
  const pick = <T>(list: readonly T[]) => list[random(list.length)]!;
  const kind = random(withValues ? 19 : 15);
  if (kind > 16 && nodes.length > 2) {
    const from = pick(nodes);
    let to = from;
    while (to.next && random(3) > 0) to = to.next;
    const target = pick(nodes);
    const position = pick(["append", "prepend", "before", "after"] as const);
    if (kind === 17) from.to(to).delete();
    else if (canGoTo(target, from, to)) from.to(to).move(target, position);
  } else if (kind === 15 && paragraphs.length > 0)
    pick(paragraphs).state.bold.set(random(2) === 0);
  else if (kind === 16 && paragraphs.length > 0)
    pick(paragraphs).state.title.set(pick(["", "one", "two"]));
  else if (kind < 2 && full.length > 0) {
    const [source, target] = [pick(full), pick(all)];
    const start = random(source.length);
    const length = 1 + random(source.length - start);
    const left = target === source ? source.length - length : target.length;
    source.moveTo(start, length, target, random(left + 1));
  } else if (kind < 4 && all.length > 0) {
    const text = pick(all);
    text.insert(random(text.length + 1), "xyz".slice(random(3)) || "q");
  } else if (kind < 5 && full.length > 0) {
    const text = pick(full);
    const start = random(text.length);
    text.delete(start, 1 + random(Math.min(3, text.length - start)));
  } else if (kind === 5 && nodes.length > 2) pick(nodes).delete();
  else if (kind === 6 && nodes.length > 0)
    pick(nodes).insertAfter(paragraphOf(doc, random));
  else if (kind < 9 && nodes.length > 1) {
    // A move, never into itself.
    const [node, target] = [pick(nodes), pick(nodes)];
    const position = pick(["append", "prepend", "before", "after"] as const);
    if (canGoTo(target, node, node)) node.move(target, position);
  } else if (kind === 9 && nodes.length > 0) {
    const box = doc.createNode(Box);
    box.append(paragraphOf(doc, random));
    pick(nodes).insertBefore(box);
  } else if (kind === 10 && full.length > 1) {
    // A join: the letters of one paragraph go to the end of another.
    const [into, from] = [pick(full), pick(full)];
    if (into !== from) from.moveTo(0, from.length, into, into.length);
  } else if (kind < 13 && doc.undoManager.canUndo()) doc.undoManager.undo();
  else if (doc.undoManager.canRedo()) doc.undoManager.redo();
}

/** Boxes of two paragraphs, each with a paragraph after it. */
function plant(doc: Doc, random: (n: number) => number) {
  for (let i = 2 + random(3); i > 0; i--) {
    const box = doc.createNode(Box);
    box.append(paragraphOf(doc, random), paragraphOf(doc, random));
    doc.root.append(box, paragraphOf(doc, random));
  }
}

/**
 * A normalize listener: a paragraph with an empty text is not bold. Each
 * replica runs it, also after the batches of others.
 */
const emptyIsNotBold = (doc: Doc) =>
  nodesOf(doc).forEach((node) => {
    if (!node.is(Paragraph) || node.state.body.length > 0) return;
    if (node.state.bold.get()) node.state.bold.set(false);
  });

/** A normalize listener: a document has a paragraph at least. */
const neverEmpty = (doc: Doc) => {
  if (!doc.root.first) paragraph(doc, "new");
};

/**
 * A normalize listener that does not take a paragraph in bold with an odd
 * number of letters: it aborts if that is short, and else it throws.
 */
const boldIsEven = (doc: Doc) => {
  const odd = nodesOf(doc)
    .filter((node) => node.is(Paragraph))
    .find(({ state }) => state.bold.get() && state.body.length % 2 === 1);
  if (!odd) return;
  odd.state.title.set("odd");
  if (odd.state.body.length > 3) throw new Error("odd");
  doc.abort();
};

/**
 * A normalize listener that does not take a title "two" with an odd number of
 * letters: it aborts, and then it still changes the document.
 */
const twoIsEven = (doc: Doc) => {
  const all = nodesOf(doc).filter((node) => node.is(Paragraph));
  const odd = all.find(
    ({ state }) => state.title.get() === "two" && state.body.length % 2 === 1,
  );
  if (!odd) return;
  doc.abort();
  all[0]!.state.title.set("after");
};

/** Listeners that refuse and that write, in each order. */
export const refusing = [
  [boldIsEven],
  [boldIsEven, emptyIsNotBold, twoIsEven],
  [boldIsEven, twoIsEven, emptyIsNotBold],
  [emptyIsNotBold, boldIsEven, twoIsEven],
  [emptyIsNotBold, twoIsEven, boldIsEven],
  [twoIsEven, boldIsEven, emptyIsNotBold],
  [twoIsEven, emptyIsNotBold, boldIsEven],
];

/** Makes `act`, which `boldIsEven` can refuse. */
function attempt(act: () => void) {
  for (const error of thrownBy(act)) expect(error).toBe("Error: odd");
}

/**
 * An edit with `node`, which the app has since some time: it can be deleted, or
 * another object can be the one of its id now. It throws, or every replica gets
 * what it does.
 */
function editHeld(doc: Doc, node: DocNode, random: (n: number) => number) {
  const nodes = nodesOf(doc);
  const other = nodes[random(nodes.length)] ?? doc.root;
  const positions = ["append", "prepend", "before", "after"] as const;
  const position = positions[random(4)]!;
  const acts = [
    () => node.is(Paragraph) && node.state.title.set("held"),
    () => node.is(Paragraph) && node.state.body.insert(0, "h"),
    () => node.append(paragraphOf(doc, random)),
    () => node.insertAfter(paragraphOf(doc, random)),
    () => node.insertBefore(paragraphOf(doc, random)),
    () => node.delete(),
    () => node.deleteChildren(),
    () => node.move(other, position),
    () => other.move(node, position),
    () => other.insertAfter(node),
  ];
  for (const error of thrownBy(acts[random(acts.length)]!))
    expect(error).toMatch(
      /not in the document|already exists|Target is|Root node|the root|later sibling|has no id/,
    );
}

/** Throws unless the links of `node` and of what is in it go both ways. */
export function checkLinks(node: DocNode) {
  let prev: DocNode | undefined;
  for (let child = node.first; child; child = child.next) {
    expect(child.parent).toBe(node);
    expect(child.prev).toBe(prev);
    checkLinks(child);
    prev = child;
  }
  expect(node.last).toBe(prev);
}

/** `items` in a random order. */
function shuffled<T>(items: T[], random: (n: number) => number) {
  const left = [...items];
  return items.map(() => left.splice(random(left.length), 1)[0]!);
}

/**
 * Throws unless three people who edit at once from `seed` end the same. With
 * `withValues`, they set values too, the normalize `listeners` change them, each
 * batch comes twice, and they must save the same, also as a replica that gets
 * all the batches at the end, in any order. `withHeld`, they also edit with
 * nodes that they had before (see `editHeld`).
 */
export function edits(
  seed: number,
  withValues = false,
  listeners = [emptyIsNotBold],
  withHeld = false,
) {
  const random = randomBelow(seed);
  const { replica } = orderedServer((doc) => plant(doc, random));
  const undoManager = { maxUndoSteps: 50, mergeInterval: 0 };
  const docs = [0, 1, 2].map(() =>
    replica(
      withValues
        ? { undoManager, ...normalizing(...listeners) }
        : { undoManager },
    ),
  );
  if (withValues) docs.forEach(checkingEvents);
  const held = docs.map(() => new Set<DocNode>());
  const pending: Operations[][] = docs.map(() => []);
  const all: Operations[] = [];
  const receive = (doc: Doc, batches: Operations[]) => {
    for (const batch of batches) {
      if (withValues) attempt(() => receiveSaving(doc, batch));
      attempt(() => doc.applyOperations(batch));
    }
    doc.forceCommit();
  };
  // Each one sends what it changes, also what normalize changes after the
  // batches of others. A transaction of only theirs has nothing to send.
  docs.forEach((doc, i) =>
    doc.onChange(({ operations }) => {
      if (operations[0] === "") return;
      all.push(operations);
      docs.forEach((_, j) => j !== i && pending[j]!.push(operations));
    }),
  );
  for (let round = 0; round < 5; round++) {
    docs.forEach((doc, i) => {
      for (let count = 1 + random(4); count > 0; count--) {
        attempt(() => edit(doc, random, withValues));
        if (withHeld) {
          for (const node of nodesOf(doc)) held[i]!.add(node);
          const node = [...held[i]!][random(held[i]!.size)];
          if (node) editHeld(doc, node, random);
        }
        if (random(3) === 0) attempt(() => doc.forceCommit());
        if (random(12) === 0) doc.abort();
      }
      attempt(() => doc.forceCommit());
    });
    docs.forEach((doc, j) => {
      const list = pending[j]!;
      const batches = list.splice(
        0,
        round === 4 ? list.length : random(list.length + 1),
      );
      if (random(2) === 0) batches.reverse();
      receive(doc, batches);
      if (round === seed % 5 && j === seed % 3)
        expect(loadAndSave(doc), `seed ${seed}`).toStrictEqual(doc.toJSON());
    });
  }
  for (const nodes of held) nodes.forEach(checkLinks);
  // What normalize changed in the last round goes to the others too.
  while (pending.some((list) => list.length > 0))
    docs.forEach((doc, j) => receive(doc, pending[j]!.splice(0)));
  if (withValues) {
    docs.push(checkingEvents(replica()));
    receive(docs[3]!, shuffled(all, random));
  }
  for (const doc of docs.slice(1))
    expect(treeOf(doc), `seed ${seed}`).toStrictEqual(treeOf(docs[0]!));
  // The same text, also in the order of the keys.
  const saved = (doc: Doc) => JSON.stringify(doc.toJSON());
  if (withValues)
    for (const doc of docs.slice(1))
      expect(saved(doc), `seed ${seed}`).toBe(saved(docs[0]!));
}

/**
 * Throws unless people who edit from `seed` save the same document, when they
 * load too: at random points one goes on from the state of another or its own,
 * loaded, or starts with no document (it has a paragraph of its own then). What
 * it loads can be what a change listener saved. A load sends its state. At the end all get all, twice and in any order, or
 * only the state of each other.
 */
export function loads(seed: number) {
  const random = randomBelow(seed);
  const { server, log } = orderedServer((doc) => plant(doc, random));
  const all = [...log];
  const send = ({ operations }: ChangeEvent) => {
    if (operations[0] !== "") all.push(operations);
  };
  const own = (options: Partial<DocConfig>) => ({
    ...listening({ ...config, ...options }, send),
    id: server.root.id,
    undoManager: { maxUndoSteps: 50, mergeInterval: 0 },
  });
  const normalizers = [
    [neverEmpty],
    [emptyIsNotBold],
    [twoIsEven, emptyIsNotBold],
  ];
  // Each one with a session of its own, the same ones for the same seed.
  let sessions = 0;
  const session = () => ++sessions + 1000 * random(1000);
  const saved = new Map<Doc, JsonDoc>();
  const saving = (doc: Doc) => {
    doc.onChange(() => saved.set(doc, doc.toJSON()));
    return checkingEvents(doc);
  };
  const load = (doc: Doc, json = doc.toJSON()) =>
    withSession(session(), () =>
      saving(
        Doc.fromJSON(
          own(normalizing(...normalizers[random(normalizers.length)]!)),
          json,
        ),
      ),
    );
  const start = () =>
    withSession(session(), () => saving(new Doc(own(normalizing(neverEmpty)))));
  const docs = [load(server), load(server), start()];
  const receive = (doc: Doc, batches: Operations[]) => {
    for (const batch of batches) receiveSaving(doc, batch);
    doc.forceCommit();
  };
  for (let round = 0; round < 4; round++)
    for (const [i, doc] of docs.entries()) {
      for (let count = random(4); count > 0; count--) {
        edit(doc, random, true);
        if (random(3) === 0) doc.forceCommit();
      }
      doc.forceCommit();
      receive(doc, shuffled(all, random).slice(0, random(all.length)));
      const next = random(6);
      if (next < 3)
        docs[i] = load(
          docs[next]!,
          random(2) ? saved.get(docs[next]!) : undefined,
        );
      if (next === 3) docs[i] = start();
    }
  docs.push(textDoc({ id: server.root.id }));
  // The state of each one is enough, and so are the batches. What normalize
  // changes after them goes to all too.
  const states = () => {
    const from = all.length;
    for (const doc of docs) load(doc);
    return all.splice(from);
  };
  for (let sent = -1; sent !== all.length; ) {
    sent = all.length;
    const batches = seed % 2 === 0 ? states() : [...all, ...all];
    for (const doc of docs) receive(doc, shuffled(batches, random));
  }
  const ends = new Set(docs.map((doc) => JSON.stringify(doc.toJSON())));
  expect(ends.size, `seed ${seed}`).toBe(1);
  expect(docs.map(treeOf)).toStrictEqual(docs.map(() => treeOf(docs[0]!)));
}

/**
 * Throws unless people who edit apart from `seed`, and then sync by pairs with
 * `operationsSince`, save the same document. Some of the batches come too, in any
 * order, and some versions are old: what somebody has already changes nothing.
 * In a quarter of them, some are of another copy: then it throws, or nothing is
 * lost. It can bring what says where an item stays without the move that it is
 * for, and that fires an event: not looked at.
 */
export function syncs(seed: number) {
  const random = randomBelow(seed);
  // In half of them, each one changes something after what it gets.
  const listeners = seed % 2 === 0 ? [] : [emptyIsNotBold];
  const { replica } = orderedServer((doc) => plant(doc, random));
  const undoManager = { maxUndoSteps: 50, mergeInterval: 0 };
  const docs = [0, 1, 2].map(() =>
    checkingEvents(replica({ undoManager, ...normalizing(...listeners) })),
  );
  const all: Operations[] = [];
  for (const doc of docs)
    doc.onChange(({ operations }) => {
      if (operations[0] !== "") all.push(operations);
    });
  const isMixed = seed % 4 === 3;
  const receive = (doc: Doc, operations: Operations) =>
    isMixed ? doc.applyOperations(operations) : receiveSaving(doc, operations);
  const versions = docs.map((doc) => [versionOf(doc)]);
  const pull = (i: number, from: Doc) => {
    const own = versions[i]!;
    own.push(versionOf(docs[i]!));
    const version = random(3) === 0 ? own[random(own.length)] : own.at(-1);
    receive(docs[i]!, operationsSince(from, version!));
    docs[i]!.forceCommit();
  };
  const pullForAnother = (i: number, from: Doc) => {
    const version = versionOf(docs[random(3)]!);
    try {
      docs[i]!.applyOperations(operationsSince(from, version));
    } catch (error) {
      if (!String(error).includes("does not have the version")) throw error;
    }
    docs[i]!.forceCommit();
  };
  const syncPair = (i: number, j: number) => {
    pull(i, docs[j]!);
    pull(j, docs[i]!);
    if (listeners.length > 0) return;
    const [one, other] = [docs[i]!.toJSON(), docs[j]!.toJSON()];
    expect(JSON.stringify(one), `seed ${seed}`).toBe(JSON.stringify(other));
  };
  for (let round = 0; round < 5; round++) {
    for (const doc of docs) {
      for (let count = 1 + random(5); count > 0; count--) {
        edit(doc, random, true);
        if (random(3) === 0) doc.forceCommit();
      }
      doc.forceCommit();
      if (random(2) === 0)
        for (const batch of shuffled(all, random).slice(0, random(4)))
          receive(doc, batch);
      doc.forceCommit();
    }
    const i = random(3);
    if (isMixed && random(3) === 0) pullForAnother(i, docs[random(3)]!);
    if (random(3) > 0) syncPair(i, (i + 1 + random(2)) % 3);
  }
  // Until normalize has nothing to change.
  for (let sent = -1; sent !== all.length; ) {
    sent = all.length;
    for (const [i, j] of [
      [0, 1],
      [1, 2],
      [0, 1],
    ] as const)
      syncPair(i, j);
  }
  const ends = new Set(docs.map((doc) => JSON.stringify(doc.toJSON())));
  expect(ends.size, `seed ${seed}`).toBe(1);
  const [first, ...others] = docs.map(treeOf);
  for (const other of others) expect(other).toStrictEqual(first);
}

/**
 * Throws unless what one person does with nodes that they had before, in the
 * document or not, is what another one gets after each commit. An abort puts
 * all back, and so do an undo and its redo. In half of the seeds, the undo is
 * of all the edits since the last one.
 */
export function heldNodes(seed: number) {
  const random = randomBelow(seed);
  const { replica } = orderedServer((doc) => plant(doc, random));
  const isMerged = seed % 2 === 1;
  const mergeInterval = isMerged ? Infinity : 0;
  const undoManager = { maxUndoSteps: 50, mergeInterval };
  const [doc, peer] = [replica({ undoManager }), replica()];
  [doc, peer].forEach(checkingEvents);
  doc.onChange(({ operations }) => peer.applyOperations(operations));
  const held = new Set<DocNode>([doc.createNode(Box), doc.createNode(Box)]);
  const pick = <T>(list: Iterable<T>) => {
    const all = [...list];
    return all[random(all.length)]!;
  };
  const saved = (of: Doc) => JSON.stringify(of.toJSON({ unsafe: true }));
  const shown = () => {
    const nodes: unknown[] = [];
    doc.root.descendants().forEach((node, depth) => {
      nodes.push([depth, node.toJSON()]);
    });
    return nodes;
  };
  const act = () => {
    // Mostly nodes of the document, where more can be done.
    const some = () => pick(random(3) ? [doc.root, ...nodesOf(doc)] : held);
    const [node, other] = [some(), some()];
    const text = (of: DocNode) => (of.is(Paragraph) ? of.state : undefined);
    const position = pick(["append", "prepend", "before", "after"] as const);
    const acts = [
      () => text(node)?.title.set(pick(["", "one", "two"])),
      () => text(node)?.body.set(pick(["", "a", "abc"])),
      () => text(node)?.body.insert(0, "h"),
      () => doc.root.last?.delete(),
      () => doc.root.first?.delete(),
      () => node.delete(),
      () => (node.next ?? node).insertBefore(paragraphOf(doc, random)),
      () => node.insertAfter(paragraphOf(doc, random), other),
      () => node.append(other),
      () => node.append(other, pick(held)),
      () => doc.root.append(node, other),
      () => doc.root.prepend(node),
      () => node.move(other, position),
      () => node.to(node.next ?? node).delete(),
      () => node.to(node.next ?? node).move(other, position),
      () => node.replace(other),
    ];
    pick(acts)();
  };
  const setTitle = (node: DocNode<typeof Paragraph>) =>
    node.state.title.set(pick(["", "one", "two"]));
  /** Two edits: a node with another title when it is back, and then another. */
  const editTwice = (node: DocNode<typeof Paragraph>) => {
    node.delete();
    setTitle(node);
    doc.root.append(node);
    doc.forceCommit();
    setTitle(node);
    doc.forceCommit();
  };
  /** What an undo gives: what there was before the edits that it undoes. */
  let start: unknown[] | undefined;
  for (let step = 0; step < 12; step++) {
    for (const node of nodesOf(doc)) held.add(node);
    if (!isMerged || !start) start = shown();
    const paragraphs = nodesOf(doc).filter((node) => node.is(Paragraph));
    if (isMerged && paragraphs.length > 0) editTwice(pick(paragraphs));
    const before = saved(doc);
    let isAborted = false;
    for (let count = 1 + random(4); count > 0 && !isAborted; count--)
      for (const error of thrownBy(act)) {
        isAborted = true;
        expect(error).toMatch(
          /not in the document|already exists|twice|inside itself|Target is|Root node|the root|later sibling|has no id|type 'root'/,
        );
      }
    if (!isAborted && random(3) === 0) {
      doc.abort();
      isAborted = true;
    }
    doc.forceCommit();
    if (isAborted) expect(saved(doc), `seed ${seed}`).toBe(before);
    else if (random(2) === 0 && saved(doc) !== before) {
      const after = shown();
      doc.undoManager.undo();
      expect(shown(), `seed ${seed}`).toStrictEqual(start);
      doc.undoManager.redo();
      expect(shown(), `seed ${seed}`).toStrictEqual(after);
      if (random(2) === 0) doc.undoManager.undo();
      start = undefined;
    }
    expect(saved(doc), `seed ${seed}`).toBe(saved(peer));
    checkLinks(doc.root);
    for (const node of held) checkLinks(node);
  }
}

/** Tests of 25 seeds each, short enough for a full run with coverage. */
export const seedStarts = (ci: number) =>
  Array.from({ length: Math.ceil(seedCount(ci) / 25) }, (_, i) => i * 25);

/** Every second one of `seedStarts`: two files run them at the same time. */
export const halfOf = (starts: number[], half: "even" | "odd") =>
  starts.filter((_, i) => i % 2 === (half === "even" ? 0 : 1));

export const ofSeeds = (run: (seed: number) => void) => (from: number) => {
  for (let seed = from; seed < from + 25; seed++) run(seed);
};
