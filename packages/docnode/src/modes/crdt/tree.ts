import type { Doc, DocNode } from "../../main.js";
import type { DocDraft, DocOperation } from "../../operations.js";
import type { Undone } from "../../undoOwn.js";
import type { CrdtDelete, CrdtInsertLetters } from "./types.js";
import type { Position } from "../mode.js";
import type { Json } from "../../types.js";
import {
  addMovedInto,
  copyInsertedToDiff,
  definitionOf,
  parseStateKey,
  patchOf,
  stateKeyToJson,
} from "../../operations.js";
import { valueAt } from "../../text/methods.js";
import { startOf, textOf } from "../../text/runs.js";
import {
  attachRange,
  detachRange,
  freezeInDev,
  isObjectEmpty,
} from "../../utils.js";
import {
  deleteRow,
  insertOf,
  insertRow,
  keepMarks,
  moveTo,
  pushDeletes,
  restoresOf,
  revive,
  takeRange,
} from "./edit.js";
import {
  check,
  childrenOf,
  idAt,
  idsOf,
  isAllNew,
  isNew,
  itemsOf,
  lastIdOf,
  mapIn,
  nameIn,
  nameOf,
  nameOfNode,
  nodeAt,
  putKey,
  readValues,
  keepKey,
  setText,
  stateOf,
  textKeysOf,
  touch,
  sameJson,
} from "./items.js";
import {
  NODE,
  Seq,
  endOf,
  endPlaceOf,
  find,
  firstRun,
  goAboveNext,
  headOrTail,
  isNewer,
  isSame,
  lastRun,
  nextTo,
  originFor,
  partOf,
  place,
  record,
  runBefore,
  type Name,
  type Next,
  type Origin,
  type Run,
  type Stamp,
} from "./seq.js";
import { replace, valueOf } from "./text.js";

// The items that are nodes, as `DocNode`s: what a node is and a letter is not.
//
// - A node has a type and values, which an item does not say. Each value has a
//   stamp, the newest one wins, and a delete drops them all: what brings the
//   node back has them.
// - A node has sequences in it. So it can be there and nobody see it, as a box
//   that it is in is deleted: it waits out of the tree, as a ghost, until it
//   moves out of it or the box comes back.
// - `DocNode` has pointers (`prev`, `next`, `first`...) that the app reads:
//   `sync` makes them what the sequences say.

/** A node and what is in it. */
function listOf(range: {
  forEach: (callback: (node: DocNode) => void) => void;
}) {
  const nodes: DocNode[] = [];
  range.forEach((node) => nodes.push(node));
  return nodes;
}

/** `node` and all that is in it. */
const subtreeOf = (node: DocNode) =>
  listOf(node.descendants({ includeSelf: true }));

/** The item of node `id`, as a run of its own. */
function runOf(doc: Doc, id: string) {
  const { run, offset } = find(doc, id)!;
  return partOf(run, run.c + offset, run.c + offset + 1);
}

/** The box of node `id`, if it is here and not deleted. */
function boxOf(doc: Doc, id: string) {
  const run = find(doc, id)?.run;
  return run && !run.gone ? run.owner.node.id : undefined;
}

/** Whether node `id` is shown: in the tree. */
function isVisible(doc: Doc, id: string) {
  let at: string | undefined = id;
  while (at !== undefined && at !== doc.root.id) at = boxOf(doc, at);
  return at !== undefined;
}

/** The run that ends with node `id`. */
const runTo = (doc: Doc, id: string) => headOrTail(find(doc, id)!, false);

// ### Insert

/** Puts the new nodes from `name` on where `origin` says. */
function putNodes(doc: Doc, origin: Origin, name: Name, count: number) {
  const index = endOf(origin.left);
  const text = NODE.repeat(count);
  place(origin, index, text, name);
  for (const id of idsOf(doc, { ...name, text })) doc["_crdt"]!.touch(id);
}

/** The run of `parent` that goes before what is put at `position` of `target`. */
function leftAt(
  doc: Doc,
  parent: DocNode,
  position: Position,
  target: DocNode,
): Run | undefined {
  if (position === "after") return runTo(doc, target.id);
  if (position === "prepend") return undefined;
  const { tree } = childrenOf(doc, parent.id);
  let run =
    position === "before"
      ? runBefore(tree, headOrTail(find(doc, target.id)!, true))
      : lastRun(tree);
  // Not a place that its items left.
  while (run?.isLeft) run = runBefore(tree, run);
  return run;
}

/** `ModeEngine.insert`: `nodes` go into `parent`, before `next`. */
export function insertNodes(
  doc: Doc,
  nodes: readonly DocNode[],
  parent: DocNode,
  next: DocNode | undefined,
  position: Position,
  target: DocNode,
) {
  const crdt = doc["_crdt"]!;
  // Before the first of them is in the tree: it reads the texts there.
  itemsOf(doc);
  const left = leftAt(doc, parent, position, target);
  // The delete of a new parent deletes what is in it.
  const undo = !isAllNew(childrenOf(doc, parent.id));
  const back: DocNode[] = [];
  const prev = next ? next.prev : parent.last;
  insertAfter(doc, nodes, parent, left, prev, undo, back);
  adopt(doc, back);
  crdt.touched.clear();
}

