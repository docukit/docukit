import type { Doc, DocNode } from "../../main.js";
import type { CrdtDoc } from "./index.js";
import { stateKeyToJson } from "../../operations.js";
import { sizeOf } from "../../text/runs.js";
import { idAfter } from "../../wire.js";
import { applyLink, deleteRow, insertRow, takeId } from "./edit.js";
import {
  addChange,
  asWritten,
  check,
  idAt,
  idsOf,
  itemsOf,
  runsOf,
} from "./items.js";
import {
  endOf,
  isNewer,
  originFor,
  place,
  refOf,
  stampOf,
  type Name,
  type Run,
} from "./seq.js";
import { invalidLinks, must } from "./stored.js";
import { giveLife, setValues, sync } from "./tree.js";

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
  crdt: CrdtDoc;
  nodes: ReadonlyMap<string, DocNode>;
  runs: Run[];
};

const isNodes = ({ owner }: Run) => owner.key === undefined;

/**
 * The runs of `doc`, which was just read. It throws if one names what is not
 * in it, where a replica that has that would not, or if it does not cover all
 * that it has: what others make next to it would wait for ever.
 */
export function readRuns(doc: Doc) {
  itemsOf(doc);
  const { batches } = doc["_crdt"]!;
  const checkCovered = (name: Name | undefined, length = 1) => {
    if (name && !batches.has(name.s, name.c + length - 1)) throw invalidLinks();
  };
  const runs = [...runsOf(doc)];
  for (const run of runs) {
    const { ps, pc, link, c } = run;
    checkCovered(run, sizeOf(run));
    for (const name of [link?.slot, link?.real, link?.pin]) checkCovered(name);
    if (link) check(doc, idAt(doc, run), isNodes(run), link.length);
    // What nobody moved hangs from an older item.
    else if (pc >= c) throw invalidLinks();
    if (ps >= 0) check(doc, idAt(doc, { s: ps, c: pc }), isNodes(run));
  }
  return runs;
}

/** Adds the items of `run` that are not here, as they were inserted. */
function addItems(doc: Doc, run: Run, nodeOf: (id: string) => DocNode) {
  const crdt = doc["_crdt"]!;
  const { s, c, text, gone, ps, pc } = run;
  const end = c + sizeOf(run);
  const isNode = isNodes(run);
  check(doc, idAt(doc, run), isNode, end - c, true);
  for (let at = c; at < end; ) {
    const here = itemsOf(doc).from(s, at);
    if (here && here.c <= at) {
      at = here.c + sizeOf(here);
      continue;
    }
    const to = Math.min(end, here?.c ?? end);
    const items = text.slice(at - c, to - c);
    const name = { s, c: at };
    // One that moved is at the start of its sequence, until its link says. Not a
    // node, which goes to the root: a link before its own could put its box in
    // it, and no link would be the one to cut (see `cutsOf`).
    const isStart = at === c && (run.link !== undefined || ps < 0);
    const parent = at > c ? { s, c: at - 1 } : { s: ps, c: pc };
    const origin = originFor(
      doc,
      !isStart
        ? idAt(doc, parent)
        : isNode && run.link
          ? [0]
          : refOf(run.owner),
      at === c && !isStart && run.before,
      name,
      isNode,
    );
    const index = endOf(origin.left);
    place(origin, index, items, name, gone && to - at);
    if (!isNode) addChange(origin.seq, [index, "", items]);
    else
      for (const id of idsOf(doc, { s, c: at, text: items })) {
        const stored = nodeOf(id);
        const node = doc["_insertedNode"](id, stored.type);
        Object.assign(node["_values"](), stored["_values"]());
        crdt.keepIn(crdt.ghosts, id, node);
        crdt.touch(id);
      }
    at = to;
  }
}

/** Merges `state` into `doc`. */
export function merge(doc: Doc, { crdt: theirs, nodes, runs }: State) {
  const crdt = doc["_crdt"]!;
  const { touched } = crdt;
  const nodeOf = (id: string) => must(nodes.get(id) ?? theirs.ghosts.get(id));
  // Nothing in it is of one edit (see `isNew`).
  crdt.edit = { s: -2, c: 0 };
  for (const [s, end] of theirs.batches.covered) takeId(doc, { s, c: end - 1 });

  // First the items, each after the one that it hangs from, which is older.
  for (const run of runs.sort((a, b) => a.c - b.c)) addItems(doc, run, nodeOf);

  // Then where the ones that moved are, in the order of the moves.
  const moved = runs
    .flatMap(({ link, ...run }) => (link ? { ...run, link } : []))
    .sort((a, b) => (isNewer(doc, stampOf(a.link), stampOf(b.link)) ? 1 : -1));
  for (const run of moved) {
    const { ps, pc, before } = run;
    const { slot, real, pin, seq, ...link } = run.link;
    const row = {
      ...link,
      item: idAt(doc, run),
      parent: ps < 0 ? 0 : idAt(doc, { s: ps, c: pc }),
      before,
      slot: slot ? idAt(doc, slot) : 0,
      real: undefined,
    } as const;
    applyLink(doc, row, { real, pin, seq }, !slot);
  }

  // Then which ones are there, in which life.
  for (const run of runs) {
    const { text, gone, life } = run;
    const id = idAt(doc, run);
    if (gone) deleteRow(doc, [8, id, idAfter(id, gone - 1), life]);
    else if (life > 0 && !isNodes(run))
      insertRow(doc, [7, id, text, life, 0, false]);
    else if (life > 0)
      for (const own of idsOf(doc, run)) {
        const node = nodeOf(own);
        const birth = must(theirs.births.get(own));
        const state = node["_stateJson"](false);
        for (const key in state) state[key] = asWritten(state[key]!);
        giveLife(doc, own, node.type, life, state, birth);
      }
  }
  // Each one after the one before it: `sync` looks for that one.
  const changed = new Set(touched);
  touched.clear();
  for (const id of nodes.keys()) if (changed.has(id)) touched.add(id);
  for (const id of changed) touched.add(id);
  sync(doc);

  for (const [id, stamps] of theirs.stamps) {
    const node = nodeOf(id);
    const run = theirs.items!.find(node["_session"], node["_clock"]);
    for (const [key, stamp] of stamps) {
      const { held = asWritten(stateKeyToJson(node, key)) } = stamp;
      setValues(doc, id, { [key]: held }, run?.life ?? 0, stamp);
    }
  }
  // Now that all of it is here, for what waits for it.
  for (const [s, end] of theirs.batches.covered) crdt.batches.cover(s, end - 1);
  // Before the change listeners: what they save has them. Each is applied in
  // a transaction of its own (see `CrdtDoc.apply`).
  for (const { batch, draft } of theirs.batches.pending.values())
    crdt.batches.receive(batch, draft, true);
}
