import {
  Doc,
  type DocNode,
  type Operations,
  boolean,
  defineNode,
  text,
  crdt,
} from "@docukit/docnode";
import {
  type Desc,
  type Loss,
  type Op,
  type Shape,
  Replica,
  lossesOf,
  resolve,
} from "./model.js";

// The same edits as the model's, made with DocNode without a server.

/** A paragraph: it holds text nodes. */
const Para = defineNode({ type: "para", state: {} });

/** A text node: letters, bold or not. */
const Run = defineNode({
  type: "run",
  state: { text: text(), bold: boolean(false) },
});

const config = {
  type: "root",
  extensions: [{ nodes: [Para, Run] }],
  undoManager: { maxUndoSteps: 50, mergeInterval: 0 },
};

type ParaNode = DocNode<typeof Para>;
type RunNode = DocNode<typeof Run>;

/** The paragraphs of `doc`, in order. */
function parasOf(doc: Doc) {
  const out: ParaNode[] = [];
  doc.root.children().forEach((node) => {
    if (node.is(Para)) out.push(node);
  });
  return out;
}

/** The text nodes of `para`, in order. */
function runsOf(para: ParaNode) {
  const out: RunNode[] = [];
  para.children().forEach((node) => {
    if (node.is(Run)) out.push(node);
  });
  return out;
}

/** Each paragraph as its texts: `*` marks a bold one (as the model's `show`). */
export const show = (doc: Doc) =>
  parasOf(doc).map((p) =>
    runsOf(p).map(
      (r) => `${r.state.bold.get() ? "*" : ""}${r.state.text.get()}`,
    ),
  );

/** A paragraph with a text node of `value`, at the end of `doc`. */
function addParagraph(doc: Doc, value: string) {
  const para = doc.createNode(Para);
  const run = doc.createNode(Run);
  doc.root.append(para);
  para.append(run);
  run.state.text.insert(0, value);
}

/** Moves the letters [i, j) of `from` to the end of `to`. */
function moveLetters(from: RunNode, i: number, j: number, to: RunNode) {
  if (i < j)
    from.state.text.moveTo(i, j - i, to.state.text, to.state.text.length);
}

/** Makes the edit `d` in `doc`, as the model makes it. */
function edit(doc: Doc, d: Desc) {
  const ps = parasOf(doc);
  const p = "p" in d ? ps[d.p]! : undefined;
  const t = "t" in d ? runsOf(p!)[d.t]! : undefined;
  const length = t?.state.text.length ?? 0;
  switch (d.k) {
    case "type":
      return t!.state.text.insert(d.at, d.text);
    case "delL":
      return t!.state.text.delete(d.i, d.j - d.i);
    case "bold": {
      const was = t!.state.bold.get();
      let mid = t!;
      if (d.i > 0) t!.insertAfter((mid = doc.createNode(Run)));
      let end: RunNode | undefined;
      if (d.j < length) mid.insertAfter((end = doc.createNode(Run)));
      if (end) moveLetters(t!, d.j, length, end);
      if (d.i > 0) moveLetters(t!, d.i, d.j, mid);
      if (end) end.state.bold.set(was);
      return mid.state.bold.set(!was);
    }
    case "enter": {
      const runs = runsOf(p!);
      const rest = runs.slice(runs.indexOf(t!) + 1);
      const q = doc.createNode(Para);
      p!.insertAfter(q);
      // At the start of a text node, Enter moves the node itself.
      if (d.at === 0) return t!.to(runs.at(-1)!).move(q, "append");
      const u = doc.createNode(Run);
      q.append(u);
      moveLetters(t!, d.at, length, u);
      if (t!.state.bold.get()) u.state.bold.set(true);
      if (rest[0]) rest[0].to(rest.at(-1)!).move(q, "append");
      return;
    }
    case "back": {
      const [l, j] = [ps[d.p - 1]!, p!];
      let last = runsOf(l).at(-1);
      for (const r of runsOf(j)) {
        if (last?.state.bold.get() === r.state.bold.get())
          moveLetters(r, 0, r.state.text.length, last);
        else last = r;
        r.move(l, "append");
      }
      return j.delete();
    }
    case "del":
      return p!.delete();
    case "move": {
      const left = ps.filter((x) => x !== p)[d.to];
      return left ? p!.move(left, "after") : p!.move(doc.root, "prepend");
    }
    case "mvL":
      return moveLetters(t!, d.i, d.j, runsOf(ps[d.q]!).at(-1)!);
    case "mvN":
      return t!.move(ps[d.q]!, "append");
    case "undo":
      return doc.undoManager.undo();
    case "paste":
      for (const para of ps) para.delete();
      for (const value of d.paras) addParagraph(doc, value);
  }
}