/**
 * Writes the insert of `nodes` into `parent`, after the run `left` (at its start
 * without it), right after `prev` in the tree: a row for the new ones that follow
 * each other (see `insertRows` in `../ordered/`). The ones that the document
 * had come back (see `putBack`), and go to `back`. With `undo`, an undo deletes
 * them.
 */
function insertAfter(
  doc: Doc,
  nodes: readonly DocNode[],
  parent: DocNode,
  left: Run | undefined,
  prev: DocNode | undefined,
  undo: boolean,
  back: DocNode[],
) {
  /** Whether the document had `node`. Not the ones of an edit that aborted. */
  const isBack = (node: DocNode) => {
    if (node["_id"] !== undefined && !find(doc, node["_id"]))
      node["_id"] = undefined;
    return node["_id"] !== undefined;
  };
  for (let start = 0; start < nodes.length; ) {
    let end = start;
    const first = nodes[start]!;
    const wasHere = isBack(first);
    if (wasHere) {
      putBack(doc, first, parent.id, left, prev?.id, undo);
      copyInsertedToDiff(first);
      // Now: the box that it had can go in it here (see `adopt`).
      first["_set"]("parent", parent);
      // What the edit changes in it needs an inverse (see `isAllNew`).
      addMovedInto(first, doc.root);
    } else {
      while (
        end < nodes.length - 1 &&
        !nodes[end]!.first &&
        !isBack(nodes[end + 1]!)
      )
        end++;
      const written: [string, string][] = [];
      const seq = childrenOf(doc, parent.id);
      goAboveNext(seq, left);
      for (let k = start; k <= end; k++) {
        const node = nodes[k]!;
        node["_takeId"]();
        written.push([node.id, node.type]);
      }
      const name = nameOfNode(first);
      const to = nextTo(doc, seq, left);
      const origin = originFor(doc, to, { ...name, at: undefined }, true);
      const box = parent === doc.root ? 0 : parent.id;
      doc["_operations"][0].push([
        0,
        written,
        box,
        typeof to.left === "string" ? to.left : 0,
        to.next,
      ]);
      putNodes(doc, origin, name, written.length);
      // A delete for each row, as a replica that applies the rows has.
      if (undo)
        doc["_inverseOperations"][0].push([
          8,
          first.id,
          end > start ? nodes[end]!.id : 0,
          0,
        ]);
      // After the row: the inserts of its texts' letters follow it.
      for (let k = start; k <= end; k++) copyInsertedToDiff(nodes[k]!);
    }
    const last = nodes[end]!;
    if (last.first) {
      const children = listOf(last.children());
      insertAfter(doc, children, last, undefined, undefined, false, back);
    }
    if (wasHere) {
      // The map of nodes takes the other ones after this.
      last["_register"](doc["_nodeMap"]);
      back.push(last);
    }
    left = runTo(doc, last.id);
    prev = last;
    start = end + 1;
  }
}

/**
 * The app inserts `node` again, which it deleted or which is in a deleted box,
 * into `box`: with its id, and with the values it has now. It goes after the
 * run `left`, where `prev` is the one shown before it, unless it is there
 * already. With `undo`, an undo deletes it.
 */
function putBack(
  doc: Doc,
  node: DocNode,
  box: string,
  left: Run | undefined,
  prev: string | undefined,
  undo: boolean,
) {
  const { id } = node;
  const crdt = doc["_crdt"]!;
  // Its run can have the node, which is then cut out of it.
  const to = left && endPlaceOf(left);
  const run = runOf(doc, id);
  const seq = run.owner;
  const wasGone = run.gone > 0;
  crdt.keepIn(crdt.ghosts, id, undefined);
  giveBack(doc, run, node);
  // Whether the one shown before it is the one that the app wants there.
  let at = runBefore(seq.tree, run);
  const shownAt = (run: Run) => doc.getNodeById(lastIdOf(doc, run));
  while (at && (at.isLeft || !shownAt(at))) at = runBefore(seq.tree, at);
  const isThere =
    seq.node.id === box && (at ? shownAt(at)!.id : undefined) === prev;
  // The undo goes the other way: back to its place, then deleted.
  if (wasGone && (undo || !isThere)) {
    const inverse = doc["_inverseOperations"][0];
    // One of this edit goes last, after what the edit moved into it is out.
    if (isNew(doc, run)) inverse.unshift([8, id, 0, 0]);
    else inverse.push([8, id, 0, 0]);
  }
  if (isThere) return;
  const taken = takeRange(seq, startOf(seq, run), 1, true);
  if (to) left = headOrTail(itemsOf(doc).placeAt(to.s, to.c)!, false);
  moveTo(doc, taken, childrenOf(doc, box), left);
}

