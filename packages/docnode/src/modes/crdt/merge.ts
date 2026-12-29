import type { Doc, DocNode } from "../../main.js";
import type { Waiting } from "./batch.js";
import type { CrdtDoc } from "./index.js";
import { stateKeyToJson } from "../../operations.js";
import { sizeOf } from "../../text/runs.js";
import { idAfter } from "../../wire.js";
import { deleteRow, insertRow, takeId } from "./edit.js";
import {
  addChange,
  check,
  checkPlace,
  idAt,
  idsOf,
  itemsOf,
  nameIn,
  placeIn,
  runsOf,
  type Items,
} from "./items.js";
import {
  endOf,
  hang,
  headOrTail,
  isSame,
  makePlaces,
  originFor,
  place,
  placeOf,
  refOf,
  stay,
  type Next,
  type Run,
} from "./seq.js";
import { invalidLinks, must } from "./stored.js";
import { copyIn, giveLife, setValues, sync } from "./tree.js";

// The state that a replica sends when it loads a document, merged into the
// one here, whatever each has already: as Yjs applies an update that has a
// whole document.
//
// A stored document says what each thing is now, and what made it so: the
// stamp of each link and value, and the life of each item. So it is applied as
// the batches that it has would be, by what decides them (see `edit.ts` and
// `tree.ts`), and what is here already changes nothing.

/** A stored document, read apart (see `CrdtDoc.apply`). */
export type State = {
  crdt: Pick<CrdtDoc, "births" | "stamps" | "ghosts" | "items">;
  /** The clock after the last one that it has of each session. */
  clocks: ReadonlyMap<number, number>;
  pending: readonly Pick<Waiting, "batch" | "draft">[];
  nodes: ReadonlyMap<string, DocNode>;
  runs: Run[];
  /** The runs, each one after what it needs (see `inOrder`). */
  sorted: Run[];
  /**
   * Throws if a run names what is not here: before its place is made
   * (`isPlace`), and before what its items are is read. Only for a part of a
   * state (see `since.ts`): a whole one was checked by itself.
   */
  checkRun?: (run: Run, isPlace: boolean) => void;
};

export const isNodes = ({ owner }: Run) => owner.key === undefined;

/**
 * The runs of `doc`, which was just read. It throws if one names what is not
 * in it, where a replica that has that would not, or if it does not cover all
 * that it has: what others make next to it would wait for ever.
 */
export function readRuns(doc: Doc) {
  const items = itemsOf(doc);
  const { batches } = doc["_crdt"]!;
  const runs = [...runsOf(doc)];
  for (const run of runs) {
    const { ps, pc, ls, lc, stay, isLeft, at } = run;
    for (const { s, c } of [run, placeOf(run)])
      if (!batches.has(s, c + sizeOf(run) - 1)) throw invalidLinks();
    for (const name of [{ s: ps, c: pc }, { s: ls, c: lc }, stay])
      if (name && name.s >= 0) checkPlace(doc, idAt(doc, name), isNodes(run));
    // Each item is somewhere, and has a first place.
    if (isLeft || at) {
      check(doc, idAt(doc, run), isNodes(run), sizeOf(run));
      if (!items.placeAt(run.s, run.c)) throw invalidLinks();
    }
  }
  return { runs, sorted: inOrder(items, runs) };
}

/**
 * `runs`, or the ones of them in `among`, each one after the ones that it was
 * put next to (or the node that it was put in), and after the first places of
 * its items if a move made it. It throws if there is no such order.
 */
export function inOrder(
  items: Items,
  runs: readonly Run[],
  among?: ReadonlySet<Run>,
) {
  const sorted = new Set<Run>();
  const asked = new Set<Run>();
  /** What `run` needs before it, that is not yet. */
  const missingOf = (run: Run, size: number) => {
    const { s, c, at, ps, pc, ls, lc, owner } = run;
    const all: Run[] = [];
    for (let k = 0; at && k < size; ) {
      const { run: first, offset } = must(items.placeAt(s, c + k));
      all.push(first);
      k += sizeOf(first) - offset;
    }
    if (ls >= 0) all.push(items.placeAt(ls, lc)!.run);
    if (ps >= 0) all.push(items.placeAt(ps, pc)!.run);
    else {
      // The node that it was put in: a circle through it is found only if it is
      // there (see `settle` in `seq.ts`).
      const { doc, id } = owner.node;
      if (id !== doc.root.id) all.push(placeIn(doc, id)!.run);
    }
    return all.filter(
      (other) => !sorted.has(other) && (!among || among.has(other)),
    );
  };
  // Not by calls to itself: a text that two people wrote in turns is one chain.
  const path: Run[] = [];
  const add = (last: Run) => {
    path.push(last);
    for (let run = path.at(-1); run; run = path.at(-1)) {
      const missing = asked.has(run) ? [] : missingOf(run, sizeOf(run));
      asked.add(run);
      // One that is asked for already needs this one.
      if (missing.some((other) => asked.has(other))) throw invalidLinks();
      if (missing.length > 0) path.push(...missing);
      else sorted.add(path.pop()!);
    }
  };
  // The moves in the order they were made in, as far as their turns say: in
  // another one, what is nowhere at the end can be a circle meanwhile, and each
  // one looks at the whole document (see `settle` in `seq.ts`).
  const own = among ?? runs;
  for (const run of own) if (!run.at) add(run);
  const moved = [...own].filter((run) => run.at);
  for (const run of moved.sort((a, b) => a.at!.p - b.at!.p)) add(run);
  return [...sorted];
}