/** The batches `doc` writes while `change` runs. */
function batchesOf(doc: Doc, change: () => void) {
  doc.forceCommit();
  const batches: Operations[] = [];
  const stop = doc.onChange(({ operations }) => batches.push(operations));
  change();
  doc.forceCommit();
  stop();
  return batches;
}

/** The random part of the next sessions (see `failuresOf`). */
let session = 0;

/** Runs `make` with sessions that sort by `order` (see `NodeIds.renew`). */
function withSession<T>(order: number, make: () => T) {
  session = order;
  return make();
}

/** A history: who made each edit, what they had received, and what. */
export type History = { base: string[]; shape: Shape; descs: Desc[] };

/** All permutations of `items`. */
function permutations<T>(items: T[]): T[][] {
  if (items.length <= 1) return [items];
  return items.flatMap((x, i) =>
    permutations([...items.slice(0, i), ...items.slice(i + 1)]).map((rest) => [
      x,
      ...rest,
    ]),
  );
}

/**
 * Plays each history in the model and in DocNode, and returns where they
 * differ: what each author sees before each edit, and what replicas that
 * get all the edits show, in every order, each edit sent twice (early ones
 * wait). DocNode's replicas must also hold the same full state, and no
 * letter that nobody removed may be lost, but in the accepted cases (see
 * `lossesOf`), which `lost` counts.
 */
export async function failuresOf(histories: Iterable<History>) {
  const lost = new Map<Loss, number>();
  // A fixed time and random part: sessions sort by `withSession` alone. Not
  // with spies of Vitest: they keep every call, and runs can be long.
  const { now } = Date;
  const getRandomValues = crypto.getRandomValues.bind(crypto);
  Date.now = () => 1_800_000_000_000;
  crypto.getRandomValues = (array) => {
    if (array instanceof Uint32Array) array.fill(session);
    return array;
  };
  const failed: string[] = [];
  let count = 0;
  try {
    for (const history of histories) {
      try {
        for (const loss of lossesOf(compare(history)).lost) {
          if (loss === "other") throw new Error("A letter is lost");
          lost.set(loss, (lost.get(loss) ?? 0) + 1);
        }
      } catch (error) {
        failed.push(`${JSON.stringify(history)}\n${String(error)}`);
      }
      // The commits each document left for later keep it until they run.
      if (++count % 100 === 0) await Promise.resolve();
    }
  } finally {
    Date.now = now;
    crypto.getRandomValues = getRandomValues;
  }
  return { failed, lost };
}