/**
 * Gives the node of `run` its next life: a row for the others, one for all the
 * nodes that come back one after the other to the same life.
 */
function giveBack(doc: Doc, run: Run, { id, type }: DocNode) {
  const crdt = doc["_crdt"]!;
  const rows = doc["_operations"][0];
  const last = rows.at(-1);
  const life = run.life + 1;
  if (last?.[0] === 0 && last[5] === life) last[1].push([id, type]);
  else rows.push([0, [[id, type]], 0, 0, 0, life]);
  bear(doc, id, run, life, { s: crdt.edit.s, c: crdt.edit.p, q: 0 });
}

/** Node `id`, of `run`, has the life `life`: with no values set after it. */
function bear(doc: Doc, id: string, run: Run, life: number, stamp: Stamp) {
  const crdt = doc["_crdt"]!;
  revive(run, NODE, life);
  setBirth(doc, id, stamp);
  crdt.revived.add(id);
  // Sent even if no one sees it (its box can be deleted), unless the edit
  // made it.
  if (!isNew(doc, run)) crdt.isDirty = true;
}

/**
 * Puts in `boxes`, which the app inserted again, what others put in them while
 * they were deleted (see `putBack`). After all of them: the app can have
 * inserted that too, where it was before.
 */
function adopt(doc: Doc, boxes: readonly DocNode[]) {
  const { ghosts, touched } = doc["_crdt"]!;
  // The tree has the changes of this edit already.
  touched.clear();
  for (const box of boxes)
    for (const run of childrenOf(doc, box.id).tree.runs()) touch(run);
  for (const id of [...touched]) if (!ghosts.has(id)) touched.delete(id);
  sync(doc);
}

// ### Delete and move

/** The letters that a node had when this replica deleted it, by key. */
const buried = new WeakMap<
  DocNode,
  Map<string, { text: string; inserts: CrdtInsertLetters[] }>
>();

/**
 * `ModeEngine.delete`: deletes the nodes from `startNode` to `endNode` and
 * every node and letter seen in them. What others put there at the same time
 * is not deleted: nobody sees it, but a move can take it out, or an undo can
 * bring the node back.
 */
export function deleteNodes(doc: Doc, startNode: DocNode, endNode: DocNode) {
  doc["_crdt"]!.checkPlace(startNode);
  const tops = listOf(startNode.to(endNode));
  const nodes = tops.flatMap(subtreeOf);
  const { run, offset } = find(doc, startNode.id)!;
  const { owner } = run;
  const taken = keepMarks(owner, startOf(owner, run) + offset, tops.length);
  detachRange(startNode, endNode);
  const back: [string, string][] = [];
  const restores: DocOperation[] = [];
  for (const node of nodes) {
    const { id, type } = node;
    if (node.first) {
      const seq = childrenOf(doc, id);
      for (const run of keepMarks(seq, 0, seq.length)) taken.push(run);
    }
    drop(doc, id);
    leaveDiff(node);
    if (!isNew(doc, nameOfNode(node))) {
      back.push([id, type]);
      // For the undo.
      keepValues(node);
    }
    doc["_operations"][1].delete(id);
    const letters = new Map<
      string,
      { text: string; inserts: CrdtInsertLetters[] }
    >();
    for (const key of textKeysOf(node)) {
      const seq = valueAt(node, key);
      if (!(seq instanceof Seq)) continue;
      const text = textOf(seq);
      const runs = text === "" ? [] : keepMarks(seq, 0, seq.length);
      const inserts = runs.map((run) => insertOf(doc, run, run.life + 1, 0));
      letters.set(key, { text, inserts });
      for (const run of runs) taken.push(run);
      for (const insert of restoresOf(doc, runs)) restores.push(insert);
      putAway(seq, text);
    }
    buried.set(node, letters);
  }
  pushDeletes(doc, taken, doc["_operations"][0]);
  // From the last one: the undo reverses them.
  const inverse = doc["_inverseOperations"][0];
  for (const insert of restores.reverse()) inverse.push(insert);
  if (back.length > 0) inverse.push([0, back, 0, 0, 0]);
  doc["_crdt"]!.touched.clear();
}

/** The node of the text `seq` leaves the tree: it keeps the string. */
function putAway(seq: Seq, text = textOf(seq)) {
  const { node, key } = seq;
  const crdt = node.doc["_crdt"]!;
  setText(seq, node, text);
  if (firstRun(seq.tree)) crdt.keepIn(crdt.seqs, nameOf([node.id, key]), seq);
}

/** The node of the hidden text `seq` is `node` again. */
function takeOut(node: DocNode, key: string, seq: Seq) {
  const { doc } = node;
  const crdt = doc["_crdt"]!;
  crdt.keepIn(crdt.seqs, nameOf([node.id, key]), undefined);
  const old = seq.node;
  seq.node = node;
  record(seq, () => (seq.node = old));
  setText(seq, node, seq);
}

