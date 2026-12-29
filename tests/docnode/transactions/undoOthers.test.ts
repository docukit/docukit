import {
  defineNode,
  Doc,
  type DocNode,
  type NodeIdGenerator,
  type Operations,
  string,
  text,
} from "@docukit/docnode";
import { describe, expect, test } from "vitest";
import { customIds, testMode } from "../../utils/mode.js";
import { randomBelow } from "../../utils/random.js";
import { seedCount, seedTimeout } from "../../utils/seeds.js";

// An undo of a step that inserted nodes deletes what the step inserted, and not
// what others put in those nodes since then.

const Line = defineNode({ type: "line", state: { body: text() } });
const Table = defineNode({ type: "table", state: { title: string("") } });
const Cell = defineNode({ type: "cell", state: {} });

const ID = "01kcfhzz66v3393xhggx6aeb6t";
const undoManager = { maxUndoSteps: 100, mergeInterval: 0 };

/** Two replicas online: each gets the edits of the other at once. */
async function pair(
  options: Partial<typeof undoManager> = {},
  nodeIdGenerator?: NodeIdGenerator,
) {
  const config = {
    type: "root",
    id: ID,
    extensions: [{ nodes: [Line, Table, Cell] }],
    undoManager: { ...undoManager, ...options },
    ...(nodeIdGenerator && { nodeIdGenerator }),
  };
  const ana = new Doc({ ...config, mode: testMode() });
  const bob = new Doc({ ...config, mode: testMode() });
  // The first edit of a new document, in the same microtask, is not undoable.
  await Promise.resolve();
  let isReceiving = false;
  const send = (from: Doc, to: Doc) =>
    from.onChange(({ operations }) => {
      if (isReceiving) return;
      isReceiving = true;
      to.applyOperations(operations, { skipUndo: true });
      isReceiving = false;
    });
  send(ana, bob);
  send(bob, ana);
  return { ana, bob };
}

/** Adds a line with `letters` at the end of `parent`. */
function addLine(parent: DocNode, letters = "") {
  const line = parent.doc.createNode(Line);
  line.state.body.insert(0, letters);
  parent.append(line);
}

function linesOf(doc: Doc) {
  const lines: DocNode<typeof Line>[] = [];
  doc.root.descendants().forEach((node) => {
    if (node.is(Line)) lines.push(node);
  });
  return lines;
}

const lineAt = (doc: Doc, index: number) => linesOf(doc)[index]!;

/** Types `letters` at `index` of a line, at its end without it. */
const type = (doc: Doc, line: number, letters: string, index?: number) => {
  const { body } = lineAt(doc, line).state;
  body.insert(index ?? body.length, letters);
  doc.forceCommit();
};

/** Moves the letters from `index` of the first line to a new one after it. */
function enter(doc: Doc, index: number) {
  const line = lineAt(doc, 0);
  const { body } = line.state;
  const next = doc.createNode(Line);
  line.insertAfter(next);
  body.moveTo(index, body.length - index, next.state.body, 0);
  doc.forceCommit();
}

/** The text of a line, and `type(…)` with what is in it for the other nodes. */
function show(node: DocNode): string {
  if (node.is(Line)) return node.state.body.get();
  const children: string[] = [];
  node.children().forEach((child) => children.push(show(child)));
  return `${node.type}(${children.join(" | ")})`;
}

/** What both show, which is the same. */
function shown({ ana, bob }: { ana: Doc; bob: Doc }) {
  expect(ana.toJSON()).toStrictEqual(bob.toJSON());
  return show(ana.root);
}

