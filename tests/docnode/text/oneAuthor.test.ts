import { Doc, type DocNode } from "@docukit/docnode";
import { describe, expect, test } from "vitest";
import { seedCount, seedTimeout } from "../../utils/seeds.js";
import {
  Box,
  Pair,
  Paragraph,
  RootWithText,
  config,
  enter,
  first,
  inMode,
  modes,
  paragraph,
  paragraphs,
  randomBelow,
} from "./utils.js";

// One person alone edits a document, then undoes everything and redoes
// everything. Each step must give back exactly the state recorded there: the
// same nodes and letters, in the same order and places. Ids can be new in
// `crdt()`: there a deleted node never comes back, an undo makes a copy of it.

type Random = ReturnType<typeof randomBelow>;
type Step = (doc: Doc) => void;

/** All that a person sees of `node`: its type, its values and its children. */
function seen(node: DocNode): unknown[] {
  const values = node.is(Paragraph)
    ? [node.state.body.get(), node.state.bold.get(), node.state.title.get()]
    : node.is(Pair)
      ? [node.state.a.get(), node.state.b.get()]
      : node.is(RootWithText)
        ? [node.state.title.get()]
        : [];
  const children: unknown[] = [];
  node.children().forEach((child) => children.push(seen(child)));
  return [node.type, ...values, children];
}

/** An empty document whose root has a text, with undo. */
const authorDoc = (isCrdt: boolean, mergeInterval = 0) =>
  new Doc({
    ...config,
    mode: inMode(isCrdt).mode(),
    extensions: [{ nodes: [RootWithText, Paragraph, Box, Pair] }],
    undoManager: { maxUndoSteps: 100, mergeInterval },
  });

/** `doc` saved and loaded again, with the history of its undo. */
function reloaded(doc: Doc, isCrdt: boolean) {
  const history = structuredClone(doc.undoManager.exportHistory());
  const loaded = Doc.fromJSON(
    {
      ...config,
      id: doc.root.id,
      mode: inMode(isCrdt).mode(),
      extensions: [{ nodes: [RootWithText, Paragraph, Box, Pair] }],
      undoManager: { maxUndoSteps: 100, mergeInterval: 0 },
    },
    structuredClone(doc.toJSON()),
  );
  loaded.forceCommit();
  loaded.undoManager.importHistory(history);
  return loaded;
}

/** Undoes and redoes all of `states`, twice, comparing each step with its own. */
function expectEveryState(doc: Doc, states: unknown[], name: string) {
  const last = states.length - 1;
  for (let round = 1; round <= 2; round++) {
    for (let i = last - 1; i >= 0; i--) {
      doc.undoManager.undo();
      expect(seen(doc.root), `${name}, undo ${round} to ${i}`).toStrictEqual(
        states[i],
      );
    }
    for (let i = 1; i <= last; i++) {
      doc.undoManager.redo();
      expect(seen(doc.root), `${name}, redo ${round} to ${i}`).toStrictEqual(
        states[i],
      );
    }
  }
}

/** Takes `steps` in a new document, then undoes and redoes all of them. */
function undoAndRedo(isCrdt: boolean, ...steps: Step[]) {
  const doc = authorDoc(isCrdt);
  doc.forceCommit();
  const states = [seen(doc.root)];
  for (const step of steps) {
    step(doc);
    doc.forceCommit();
    states.push(seen(doc.root));
  }
  expectEveryState(doc, states, "steps");
}

/** The node at `path` from the root of `doc`: the index in each parent. */
function at(doc: Doc, ...path: number[]) {
  let node: DocNode = doc.root;
  for (const index of path) {
    node = node.first!;
    for (let i = 0; i < index; i++) node = node.next!;
  }
  return node;
}

/** The text of the paragraph `index` of the root. */
const body = (doc: Doc, index = 0) => paragraphs(doc)[index]!.state.body;

/** A step that adds a paragraph for each of `texts` to the root. */
const add =
  (...texts: string[]): Step =>
  (doc) =>
    texts.forEach((text) => paragraph(doc, text));

/** A step that adds a box with a paragraph for each of `texts` to the root. */
const addBox =
  (...texts: string[]): Step =>
  (doc) => {
    const box = doc.createNode(Box);
    doc.root.append(box);
    texts.forEach((text) => paragraph(doc, text).move(box, "append"));
  };