/** `TextEngine.attach`: the texts of a node that the app inserts. */
export function attachTexts(
  node: DocNode,
  keys: string[],
  rows: DocOperation[],
) {
  const { doc } = node;
  const crdt = doc["_crdt"]!;
  for (const key of keys) {
    const hidden = crdt.seqs.get(nameOf([node.id, key]));
    if (hidden) {
      const value = valueOf(node, key);
      // Its own delete took them: they come back with it.
      const before = buried.get(node)?.get(key);
      takeOut(node, key, hidden);
      // Sent even if the node leaves again: later changes can name what was
      // typed in it meanwhile.
      crdt.isDirty = true;
      for (const operation of before?.inserts ?? []) insertRow(doc, operation);
      // With what the app wrote in it while it was out, or with the letters
      // that others deleted with it.
      const isEmptied = value !== "" && textOf(hidden) === "";
      if (value !== (before?.text ?? "") || isEmptied) replace(hidden, value);
      continue;
    }
    const value = valueAt(node, key);
    if (value === undefined || value === "") continue;
    // The first at the start, each other one after the one before.
    let at: string | undefined;
    for (const run of stateOf(node, key).tree.runs()) {
      crdt.items?.add(run);
      rows.push(insertOf(doc, run, 0, at ?? [node.id, key]));
      at = lastIdOf(doc, run);
    }
  }
  buried.delete(node);
}

/** The diff has `node`, which leaves the tree, as deleted, if it was in it. */
function leaveDiff(node: DocNode) {
  const { doc, id } = node;
  const { inserted, moved, updated, deleted } = doc["_diff"];
  moved.delete(id);
  updated.delete(id);
  // Not one that was in a deleted box or deleted before.
  if (!inserted.delete(id)) deleted.set(id, node);
}

/** Keeps the values that `node`, which is deleted, had before the transaction. */
function keepValues(node: DocNode) {
  const { doc, id } = node;
  // One that the transaction deleted before has the values it had then.
  if (doc["_crdt"]!.revived.has(id)) return;
  const patch = doc["_inverseOperations"][1];
  patch.set(id, { ...node["_stateJson"](false), ...patch.get(id) });
}

/** The life of node `id` starts, by `stamp`, or ends: its values are dropped. */
function setBirth(doc: Doc, id: string, stamp?: Stamp) {
  const crdt = doc["_crdt"]!;
  crdt.touch(id);
  crdt.keepIn(crdt.births, id, stamp);
  crdt.keepIn(crdt.stamps, id, undefined);
  crdt.batches.wake(id);
}

/** Node `id` is deleted. */
function drop(doc: Doc, id: string) {
  const crdt = doc["_crdt"]!;
  setBirth(doc, id);
  crdt.keepIn(crdt.ghosts, id, undefined);
}

/** The ghost `node`, and the ones in it. */
function ghostsIn(doc: Doc, node: DocNode): DocNode[] {
  const { ghosts } = doc["_crdt"]!;
  const nodes = [node];
  for (const run of childrenOf(doc, node.id).tree.runs())
    for (const id of idsOf(doc, run))
      nodes.push(...ghostsIn(doc, ghosts.get(id)!));
  return nodes;
}

/** The nodes of `runs` are deleted: by others, or in a box that is. */
export function dropNodes(doc: Doc, runs: readonly Run[]) {
  const crdt = doc["_crdt"]!;
  for (const run of runs)
    for (const id of idsOf(doc, run)) {
      const ghost = crdt.ghosts.get(id);
      if (ghost && !crdt.isRemote) {
        // With the ones in it: they are not deleted now, but the redo deletes
        // them if the undo shows them again.
        const back: [string, string][] = [];
        for (const each of ghostsIn(doc, ghost)) {
          back.push([each.id, each.type]);
          keepValues(each);
        }
        doc["_inverseOperations"][0].push([0, back, 0, 0, 0]);
        crdt.isDirty = true;
      }
      drop(doc, id);
    }
}

/** `ModeEngine.move`: moves the nodes from `startNode` to `endNode`. */
export function moveNodes(
  doc: Doc,
  startNode: DocNode,
  endNode: DocNode,
  parent: DocNode,
  position: Position,
  target: DocNode,
) {
  const nodes = listOf(startNode.to(endNode));
  const { run, offset } = find(doc, startNode.id)!;
  const { owner } = run;
  const index = startOf(owner, run) + offset;
  const taken = takeRange(owner, index, nodes.length, true);
  // Not one of them: they would be there already, and not move.
  const at = leftAt(doc, parent, position, target);
  moveTo(doc, taken, childrenOf(doc, parent.id), at);
  addMovedInto(parent, startNode.parent!);
  const { inserted, moved } = doc["_diff"];
  for (const { id } of nodes) if (!inserted.has(id)) moved.add(id);
  doc["_crdt"]!.touched.clear();
}

// ### The rows of others, and of an undo

