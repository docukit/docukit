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
  connect(ana, bob);
  return { ana, bob };
}

/** Each one gets the edits of the other at once. */
function connect(ana: Doc, bob: Doc) {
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
}

/**
 * A new document in the place of `doc`, whose last step goes on, as DocSync
 * makes one each time that it gets edits of others while someone types.
 */
async function replace(doc: Doc, mergeInterval = 1e6) {
  const next = Doc.fromJSON(
    {
      type: "root",
      id: doc.root.id,
      mode: testMode(),
      extensions: [{ nodes: [Line, Table, Cell] }],
      undoManager: { ...undoManager, mergeInterval },
    },
    doc.toJSON(),
  );
  next.undoManager.importHistory(doc.undoManager.exportHistory());
  await Promise.resolve();
  return next;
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

/** Backspace at the start of the second line, but the first line goes. */
function joinDown(doc: Doc) {
  const [first, next] = [lineAt(doc, 0), lineAt(doc, 1)];
  const { body } = first.state;
  body.moveTo(0, body.length, next.state.body, 0);
  first.delete();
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

  // A redo does the step again, with what is there now.
  test("a redo of a delete also deletes what they typed since the undo", async () => {
    const docs = await pair();
    const { ana, bob } = docs;
    addLine(bob.root, "bob");
    bob.forceCommit();
    lineAt(ana, 0).delete();
    ana.forceCommit();
    ana.undoManager.undo();
    type(bob, 0, "!");
    ana.undoManager.redo();
    expect(shown(docs)).toBe("root()");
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

  test("leaves its older letters that they moved to the new line", async () => {
    const docs = await pair();
    const { ana, bob } = docs;
    addLine(ana.root, "one two");
    ana.forceCommit();
    enter(ana, 3);
    joinDown(bob);
    ana.undoManager.undo();
    expect(shown(docs)).toBe("root(one two)");
  });

  test("takes out a line that was made before the step", async () => {
    const docs = await pair({ mergeInterval: 1e6 });
    const { ana } = docs;
    const line = ana.createNode(Line);
    addLine(ana.root, "a");
    ana.forceCommit();
    ana.root.append(line);
    ana.forceCommit();
    expect(shown(docs)).toBe("root(a | )");
    ana.undoManager.undo();
    expect(shown(docs)).toBe("root()");
  });

  // Those ids do not say who made the node.
  test.runIf(customIds)(
    "deletes all that is in the line, with ids of a custom generator",
    async () => {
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
      ana.forceCommit();
      type(bob, 0, "bob");
      ana.undoManager.undo();
      expect(shown(docs)).toBe("root()");
      // The ones of the letters do.
      addLine(ana.root, "[]");
      ana.forceCommit();
      type(ana, 0, "hello", 1);
      type(bob, 0, "bob", 3);
      ana.undoManager.undo();
      expect(shown(docs)).toBe("root([bob])");
    },
  );

  test.runIf(customIds)(
    "takes out its nodes, with ids of a custom generator and no texts",
    async () => {
      let made = 0;
      const doc = new Doc({
        type: "root",
        id: ID,
        mode: testMode(),
        extensions: [{ nodes: [Cell] }],
        nodeIdGenerator: {
          generate: () => `id-${made++}`,
          validate: (id) => id.startsWith("id-") || id === ID,
          allNodes: true,
        },
        undoManager,
      });
      await Promise.resolve();
      doc.root.append(doc.createNode(Cell));
      doc.forceCommit();
      expect(show(doc.root)).toBe("root(cell())");
      doc.undoManager.undo();
      expect(show(doc.root)).toBe("root()");
    },
  );

  // As in a document whose nodes were made before with other ids.
  test.runIf(customIds)(
    "takes out a line with an id of a custom generator that it put back",
    () => {
      const old = new Doc({
        type: "root",
        id: ID,
        mode: testMode(),
        extensions: [{ nodes: [Line] }],
        nodeIdGenerator: {
          generate: () => "old-id",
          validate: () => true,
          allNodes: true,
        },
      });
      addLine(old.root, "a");
      old.forceCommit();
      const doc = Doc.fromJSON(
        {
          type: "root",
          id: ID,
          mode: testMode(),
          extensions: [{ nodes: [Line] }],
          undoManager,
        },
        old.toJSON(),
      );
      doc.forceCommit();
      const line = lineAt(doc, 0);
      line.delete();
      doc.forceCommit();
      doc.root.append(line);
      doc.forceCommit();
      doc.undoManager.undo();
      expect(show(doc.root)).toBe("root()");
      doc.undoManager.undo();
      expect(show(doc.root)).toBe("root(a)");
    },
  );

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

  test("takes out the new letters that it moved next to the ones of an Enter", async () => {
    const docs = await pair();
    const { ana } = docs;
    addLine(ana.root, "abcd");
    ana.forceCommit();
    const [line, next, extra] = [
      lineAt(ana, 0),
      ana.createNode(Line),
      ana.createNode(Line),
    ];
    line.insertAfter(next);
    line.state.body.moveTo(2, 2, next.state.body, 0);
    extra.state.body.insert(0, "XY");
    ana.root.append(extra);
    extra.state.body.moveTo(0, 1, next.state.body, 2);
    ana.forceCommit();
    expect(shown(docs)).toBe("root(ab | cdX | Y)");
    ana.undoManager.undo();
    expect(shown(docs)).toBe("root(abcd)");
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

  describe("in a step that goes on in other documents", () => {
    test("deletes all that is in the line, with a history without `starts`", async () => {
      const { ana } = await pair();
      addLine(ana.root, "a");
      ana.forceCommit();
      const next = await replace(ana);
      const history = next.undoManager.exportHistory();
      for (const step of history.undoStack) delete step.starts;
      next.undoManager.importHistory(history);
      addLine(next.root, "b");
      next.forceCommit();
      next.undoManager.undo();
      expect(show(next.root)).toBe("root()");
    });

    test("takes out all of it, also after a redo", async () => {
      const { ana } = await pair();
      addLine(ana.root, "[]");
      ana.forceCommit();
      addLine(ana.root, "a");
      type(ana, 0, "a", 1);
      const second = await replace(ana);
      type(second, 0, "b", 2);
      type(second, 1, "b");
      addLine(second.root, "b");
      second.forceCommit();
      const third = await replace(second);
      type(third, 0, "c", 3);
      type(third, 1, "c");
      addLine(third.root, "c");
      third.forceCommit();
      const last = await replace(third);
      for (let i = 0; i < 3; i++) {
        expect(show(last.root)).toBe("root([abc] | abc | b | c)");
        last.undoManager.undo();
        expect(show(last.root)).toBe("root([])");
        last.undoManager.redo();
      }
    });

    test("leaves its older letters that others moved to the new line", async () => {
      const { ana, bob } = await pair();
      addLine(ana.root, "one two");
      ana.forceCommit();
      enter(ana, 3);
      const next = await replace(ana);
      connect(next, bob);
      type(next, 1, "a");
      joinDown(bob);
      expect(shown({ ana: next, bob })).toBe("root(one twoa)");
      next.undoManager.undo();
      expect(shown({ ana: next, bob })).toBe("root(one two)");
    });
  });

  test("leaves a line that it moved out of a table that they deleted", async () => {
    const docs = await pair();
    const { ana, bob } = docs;
    const table = bob.createNode(Table);
    bob.root.append(table);
    addLine(table, "a");
    addLine(bob.root, "b");
    bob.forceCommit();
    lineAt(ana, 0).move(ana.root, "append");
    ana.forceCommit();
    type(bob, 1, "BOB");
    table.delete();
    bob.forceCommit();
    ana.undoManager.undo();
    expect(shown(docs)).toBe("root(b | aBOB)");
  });

  test.each([
    [0, "root(a | b | cBOB)"],
    [1, "root(a | b | cBOB)"],
    [2, "root(a | bBOB | c)"],
  ])(
    "leaves the lines that it moved out of a table that they deleted, with line %i that it deleted",
    async (deleted, expected) => {
      const docs = await pair();
      const { ana, bob } = docs;
      const table = bob.createNode(Table);
      bob.root.append(table);
      for (const letters of ["a", "b", "c"]) addLine(table, letters);
      bob.forceCommit();
      const lines = linesOf(ana);
      lines[0]!.to(lines[2]!).move(ana.root, "append");
      lines[deleted]!.delete();
      ana.forceCommit();
      type(bob, 1, "BOB");
      table.delete();
      bob.forceCommit();
      ana.undoManager.undo();
      expect(shown(docs)).toBe(expected);
    },
  );

  test("leaves the letters of a line that was in a table that they deleted", async () => {
    const docs = await pair();
    const { ana, bob } = docs;
    addLine(bob.root, "a");
    const table = bob.createNode(Table);
    bob.root.append(table);
    addLine(table, "b");
    bob.forceCommit();
    const [line, inTable] = [lineAt(ana, 0), lineAt(ana, 1)];
    inTable.state.body.moveTo(0, 1, line.state.body, 1);
    inTable.delete();
    ana.forceCommit();
    table.delete();
    bob.forceCommit();
    ana.undoManager.undo();
    expect(shown(docs)).toBe("root(ab)");
  });

  test("a redo leaves a line that it moved into a table that they deleted", async () => {
    const docs = await pair();
    const { ana, bob } = docs;
    const table = bob.createNode(Table);
    bob.root.append(table);
    addLine(bob.root, "a");
    bob.forceCommit();
    lineAt(ana, 0).move(ana.root.first!, "append");
    ana.forceCommit();
    ana.undoManager.undo();
    type(bob, 0, "BOB");
    table.delete();
    bob.forceCommit();
    ana.undoManager.redo();
    expect(shown(docs)).toBe("root(aBOB)");
  });

  test("a redo deletes a line that the step moved into a table and deleted with it", async () => {
    const docs = await pair();
    const { ana } = docs;
    addLine(ana.root, "a");
    const table = ana.createNode(Table);
    ana.root.append(table);
    ana.forceCommit();
    const inner = ana.createNode(Table);
    table.append(inner);
    lineAt(ana, 0).move(inner, "append");
    table.delete();
    ana.forceCommit();
    for (let i = 0; i < 2; i++) {
      ana.undoManager.undo();
      expect(shown(docs)).toBe("root(a | table())");
      ana.undoManager.redo();
      expect(shown(docs)).toBe("root()");
    }
  });

  // The letters of a line that comes back are of two people.
  test.each([
    ["the same step", false],
    ["another step", true],
  ])("puts back a line that was deleted in %s", async (_, isOther) => {
    const docs = await pair();
    const { ana, bob } = docs;
    addLine(bob.root, "foo");
    addLine(bob.root, "bar");
    bob.forceCommit();
    type(ana, 0, "X");
    const line = lineAt(ana, 0);
    line.delete();
    if (isOther) ana.forceCommit();
    ana.root.append(line);
    ana.forceCommit();
    expect(shown(docs)).toBe("root(bar | fooX)");
    ana.undoManager.undo();
    if (isOther) {
      expect(shown(docs)).toBe("root(bar)");
      ana.undoManager.undo();
    }
    expect(shown(docs)).toBe("root(fooX | bar)");
  });
});

/** The ids of the letters in the document. */
function lettersOf(doc: Doc) {
  const ids = new Set<string>();
  for (const { state } of linesOf(doc))
    for (let i = 0; i < state.body.length; i++) ids.add(state.body.idAt(i));
  return ids;
}

/** A random edit of `doc`, of one of the first `kinds`. */
function randomEdit(
  doc: Doc,
  random: (below: number) => number,
  word: string,
  kinds: number,
) {
  const lines = linesOf(doc);
  const line = lines[random(lines.length)];
  const { body } = line?.state ?? {};
  const kind = random(kinds);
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
    if (into === line) return;
    if (body.length > 0)
      body.moveTo(0, body.length, into.state.body, into.state.body.length);
    line.delete();
  } else if (kind === 5) {
    // Also into a table, out of it, or with its table.
    const target = lines[random(lines.length)]!;
    if (target !== line) line.move(target, "after");
  } else if (kind === 6) {
    const { parent } = line;
    if (parent?.is(Table)) parent.delete();
  } else if (kind >= 7) {
    line.delete();
    if (kind === 8) doc.root.append(line);
  }
  doc.forceCommit();
}

/**
 * Random edits of two people online, from `seed`: an undo of Ana takes out only
 * letters that its step inserted, or the ones after it that she undid too, and not
 * the older ones nor the ones of Bob. Without Bob, it leaves what there was
 * before the step, and a redo what there was after it. As a DocSync client does,
 * the document of Ana is replaced, also in the middle of a step.
 */
async function randomUndos(seed: number, hasBob: boolean) {
  const random = randomBelow(seed);
  const docs = await pair();
  const { bob } = docs;
  addLine(bob.root, "0123");
  addLine(bob.root, "456789");
  bob.forceCommit();
  type Step = { made: Set<string>; before: string; after: string };
  const steps: Step[] = [];
  const redos: Step[] = [];
  /** The letters of the steps that she undid: others can have moved them. */
  const undone = new Set<string>();
  const undo = () => {
    const { ana } = docs;
    if (!ana.undoManager.canUndo()) return;
    const step = steps.pop()!;
    for (const id of step.made) undone.add(id);
    const before = lettersOf(ana);
    ana.undoManager.undo();
    // One that changes nothing, as others deleted all of it, has no redo.
    if (ana.undoManager["_redoStack"].length > redos.length) redos.push(step);
    const now = lettersOf(ana);
    for (const id of before)
      if (!now.has(id))
        expect(undone.has(id), `seed ${seed}: ${id} is lost`).toBe(true);
    if (!hasBob) expect(show(ana.root), `seed ${seed}`).toBe(step.before);
  };
  const redo = () => {
    const { ana } = docs;
    if (!ana.undoManager.canRedo()) return;
    const step = redos.pop()!;
    ana.undoManager.redo();
    if (ana.undoManager["_undoStack"].length > steps.length) steps.push(step);
    if (!hasBob) expect(show(ana.root), `seed ${seed}`).toBe(step.after);
  };
  for (let i = 0; i < 14; i++) {
    if (random(6) === 0) {
      docs.ana = await replace(docs.ana, random(2) * 1e6);
      connect(docs.ana, bob);
    }
    const { ana } = docs;
    const kind = random(6);
    if (kind === 0) undo();
    else if (kind === 1) redo();
    else if (kind > 3 && hasBob)
      randomEdit(bob, random, "BOB".slice(random(3)), 7);
    else {
      const [ids, before] = [lettersOf(ana), show(ana.root)];
      // The undo of a line that is deleted and put back takes out all that is in
      // it, also what others typed there since then.
      randomEdit(ana, random, "ana".slice(random(3)), hasBob ? 8 : 9);
      // An edit that changes nothing has no step, and one can go on with the last.
      const { length } = ana.undoManager["_undoStack"];
      if (length > steps.length)
        steps.push({ made: new Set(), before, after: "" });
      const step = steps.at(-1);
      if (step) step.after = show(ana.root);
      for (const id of lettersOf(ana)) if (!ids.has(id)) step!.made.add(id);
      if (!ana.undoManager.canRedo()) redos.length = 0;
    }
  }
  while (docs.ana.undoManager.canUndo()) undo();
  while (docs.ana.undoManager.canRedo()) redo();
  shown(docs);
}

// CI runs 200 seeds; a big run is `SEEDS=20000` (see `seedCount`).
test.each([
  ["take out only what their step inserted", true],
  ["leave what there was before, without others", false],
])("random undos %s", { timeout: seedTimeout(6000) }, async (_, hasBob) => {
  for (let seed = 0; seed < seedCount(200); seed++)
    await randomUndos(seed, hasBob);
});