describe("the undo of a step that others edited in", () => {
  test("keeps what they typed in a new line, and its redo brings the rest back", async () => {
    const docs = await pair();
    const { ana, bob } = docs;
    addLine(ana.root, "hello");
    ana.forceCommit();
    type(bob, 0, " bob");
    type(bob, 0, "B", 2);
    ana.undoManager.undo();
    expect(shown(docs)).toBe("root(B bob)");
    ana.undoManager.redo();
    expect(shown(docs)).toBe("root(heBllo bob)");
    ana.undoManager.undo();
    expect(shown(docs)).toBe("root(B bob)");
  });

  test("deletes the line if nothing of others is left in it", async () => {
    const docs = await pair();
    const { ana, bob } = docs;
    addLine(ana.root, "hello");
    ana.forceCommit();
    type(bob, 0, " bob");
    bob.undoManager.undo();
    ana.undoManager.undo();
    expect(shown(docs)).toBe("root()");
    ana.undoManager.redo();
    expect(shown(docs)).toBe("root(hello)");
  });

  test("keeps what they typed in an empty line", async () => {
    const docs = await pair();
    const { ana, bob } = docs;
    addLine(ana.root);
    ana.forceCommit();
    type(bob, 0, "bob");
    ana.undoManager.undo();
    expect(shown(docs)).toBe("root(bob)");
  });

  test("keeps only the lines that they edited, and the ones that they added", async () => {
    const docs = await pair();
    const { ana, bob } = docs;
    for (const letters of ["a", "b", "c", "d", "e"]) addLine(ana.root, letters);
    ana.forceCommit();
    type(bob, 2, "!");
    const added = bob.createNode(Line);
    added.state.body.insert(0, "bob");
    lineAt(bob, 0).insertAfter(added);
    bob.forceCommit();
    ana.undoManager.undo();
    expect(shown(docs)).toBe("root(bob | !)");
    ana.undoManager.redo();
    expect(shown(docs)).toContain("c!");
  });

  test("keeps the cells of a table that they typed in", async () => {
    const docs = await pair();
    const { ana, bob } = docs;
    const table = ana.createNode(Table);
    ana.root.append(table);
    for (const letters of ["a", "b"]) {
      const cell = ana.createNode(Cell);
      table.append(cell);
      addLine(cell, letters);
    }
    ana.forceCommit();
    type(bob, 1, "ob");
    ana.undoManager.undo();
    expect(shown(docs)).toBe("root(table(cell() | cell(ob)))");
  });

  test("deletes what was typed in the line, in the same step and in others", async () => {
    const docs = await pair({ mergeInterval: 1000 });
    const { ana, bob } = docs;
    addLine(ana.root, "a");
    ana.forceCommit();
    type(ana, 0, "b");
    addLine(ana.root, "c");
    ana.forceCommit();
    type(bob, 0, "!");
    ana.undoManager.undo();
    expect(shown(docs)).toBe("root(!)");
    expect(ana.undoManager.canUndo()).toBe(false);
  });

  test("keeps what they typed after the letters that it moved to a new line", async () => {
    const docs = await pair();
    const { ana, bob } = docs;
    addLine(ana.root, "one two");
    ana.forceCommit();
    enter(ana, 3);
    type(bob, 1, " bob");
    ana.undoManager.undo();
    expect(shown(docs)).toBe("root(one two bob)");
  });

  test("a redo of a delete keeps what they typed since the undo", async () => {
    const docs = await pair();
    const { ana, bob } = docs;
    addLine(bob.root, "bob");
    bob.forceCommit();
    lineAt(ana, 0).delete();
    ana.forceCommit();
    ana.undoManager.undo();
    ana.undoManager.redo();
    expect(shown(docs)).toBe("root()");
    ana.undoManager.undo();
    type(bob, 0, "!");
    ana.undoManager.redo();
    expect(shown(docs)).toBe("root(!)");
  });

  test("keeps what they typed between the letters that it typed", async () => {
    const docs = await pair();
    const { ana, bob } = docs;
    addLine(ana.root, "[]");
    ana.forceCommit();
    type(ana, 0, "hello", 1);
    type(bob, 0, "bob", 3);
    ana.undoManager.undo();
    expect(shown(docs)).toBe("root([bob])");
  });

  test("leaves the letters that they joined with others where they are", async () => {
    const docs = await pair();
    const { ana, bob } = docs;
    addLine(ana.root, "one two");
    ana.forceCommit();
    enter(ana, 3);
    // Backspace at the start of the new line, but the first line goes.
    const [first, next] = [lineAt(bob, 0), lineAt(bob, 1)];
    first.state.body.moveTo(0, 3, next.state.body, 0);
    first.delete();
    bob.forceCommit();
    ana.undoManager.undo();
    expect(shown(docs)).toBe("root(one two)");
  });

  test.runIf(customIds)("works with ids of a custom generator", async () => {
    let made = 0;
    const docs = await pair(
      {},
      {
        generate: () => `id-${made++}`,
        validate: (id) => id.startsWith("id-") || id === ID,
        allNodes: true,
      },
    );
    const { ana, bob } = docs;
    addLine(ana.root, "a");
    addLine(ana.root, "b");
    ana.forceCommit();
    type(bob, 1, "ob");
    ana.undoManager.undo();
    expect(shown(docs)).toBe("root(ob)");
  });

  test("keeps what they typed in the line of an Enter, without the letters that went there nor the line that they were in", async () => {
    const docs = await pair();
    const { ana, bob } = docs;
    addLine(bob.root, "ab");
    bob.forceCommit();
    enter(ana, 1);
    lineAt(bob, 1).state.body.set("B");
    lineAt(bob, 0).delete();
    bob.forceCommit();
    ana.undoManager.undo();
    expect(shown(docs)).toBe("root(B)");
  });

  test.each(["first", "last"])(
    "takes out what it typed in another line, with the new line %s",
    async (place) => {
      const docs = await pair();
      const { ana, bob } = docs;
      addLine(bob.root, "abc");
      bob.forceCommit();
      if (place === "first") addLine(ana.root);
      lineAt(ana, 0).state.body.insert(3, "xyz");
      if (place === "last") addLine(ana.root);
      ana.forceCommit();
      type(bob, 1, "B");
      ana.undoManager.undo();
      expect(shown(docs)).toBe("root(abc | B)");
      ana.undoManager.redo();
      expect(shown(docs)).toBe("root(abcxyz | B)");
    },
  );

  test("a redo keeps what they typed in a line that the undo only moved", async () => {
    const docs = await pair();
    const { ana, bob } = docs;
    const table = bob.createNode(Table);
    bob.root.append(table);
    addLine(table, "a");
    addLine(table);
    bob.forceCommit();
    lineAt(ana, 1).move(ana.root, "append");
    ana.root.first!.delete();
    ana.forceCommit();
    type(bob, 0, "B");
    ana.undoManager.undo();
    // Bob joins the two lines.
    lineAt(bob, 1).state.body.moveTo(0, 1, lineAt(bob, 0).state.body, 1);
    lineAt(bob, 1).delete();
    bob.forceCommit();
    expect(shown(docs)).toBe("root(table(aB))");
    ana.undoManager.redo();
    expect(shown(docs)).toBe("root(table(B))");
  });

  test.runIf(customIds).each(["id-", "id."])(
    "works without texts, with ids like %s0",
    (prefix) => {
      let made = 0;
      const doc = new Doc({
        type: "root",
        mode: testMode(),
        extensions: [{ nodes: [Table, Cell] }],
        undoManager,
        nodeIdGenerator: {
          generate: () => `${prefix}${made++}`,
          validate: () => true,
          allNodes: true,
        },
      });
      doc.forceCommit(() => undefined, {});
      doc.root.append(doc.createNode(Table), doc.createNode(Table));
      doc.forceCommit();
      doc.forceCommit(() => doc.root.last!.append(doc.createNode(Cell)), {
        skipUndo: true,
      });
      doc.undoManager.undo();
      expect(show(doc.root)).toBe("root(table(cell()))");
      // With the ids of a document that takes them from its session.
      const history = doc.undoManager.exportHistory();
      doc.undoManager.importHistory({
        ...history,
        redoStack: history.redoStack.map((item) => ({
          ...item,
          made: [["session.1", 2]],
        })),
      });
      doc.undoManager.redo();
      expect(show(doc.root)).toBe("root(table() | table(cell()))");
    },
  );

  describe.runIf(customIds)("with a node that has the id of a letter", () => {
    /** Two replicas, and what sets the id of the next nodes. */
    async function named() {
      let id = "first";
      const docs = await pair(
        {},
        { generate: () => id, validate: () => true, allNodes: true },
      );
      return { docs, setId: (next: string) => (id = next) };
    }

    test("keeps their node", async () => {
      const { docs, setId } = await named();
      const { ana, bob } = docs;
      addLine(ana.root, "a");
      ana.forceCommit();
      setId(lineAt(bob, 0).state.body.idAt(0));
      lineAt(bob, 0).append(bob.createNode(Cell));
      bob.forceCommit();
      ana.undoManager.undo();
      expect(shown(docs)).toBe("root()");
      expect(ana.root.first?.first?.is(Cell)).toBe(true);
    });

    test("keeps their letter", async () => {
      const { docs, setId } = await named();
      const { ana, bob } = docs;
      addLine(bob.root, "B");
      bob.forceCommit();
      setId(lineAt(bob, 0).state.body.idAt(0));
      addLine(ana.root);
      ana.forceCommit();
      lineAt(bob, 0).state.body.moveTo(0, 1, lineAt(bob, 1).state.body, 0);
      bob.forceCommit();
      ana.undoManager.undo();
      expect(shown(docs)).toBe("root( | B)");
    });
  });

  test("deletes all that is in the line, with a history that does not say what it made", async () => {
    const docs = await pair({ mergeInterval: 1e6 });
    const { ana, bob } = docs;
    addLine(ana.root, "a");
    ana.forceCommit();
    const { undoStack, ...history } = ana.undoManager.exportHistory();
    ana.undoManager.importHistory({
      ...history,
      undoStack: undoStack.map(({ operations, meta }) => ({
        operations,
        meta,
      })),
    });
    type(ana, 0, "b");
    type(bob, 0, "bob");
    ana.undoManager.undo();
    expect(shown(docs)).toBe("root()");
  });

  test("works with a history that goes to another document", async () => {
    const { ana, bob } = await pair();
    addLine(ana.root, "hello");
    ana.forceCommit();
    type(bob, 0, " bob");
    const history: unknown = JSON.parse(
      JSON.stringify(ana.undoManager.exportHistory()),
    );
    const next = Doc.fromJSON(
      {
        type: "root",
        id: ana.root.id,
        mode: testMode(),
        extensions: [{ nodes: [Line, Table, Cell] }],
        undoManager,
      },
      ana.toJSON(),
    );
    next.undoManager.importHistory(history);
    const sent: Operations[] = [];
    next.onChange(({ operations }) => sent.push(operations));
    next.undoManager.undo();
    for (const operations of sent) bob.applyOperations(operations);
    expect(shown({ ana: next, bob })).toBe("root( bob)");
  });
});