/** Applies an insert of new nodes: ghosts until the tree has them. */
export function insertNodesRow(
  doc: Doc,
  list: readonly [string, string][],
  to: Next,
) {
  const crdt = doc["_crdt"]!;
  let first: Name | undefined;
  let count = 0;
  /** The nodes of the list that follow each other in clock go at once. */
  const flush = () => {
    if (!first) return;
    const rank = { ...first, at: undefined };
    const origin = originFor(doc, to, rank, true);
    putNodes(doc, origin, first, count);
  };
  for (const [id, type] of list) {
    // One that is here already stays as it is.
    if (find(doc, id)) {
      check(doc, id, true);
      continue;
    }
    const node = doc["_insertedNode"](id, type);
    crdt.keepIn(crdt.ghosts, id, node);
    const name = nameOfNode(node);
    if (first?.s === name.s && first.c + count === name.c) {
      count++;
      continue;
    }
    if (first) {
      flush();
      to = { left: idAt(doc, { s: first.s, c: first.c + count - 1 }), next: 0 };
    }
    first = name;
    count = 1;
  }
  flush();
}

/**
 * Another replica gives node `id` the life `life`, with the values `state`. If
 * someone else gave it the same one, each key has the newest value.
 */
export function giveLife(
  doc: Doc,
  id: string,
  type: string,
  life: number,
  state: Record<string, Json>,
  stamp: Stamp,
) {
  const crdt = doc["_crdt"]!;
  check(doc, id, true);
  const run = runOf(doc, id);
  // Before anything else: a type that is not registered always throws.
  const other = doc["_insertedNode"](id, type);
  if (life < run.life || (life === run.life && run.gone)) return;
  const old = nodeAt(doc, id);
  const kept = new Map<string, Stamp>();
  const values = { ...state };
  if (life === run.life) {
    // Its values are never older than its life.
    if (!isNewer(doc, stamp, crdt.births.get(id)!)) return;
    for (const [key, own] of crdt.stamps.get(id) ?? [])
      if (isNewer(doc, own, stamp)) {
        kept.set(key, own);
        values[key] =
          own.held === undefined ? stateKeyToJson(old!, key) : own.held;
      }
  }
  // The type is of the life too. No one writes another one, but if it comes
  // the node is a new one, and what is in it goes there (see `sync`).
  const node = old?.type === type ? old : other;
  if (node === other) {
    if (old?.parent) {
      detachRange(old, old);
      hide(doc, old);
    }
    crdt.keepIn(crdt.ghosts, id, node);
  }
  bear(doc, id, run, life, stamp);
  for (const key in { ...node["_values"](), ...values })
    if (isValue(node, key) && !setValue(doc, node, key, values[key]))
      setStamp(doc, id, key, { ...stamp, held: values[key] });
  for (const [key, own] of kept) setStamped(node, key, own, values[key], life);
}

/**
 * An undo of this replica brings back the nodes of `list` that no one else
 * did, where they are now, with the values of `patch`.
 */
export function restoreNodes(
  doc: Doc,
  list: readonly [string, string][],
  patch: DocDraft[1],
) {
  const crdt = doc["_crdt"]!;
  const inverse = doc["_inverseOperations"][0];
  const back = new Set<string>();
  for (const [id, type] of list) {
    if (!find(doc, id)?.run.gone) continue;
    const node = doc["_insertedNode"](id, type);
    crdt.keepIn(crdt.ghosts, id, node);
    readValues(node, patch.get(id));
    const values = node["_stateJson"](false);
    if (!isObjectEmpty(values)) doc["_operations"][1].set(id, values);
    const run = runOf(doc, id);
    giveBack(doc, run, node);
    back.add(id);
    // The delete of its box deletes it too.
    if (!back.has(run.owner.node.id)) inverse.push([8, id, 0, 0]);
  }
  sync(doc);
}

/** The nodes of the items of a row that are seen. */
export function shownIn(doc: Doc, [, start, end]: CrdtDelete) {
  const { s, c } = nameIn(doc, start);
  const last = nameIn(doc, end || start).c;
  return [...itemsOf(doc).within(s, c, last)].flatMap(([run, from, to]) =>
    run.owner.key === undefined
      ? [...idsOf(doc, { s, c: from, text: NODE.repeat(to - from) })]
      : [],
  );
}

/**
 * An undo of this replica deletes the items of a row: first what is seen of
 * them, but not what others put in the nodes, with `undone`.
 */
export function deleteShown(
  doc: Doc,
  row: CrdtDelete,
  undone: Undone | undefined,
) {
  const [, start, end, life] = row;
  const { s, c } = nameIn(doc, start);
  const last = nameIn(doc, end || start).c;
  /** The letters, and the nodes that a delete of others hides. */
  const rest: CrdtDelete[] = [];
  let stays = false;
  // All of them first: a delete joins the runs.
  for (const [run, from, to] of [...itemsOf(doc).within(s, c, last)])
    if (run.owner.key === undefined)
      for (const id of idsOf(doc, {
        s,
        c: from,
        text: NODE.repeat(to - from),
      })) {
        const node = doc.getNodeById(id);
        if (!node) rest.push([8, id, 0, life]);
        else if (!undone) node.delete();
        else if (undone.delete(node, s)) stays = true;
      }
    else
      rest.push([
        8,
        idAt(doc, { s, c: from }),
        to - from > 1 ? idAt(doc, { s, c: to - 1 }) : 0,
        life,
      ]);
  for (const part of stays ? rest : [row]) deleteRow(doc, part);
}