function compare({ base, shape, descs }: History) {
  const baseOp = new Replica(0).start(base);
  const server = withSession(100, () => new Doc({ ...config, mode: crdt() }));
  for (const value of base) addParagraph(server, value);
  server.forceCommit();
  const json = server.toJSON();
  const replica = (order: number) =>
    withSession(order, () => {
      const doc = Doc.fromJSON(
        { ...config, id: server.root.id, mode: crdt() },
        json,
      );
      doc.forceCommit();
      return doc;
    });
  // Each person has a document and a model replica for all their edits.
  const people = new Map<number, { doc: Doc; model: Replica }>();
  for (const { peer } of shape)
    if (!people.has(peer)) {
      const model = new Replica(peer);
      model.receive(baseOp);
      people.set(peer, { doc: replica(peer), model });
    }
  const ops: Op[] = [];
  const batches: Operations[][] = [];
  shape.forEach(({ peer, sees }, step) => {
    const { doc, model } = people.get(peer)!;
    for (const i of sees) {
      model.receive(ops[i]!);
      for (const batch of batches[i]!) doc.applyOperations(batch);
    }
    doc.forceCommit();
    const where = `step ${step}, before ${JSON.stringify(descs[step])}`;
    expectSame(show(doc), model.view().show(), where);
    const made = batchesOf(doc, () => edit(doc, descs[step]!));
    batches.push(made);
    // The rule only asks a clock to be new, and a turn to be higher than the ones
    // that its author saw: the model takes the ones that DocNode chose.
    const seen = model.turn;
    for (const [head] of made)
      if (head !== "") {
        model.clock = Math.max(model.clock, clockOf(head.split(/[,:]/)[0]!));
        model.turn = clockOf(head.split(":")[1] ?? head.split(",")[0]!) - 1;
      }
    const op = resolve(model, descs[step]!);
    if (!op) throw new Error(`The model cannot make step ${step}`);
    if (op.turn === 0) model.turn = seen;
    else if (op.turn <= seen)
      throw new Error(`Step ${step} has turn ${op.turn}, and saw ${seen}`);
    ops.push(op);
  });
  const want = new Replica(7);
  for (const op of [baseOp, ...ops]) want.receive(op);
  const final = want.view().show();
  const states = new Set<string>();
  let order = 7;
  const all = ops.map((_, i) => i);
  for (const sequence of permutations(all)) {
    let doc = replica(order++);
    // Saved and loaded after each edit it gets: what comes later (early
    // edits that wait, and repeats) applies as without the reload.
    for (const i of sequence) {
      for (const batch of batches[i]!) doc.applyOperations(batch);
      doc.forceCommit();
      const saved = doc.toJSON();
      doc = withSession(order++, () => {
        const loaded = Doc.fromJSON(
          { ...config, id: server.root.id, mode: crdt() },
          saved,
        );
        loaded.forceCommit();
        return loaded;
      });
    }
    for (const i of [...sequence].reverse())
      for (const batch of batches[i]!) doc.applyOperations(batch);
    doc.forceCommit();
    expectSame(show(doc), final, `order ${sequence.join(",")}`);
    states.add(JSON.stringify(doc.toJSON()));
  }
  // The authors, catching up in step order.
  for (const [peer, { doc }] of people) {
    for (const list of batches)
      for (const batch of list) doc.applyOperations(batch);
    doc.forceCommit();
    expectSame(show(doc), final, `author ${peer}`);
    states.add(JSON.stringify(doc.toJSON()));
  }
  if (states.size > 1) {
    const [a = "", b = ""] = states;
    let i = 0;
    while (a[i] === b[i]) i++;
    const around = (x: string) => x.slice(Math.max(0, i - 150), i + 150);
    throw new Error(
      `The replicas hold different states:\n${around(a)}\n${around(b)}`,
    );
  }
  return [baseOp, ...ops];
}

/** The digits of the clocks of ids. */
const DIGITS =
  "-0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ_abcdefghijklmnopqrstuvwxyz";

/** The clock of the id `id`, or the number `id`. */
const clockOf = (id: string) =>
  [...id.slice(id.indexOf(".") + 1)].reduce(
    (sum, x) => sum * 64 + DIGITS.indexOf(x),
    0,
  );

function expectSame(got: string[][], want: string[][], where: string) {
  const [a, b] = [JSON.stringify(got), JSON.stringify(want)];
  if (a !== b) throw new Error(`${where}: DocNode ${a}, model ${b}`);
}