/** The letters of Bob in the document. */
const byBob = (doc: Doc) => [...show(doc.root).replace(/[^A-Z0-9]/g, "")];

/**
 * Random edits of two people online, from `seed`: Ana types in lower case and
 * Bob in upper case, and no undo of Ana takes out a letter of Bob.
 */
async function randomUndos(seed: number) {
  const random = randomBelow(seed);
  const docs = await pair();
  const { ana, bob } = docs;
  addLine(bob.root, "0123");
  addLine(bob.root, "456789");
  bob.forceCommit();
  const undo = () => {
    const before = byBob(ana);
    ana.undoManager.undo();
    const now = byBob(ana);
    // The undo of a delete brings letters back.
    for (const letter of before) {
      const at = now.indexOf(letter);
      expect(at, `seed ${seed}: ${letter} is lost`).not.toBe(-1);
      now.splice(at, 1);
    }
  };
  for (let step = 0; step < 14; step++) {
    const isBob = random(2) === 1;
    const doc = isBob ? bob : ana;
    const lines = linesOf(doc);
    const line = lines[random(lines.length)];
    const { body } = line?.state ?? {};
    const word = (isBob ? "BOB" : "ana").slice(random(3));
    const kind = random(isBob ? 5 : 8);
    if (kind === 0 || !line || !body) {
      addLine(doc.root, word);
      addLine(doc.root, word);
    } else if (kind === 1) {
      const table = doc.createNode(Table);
      line.insertAfter(table);
      addLine(table, word);
      addLine(table);
    } else if (kind === 2) body.insert(random(body.length + 1), word);
    else if (kind === 3 && body.length > 0) {
      const next = doc.createNode(Line);
      line.insertAfter(next);
      const at = random(body.length);
      body.moveTo(at, body.length - at, next.state.body, 0);
    } else if (kind === 4) {
      const into = lines[random(lines.length)]!;
      if (into === line) continue;
      if (body.length > 0)
        body.moveTo(0, body.length, into.state.body, into.state.body.length);
      line.delete();
    } else if (kind === 5) line.delete();
    else undo();
    doc.forceCommit();
  }
  while (ana.undoManager.canUndo()) undo();
  while (ana.undoManager.canRedo()) ana.undoManager.redo();
  shown(docs);
}

// CI runs 200 seeds; a big run is `SEEDS=20000` (see `seedCount`).
test(
  "random undos keep the letters of others",
  { timeout: seedTimeout(6000) },
  async () => {
    for (let seed = 0; seed < seedCount(200); seed++) await randomUndos(seed);
  },
);