// ### State values

/**
 * Whether `key` is a value of `node`, and not a text, which changes only
 * through its letters. No one writes another key, but it does not throw:
 * nobody knows the type of a node that is deleted.
 */
const isValue = (node: DocNode, key: string) =>
  !textKeysOf(node).includes(key) &&
  !!definitionOf(node.doc["_resolvedNodeDefs"].get(node.type)!, key);

/** Sets the stamp of the value of `key` of node `id`. */
export function setStamp(doc: Doc, id: string, key: string, stamp: Stamp) {
  const { stamps, keepIn } = doc["_crdt"]!;
  keepIn(mapIn(stamps, id), key, stamp);
}

/**
 * Sets `value`, which another replica gives, and its stamp if it needs one
 * (`isStamped`). One that its type does not have, or cannot read, waits there
 * as it came. So does one that it reads as another one, but not in life 0:
 * the node can get another type in the same life (see `giveLife`).
 */
const setStamped = (
  node: DocNode,
  key: string,
  { s, c, q }: Stamp,
  value: Json | undefined,
  life: number,
  isStamped = true,
) => {
  const { doc, id } = node;
  const isKnown = isValue(node, key);
  let isRead = isKnown && setValue(doc, node, key, value);
  if (!isStamped && (isRead || !isKnown)) return;
  if (life > 0) isRead &&= sameJson(stateKeyToJson(node, key), value);
  setStamp(doc, id, key, isRead ? { s, c, q } : { s, c, q, held: value });
};

/**
 * Sets the values of `state` on node `id`, of its life `life`, that are newer
 * than the ones it has, by `stamp`.
 */
export function setValues(
  doc: Doc,
  id: string,
  state: Record<string, Json>,
  life: number,
  stamp: Stamp,
) {
  const { births, stamps } = doc["_crdt"]!;
  const node = nodeAt(doc, id);
  const run = id === doc.root.id ? undefined : find(doc, id)?.run;
  // Of a life that ended.
  if (!node || (run && (run.gone || life < run.life))) return;
  // The ones of its insert, or of its life (see `giveLife`), have no stamp.
  const isStamped = !run || !isNew(doc, nameIn(doc, id));
  // Older than any stamp.
  const name = { s: run ? run.s : -1, c: 0 };
  for (const key in state) {
    const set = stamps.get(id)?.get(key);
    const own = set ?? births.get(id) ?? name;
    // Not one that it has already, as in a state that comes again.
    if (isStamped && (isNewer(doc, own, stamp) || (set && isSame(set, stamp))))
      continue;
    setStamped(
      node,
      key,
      isStamped ? stamp : { ...name, q: 0 },
      state[key],
      life,
      isStamped,
    );
  }
}

/**
 * Sets a value that another replica gives, or its default without it, or if
 * its type cannot read it: it does not throw, as a replica where the node is
 * deleted does not read it. Returns whether it read it.
 */
export function setValue(
  doc: Doc,
  node: DocNode,
  key: string,
  value: Json | undefined,
) {
  const values = node["_values"]();
  const putBack = keepKey(values, key);
  const before = stateKeyToJson(node, key);
  if (value !== undefined && sameJson(before, value)) return true;
  let isRead = true;
  try {
    if (value !== undefined)
      values[key] = freezeInDev(parseStateKey(node, key, value));
  } catch {
    isRead = false;
  }
  if (!isRead || value === undefined) Reflect.deleteProperty(values, key);
  const crdt = doc["_crdt"]!;
  // An abort puts it back, or its default: the undo of a batch of others is
  // not recorded.
  crdt.record(putBack);
  const { inserted, updated } = doc["_diff"];
  const { id } = node;
  if (doc.getNodeById(id) !== node || inserted.has(id)) return isRead;
  updated.add(id);
  // What it was before the transaction: a batch of others, which has one
  // transaction, sets each key once.
  crdt.prevValues ??= new Map();
  patchOf(crdt.prevValues, id)[key] = before;
  return isRead;
}

/** Sets values of this replica on `node`, with their records and stamps. */
export function setLocalValues(
  doc: Doc,
  node: DocNode,
  state: Record<string, Json>,
) {
  const { inserted, updated } = doc["_diff"];
  for (const key in state) {
    if (!isValue(node, key)) continue;
    const value = state[key]!;
    const current = stateKeyToJson(node, key);
    if (sameJson(current, value)) continue;
    // Not a ghost that came back in the edit. Its inverse is needed: the redo
    // can leave it out again.
    if (!inserted.has(node.id)) updated.add(node.id);
    patchOf(doc["_inverseOperations"][1], node.id)[key] = current;
    patchOf(doc["_operations"][1], node.id)[key] = value;
    readValues(node, { [key]: value });
  }
}