/** Where `run` was put. */
const nextOf = (doc: Doc, { owner, ps, pc, ls, lc, before }: Run): Next => ({
  left: ls < 0 ? refOf(owner) : idAt(doc, { s: ls, c: lc }),
  next: before ? idAt(doc, { s: ps, c: pc }) : 0,
});

/**
 * Adds the items of `run`, their first places, that are not here, as they were
 * inserted. `theirs` has what they are now, which can be in other places.
 */
function addItems(
  doc: Doc,
  run: Run,
  theirs: Items,
  nodeOf: (id: string) => DocNode,
) {
  const crdt = doc["_crdt"]!;
  const { s, c } = run;
  const end = c + sizeOf(run);
  const isNode = isNodes(run);
  check(doc, idAt(doc, run), isNode, end - c, true);
  for (let at = c; at < end; ) {
    const here = itemsOf(doc).from(s, at);
    if (here && here.c <= at) {
      at = here.c + sizeOf(here);
      continue;
    }
    const now = theirs.find(s, at)!;
    const to = Math.min(end, here?.c ?? end, now.c + sizeOf(now));
    const items = now.text.slice(at - now.c, to - now.c);
    const rank = { s, c: at, at: undefined };
    const next =
      at > c
        ? { left: idAt(doc, { s, c: at - 1 }), next: 0 as const }
        : nextOf(doc, run);
    const origin = originFor(doc, next, rank, isNode);
    const index = endOf(origin.left);
    place(origin, index, items, rank, now.gone && to - at);
    if (!isNode) addChange(origin.seq, [index, "", items]);
    else
      for (const id of idsOf(doc, { s, c: at, text: items })) {
        crdt.keepIn(crdt.ghosts, id, copyIn(doc, nodeOf(id)));
        crdt.touch(id);
      }
    at = to;
  }
}

/**
 * Adds the places of `run`, which a move made, if they are not here. All of them
 * are or none: an edit is applied whole.
 */
function addPlaces(doc: Doc, run: Run) {
  const { s, c, seq, p, isLow } = run.at!;
  if (itemsOf(doc).placeAt(s, c)) return;
  const { ls, lc, stay } = run;
  const isBack = stay !== undefined && isSame(stay, { s: ls, c: lc });
  const items = [[{ s: run.s, c: run.c }, sizeOf(run)] as const];
  const to = nextOf(doc, run);
  makePlaces(doc, { items, to, isBack, isLow, first: { s, c }, seq, p }, []);
}

/** Merges `state` into `doc`. */
export function merge(
  doc: Doc,
  { crdt: theirs, clocks, pending, nodes, runs, sorted, checkRun }: State,
) {
  const crdt = doc["_crdt"]!;
  const { touched } = crdt;
  const nodeOf = (id: string) => must(nodes.get(id) ?? theirs.ghosts.get(id));
  // Nothing in it is of one edit (see `isNew`).
  crdt.edit = { s: -2, c: 0, p: 0 };
  crdt.theirs = theirs.items;
  for (const [s, end] of clocks) takeId(doc, { s, c: end - 1 });

  const items = must(theirs.items);
  // What stays says so once both places are here, before the item leaves.
  const order = new Map(sorted.map((run, i) => [run, i]));
  const staying = new Map<number, Run[]>();
  for (const run of runs) {
    if (!run.stay) continue;
    const at = items.placeAt(run.stay.s, run.stay.c)?.run;
    const last = Math.max(order.get(run) ?? -1, (at && order.get(at)) ?? -1);
    staying.set(last, [...(staying.get(last) ?? []), run]);
  }
  const stayAt = (i: number) => {
    const kept: Run[] = [];
    for (const run of staying.get(i) ?? []) {
      checkRun?.(run, false);
      const own = headOrTail(placeIn(doc, idAt(doc, placeOf(run)))!, true);
      if (stay(doc, own, run.stay!)) kept.push(own);
    }
    if (kept.length > 0) hang(doc, kept);
  };
  stayAt(-1);
  sorted.forEach((run, i) => {
    checkRun?.(run, true);
    if (run.at) addPlaces(doc, run);
    else addItems(doc, run, items, nodeOf);
    stayAt(i);
  });
  crdt.theirs = undefined;

  // Then which ones are there, in which life.
  for (const run of runs) {
    checkRun?.(run, false);
    if (run.isLeft) continue;
    const { text, gone, life } = run;
    const id = idAt(doc, run);
    if (gone) deleteRow(doc, [8, id, idAfter(id, gone - 1), life]);
    else if (life > 0 && !isNodes(run))
      insertRow(doc, [7, id, text, life, 0, 0]);
    else if (life > 0)
      for (const own of idsOf(doc, run)) {
        const node = nodeOf(own);
        const birth = must(theirs.births.get(own));
        giveLife(doc, own, node.type, life, node["_stateJson"](false), birth);
      }
  }
  // Each one after the one before it: `sync` looks for that one.
  const changed = new Set(touched);
  touched.clear();
  for (const id of nodes.keys()) if (changed.has(id)) touched.add(id);
  for (const id of changed) touched.add(id);
  sync(doc);

  for (const [id, stamps] of theirs.stamps) {
    const { s, c } = nameIn(doc, id);
    const life = items.find(s, c)?.life ?? 0;
    for (const [key, stamp] of stamps) {
      const { held = stateKeyToJson(nodeOf(id), key) } = stamp;
      setValues(doc, id, { [key]: held }, life, stamp);
    }
  }
  // Now that all of it is here, for what waits for it.
  for (const [s, end] of clocks) crdt.batches.cover(s, end - 1);
  // Before the change listeners: what they save has them. Each is applied in
  // a transaction of its own (see `CrdtDoc.apply`).
  for (const { batch, draft } of pending)
    crdt.batches.receive(batch, draft, true);
}