// Each one is the shortest history of a cause of its own: `crdt()` gave back
// another state in all of them.
describe.each(modes)("one person undoes and redoes all in %s", (_, isCrdt) => {
  test("a letter deleted before an Enter, after a delete of the new paragraph", () => {
    undoAndRedo(
      isCrdt,
      add("abc"),
      (doc) => body(doc).delete(2, 1),
      (doc) => enter(doc, first(doc), 1),
      (doc) => paragraphs(doc)[1]!.delete(),
    );
  });

  test("letters typed after moved ones", () => {
    undoAndRedo(
      isCrdt,
      add("abcd", ""),
      (doc) => body(doc).moveTo(0, 2, body(doc, 1), 0),
      (doc) => body(doc, 1).insert(2, "z"),
    );
  });

  test("letters typed in two texts in one step", () => {
    undoAndRedo(isCrdt, add("a", ""), (doc) => {
      body(doc).moveTo(0, 1, body(doc, 1), 0);
      body(doc, 1).insert(1, "xy");
      body(doc).insert(0, "uv");
    });
  });

  test("letters that stay where others left, then move themselves", () => {
    undoAndRedo(
      isCrdt,
      add("ef", ""),
      (doc) => body(doc).insert(0, "xyz"),
      (doc) => body(doc).moveTo(3, 1, body(doc), 4),
      (doc) => body(doc).moveTo(1, 3, body(doc, 1), 0),
    );
  });

  test("letters that stay where others left, then a move that aborts", () => {
    const doc = authorDoc(isCrdt);
    add("ef", "")(doc);
    doc.forceCommit();
    body(doc).insert(0, "xyz");
    doc.forceCommit();
    body(doc).moveTo(3, 1, body(doc), 4);
    doc.forceCommit();
    const before = doc.toJSON();
    body(doc).moveTo(1, 3, body(doc, 1), 0);
    doc.abort();
    doc.forceCommit();
    expect(doc.toJSON()).toStrictEqual(before);
  });

  test("letters that stay where others left, then a delete of their node", () => {
    undoAndRedo(
      isCrdt,
      add("abcdef"),
      (doc) => body(doc).insert(5, "xyz"),
      (doc) => body(doc).moveTo(2, 4, body(doc), 5),
      (doc) => first(doc).delete(),
    );
  });

  test("a delete of letters after one in a new node", () => {
    undoAndRedo(isCrdt, add("a"), (doc) => {
      body(doc).insert(1, "b");
      paragraph(doc, "cd").state.body.delete(0, 1);
      body(doc).delete(0, 2);
    });
  });

  test("a node moved out of its box, then deleted", () => {
    undoAndRedo(
      isCrdt,
      addBox("a"),
      (doc) => at(doc, 0, 0).move(at(doc, 0), "before"),
      (doc) => at(doc, 0).delete(),
    );
  });

  test("a node moved into one of two that were put before it", () => {
    undoAndRedo(
      isCrdt,
      addBox("a", "b"),
      (doc) =>
        at(doc, 0, 0).insertBefore(
          doc.createNode(Paragraph),
          doc.createNode(Box),
        ),
      (doc) => at(doc, 0, 2).move(at(doc, 0, 1), "append"),
    );
  });

  test("a new node that comes out of a box, deleted in the same step", () => {
    undoAndRedo(isCrdt, addBox("a"), (doc) => {
      const node = doc.createNode(Paragraph);
      at(doc, 0, 0).replace(node);
      node.move(at(doc, 0), "after");
      at(doc, 0).delete();
    });
  });

  test("a node deleted in the step that moves the one before it", () => {
    undoAndRedo(
      isCrdt,
      add("a"),
      (doc) => {
        paragraph(doc, "b");
        at(doc, 1).insertBefore(doc.createNode(Box));
      },
      (doc) => {
        at(doc, 2).delete();
        at(doc, 1).move(at(doc, 0), "append");
      },
    );
  });
});

/** Every node of `doc`, but the root. */
function nodesOf(doc: Doc) {
  const nodes: DocNode[] = [];
  doc.root.descendants().forEach((node) => nodes.push(node));
  return nodes;
}

/** Every text of `doc`, the root's first. */
function textsOf(doc: Doc) {
  const root = doc.root.is(RootWithText) ? [doc.root.state.title] : [];
  const others = nodesOf(doc).flatMap((node) => {
    if (node.is(Paragraph)) return [node.state.body];
    return node.is(Pair) ? [node.state.a, node.state.b] : [];
  });
  return [...root, ...others];
}

/** A node not in the document yet: a paragraph, a pair, or a box of them. */
function newNode(doc: Doc, random: Random): DocNode {
  const letters = () => "abcde".slice(random(6));
  const kind = random(4);
  if (kind === 0) {
    const box = doc.createNode(Box);
    for (let i = random(3); i > 0; i--) box.append(newNode(doc, random));
    return box;
  }
  if (kind === 1) {
    const pair = doc.createNode(Pair);
    pair.state.a.insert(0, letters());
    pair.state.b.insert(0, letters());
    return pair;
  }
  const node = doc.createNode(Paragraph);
  node.state.body.insert(0, letters());
  if (random(3) === 0) node.state.title.set("new");
  return node;
}