/** `ModeEngine.set`: this replica sets a value of `node`. */
export function setOwnValue(node: DocNode, key: string, next: unknown) {
  const { doc } = node;
  const crdt = doc["_crdt"]!;
  const values = node["_values"]();
  if (!node["_isAttached"]()) {
    crdt.keep(node);
    values[key] = freezeInDev(next);
    return;
  }
  const { id } = node;
  const [, patch] = doc["_operations"];
  const [, inversePatch] = doc["_inverseOperations"];
  const { inserted, updated } = doc["_diff"];
  // Not of one that came back in the edit: its insert has its values, and its
  // undo deletes it.
  if (!inserted.has(id)) {
    const inverse = patchOf(inversePatch, id);
    if (inverse[key] === undefined) {
      // Not the one that it has since the transaction took it out.
      const before = crdt.valueBefore(node, key);
      inverse[key] = before === undefined ? stateKeyToJson(node, key) : before;
    }
  }
  // Frozen in development, once it is accepted: a value changed in place would
  // change the document without an operation (see `freezeInDev`).
  values[key] = freezeInDev(next);
  const value = stateKeyToJson(node, key);
  const inverse = inversePatch.get(id);
  const nodePatch = patch.get(id);
  if (
    nodePatch &&
    inverse?.[key] !== undefined &&
    sameJson(inverse[key], value) &&
    !doc["_reinserted"]?.has(id)
  ) {
    delete nodePatch[key];
    delete inverse[key];
    if (isObjectEmpty(nodePatch)) {
      patch.delete(id);
      // A change of its text, or of others, keeps it updated.
      if (!doc["_textChanges"]?.has(node) && !crdt.prevValues?.has(id))
        updated.delete(id);
    }
  } else {
    patchOf(patch, id)[key] = value;
    if (!inserted.has(id)) updated.add(id);
  }
}

// ### The tree

/**
 * Makes the tree what the sequences say, where they changed: each box in the
 * tree has its nodes that are not deleted, in order. A node that leaves the
 * tree takes what is in it, and waits as a ghost unless it is deleted; a ghost
 * that comes back comes with its texts and what is in it.
 */
export function sync(doc: Doc) {
  const { touched, ghosts } = doc["_crdt"]!;
  if (touched.size === 0) return;
  const map = doc["_nodeMap"];
  const diff = doc["_diff"];
  /** The changed nodes of the tree that are not in their place yet. */
  const out = new Set<DocNode>();
  for (const id of touched) {
    const node = map.get(id);
    // What is in a box that leaves the tree leaves with it, unless it moved.
    if (!node || !isVisible(doc, node.parent!.id)) continue;
    out.add(node);
    detachRange(node, node);
  }
  // It grows as ghosts come back: the loop reaches what is in them too.
  for (const id of touched) {
    const item = find(doc, id);
    if (!item || item.run.gone) continue;
    const { owner } = item.run;
    const box = map.get(owner.node.id);
    if (!box || !isVisible(doc, box.id)) continue;
    let prev: DocNode | undefined;
    let { run, offset }: { run: Run | undefined; offset: number } = item;
    while (run && !prev) {
      while (offset > 0 && !prev) {
        prev = map.get(idAt(doc, { s: run.s, c: run.c + --offset }));
        if (prev && (prev.parent !== box || out.has(prev))) prev = undefined;
      }
      run = runBefore(owner.tree, run);
      offset = run ? run.text.length : 0;
    }
    let node = map.get(id);
    if (node) {
      if (!diff.inserted.has(id)) diff.moved.add(id);
      if (!out.delete(node)) detachRange(node, node);
    } else {
      node = ghosts.get(id)!;
      show(doc, node);
      for (const run of childrenOf(doc, id).tree.runs()) {
        // After what is before it in the loop.
        for (const id of idsOf(doc, run)) touched.delete(id);
        touch(run);
      }
    }
    node["_set"]("parent", box);
    attachRange(node, node, box, prev, prev ? prev.next : box.first);
  }
  for (const node of out) hide(doc, node);
  touched.clear();
}

/** Puts a ghost in the tree (its children come after it). */
function show(doc: Doc, node: DocNode) {
  const crdt = doc["_crdt"]!;
  const { id } = node;
  const diff = doc["_diff"];
  crdt.keepIn(crdt.ghosts, id, undefined);
  // It leaves the node out of the document that it is in: another object can be
  // its box now, or the app put it there.
  const { parent } = node;
  if (parent && !parent["_isAttached"]() && crdt.isIn(node, parent))
    detachRange(node, node);
  node["_set"]("first", undefined);
  node["_set"]("last", undefined);
  doc["_nodeMap"].set(id, node);
  const deleted = diff.deleted.get(id);
  if (deleted) {
    diff.deleted.delete(id);
    diff.moved.add(id);
    // With the texts that it had when it left.
    crdt.reinsert(deleted);
  } else diff.inserted.add(id);
  if (!crdt.isAborting)
    for (const key of textKeysOf(node)) {
      // Not the string that the node has since it left.
      Reflect.deleteProperty(node["_values"](), key);
      const seq = crdt.seqs.get(nameOf([id, key]));
      if (seq) takeOut(node, key, seq);
    }
  if (isNew(doc, nameOfNode(node))) return;
  // One that was there before is not new: what the edit changes in it now
  // needs an inverse, and an abort puts back the values that it had.
  addMovedInto(node, doc.root);
  const values = node["_values"]();
  const old = { ...values };
  const texts = textKeysOf(node);
  crdt.record(() => {
    for (const key in { ...old, ...values })
      if (!texts.includes(key)) putKey(values, old, key);
  });
}