const POSITIONS = ["append", "prepend", "before", "after"] as const;

/** A random edit of `doc`: of letters, nodes or values. */
function edit(doc: Doc, random: Random) {
  const pick = <T>(list: readonly T[]) => list[random(list.length)]!;
  const nodes = nodesOf(doc);
  const texts = textsOf(doc);
  const full = texts.filter((text) => text.length > 0);
  const kind = random(16);
  if (kind < 3 && full.length > 0) {
    const [source, target] = [pick(full), pick(texts)];
    const start = random(source.length);
    const length = 1 + random(source.length - start);
    const left = target === source ? source.length - length : target.length;
    source.moveTo(start, length, target, random(left + 1));
  } else if (kind < 5 || nodes.length === 0) {
    const text = pick(texts);
    text.insert(random(text.length + 1), "xyz".slice(random(3)));
  } else if (kind < 7 && full.length > 0) {
    const text = pick(full);
    const start = random(text.length);
    text.delete(start, 1 + random(text.length - start));
  } else if (kind === 7) {
    // Enter, or Backspace at the start of a paragraph.
    const node = pick(nodes);
    if (!node.is(Paragraph)) return;
    const { prev } = node;
    if (random(2) === 0) enter(doc, node, random(node.state.body.length + 1));
    else if (prev?.is(Paragraph)) {
      const [from, to] = [node.state.body, prev.state.body];
      from.moveTo(0, from.length, to, to.length);
      node.delete();
    }
  } else if (kind < 10) {
    const [node, target] = [newNode(doc, random), pick(nodes)];
    if (random(3) === 0) doc.root.append(node);
    else if (random(2) === 0) target.insertBefore(node, newNode(doc, random));
    else target.append(node);
  } else if (kind < 13) {
    // A move or a delete of some siblings. A move never goes into them.
    const start = pick(nodes);
    let end = start;
    for (let i = random(3); i > 0 && end.next; i--) end = end.next;
    const range = start.to(end);
    if (kind === 10) return void range.delete();
    const target = pick(nodes);
    const moved = new Set<DocNode>();
    range.forEach((node) => moved.add(node));
    if (target.ancestors({ includeSelf: true }).find((x) => moved.has(x)))
      return;
    range.move(target, pick(POSITIONS));
  } else if (kind === 13) pick(nodes).replace(newNode(doc, random));
  else if (kind === 14) {
    // A cut and a paste.
    const node = pick(nodes);
    node.delete();
    doc.root.append(node);
  } else {
    const node = pick(nodes);
    if (!node.is(Paragraph)) return;
    if (random(2) === 0) node.state.bold.set((bold) => !bold);
    else node.state.title.set(pick(["", "one", "two"]));
  }
}

/**
 * Random steps from `seed`, of one to three edits, then undone and redone. A
 * quarter of the seeds saves and loads the document before the undos, and
 * another one has all the edits as one step of the undo. Another replica gets
 * each batch, and ends with the same document.
 */
function randomSteps(seed: number, isCrdt: boolean) {
  const random = randomBelow(seed);
  const isOneStep = seed % 4 === 3;
  let doc = authorDoc(isCrdt, isOneStep ? Infinity : 0);
  doc.forceCommit();
  const replica = reloaded(doc, isCrdt);
  const follow = () =>
    doc.onChange(({ operations }) => replica.applyOperations(operations));
  follow();
  const states = [seen(doc.root)];
  let steps = 0;
  doc.undoManager.onPush(() => steps++);
  for (let step = 0; step < 6; step++) {
    const before = steps;
    for (let i = random(3); i >= 0; i--) edit(doc, random);
    doc.forceCommit();
    // Edits that change nothing are no step.
    if (steps > before) states.push(seen(doc.root));
  }
  if (isOneStep) states.splice(1, states.length - 2);
  if (seed % 4 === 2) {
    doc = reloaded(doc, isCrdt);
    follow();
  }
  expectEveryState(doc, states, `seed ${seed}`);
  replica.forceCommit();
  expect(replica.toJSON(), `seed ${seed}`).toStrictEqual(doc.toJSON());
}

// CI runs 400 seeds; a big run is `SEEDS=50000` (see `seedCount`).
describe.each(modes)("random steps of one person in %s", (_, isCrdt) => {
  const seeds = seedCount(400);
  const starts = Array.from(
    { length: Math.ceil(seeds / 400) },
    (_, i) => i * 400,
  );
  test.each(starts)(
    "are undone and redone one by one, seeds from %i",
    { timeout: seedTimeout(6000) },
    (from) => {
      const to = Math.min(from + 400, seeds);
      for (let seed = from; seed < to; seed++) randomSteps(seed, isCrdt);
    },
  );
});