/**
 * The text that `node`, which others deleted, had when they did, as the one of
 * a node that is deleted here: its letters were deleted with it. That is no
 * change of its text.
 */
function textBefore(node: DocNode, key: string, seq: Seq) {
  const splices = node.doc["_textChanges"]?.get(node)?.get(key) ?? [];
  let text = textOf(seq);
  while (node.doc["_crdt"]!.deletes.has(splices.at(-1)!)) {
    const [index, deleted] = splices.pop()!;
    text = text.slice(0, index) + deleted + text.slice(index);
  }
  return text;
}

/** Takes `node` and what is in it out of the tree. */
function hide(doc: Doc, node: DocNode) {
  const crdt = doc["_crdt"]!;
  for (const each of subtreeOf(node)) {
    const { id } = each;
    const isGone = boxOf(doc, id) === undefined;
    doc["_nodeMap"].delete(id);
    // An abort put its texts back already (see `rollback`).
    if (!crdt.isAborting)
      for (const key of textKeysOf(each)) {
        const seq = valueAt(each, key);
        if (seq instanceof Seq)
          putAway(seq, isGone ? textBefore(each, key, seq) : undefined);
      }
    const ghost = crdt.ghosts.get(id);
    if (!isGone && !ghost) crdt.keepIn(crdt.ghosts, id, each);
    // An abort put back the one that it was before.
    if (ghost === each) crdt.ghosts.set(id, copyIn(doc, each));
    // Its last life came without values (see `giveLife`), as the same batch ends
    // it: the event has the ones that it had before.
    const before = isGone && crdt.prevValues?.get(id);
    if (before) {
      for (const key in before) crdt.record(keepKey(each["_values"](), key));
      readValues(each, before);
    }
    leaveDiff(each);
  }
}

/**
 * A copy of `node`, with its values, that is not in the tree of `doc`: the app
 * can have the one that was in it, and what it writes in that is not in the
 * document.
 */
export function copyIn(doc: Doc, node: DocNode) {
  const copy = doc["_insertedNode"](node.id, node.type);
  Object.assign(copy["_values"](), node["_values"]());
  return copy;
}

/** Parts the nodes that left the tree and wait as ghosts. */
export function partGhosts(doc: Doc) {
  const { ghosts } = doc["_crdt"]!;
  for (const [id, node] of doc["_diff"].deleted)
    if (ghosts.get(id) === node) ghosts.set(id, copyIn(doc, node));
}

/**
 * Rolls back the transaction: the values that the patch of its inverse has,
 * then what it recorded, and the tree as that says.
 *
 * A node that it made leaves the document, but the app can still have it, and
 * insert it again: it keeps the letters typed in it, like its other values,
 * and not the older ones that were moved to it. As in `ordered()`.
 */
export function rollback(doc: Doc) {
  const crdt = doc["_crdt"]!;
  const typed: [Record<string, unknown>, string, string][] = [];
  for (const id of crdt.allTouched) {
    const node = doc.getNodeById(id);
    if (!node || !isNew(doc, nameOfNode(node))) continue;
    const values = node["_values"]();
    for (const key of textKeysOf(node)) {
      const seq = values[key];
      if (!(seq instanceof Seq)) continue;
      let text = "";
      for (const run of seq.tree.runs()) {
        if (isNew(doc, run)) text += run.text;
      }
      typed.push([values, key, text]);
    }
  }
  // Set after the values of the batches of others, which the journal puts
  // back.
  for (const [id, state] of doc["_inverseOperations"][1]) {
    // One that it inserted again gets its values after this (see
    // `recordValues`).
    const node = doc.getNodeById(id) ?? doc["_diff"].deleted.get(id);
    // Not a ghost that an undo deleted: its values did not change.
    if (node) readValues(node, state);
  }
  crdt.abort();
  // The nodes that left the tree wait to come back in it (see `sync`), also if
  // another one of the same id took their place since.
  const map = doc["_nodeMap"];
  for (const left of [doc["_diff"].deleted, doc["_reinserted"] ?? []])
    for (const [id, node] of left) {
      const now = map.get(id);
      if (now === node) continue;
      if (now) detachRange(now, now);
      map.delete(id);
      crdt.ghosts.set(id, node);
    }
  sync(doc);
  // Found before the texts were in the tree again.
  crdt.items = undefined;
  for (const [values, key, text] of typed) values[key] = text;
}
