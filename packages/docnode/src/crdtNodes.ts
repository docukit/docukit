import type { Doc, DocNode } from "./main.js";
import type {
  DocDraft,
  DocOperation,
  InsertNodes,
  MoveNodes,
  Operations,
  TextRef,
} from "./operations.js";
import type { JsonNodeLinks, LetterLink } from "./crdtTypes.js";
import type { Json } from "./types.js";
import { numberToBase64 } from "./idGenerator.js";
import {
  MAX_STORED_NODES,
  readColumn,
  readColumns,
  writeColumn,
  writeColumns,
} from "./columns.js";
import { parseStateKey, patchOf, stateKeyToJson } from "./operations.js";
import { equalJson, freezeInDev } from "./utils.js";
import { decodeCrdtOperations } from "./crdtWire.js";
import { copy as copyText, leave, slotInCopy } from "./crdtHidden.js";
import { applyMove, deleteRow, insertRow, textOfLetter } from "./crdtText.js";

// ## Nodes in `crdt()`
//
// In `ordered()`, the operations of nodes apply in the order the server gives
// them. Without one, every replica applies them in any order, and they all
// end the same, as with the letters of texts (see "Links" in `crdtText.ts`):
//
// - A node hangs from a place (its link): right after a node, right before
//   one, or at the start of its parent (its box). The order of a box is what
//   the links say: what goes before a node, the node, what goes after it,
//   and among the ones at the same place, the oldest first, so that new nodes
//   that two people add at the same place at once keep the order they were
//   made in.
// - A move gives the node a new link. The newest link of a node wins, a move's
//   or its insert's, and so does the newest value of a state key. A stamp says
//   which is newer: its tick, then its session, then its place in its edit.
//   The moves and values of an edit have the same tick, the clock of the
//   edit's first id (`Doc._txMade`), so an edit wins or loses as a whole. An
//   insert's stamp is its node's id.
// - Two moves can make a circle (A after B and B after A): it is cut at its
//   newest link, whose node goes to the start of its box.
// - A delete kills the nodes its author saw, for good: an undo makes new ones
//   (see `applyLocal`). A deleted node keeps its link, so that what hangs from
//   it keeps its place, unless it never moved and its box is deleted too:
//   then nothing can reach it, and the link is dropped, as Yjs drops the
//   content of a deleted type.
// - A node that is not deleted but has no place in the tree (it hangs from a
//   node whose link was dropped, or it is in a deleted box) waits out of the
//   tree, as a ghost, until it has one.
// - A batch that names something this replica does not have yet waits, as
//   the pending structs of Yjs: it applies once what it names is here.
//   `covered` has the clocks of the batches applied, by session, like the
//   state vector of Yjs, so that "not here yet" is told apart from "dropped".

/** Which of two edits is newer (see above). */
type Stamp = { t: number; s: number; q: number };

/** Where a node hangs (see above). `box` is the root's id for the root. */
type NodeLink = {
  /** The node it hangs from, or "" for the start of its box. */
  anchor: string;
  /** Whether it goes before its anchor. */
  before: boolean;
  box: string;
  stamp: Stamp;
  /** Whether a move made it. */
  moved: boolean;
};

/** A place for a link (see `NodeLinks.between`). */
export type Place = { anchor: string; before: boolean };

/** The `prev` and `next` of the row of an insert at `place`. */
export const rowPlace = ({
  anchor,
  before,
}: Place): [prev: string | 0, next: string | 0] =>
  before ? [0, anchor] : [anchor || 0, 0];

/** Whether stamp `a` is newer than `b` (see above). */
function isNewer(doc: Doc, a: Stamp, b: Stamp) {
  if (a.t !== b.t) return a.t > b.t;
  if (a.s !== b.s) {
    const ids = doc["_crdt"]!.ids;
    return ids.session(a.s) > ids.session(b.s);
  }
  return a.q > b.q;
}

/** The stamp of a node's insert: its id. */
const insertStamp = (node: DocNode): Stamp => ({
  t: node["_clock"],
  s: node["_session"],
  q: 0,
});

/** The id of clock `c` of the session of index `s`. */
const idOf = (doc: Doc, s: number, c: number) =>
  `${doc["_crdt"]!.ids.session(s)}.${numberToBase64(c)}`;

/** A node and what is in it. */
function subtreeOf(node: DocNode) {
  const nodes: DocNode[] = [];
  node.descendants({ includeSelf: true }).forEach((each) => nodes.push(each));
  return nodes;
}

/** The links, deleted nodes, ghosts and batches of a document of `crdt()`. */
export class NodeLinks {
  private readonly _doc: Doc;
  /** The newest link of each node that has one. */
  readonly links = new Map<string, NodeLink>();
  /**
   * The nodes that hang from each place, oldest first: right after a node
   * (by its id), right before one, or at the start of a box. Plain ids as
   * keys: their hashes are kept, and a load makes no strings for them.
   */
  private readonly _after = new Map<string, string[]>();
  private readonly _before = new Map<string, string[]>();
  private readonly _start = new Map<string, string[]>();
  /** The nodes whose link is cut, to break a circle. */
  protected _cuts = new Set<string>();
  /** The nodes whose box is cut, to break a circle of boxes: in the root. */
  protected _toRoot = new Set<string>();
  /** The boxes whose order must be read again. */
  private _dirty = new Set<string>();
  /** The nodes whose link changed since the last `_flush`. */
  private readonly _changed = new Set<string>();
  /** The nodes moved since the last `_flush`: they can close a circle. */
  private readonly _moved = new Set<string>();
  /** The order of each box, deleted nodes too. */
  private readonly _order = new Map<string, string[]>();
  /** The box of each node with a place. */
  private readonly _boxOf = new Map<string, string>();
  /**
   * The deleted nodes. Each keeps its link, as Yjs keeps deleted items:
   * another replica can hang a node from it at the same time, and no one
   * knows when all have seen the delete.
   */
  readonly dead = new Set<string>();
  /** The nodes out of the tree that are not deleted. */
  readonly ghosts = new Map<string, DocNode>();
  /** The stamps of the values set after their node's insert. */
  readonly stamps = new Map<string, Map<string, Stamp>>();
  /** The clocks of the batches applied, by session: pairs `from, to`. */
  readonly covered = new Map<number, number[]>();
  /** The batches that wait for what they name. */
  pending: Operations[] = [];
  /** What undoes each change of the transaction (see `rollback`). */
  private _journal: (() => void)[] = [];
  /** The boxes whose children in the tree may have to change (see `sync`). */
  readonly touched = new Set<string>();
  /**
   * The new nodes of a batch of others, and the ones it deletes, whose boxes
   * need no more than them put in or taken out (see `sync`).
   */
  added: string[] = [];
  killed: string[] = [];
  /** The nodes that the transaction gave a new link. */
  readonly relinked = new Set<string>();
  /** The nodes that the transaction inserted. */
  readonly created = new Set<string>();
  /** The row of the move of each node that the transaction moved. */
  readonly moveRows = new Map<string, MoveNodes>();
  /** The nodes that the batch of another replica being applied inserted. */
  readonly fresh = new Set<string>();

  constructor(doc: Doc) {
    this._doc = doc;
  }

  // ### Links

  /**
   * The map of `_after`, `_before` or `_start` that node `id` hangs in with
   * `link`, and its key there.
   */
  private _placeOf(
    id: string,
    link: NodeLink,
  ): [Map<string, string[]>, string] {
    if (this._toRoot.has(id)) return [this._start, this._doc.root.id];
    if (link.anchor === "" || this._cuts.has(id))
      return [this._start, link.box];
    return [link.before ? this._before : this._after, link.anchor];
  }

  private _addKid(id: string, link: NodeLink) {
    const [map, key] = this._placeOf(id, link);
    const kids = map.get(key);
    if (!kids) {
      map.set(key, [id]);
      return;
    }
    let i = kids.length;
    while (
      i > 0 &&
      isNewer(this._doc, this.links.get(kids[i - 1]!)!.stamp, link.stamp)
    )
      i--;
    kids.splice(i, 0, id);
  }

  /** Takes `id` out of where its link, as it is now, hangs it. */
  private _removeKid(id: string) {
    const [map, key] = this._placeOf(id, this.links.get(id)!);
    const kids = map.get(key)!;
    if (kids.length === 1) map.delete(key);
    else kids.splice(kids.indexOf(id), 1);
  }

  /** The link of `id` changed: its box and the box it goes to change. */
  private _changedLink(id: string) {
    const box = this._boxOf.get(id);
    if (box !== undefined) this._dirty.add(box);
    // Also the box that shows it: an edit of this replica moves it in the
    // tree before the orders are read again.
    const shown = this._doc["_nodeMap"].get(id)?.parent;
    if (shown) this._dirty.add(shown.id);
    this._changed.add(id);
  }

  /** Sets the link of `id`, as it is: with `isLoad`, without a record. */
  put(id: string, link: NodeLink, isLoad = false) {
    const old = this.links.get(id);
    if (old) this._removeKid(id);
    this.links.set(id, link);
    this._addKid(id, link);
    if (old || link.moved || isLoad || !this._putNew(id, link)) {
      this._changedLink(id);
      if (link.moved) this._moved.add(id);
    }
    if (isLoad) return;
    this.relinked.add(id);
    this._journal.push(() => {
      this._removeKid(id);
      if (old) {
        this.links.set(id, old);
        this._addKid(id, old);
      } else this.links.delete(id);
      this._changedLink(id);
      this._moved.add(id);
    });
  }

  /**
   * Puts the new node `id`, which nothing hangs from, in the order of its
   * box, without reading the box again. Not if the orders are not read yet:
   * then it returns `false`.
   */
  private _putNew(id: string, { anchor, before, box: start }: NodeLink) {
    if (this._changed.size > 0 || this._dirty.size > 0 || this._moved.size > 0)
      return false;
    const box = anchor === "" ? start : this._boxOf.get(anchor)!;
    let order = this._order.get(box);
    if (!order) this._order.set(box, (order = []));
    const kids = (
      anchor === "" ? this._start : before ? this._before : this._after
    ).get(anchor || box)!;
    const at = kids.lastIndexOf(id);
    // Right after the last of what hangs from the one before it there, or
    // next to its anchor.
    let left = kids[at - 1];
    let index = 0;
    if (left !== undefined) {
      for (let next: string[] | undefined; (next = this._after.get(left)); )
        left = next.at(-1)!;
      index = order.lastIndexOf(left) + 1;
    } else if (anchor !== "") {
      // The first of the ones before it goes before what hangs before them.
      let first = anchor;
      if (before && at < kids.length - 1) {
        first = kids[at + 1]!;
        for (let next: string[] | undefined; (next = this._before.get(first)); )
          first = next[0]!;
      }
      index = order.lastIndexOf(first) + (before ? 0 : 1);
    }
    order.splice(index, 0, id);
    this._boxOf.set(id, box);
    if (this._doc["_crdt"]!.isRemote) this.added.push(id);
    else this.touched.add(box);
    return true;
  }

  /** The anchor of `id` as the order reads it: none if its link is cut. */
  anchorOf(id: string) {
    return this._toRoot.has(id) ? "" : this._rawAnchorOf(id);
  }

  /** `anchorOf`, without the cuts of circles of boxes. */
  private _rawAnchorOf(id: string) {
    return this._cuts.has(id) ? "" : this.links.get(id)!.anchor;
  }

  /** Reads again the order of the boxes that changed. */
  private _flush() {
    if (this._changed.size === 0 && this._dirty.size === 0) return;
    if (this._moved.size > 0) this._circles();
    const changed = [...this._changed];
    this._read();
    // Cutting a circle of boxes changes links: their boxes are read again.
    if (this._boxCircles(changed)) this._read();
  }

  /** Reads again the order of the boxes that changed (see `_flush`). */
  private _read() {
    const found = new Map<string, string | undefined>();
    for (const id of this._changed) {
      const box = this._boxFor(id, found);
      if (box !== undefined) this._dirty.add(box);
    }
    this._changed.clear();
    const dirty = this._dirty;
    this._dirty = new Set();
    // A node that leaves a box makes it dirty too: the walks below find
    // each node of these orders again.
    for (const box of dirty)
      for (const id of this._order.get(box) ?? []) this._boxOf.delete(id);
    for (const box of dirty) {
      const order = this._walk(box);
      this._order.set(box, order);
      for (const id of order) this._boxOf.set(id, box);
      this.touched.add(box);
    }
  }

  /** The box that `id` hangs in, through its anchors, if it has a place. */
  private _boxFor(id: string, found: Map<string, string | undefined>) {
    const path: string[] = [];
    let box: string | undefined;
    for (let at = id; ; ) {
      if (found.has(at)) {
        box = found.get(at);
        break;
      }
      if (!this._changed.has(at) && this._boxOf.has(at)) {
        box = this._boxOf.get(at);
        break;
      }
      const link = this.links.get(at);
      if (!link) break;
      path.push(at);
      if (this._toRoot.has(at)) {
        box = this._doc.root.id;
        break;
      }
      const anchor = this.anchorOf(at);
      if (anchor === "") {
        box = link.box;
        break;
      }
      at = anchor;
    }
    for (const at of path) found.set(at, box);
    return box;
  }

  /** The order of `box`: what hangs from its start, in order. */
  private _walk(box: string) {
    const out: string[] = [];
    // Each id with whether to write it (1) or to go into it (0).
    const stack: string[] = [];
    const marks: number[] = [];
    const push = (kids: string[] | undefined) => {
      if (!kids) return;
      for (let i = kids.length - 1; i >= 0; i--) {
        stack.push(kids[i]!);
        marks.push(0);
      }
    };
    push(this._start.get(box));
    while (stack.length > 0) {
      const top = stack.pop()!;
      if (marks.pop() === 1) {
        out.push(top);
        continue;
      }
      push(this._after.get(top));
      stack.push(top);
      marks.push(1);
      push(this._before.get(top));
    }
    return out;
  }

  /** Cuts the newest link of each circle, and only those. */
  private _circles() {
    const candidates = new Set([...this._moved, ...this._cuts]);
    this._moved.clear();
    const cuts = new Set<string>();
    const done = new Set<string>();
    for (const start of candidates) {
      const path: string[] = [];
      const index = new Map<string, number>();
      let at = start;
      while (at !== "" && this.links.has(at) && !done.has(at)) {
        const from = index.get(at);
        if (from !== undefined) {
          let newest = at;
          for (const id of path.slice(from + 1))
            if (
              isNewer(
                this._doc,
                this.links.get(id)!.stamp,
                this.links.get(newest)!.stamp,
              )
            )
              newest = id;
          cuts.add(newest);
          break;
        }
        index.set(at, path.length);
        path.push(at);
        at = this.links.get(at)!.anchor;
      }
      for (const id of path) done.add(id);
    }
    const flip = (id: string, isCut: boolean) => {
      this._removeKid(id);
      if (isCut) this._cuts.add(id);
      else this._cuts.delete(id);
      this._addKid(id, this.links.get(id)!);
      this._changedLink(id);
    };
    for (const id of [...this._cuts]) if (!cuts.has(id)) flip(id, false);
    for (const id of cuts) if (!this._cuts.has(id)) flip(id, true);
  }

  /**
   * Cuts each circle of boxes (A in B and B in A), as the links say without
   * these cuts: at its newest link, of its nodes or of what they hang from
   * in their boxes, whose node goes to the start of the root. The circles
   * can only go through `changed` or the cuts there are. Returns whether a
   * cut changed.
   */
  private _boxCircles(changed: string[]) {
    const root = this._doc.root.id;
    const toRoot = this._toRoot;
    // The nodes that `id` hangs from in its box, it first: the last one's
    // link says the box.
    const pathOf = (id: string) => {
      const path = [id];
      for (let at = this._rawAnchorOf(id); at !== ""; )
        at = this._rawAnchorOf(path[path.push(at) - 1]!);
      return path;
    };
    // Where a cut is, a node is in the root (see `_boxFor`).
    const boxOf = (id: string) => {
      const box = this._boxOf.get(id);
      return box === root && toRoot.size > 0
        ? this.links.get(pathOf(id).at(-1)!)?.box
        : box;
    };
    const cuts = new Set<string>();
    const done = new Set<string>();
    for (const start of [...changed, ...toRoot]) {
      const path: string[] = [];
      const index = new Map<string, number>();
      let at: string | undefined = start;
      while (at !== undefined && at !== root && !done.has(at)) {
        const from = index.get(at);
        if (from !== undefined) {
          let newest = at;
          for (const id of path.slice(from).flatMap(pathOf)) {
            const stamp = this.links.get(id)!.stamp;
            if (isNewer(this._doc, stamp, this.links.get(newest)!.stamp))
              newest = id;
          }
          cuts.add(newest);
          break;
        }
        index.set(at, path.length);
        path.push(at);
        at = boxOf(at);
      }
      for (const id of path) done.add(id);
    }
    let isChanged = false;
    const flip = (id: string, isCut: boolean) => {
      isChanged = true;
      this._removeKid(id);
      if (isCut) toRoot.add(id);
      else toRoot.delete(id);
      this._addKid(id, this.links.get(id)!);
      this._changedLink(id);
    };
    for (const id of [...toRoot]) if (!cuts.has(id)) flip(id, false);
    for (const id of cuts) if (!toRoot.has(id)) flip(id, true);
    return isChanged;
  }

  /** The nodes whose link is cut, to break a circle (see `_circles`). */
  cuts() {
    this._flush();
    return [...this._cuts, ...this._toRoot];
  }

  /** The order of `box`, deleted nodes too. */
  orderOf(box: string): readonly string[] {
    this._flush();
    return this._order.get(box) ?? [];
  }

  /**
   * Reads the order of the boxes now: after a load, so that a link that
   * changes later takes its node out of the box it is in.
   */
  readOrders() {
    this._flush();
  }

  /** What a load leaves for later (see `readLinks`). */
  private _later: (() => void) | undefined = undefined;

  /** Leaves `make` until the links are needed (see `ready`). */
  later(make: () => void) {
    this._later = make;
  }

  /** The links, after what a load left for later. */
  ready() {
    const make = this._later;
    if (make) {
      this._later = undefined;
      make();
    }
    return this;
  }

  /**
   * Links each node of the tree of a document being loaded right after the
   * one before it, or at the start of its parent, since its insert: what
   * `put` and a walk of each box would do, without them. The links that the
   * stored document says come after, with `put`.
   */
  loadTree(root: DocNode) {
    const { links, _after, _start, _order, _boxOf } = this;
    const stack: DocNode[] = [root];
    while (stack.length > 0) {
      const box = stack.pop()!;
      const boxId = box.id;
      const order: string[] = [];
      let prev = "";
      for (let node = box.first; node; node = node.next) {
        const id = node.id;
        links.set(id, {
          anchor: prev,
          before: false,
          box: boxId,
          stamp: insertStamp(node),
          moved: false,
        });
        if (prev === "") _start.set(boxId, [id]);
        else _after.set(prev, [id]);
        _boxOf.set(id, boxId);
        order.push(id);
        if (node.first) stack.push(node);
        prev = id;
      }
      if (order.length > 0) _order.set(boxId, order);
    }
  }

  /** The box of `id`, if it has a place. */
  boxOf(id: string) {
    this._flush();
    return this._boxOf.get(id);
  }

  /** Whether node `id` is shown: in the tree. */
  isVisible(id: string) {
    const root = this._doc.root.id;
    for (let at = id; at !== root; ) {
      const box = this.dead.has(at) ? undefined : this.boxOf(at);
      if (box === undefined) return false;
      at = box;
    }
    return true;
  }

  /**
   * Where something goes right after `left` in `box` ("" for its start), but
   * before what follows it there: only what others add at the same time
   * hangs from the same place.
   */
  between(box: string, left: string, skip?: ReadonlySet<string>): Place {
    const list = this.orderOf(box);
    let i = left === "" ? 0 : list.lastIndexOf(left) + 1;
    while (skip && i < list.length && skip.has(list[i]!)) i++;
    const next = list[i];
    if (next !== undefined) {
      const anchor = this.anchorOf(next);
      if (anchor === left) return { anchor: next, before: true };
      // Right after `left`, which is the last of what hangs before `next`,
      // if this transaction linked some of it: an insert's stamp is its id,
      // which can be older than a move of the same transaction there.
      if (
        anchor !== "" &&
        this.links.get(next)!.before &&
        !this._before
          .get(next)
          ?.some((id) => !skip?.has(id) && this.relinked.has(id))
      )
        return { anchor: next, before: true };
    }
    return { anchor: left, before: false };
  }

  // ### Deletes

  /** Kills node `id` for good. `node`, if it is shown, comes back on abort. */
  kill(id: string, node?: DocNode) {
    const ghost = this.ghosts.get(id);
    // Its values are dropped: whichever came first, its delete or a value.
    const stamps = this.stamps.get(id);
    this.dead.add(id);
    this.ghosts.delete(id);
    this.stamps.delete(id);
    // It keeps its link: it has a box.
    const box = this.boxOf(id)!;
    if (this._doc["_crdt"]!.isRemote) this.killed.push(id);
    else this.touched.add(box);
    this._journal.push(() => {
      this.dead.delete(id);
      if (stamps) this.stamps.set(id, stamps);
      // Out of the tree: it comes back as a ghost (see `sync`).
      const back = ghost ?? node;
      if (back && !this._doc["_nodeMap"].has(id)) this.ghosts.set(id, back);
      this.touched.add(box);
    });
  }

  // ### State values

  /** The stamp of the value of `key` of `node`. */
  stampOf(node: DocNode, key: string) {
    return this.stamps.get(node.id)?.get(key) ?? insertStamp(node);
  }

  /** Sets the stamp of the value of `key` of node `id`. */
  setStamp(id: string, key: string, stamp: Stamp) {
    let stamps = this.stamps.get(id);
    if (!stamps) this.stamps.set(id, (stamps = new Map<string, Stamp>()));
    const keys = stamps;
    const old = keys.get(key);
    keys.set(key, stamp);
    this._journal.push(() => {
      if (old) keys.set(key, old);
      else keys.delete(key);
    });
  }

  // ### Batches

  /** Whether the clocks `from` to `to` of session `s` were applied. */
  covers(s: number, from: number, to = from) {
    const pairs = this.covered.get(s) ?? [];
    for (let i = 0; i < pairs.length && pairs[i]! <= from; i += 2)
      if (to <= pairs[i + 1]!) return true;
    return false;
  }

  /** Records that the clocks `from` to `to` of session `s` were applied. */
  cover(s: number, from: number, to: number) {
    const old = this.covered.get(s);
    const pairs = old ? [...old] : [];
    let i = 0;
    while (i < pairs.length && pairs[i + 1]! < from - 1) i += 2;
    let start = from;
    let end = to;
    let j = i;
    while (j < pairs.length && pairs[j]! <= to + 1) {
      start = Math.min(start, pairs[j]!);
      end = Math.max(end, pairs[j + 1]!);
      j += 2;
    }
    pairs.splice(i, j - i, start, end);
    this.covered.set(s, pairs);
    this._journal.push(() => {
      if (old) this.covered.set(s, old);
      else this.covered.delete(s);
    });
  }

  /** Sets the batches that wait. */
  setPending(pending: Operations[]) {
    const old = this.pending;
    this.pending = pending;
    this._journal.push(() => (this.pending = old));
  }

  /** Records `undo`, which undoes a change, for `rollback`. */
  record(undo: () => void) {
    this._journal.push(undo);
  }

  /** Undoes what the transaction changed. */
  rollback() {
    // Nothing changed since the load that left the links for later.
    if (this._later) return;
    // Each node is first in the box it is in now: a node that leaves its box
    // takes that box to read again.
    this._flush();
    const journal = this._journal;
    this._journal = [];
    for (let i = journal.length - 1; i >= 0; i--) journal[i]!();
  }

  /** Starts the next transaction. */
  reset() {
    this._journal = [];
    this.touched.clear();
    this.added = [];
    this.killed = [];
    this.relinked.clear();
    this.created.clear();
    this.moveRows.clear();
  }
}

/** The links of `doc`, a document of `crdt()`. */
const linksOf = (doc: Doc) => doc["_crdt"]!.links.ready();

// ### The edits of this replica

/** The stamp of the next move of the transaction (see "Stamps"). */
function moveStamp(doc: Doc, id: string): Stamp {
  const ordinal = doc["_crdt"]!.moves++;
  const ids = doc["_crdt"]!.ids;
  // By its id: the transaction can have deleted it already.
  // Its place counts from 1: after its insert's (0), and never the same as
  // another move of the edit, also of a new node.
  if (linksOf(doc).created.has(id)) {
    const s = ids.split(id);
    return { t: ids.splitClock, s, q: ordinal + 1 };
  }
  return { t: doc["_crdt"]!.txMade, s: ids["_index"], q: ordinal + 1 };
}

/** A link as a row: `[2, id, 0, box, prev, next]`. */
function linkRow(doc: Doc, id: string, box: string, place: Place): MoveNodes {
  const [prev, next] = rowPlace(place);
  return [2, id, 0, box === doc.root.id ? 0 : box, prev, next];
}

/** The place of a row's `prev` and `next` (see `rowPlace`). */
const placeOfRow = (prev: string | 0, next: string | 0): Place => ({
  anchor: prev || next || "",
  before: next !== 0,
});

/**
 * Gives each node whose link is cut, to break a circle, a link of its own
 * where it is seen, before an edit of this replica changes links: else a
 * newer link of the edit could cut the circle at another node, and the tree
 * here, which the edit changes itself, would not show it. It hangs right
 * after what is before it and what hangs from it, or right before what is
 * after them: never from one of them, which would close a circle again.
 */
function settleCuts(doc: Doc) {
  const links = linksOf(doc);
  const settled = new Set<string>();
  // The cuts as they are after each one: its link can end another circle.
  const next = () => links.cuts().find((cut) => !settled.has(cut));
  for (let id = next(); id !== undefined; id = next()) {
    settled.add(id);
    const box = links.boxOf(id)!;
    const order = links.orderOf(box);
    const under = order.filter(reacher(links, id));
    const left = order[order.indexOf(under[0]!) - 1];
    const right = order[order.indexOf(under.at(-1)!) + 1];
    const place =
      left !== undefined
        ? { anchor: left, before: false }
        : { anchor: right ?? "", before: right !== undefined };
    relink(doc, id, box, place);
  }
}

/** Whether a node reaches `id` through its anchors: it hangs from it. */
function reacher(links: NodeLinks, id: string) {
  const reaches = new Map<string, boolean>();
  const reach = (x: string): boolean => {
    let result = reaches.get(x);
    if (result === undefined) {
      const anchor = links.anchorOf(x);
      result = x === id || (anchor !== "" && reach(anchor));
      reaches.set(x, result);
    }
    return result;
  };
  return reach;
}

/**
 * Gives node `id` a new link at `place` in `box`: a row for the others.
 * Returns the row that puts back the link it had.
 */
function relink(doc: Doc, id: string, box: string, place: Place) {
  const links = linksOf(doc);
  const old = links.links.get(id)!;
  // Only the last move of a node in an edit counts: an earlier one leaves
  // the batch (Lexical moves a node twice when it joins paragraphs).
  const earlier = links.moveRows.get(id);
  if (earlier) dropMove(doc, earlier);
  const row = linkRow(doc, id, box, place);
  doc["_operations"][0].push(row);
  links.moveRows.set(id, row);
  links.put(id, { ...place, box, stamp: moveStamp(doc, id), moved: true });
  return linkRow(doc, id, old.box, old);
}

/**
 * Takes the move `row` out of the transaction's batch. The moves after it
 * take the place in the edit one less, as the others count them from the
 * batch (see `applyRemote`): an edit's moves keep their order.
 */
function dropMove(doc: Doc, row: MoveNodes) {
  const links = linksOf(doc);
  const ordered = doc["_operations"][0];
  const at = ordered.indexOf(row);
  ordered.splice(at, 1);
  doc["_crdt"]!.moves--;
  for (let i = at; i < ordered.length; i++) {
    const op = ordered[i]!;
    if (op[0] !== 2) continue;
    const link = links.links.get(op[1])!;
    const { stamp } = link;
    links.put(op[1], { ...link, stamp: { ...stamp, q: stamp.q - 1 } });
  }
}

/**
 * The place of an insert into `parent` right before `next`, or at its end:
 * after what is before it there, deleted nodes too, unless the edit said
 * after which node (`CrdtDoc.left`) or exactly where (`CrdtDoc.place`).
 */
export function insertPlace(
  doc: Doc,
  parent: DocNode,
  next: DocNode | undefined,
): Place {
  const links = linksOf(doc);
  const place = doc["_crdt"]!.place;
  const left = doc["_crdt"]!.left;
  doc["_crdt"]!.place = undefined;
  doc["_crdt"]!.left = undefined;
  if (place) return place;
  const box = parent.id;
  if (left !== undefined) return links.between(box, left);
  const list = links.orderOf(box);
  const before = next ? list[list.lastIndexOf(next.id) - 1] : list.at(-1);
  return links.between(box, before ?? "");
}

/**
 * Nodes inserted again take new ids, they and what is in them, as deleted
 * nodes never come back (see above).
 */
export function renew(nodes: readonly DocNode[]) {
  for (const node of nodes)
    for (const each of subtreeOf(node)) {
      const id = each["_id"];
      if (id !== undefined) leaveBehind(each, id);
      else each["_id"] = undefined;
    }
}

/**
 * The deleted node `id` is inserted again as a new one: a node of its own
 * keeps the old id, with its hidden texts (an undo of its delete finds its
 * letters there) and, if others still see it, its values (their batches that
 * name the old id change that one).
 */
function leaveBehind(node: DocNode, id: string) {
  const doc = node.doc;
  const links = linksOf(doc);
  const standIn = doc["_storedNode"](id, node.type, -1, 0);
  Object.assign(standIn["_values"](), node["_values"]());
  const textKeys = doc["_resolvedNodeDefs"].get(node.type)!.textKeys;
  const undo = textKeys && leave(node, id, textKeys, standIn);
  const isGhost = links.ghosts.get(id) === node;
  if (isGhost) links.ghosts.set(id, standIn);
  // What was moved into it in this transaction was moved into the old one.
  const movedInto = doc["_movedInto"];
  if (movedInto?.delete(node)) movedInto.add(standIn);
  const values = { ...node["_values"]() };
  const [session, clock] = [node["_session"], node["_clock"]];
  node["_id"] = undefined;
  // An abort: it is the deleted node again, out of the tree, which a sync
  // shows if the abort brings it back (see `sync`).
  links.record(() => {
    // Unless it was deleted again: then it only names where it was.
    const { parent, prev } = node;
    if (parent && (prev ? prev.next : parent.first) === node) takeOut(node);
    doc["_nodeMap"].delete(node["_id"]!);
    node["_id"] = id;
    node["_session"] = session;
    node["_clock"] = clock;
    // Also the ones set after it, which a value row cannot name now.
    const now = node["_values"]();
    for (const key of Object.keys(now)) if (!(key in values)) delete now[key];
    Object.assign(now, values);
    undo?.();
    if (isGhost) links.ghosts.set(id, node);
  });
}

/** Links the new nodes of an insert row: the first at `place`, each after the one before. */
export function linkInserted(
  doc: Doc,
  nodes: readonly DocNode[],
  box: string,
  place: Place,
) {
  const links = linksOf(doc);
  let at = place;
  for (const node of nodes) {
    const id = node.id;
    links.created.add(id);
    links.put(id, { ...at, box, stamp: insertStamp(node), moved: false });
    at = { anchor: id, before: false };
  }
}

/**
 * Links a move of `nodes` into `parent`, as the tree has it already, one
 * node after the other. Each one first pins where they are the nodes that
 * hang from it (see `pinStays`), then goes where `position` says: after
 * `target`, at the start of `parent`, or right before `target` or at the end
 * of `parent`, after their deleted nodes too. The inverse puts back the link
 * of each node, then the ones of the nodes it pinned.
 */
export function linkMoved(
  doc: Doc,
  nodes: readonly DocNode[],
  parent: DocNode,
  position: "append" | "prepend" | "before" | "after",
  target: DocNode,
) {
  const links = linksOf(doc);
  const box = parent.id;
  const inverse = doc["_inverseOperations"][0];
  let left: string | undefined =
    position === "after" ? target.id : position === "prepend" ? "" : undefined;
  for (const node of nodes) {
    const id = node.id;
    const undo = pinStays(doc, id);
    if (left === undefined) {
      const list = links.orderOf(box).filter((x) => x !== id);
      const at = position === "append" ? list.length : list.indexOf(target.id);
      left = list[at - 1] ?? "";
    }
    const place = links.between(box, left, new Set([id]));
    undo.unshift(relink(doc, id, box, place));
    for (let i = undo.length - 1; i >= 0; i--) inverse.push(undo[i]!);
    left = id;
  }
}

/**
 * Pins where they are seen the nodes that hang from `id`, which moves: the
 * ones right on it go one after the other where it was, and those whose cut
 * link hangs from it go where they are. Returns the rows that put back the
 * links of the first ones.
 */
function pinStays(doc: Doc, id: string, only?: (id: string) => boolean) {
  settleCuts(doc);
  const links = linksOf(doc);
  const box = links.boxOf(id)!;
  const all = links.orderOf(box);
  const under = new Set(all.filter(reacher(links, id)));
  const prev = all[all.findIndex((x) => under.has(x)) - 1] ?? "";
  const stays = all.filter(
    (x) => x !== id && links.anchorOf(x) === id && (only?.(x) ?? true),
  );
  const undo: MoveNodes[] = [];
  const seen = all.filter((x) => x !== id);
  for (const [i, stay] of stays.entries()) {
    // Right after what is seen before it: after the one before, also what
    // hangs from that one, whose stamps can go before its new link.
    const first = seen.findIndex(reacher(links, stay));
    const at =
      i === 0
        ? links.between(box, prev, under)
        : links.between(
            box,
            seen[first - 1]!,
            new Set(all.filter(reacher(links, id))),
          );
    undo.push(relink(doc, stay, box, at));
  }
  return undo;
}

/**
 * The rows that kill `nodes` (and what is in them): runs of ids of a
 * session, each with no other node between its ends, all of batches
 * applied, or all of this one.
 */
export function killRows(doc: Doc, tops: readonly DocNode[]) {
  settleCuts(doc);
  const links = linksOf(doc);
  const nodes = tops.flatMap(subtreeOf);
  const killed = new Set(nodes.map((node) => node.id));
  const sorted = [...nodes].sort(
    (a, b) => a["_session"] - b["_session"] || a["_clock"] - b["_clock"],
  );
  const isOther = (id: string) =>
    links.links.has(id) && !links.dead.has(id) && !killed.has(id);
  const isOld = (node: DocNode) => !links.created.has(node.id);
  const rows: [1, string, string | 0][] = [];
  let start: DocNode | undefined;
  let end: DocNode | undefined;
  const close = () => {
    if (start) rows.push([1, start.id, end === start ? 0 : end!.id]);
  };
  for (const node of sorted) {
    const s = node["_session"];
    const c = node["_clock"];
    let joins =
      end?.["_session"] === s &&
      isOld(end) === isOld(node) &&
      (!isOld(node) || links.covers(s, end["_clock"], c));
    for (let k = end ? end["_clock"] + 1 : c; joins && k < c; k++)
      if (isOther(idOf(doc, s, k))) joins = false;
    if (joins) end = node;
    else {
      close();
      start = end = node;
    }
  }
  close();
  for (const node of nodes) links.kill(node.id, node);
  return rows;
}

// ### The edits of others

/**
 * Applies a batch of another replica, or keeps it until what it names is
 * here (see `readyBatch`). A batch applied already does nothing.
 */
export function receive(doc: Doc, operations: Operations) {
  const links = linksOf(doc);
  if (isApplied(doc, operations)) return;
  if (isReady(doc, operations)) return applyRemote(doc, operations);
  const json = JSON.stringify(operations);
  if (!links.pending.some((batch) => JSON.stringify(batch) === json))
    links.setPending([...links.pending, operations]);
}

/** A batch that waited and has now what it names, if any. */
export function readyBatch(doc: Doc) {
  return linksOf(doc).pending.find((batch) => isReady(doc, batch));
}

/** Applies `batch`, which waited (see `readyBatch`), if it is not yet. */
export function applyReady(doc: Doc, batch: Operations) {
  const links = linksOf(doc);
  links.setPending(links.pending.filter((other) => other !== batch));
  receive(doc, batch);
}

/** Forgets `batch`, which waited and failed: it does not wait any more. */
export function dropBatch(doc: Doc, batch: Operations) {
  const links = linksOf(doc);
  links.pending = links.pending.filter((other) => other !== batch);
}

/**
 * Whether a batch only deletes letters. It takes no tick: a delete of
 * letters names the life it ends, so it does the same in any order and
 * again, and it has no stamp. Its head is its first letter, as with a
 * server, which saves the id of a tick in the most common batch after
 * typing.
 */
export const isTickless = ([ordered, patch]: DocDraft) =>
  patch.size === 0 && ordered.length > 0 && ordered.every((op) => op[0] === 8);

/**
 * The session and the tick of a batch: those of its head. A batch without a
 * tick (see `isTickless`) has none: session -1.
 */
function headOf(doc: Doc, operations: Operations) {
  if (isTickless(decodeCrdtOperations(operations))) return { s: -1, t: 0 };
  const ids = doc["_crdt"]!.ids;
  const s = ids.split(operations[0]);
  return { s, t: ids.splitClock };
}

/** Whether the batch was applied already. */
function isApplied(doc: Doc, operations: Operations) {
  const { s, t } = headOf(doc, operations);
  return s >= 0 && linksOf(doc).covers(s, t);
}

/**
 * Whether a batch names only what this replica has: nodes and letters of
 * batches applied, and its own (every id of its head's session from its
 * tick on). A delete of a range needs every id in it: one that is not here
 * yet would be left out.
 */
function isReady(doc: Doc, operations: Operations) {
  const links = linksOf(doc);
  const ids = doc["_crdt"]!.ids;
  const root = doc.root.id;
  const { s, t } = headOf(doc, operations);
  const has = (id: string | 0, length = 1) => {
    if (id === 0 || id === root) return true;
    const session = ids.split(id);
    const from = ids.splitClock;
    // The batch's own ids, from its tick on.
    const to =
      s >= 0 && session === s
        ? Math.min(from + length, t) - 1
        : from + length - 1;
    return to < from || links.covers(session, from, to);
  };
  // The ids from `start` to `end`, of one session (see `killRows`). A row
  // whose ends are of two sessions names only them.
  const hasRange = (start: string, end: string | 0) => {
    if (end === 0) return has(start);
    const session = ids.split(end);
    const to = ids.splitClock;
    if (ids.split(start) !== session) return has(start) && has(end);
    return has(start, to - ids.splitClock + 1);
  };
  const [ordered, patch] = decodeCrdtOperations(operations);
  for (const op of ordered) {
    let names: (string | 0)[];
    switch (op[0]) {
      case 0:
        names = [op[2], op[3], op[4]];
        break;
      case 1:
      case 8:
        if (!hasRange(op[1], op[2])) return false;
        names = [];
        break;
      case 2:
        names = [op[1], op[3], op[4], op[5]];
        break;
      case 7: {
        const [, start, text, parent, prev, next, life] = op;
        if (life > 0 && !has(start, text.length)) return false;
        names = [parent === 0 ? 0 : parent[0], prev, next];
        break;
      }
      case 9:
        names = op[1].flatMap((link) => [
          link.text[0],
          link.letter,
          link.parent,
          link.slot,
          link.real ?? 0,
        ]);
        break;
    }
    if (!names.every((id) => has(id))) return false;
  }
  for (const id of patch.keys()) if (!has(id)) return false;
  return true;
}

/** The last clock of session `s` that a batch takes, from `t` on. */
function lastClock(doc: Doc, [ordered, patch]: DocDraft, s: number, t: number) {
  const ids = doc["_crdt"]!.ids;
  let last = t;
  const see = (id: string, length = 1) => {
    if (ids.split(id) === s) last = Math.max(last, ids.splitClock + length - 1);
  };
  for (const op of ordered)
    if (op[0] === 0) for (const [id] of op[1]) see(id);
    else if (op[0] === 7 && op[6] === 0) see(op[1], op[2].length);
    else if (op[0] === 9 && op[2] !== "") see(op[2], op[1].length);
  for (const id of patch.keys()) see(id);
  return last;
}

/**
 * Applies a batch of another replica: its rows of nodes change the links,
 * and the tree takes what they say (`sync`) before a row of letters, which
 * `crdtText.ts` applies.
 */
function applyRemote(doc: Doc, operations: Operations) {
  const ids = doc["_crdt"]!.ids;
  const links = linksOf(doc);
  const root = doc.root.id;
  const { s, t } = headOf(doc, operations);
  const draft = decodeCrdtOperations(operations);
  const [ordered, patch] = draft;
  const created = links.fresh;
  created.clear();
  // The tick of the batch's edit: its moves of letters have it too.
  doc["_crdt"]!.txMade = t;
  let moves = 0;
  let isSynced = true;
  for (const op of ordered) {
    if (op[0] >= 7 && !isSynced) {
      sync(doc);
      isSynced = true;
    }
    switch (op[0]) {
      case 0: {
        const [, list, parent, prev, next] = op;
        const box = parent === 0 ? root : parent;
        let place = placeOfRow(prev, next);
        for (const [id, type] of list) {
          const node = doc["_insertedNode"](id, type);
          links.ghosts.set(id, node);
          links.record(() => links.ghosts.delete(id));
          created.add(id);
          links.created.add(id);
          const stamp = insertStamp(node);
          links.put(id, { ...place, box, stamp, moved: false });
          place = { anchor: id, before: false };
        }
        isSynced = false;
        break;
      }
      case 1:
        killRun(doc, op[1], op[2]);
        isSynced = false;
        break;
      case 2: {
        const [, id, , parent, prev, next] = op;
        const ordinal = moves++;
        // A node of the batch: by its id, as its author gives it (see
        // `moveStamp`), also if the batch deleted it already.
        const stamp: Stamp = created.has(id)
          ? { s: ids.split(id), t: ids.splitClock, q: ordinal + 1 }
          : { t, s, q: ordinal + 1 };
        // Its link is here, also if it was deleted: none is dropped.
        const old = links.links.get(id)!;
        if (isNewer(doc, old.stamp, stamp)) break;
        const box = parent === 0 ? root : parent;
        links.put(id, { ...placeOfRow(prev, next), box, stamp, moved: true });
        isSynced = false;
        break;
      }
      case 7:
        insertRow(doc, op);
        break;
      case 8:
        deleteRow(doc, op[1], op[2], op[3]);
        break;
      case 9:
        applyMove(doc, op);
        break;
    }
  }
  if (!isSynced) sync(doc);
  for (const [id, state] of patch) {
    const node = doc.getNodeById(id) ?? links.ghosts.get(id);
    // A node deleted in this transaction is still in the tree until it ends.
    if (!node || links.dead.has(id)) continue;
    setValues(doc, node, state, created.has(id) ? undefined : { t, s, q: 0 });
  }
  if (s < 0) return;
  const last = lastClock(doc, draft, s, t);
  links.cover(s, t, last);
  doc["_crdt"]!.ids.saw(last + 1);
}

/** Kills the nodes of ids `start` to `end` (see `killRows`). */
function killRun(doc: Doc, start: string, end: string | 0) {
  const links = linksOf(doc);
  const ids = doc["_crdt"]!.ids;
  const s = ids.split(start);
  const from = ids.splitClock;
  ids.split(end || start);
  const to = ids.splitClock;
  for (let c = from; c <= to; c++) {
    const id = idOf(doc, s, c);
    if (!links.links.has(id) || links.dead.has(id)) continue;
    const node = doc.getNodeById(id);
    if (!node && links.fresh.has(id)) forgetFresh(doc, id);
    // With the node, for an abort to put it back.
    links.kill(id, node);
  }
}

/**
 * A node that the batch being applied made and deletes while it is out of
 * the tree here (it went into a box deleted at the same time): as `hide`
 * does with one in the tree, its texts go, with what the batch typed in
 * them, unless it moved older letters into them (see `isDeletedNew` in
 * `crdtText.ts`).
 */
function forgetFresh(doc: Doc, id: string) {
  (doc["_deletedNew"] ??= new Set()).add(id);
  const hidden = doc["_crdt"]!.hiddenTexts;
  if (!hidden || doc["_crdt"]!.oldLettersInto?.has(id)) return;
  for (const name of hidden.keys())
    if (name.slice(0, name.indexOf(" ")) === id) hidden.delete(name);
}

/**
 * Sets the values of `state` on `node` that are newer than the ones it has,
 * by `stamp`, or all if it is a new node's. Texts change only through their
 * letters.
 */
function setValues(
  doc: Doc,
  node: DocNode,
  state: Record<string, Json>,
  stamp: Stamp | undefined,
) {
  const links = linksOf(doc);
  const textKeys = doc["_resolvedNodeDefs"].get(node.type)!.textKeys;
  const isShown = doc.getNodeById(node.id) === node;
  for (const key in state) {
    if (textKeys?.includes(key)) continue;
    if (stamp) {
      if (isNewer(doc, links.stampOf(node, key), stamp)) continue;
      links.setStamp(node.id, key, stamp);
    }
    const value = state[key]!;
    if (equalJson(stateKeyToJson(node, key), value)) continue;
    const values = node["_values"]();
    const had = key in values;
    const old = values[key];
    values[key] = freezeInDev(parseStateKey(node, key, value));
    // An abort puts it back, or its default: the undo of a batch of others
    // is not recorded.
    links.record(() => {
      if (had) values[key] = old;
      else Reflect.deleteProperty(values, key);
    });
    if (isShown && !doc["_diff"].inserted.has(node.id))
      doc["_diff"].updated.add(node.id);
  }
}

// ### The tree

/**
 * Makes the tree what the links say, in the boxes that changed: each box in
 * the tree has its nodes that are not deleted, in order. A node that leaves
 * the tree takes what is in it, and waits as a ghost unless it is deleted;
 * a ghost that comes back comes with its texts.
 */
export function sync(doc: Doc) {
  const links = linksOf(doc);
  const root = doc.root;
  const map = doc["_nodeMap"];
  const diff = doc["_diff"];
  // Reading an order reads all that changed, and touches their boxes.
  links.orderOf(root.id);
  const queue: DocNode[] = [];
  for (const id of links.touched) {
    const box = map.get(id);
    if (box && links.isVisible(id)) queue.push(box);
  }
  // The others only take their new nodes in, or their deleted ones out.
  const only = (id: string) => {
    const box = links.boxOf(id)!;
    return !links.touched.has(box) && map.has(box) && links.isVisible(box);
  };
  const added = links.added.filter((id) => !links.dead.has(id) && only(id));
  const killed = links.killed.filter((id) => map.has(id) && only(id));
  links.touched.clear();
  links.added = [];
  links.killed = [];
  const floating = new Map<DocNode, DocNode>();
  for (const box of queue) {
    for (let child = box.first; child; child = child.next)
      floating.set(child, box);
    box["_set"]("first", undefined);
    box["_set"]("last", undefined);
  }
  // Whether a node hangs, through its anchors, from one that the
  // transaction gave a new link: it moves with it.
  const follows = new Map<string, boolean>();
  const isMovedWith = (id: string) => {
    const path: string[] = [];
    let is = false;
    for (let at = id; ; at = links.anchorOf(at)) {
      const known = follows.get(at);
      if (known !== undefined) {
        is = known;
        break;
      }
      path.push(at);
      if (links.relinked.has(at)) {
        is = true;
        break;
      }
      if (!links.links.has(at) || links.anchorOf(at) === "") break;
    }
    for (const at of path) follows.set(at, is);
    return is;
  };
  const isRemote = doc["_crdt"]!.isRemote;
  doc["_crdt"]!.isRemote = true;
  try {
    for (const id of added) {
      const node = links.ghosts.get(id)!;
      const box = map.get(links.boxOf(id)!)!;
      const order = links.orderOf(box.id);
      let i = order.lastIndexOf(id) - 1;
      while (i >= 0 && (links.dead.has(order[i]!) || !map.has(order[i]!))) i--;
      const prev = i < 0 ? undefined : map.get(order[i]!);
      show(doc, node);
      queue.push(node);
      const next = prev ? prev.next : box.first;
      node["_set"]("parent", box);
      node["_set"]("prev", prev);
      node["_set"]("next", next);
      if (prev) prev["_set"]("next", node);
      else box["_set"]("first", node);
      if (next) next["_set"]("prev", node);
      else box["_set"]("last", node);
    }
    // It grows as ghosts come back: the loop reaches the new ones too.
    for (const box of queue) {
      let prev: DocNode | undefined;
      for (const id of links.orderOf(box.id)) {
        if (links.dead.has(id)) continue;
        let node = map.get(id);
        let from: DocNode | undefined;
        if (node) {
          from = floating.get(node);
          if (from) floating.delete(node);
          else {
            // From a box that did not change.
            from = node.parent!;
            takeOut(node);
          }
        } else {
          node = links.ghosts.get(id)!;
          show(doc, node);
          queue.push(node);
        }
        node["_set"]("parent", box);
        node["_set"]("prev", prev);
        node["_set"]("next", undefined);
        if (prev) prev["_set"]("next", node);
        else box["_set"]("first", node);
        prev = node;
        if (from && (from !== box || isMovedWith(id)) && !diff.inserted.has(id))
          diff.moved.add(id);
      }
      box["_set"]("last", prev);
    }
    for (const node of floating.keys()) hide(doc, node);
    for (const id of killed) {
      const node = map.get(id)!;
      takeOut(node);
      hide(doc, node);
    }
  } finally {
    doc["_crdt"]!.isRemote = isRemote;
  }
}

/** Takes `node` out of its siblings. */
function takeOut(node: DocNode) {
  const { prev, next, parent } = node;
  if (prev) prev["_set"]("next", next);
  else parent!["_set"]("first", next);
  if (next) next["_set"]("prev", prev);
  else parent!["_set"]("last", prev);
}

/** Puts a ghost in the tree (its children come with its box). */
function show(doc: Doc, node: DocNode) {
  const links = linksOf(doc);
  const id = node.id;
  const diff = doc["_diff"];
  links.ghosts.delete(id);
  links.record(() => links.ghosts.set(id, node));
  node["_set"]("first", undefined);
  node["_set"]("last", undefined);
  // Its texts come back from the hidden ones before it is in the map: the
  // text engine tells a node that comes back from a loaded one by that.
  const textKeys = doc["_resolvedNodeDefs"].get(node.type)!.textKeys;
  if (textKeys) doc["_textEngine"]!.attach(node, textKeys, []);
  doc["_nodeMap"].set(id, node);
  if (diff.deleted.delete(id)) diff.moved.add(id);
  else diff.inserted.add(id);
}

/** Takes `node` and what is in it out of the tree. */
function hide(doc: Doc, node: DocNode) {
  const links = linksOf(doc);
  const diff = doc["_diff"];
  const map = doc["_nodeMap"];
  for (const each of subtreeOf(node)) {
    const id = each.id;
    map.delete(id);
    // Made and deleted by one edit, or made by one that aborts: no one else
    // saw it, nor typed in it. Not two edits that come in one transaction:
    // others saw the first. Not one that is out only because its box is
    // deleted here: others can show it, and a move can bring it back.
    const made = doc["_crdt"]!.isRemoteTx ? links.fresh : links.created;
    if (made.has(id) && (links.dead.has(id) || !links.links.has(id)))
      (doc["_deletedNew"] ??= new Set()).add(id);
    const textKeys = doc["_resolvedNodeDefs"].get(each.type)!.textKeys;
    if (textKeys) doc["_textEngine"]!.detach(each, textKeys);
    // A ghost also if the transaction aborts: the sync shows it again (see
    // `rollback`).
    if (!links.dead.has(id)) links.ghosts.set(id, each);
    diff.moved.delete(id);
    if (!diff.inserted.delete(id)) diff.deleted.set(id, each);
  }
}

// ### Undo and abort

/**
 * The id that `id` is now: a node or letter that an undo or a redo made
 * again took a new id (see `applyLocal`), as `followRedone` of Yjs.
 */
function nowOf(doc: Doc, id: string) {
  const redone = doc["_crdt"]!.redone;
  for (let next = redone.get(id); next !== undefined; next = redone.get(id))
    id = next;
  return id;
}

/** Whether node `copy` hangs right before `id`, the node it copies. */
function isWith(doc: Doc, copy: string, id: string) {
  const link = linksOf(doc).links.get(copy);
  return link?.anchor === id && link.before;
}

/**
 * The node that holds the place of node `id` now: `id`, with the copies
 * that an undo or a redo made of it right before it (see `applyLocal`), or
 * the first of those that moved on its own. As with a server, where the
 * node itself comes back, what hangs from it goes with it.
 */
function holderOf(doc: Doc, id: string) {
  const redone = doc["_crdt"]!.redone;
  for (let next = redone.get(id); next !== undefined; next = redone.get(id)) {
    if (isWith(doc, next, id)) break;
    id = next;
  }
  return id;
}

/** The first node of the place of `id`: its last copy right before it. */
function frontOf(doc: Doc, id: string) {
  const redone = doc["_crdt"]!.redone;
  for (
    let next = redone.get(id);
    next !== undefined && isWith(doc, next, id);
    next = redone.get(id)
  )
    id = next;
  return id;
}

/** `nowOf` of a node of a row, where `0` is the root or none. */
const nowOfRef = (doc: Doc, id: string | 0) => (id === 0 ? 0 : nowOf(doc, id));

/**
 * The letters of ids `start` to `start + length - 1`, as they are now (see
 * `nowOf`): runs of ids one after the other, each with its offset in them.
 */
function runsNow(doc: Doc, start: string, length: number) {
  const ids = doc["_crdt"]!.ids;
  const s = ids.split(start);
  const c = ids.splitClock;
  const runs: { start: string; from: number; length: number }[] = [];
  let last: { s: number; c: number } | undefined;
  for (let i = 0; i < length; i++) {
    const now = nowOf(doc, idOf(doc, s, c + i));
    const session = ids.split(now);
    const clock = ids.splitClock;
    const run = runs.at(-1);
    if (run && last?.s === session && last.c + 1 === clock) run.length++;
    else runs.push({ start: now, from: i, length: 1 });
    last = { s: session, c: clock };
  }
  return runs;
}

/**
 * `runsNow`, each cut where its letters are in another text: with the text
 * (`where`, see `TextEngine.textOf`).
 */
function runsByText(doc: Doc, start: string, length: number) {
  const ids = doc["_crdt"]!.ids;
  const runs: {
    start: string;
    from: number;
    length: number;
    where: [node: string, key: string] | undefined;
  }[] = [];
  for (const run of runsNow(doc, start, length)) {
    const s = ids.split(run.start);
    const c = ids.splitClock;
    let name: string | undefined;
    for (let k = 0; k < run.length; k++) {
      const id = idOf(doc, s, c + k);
      const where = textOfLetter(doc, id);
      const next = where && `${where[0]} ${where[1]}`;
      const last = runs.at(-1);
      if (k > 0 && last && next === name) last.length++;
      else runs.push({ start: id, from: run.from + k, length: 1, where });
      name = next;
    }
  }
  return runs;
}

/** The number of ids from `start` to `end` (`0`: `start` alone). */
function lengthOf(doc: Doc, start: string, end: string | 0) {
  const ids = doc["_crdt"]!.ids;
  ids.split(start);
  const from = ids.splitClock;
  ids.split(end || start);
  return ids.splitClock - from + 1;
}

/**
 * Applies operations of this replica that are not made through the API: an
 * undo or a redo. A node that it inserts again is deleted, so a new one takes
 * its place, right after it, with its values and texts (a copy), and the
 * letters it puts back there are the ones of the copy: the rows after it,
 * and later undos, name the new ones (see `nowOf`). A move puts back the link
 * a node had. Letters that it puts back in a deleted node stay there.
 */
export function applyLocal(doc: Doc, [ordered, patch]: DocDraft) {
  const root = doc.root;
  const redone = doc["_crdt"]!.redone;
  const now = (id: string) => nowOf(doc, id);
  // The copies made here, by the id of the node they copy.
  const copies = new Map<string, DocNode>();
  const restored = restoredInCopies(doc, ordered);
  for (const op of ordered) {
    switch (op[0]) {
      case 0: {
        const [, list, parent] = op;
        const box = parent === 0 ? root : doc.getNodeById(now(parent));
        if (!box) break;
        // Each was deleted: deleted nodes never come back (see `renew`).
        const nodes: DocNode[] = [];
        for (const [old, type] of list) {
          const id = now(old);
          const copy = doc["_storedNode"](id, type, -1, 0);
          copy["_id"] = undefined;
          const state = patch.get(old);
          const textKeys = doc["_resolvedNodeDefs"].get(type)!.textKeys;
          for (const key in state)
            if (!textKeys?.includes(key))
              copy["_values"]()[key] = freezeInDev(
                parseStateKey(copy, key, state[key]!),
              );
          copies.set(id, copy);
          nodes.push(copy);
        }
        // Each right before the node it copies, as Yjs puts back an item
        // between the deleted one and the one before it: that one keeps the
        // place, with what hangs from it, and the copy goes with it (see
        // `holderOf`). In a copy of their box, one after the other where the
        // row says (see `leftOfCopies`).
        const links = linksOf(doc);
        if (list.every(([old]) => links.boxOf(now(old)) === box.id))
          for (const [i, [old]] of list.entries())
            insertBefore(doc, box, now(old), nodes[i]!);
        else insertAfter(doc, box, leftOfCopies(doc, op, box.id), nodes);
        for (const [old] of list) {
          const id = now(old);
          const copy = copies.get(id)!;
          redone.set(id, copy.id);
          fillCopy(doc, copy, id, restored);
        }
        // The tree as the links say: a node that the edit moved right before
        // the same one goes before or after the copies by its stamp.
        sync(doc);
        break;
      }
      case 1: {
        const ids = doc["_crdt"]!.ids;
        const length = lengthOf(doc, op[1], op[2]);
        for (const run of runsNow(doc, op[1], length)) {
          const s = ids.split(run.start);
          const c = ids.splitClock;
          for (let k = 0; k < run.length; k++)
            doc.getNodeById(idOf(doc, s, c + k))?.delete();
        }
        break;
      }
      case 2: {
        const [, old, , parent, prev, next] = op;
        // The nodes it names, as the ones that hold their places now: what
        // goes before one goes before its copies too.
        const id = holderOf(doc, old);
        const box = parent === 0 ? root.id : now(parent);
        const place = placeOfRow(
          prev === 0 ? 0 : holderOf(doc, prev),
          next === 0 ? 0 : frontOf(doc, holderOf(doc, next)),
        );
        // What hangs from it that the row does not know of, copies made
        // since, where they were made, stays where it is, as in a move of
        // the API (see `linkMoved`); not the ones that go with the node they
        // copy.
        const links = linksOf(doc);
        const copied = new Map([...redone].map(([from, to]) => [to, from]));
        const undo = pinStays(doc, id, (x) => {
          const from = copied.get(x);
          return (
            from !== undefined &&
            !links.links.get(x)!.moved &&
            !isWith(doc, x, from)
          );
        });
        undo.unshift(relink(doc, id, box, place));
        // The copy that is shown moves with it.
        const shown = now(old);
        if (shown !== id && doc.getNodeById(shown)) links.relinked.add(shown);
        const inverse = doc["_inverseOperations"][0];
        for (let i = undo.length - 1; i >= 0; i--) inverse.push(undo[i]!);
        sync(doc);
        break;
      }
      case 7: {
        const [, start, text, , , , life] = op;
        // Letters that were there before: an undo or a redo makes no new
        // ones.
        for (const { where, ...run } of runsByText(doc, start, text.length)) {
          const part = text.slice(run.from, run.from + run.length);
          // In a node that a copy made here took the place of: the copy has
          // them (see `fillCopy`).
          if (where && restored.has(`${where[0]} ${where[1]}`)) continue;
          // In a node that a copy took the place of before: in the copy.
          const copy = where && doc.getNodeById(now(where[0]));
          if (copy && copy.id !== where[0]) {
            const ids = doc["_crdt"]!.ids;
            const s = ids.split(run.start);
            const c = ids.splitClock;
            const letters = new Map<string, string>();
            for (let k = 0; k < part.length; k++)
              letters.set(idOf(doc, s, c + k), part[k]!);
            copyLetters(doc, copy, where[1], letters);
            continue;
          }
          const isSame = run.start === start && part === text;
          insertRow(doc, isSame ? op : [7, run.start, part, 0, 0, 0, life]);
        }
        break;
      }
      case 8: {
        const [, start, end, life] = op;
        for (const run of runsNow(doc, start, lengthOf(doc, start, end)))
          deleteRow(
            doc,
            run.start,
            run.length > 1 ? plusOf(doc, run.start, run.length - 1) : 0,
            life,
          );
        break;
      }
      case 9:
        applyMove(doc, [
          9,
          op[1].flatMap((link) => {
            const text: TextRef = [nowOfRef(doc, link.text[0]), link.text[1]];
            // After a letter of a node that a copy took the place of: the
            // copy gets it, deleted.
            const copy = text[0] === 0 ? undefined : doc.getNodeById(text[0]);
            if (copy && text[0] !== link.text[0] && link.parent !== 0) {
              const where = textOfLetter(doc, now(link.parent));
              if (where?.[0] === link.text[0] && where[1] === link.text[1])
                copyLetters(doc, copy, text[1], new Map([[link.parent, ""]]));
            }
            const parent = nowOfRef(doc, link.parent);
            const slot = nowOfRef(doc, link.slot);
            const isSame = parent === link.parent && text[0] === link.text[0];
            // Its letters as they are now: each run after the one before.
            const runs = runsNow(doc, link.letter, Math.max(link.length, 1));
            return runs.map((run, i): LetterLink => {
              if (i > 0) {
                const last = runs[i - 1]!;
                return {
                  text,
                  letter: run.start,
                  length: run.length,
                  parent: plusOf(doc, last.start, last.length - 1),
                  before: false,
                  low: false,
                  slot: 0,
                  real: undefined,
                };
              }
              return {
                ...link,
                text,
                letter: run.start,
                length: runs.length > 1 ? run.length : link.length,
                parent,
                // In a copy: a letter made again has its new id, and another
                // slot (a move's own id) keeps its place among the letters
                // that the copy made (see `slotInCopy`).
                slot: isSame
                  ? link.slot
                  : slot !== link.slot || slot === 0
                    ? slot
                    : slotInCopy(doc, text, slot),
                real:
                  link.real === undefined
                    ? undefined
                    : nowOfRef(doc, link.real),
              };
            });
          }),
          op[2],
        ]);
        break;
    }
  }
  for (const [old, state] of patch) {
    const node = doc.getNodeById(now(old));
    if (node && !copies.has(now(old))) setLocalValues(doc, node, state);
  }
}

/**
 * Where copies of the nodes of the row `op` go in `box`, a copy of their box:
 * where the row says (see `nowOf`).
 */
function leftOfCopies(doc: Doc, op: InsertNodes, box: string) {
  const links = linksOf(doc);
  const prev = nowOfRef(doc, op[3]);
  const next = nowOfRef(doc, op[4]);
  if (prev !== 0 && links.boxOf(prev) === box) return prev;
  if (next === 0 || links.boxOf(next) !== box) return "";
  const order = links.orderOf(box);
  return order[order.indexOf(next) - 1] ?? "";
}

/**
 * The letters that rows of an undo or a redo put back in texts of nodes that
 * a copy takes the place of: by text, the character of each letter.
 */
function restoredInCopies(doc: Doc, ordered: DocDraft[0]) {
  const ids = doc["_crdt"]!.ids;
  const copied = new Set<string>();
  for (const op of ordered)
    if (op[0] === 0) for (const [old] of op[1]) copied.add(nowOf(doc, old));
  const restored = new Map<string, Map<string, string>>();
  if (copied.size === 0) return restored;
  for (const op of ordered) {
    if (op[0] !== 7 || op[6] === 0) continue;
    for (const run of runsByText(doc, op[1], op[2].length)) {
      const { where } = run;
      if (!where || !copied.has(where[0])) continue;
      const name = `${where[0]} ${where[1]}`;
      const letters = restored.get(name) ?? new Map<string, string>();
      restored.set(name, letters);
      const s = ids.split(run.start);
      const c = ids.splitClock;
      for (let k = 0; k < run.length; k++)
        letters.set(idOf(doc, s, c + k), op[2][run.from + k]!);
    }
  }
  return restored;
}

/**
 * Gives a copy of the deleted node `id` its texts: new letters for the ones
 * that rows put back in the node, hanging as they hung there (see
 * `TextEngine.copy`), which later rows and undos name (see `nowOf`). As Yjs
 * makes each item again. Not the text the node had: the rows put back its
 * letters that are elsewhere now (moved out at the same time) there.
 */
function fillCopy(
  doc: Doc,
  copy: DocNode,
  id: string,
  restored: Map<string, Map<string, string>>,
) {
  const textKeys = doc["_resolvedNodeDefs"].get(copy.type)!.textKeys ?? [];
  for (const key of textKeys) {
    const letters = restored.get(`${id} ${key}`);
    if (letters) copyLetters(doc, copy, key, letters);
  }
}

/**
 * Puts in the text `key` of `copy` new letters for `letters` (by id, their
 * characters) of the node it took the place of (see `fillCopy`).
 */
function copyLetters(
  doc: Doc,
  copy: DocNode,
  key: string,
  letters: Map<string, string>,
) {
  const mapped = (id: string) => {
    const now = nowOf(doc, id);
    return now === id ? undefined : now;
  };
  const copied = copyText(doc, letters, copy, key, mapped);
  for (const [old, id] of copied) doc["_crdt"]!.redone.set(old, id);
}

/** The id `count` clocks after `id`. */
function plusOf(doc: Doc, id: string, count: number) {
  const ids = doc["_crdt"]!.ids;
  const s = ids.split(id);
  return idOf(doc, s, ids.splitClock + count);
}

/**
 * Inserts `node` into `box` right before `next`, after deleted nodes too: in
 * the tree, after the node shown before that place.
 */
function insertBefore(doc: Doc, box: DocNode, next: string, node: DocNode) {
  const list = linksOf(doc).orderOf(box.id);
  let i = list.indexOf(next) - 1;
  while (i >= 0 && !doc.getNodeById(list[i]!)) i--;
  doc["_crdt"]!.place = { anchor: next, before: true };
  if (i >= 0) doc.getNodeById(list[i]!)!.insertAfter(node);
  else box.prepend(node);
}

/**
 * Inserts `nodes` into `box` right after `left` ("" for its start), deleted
 * nodes too: in the tree, after the node shown before that place.
 */
function insertAfter(doc: Doc, box: DocNode, left: string, nodes: DocNode[]) {
  const links = linksOf(doc);
  const list = links.orderOf(box.id);
  let i = list.indexOf(left);
  while (i >= 0 && !doc.getNodeById(list[i]!)) i--;
  doc["_crdt"]!.place = links.between(box.id, left);
  if (i >= 0) doc.getNodeById(list[i]!)!.insertAfter(...nodes);
  else box.prepend(...nodes);
}

/** Sets values of this replica on `node`, with their records and stamps. */
function setLocalValues(doc: Doc, node: DocNode, state: Record<string, Json>) {
  const textKeys = doc["_resolvedNodeDefs"].get(node.type)!.textKeys;
  const operations = doc["_operations"][1];
  const inverse = doc["_inverseOperations"][1];
  for (const key in state) {
    if (textKeys?.includes(key)) continue;
    const value = state[key]!;
    const current = stateKeyToJson(node, key);
    if (equalJson(current, value)) continue;
    // A node there before: the copies have their values already (see
    // `applyLocal`).
    doc["_diff"].updated.add(node.id);
    patchOf(inverse, node.id)[key] = current;
    patchOf(operations, node.id)[key] = value;
    node["_values"]()[key] = freezeInDev(parseStateKey(node, key, value));
  }
}

/**
 * A value of `node` set by this replica in a transaction of another one (a
 * normalize listener): its stamp is the transaction's. In its own, the
 * values take theirs when it commits (see `commit`).
 */
export function stampSet(doc: Doc, node: DocNode, key: string) {
  const links = linksOf(doc);
  if (links.created.has(node.id)) return;
  links.setStamp(node.id, key, {
    t: doc["_crdt"]!.txMade,
    s: doc["_crdt"]!.ids["_index"],
    q: 0,
  });
}

/**
 * Rolls back the links of the transaction, and the tree as they say. Returns
 * what of `inverse` puts back the letters and values.
 */
export function rollback(doc: Doc, [ordered, patch]: DocDraft): DocDraft {
  linksOf(doc).rollback();
  sync(doc);
  // The letters that the transaction made go last (see `isDropping` in
  // `crdtText.ts`): what puts others back can need them, and an undo of their
  // delete in it brings them back first, so that they go with no mark.
  const letters = ordered.filter((op) => op[0] >= 7);
  const isMade = (op: DocOperation) => op[0] === 8 && op[3] === 0;
  return [
    [...letters.filter((op) => !isMade(op)), ...letters.filter(isMade)],
    patch,
  ];
}

/**
 * After an abort: forgets the texts of the nodes that its transaction made,
 * which kept the letters moved into them. Those went back, and no one else
 * saw these nodes. The index of letters can still have theirs: it is built
 * again when needed.
 */
export function forgetNew(doc: Doc) {
  doc["_crdt"]!.letters = undefined;
  const hidden = doc["_crdt"]!.hiddenTexts;
  const made = doc["_deletedNew"];
  if (!hidden || !made) return;
  // By the id in the name: a node inserted again has its old id back (see
  // `renew`).
  for (const name of hidden.keys())
    if (made.has(name.slice(0, name.indexOf(" ")))) hidden.delete(name);
}

/**
 * Takes the tick of a transaction of this replica, if it took no id, and
 * records what it covers. Returns the head of its batch, or `undefined` for
 * the usual one (see `isTickless`).
 */
export function commit(doc: Doc) {
  // A batch that only deletes letters takes no tick (see `isTickless`): its
  // head is its first letter, as with a server.
  if (isTickless(doc["_operations"])) return undefined;
  const ids = doc["_crdt"]!.ids;
  const t = doc["_crdt"]!.txMade;
  const s = ids["_index"];
  if (ids["_made"] === t) ids.take(1);
  // The values it sends take its tick: not one set back to what it was in
  // the transaction, which it does not send (see `stampSet`).
  const links = linksOf(doc);
  for (const [id, patch] of doc["_operations"][1])
    if (!links.created.has(id))
      for (const key in patch) links.setStamp(id, key, { t, s, q: 0 });
  // What the others will cover when they apply the batch.
  linksOf(doc).cover(s, t, lastClock(doc, doc["_operations"], s, t));
  return idOf(doc, s, t);
}

// ### Stored

/** Whether the document has links or waiting batches to store (see `writeLinks`). */
export function hasLinks(doc: Doc) {
  const links = linksOf(doc);
  return (
    links.links.size > 0 || links.covered.size > 0 || links.pending.length > 0
  );
}

/**
 * The bits of the code of a stored link (see `JsonNodeLinks`): it goes
 * before its anchor, its node is deleted, it is a ghost, it hangs from the
 * start of its box, its anchor is the node of the row before, its box is the
 * root.
 */
const BEFORE = 1;
const DEAD = 2;
const GHOST = 4;
const AT_START = 8;
const AFTER_ROW = 16;
const IN_ROOT = 32;

/** The numbers of a row of links (see `JsonNodeLinks`). */
const LINK_WIDTH = 10;
/** The numbers of a row of stamps (see `JsonNodeLinks`). */
const STAMP_WIDTH = 6;

/**
 * The links of a stored document that its tree does not say (see
 * `JsonNodeLinks`): a node in the tree hangs by default from the one before
 * it, or from the start of its parent, since its insert. `sessionIndex`
 * gives the index in the stored `sessions` of a session of `NodeIds`.
 */
export function writeLinks(
  doc: Doc,
  sessionIndex: (session: number) => number,
): JsonNodeLinks {
  const links = linksOf(doc);
  const ids = doc["_crdt"]!.ids;
  const root = doc.root.id;
  // In the order of their ids, so that replicas with the same links write
  // the same document: by session, then by clock.
  const byId = (list: string[]) =>
    list
      .map((id) => {
        const s = ids.split(id);
        return { id, s, c: ids.splitClock, session: ids.session(s) };
      })
      .sort((a, b) =>
        a.session === b.session ? a.c - b.c : a.session < b.session ? -1 : 1,
      );
  // An id as two numbers: the stored index of its session plus 1, and its
  // clock, from `from` if it is of the same session.
  const idColumns = (id: string, s: number, from: number) => {
    const session = sessionIndex(ids.split(id)) + 1;
    const c = ids.splitClock;
    return [session, session === s ? from - c : c];
  };
  const rows: number[] = [];
  const ghosts: [string, Record<string, Json>][] = [];
  const kept = [...links.links.keys()].filter((id) => {
    const link = links.links.get(id)!;
    const node = doc.getNodeById(id);
    return !(
      node &&
      !link.moved &&
      !link.before &&
      link.anchor === (node.prev?.id ?? "") &&
      link.box === node.parent!.id
    );
  });
  let lastId = "";
  let lastS = 0;
  let lastC = 0;
  for (const { id, s: own, c } of byId(kept)) {
    const link = links.links.get(id)!;
    const ghost = links.ghosts.get(id);
    const s = sessionIndex(own) + 1;
    const { anchor, box } = link;
    const code =
      (link.before ? BEFORE : 0) |
      (links.dead.has(id) ? DEAD : 0) |
      (ghost ? GHOST : 0) |
      (anchor === "" ? AT_START : anchor === lastId ? AFTER_ROW : 0) |
      (box === root ? IN_ROOT : 0);
    const { t, s: by, q } = link.stamp;
    rows.push(
      s,
      s === lastS ? c - lastC : c,
      code,
      ...((code & (AT_START | AFTER_ROW)) === 0
        ? idColumns(anchor, s, c)
        : [0, 0]),
      ...(box === root ? [0, 0] : idColumns(box, s, c)),
      ...(link.moved ? [t - c, sessionIndex(by) + 1, q] : [0, 0, 0]),
    );
    if (ghost) ghosts.push([ghost.type, ghost["_stateJson"](false)]);
    lastId = id;
    lastS = s;
    lastC = c;
  }
  const stamps: number[] = [];
  const keys: string[] = [];
  lastS = 0;
  lastC = 0;
  // The root first, as session 0: its id need not be session.clock.
  const stamped = byId([...links.stamps.keys()].filter((id) => id !== root));
  if (links.stamps.has(root))
    stamped.unshift({ id: root, s: 0, c: 0, session: "" });
  for (const { id, s: own, c } of stamped) {
    const s = id === root ? 0 : sessionIndex(own) + 1;
    const of = links.stamps.get(id)!;
    for (const key of [...of.keys()].sort()) {
      const { t, s: by, q } = of.get(key)!;
      let index = keys.indexOf(key);
      if (index < 0) index = keys.push(key) - 1;
      stamps.push(
        s,
        s === lastS ? c - lastC : c,
        index,
        t - c,
        sessionIndex(by) + 1,
        q,
      );
      lastS = s;
      lastC = c;
    }
  }
  // By session: its index plus 1, how many pairs, then each pair from the
  // end of the one before.
  const covered: number[] = [];
  const sessions = [...links.covered.keys()].sort((a, b) =>
    ids.session(a) < ids.session(b) ? -1 : 1,
  );
  for (const s of sessions) {
    const pairs = links.covered.get(s)!;
    covered.push(sessionIndex(s) + 1, pairs.length / 2);
    let end = 0;
    for (let i = 0; i < pairs.length; i += 2) {
      covered.push(pairs[i]! - end, pairs[i + 1]! - pairs[i]!);
      end = pairs[i + 1]!;
    }
  }
  // Batches without a tick can have the same head (see `isTickless`).
  const pending = links.pending
    .map((batch) => [JSON.stringify(batch), batch] as const)
    .sort(([a], [b]) => (a < b ? -1 : 1))
    .map(([, batch]) => batch);
  const stored: JsonNodeLinks = [
    writeColumn(covered),
    rows.length > 0 ? writeColumns(rows, LINK_WIDTH) : "",
    ghosts,
    stamps.length > 0 ? writeColumns(stamps, STAMP_WIDTH) : "",
    keys,
    pending,
  ];
  // Without the parts at the end that are empty.
  while (stored.length > 1 && stored[stored.length - 1]!.length === 0)
    stored.pop();
  return stored;
}

const invalidLinks = () =>
  new Error("Invalid stored document: its node links are not valid.");

/**
 * Reads what `writeLinks` wrote, after the tree of the document. `sessions`
 * has the index in `NodeIds` of each stored session.
 */
export function readLinks(
  doc: Doc,
  stored: JsonNodeLinks | undefined,
  sessions: number[],
) {
  // Not through `linksOf`: the links of the tree are made later.
  const links = doc["_crdt"]!.links;
  const root = doc.root;
  /** The stored links, put after the ones of the tree. */
  const rowLinks: [id: string, link: NodeLink, isDead: boolean][] = [];
  if (stored) {
    const [covered, rowsText, ghosts = [], stampsText, keys = [], pending] =
      stored;
    // The index in `NodeIds` of a stored session plus 1.
    const sessionOf = (index: number) => {
      const s = sessions[index - 1];
      if (s === undefined) throw invalidLinks();
      return s;
    };
    const idOfColumns = (session: number, c: number) =>
      idOf(doc, sessionOf(session), c);
    // An id of `writeLinks`'s `idColumns`.
    const idAt = (session: number, clock: number, s: number, c: number) =>
      idOfColumns(session, session === s ? c - clock : clock);
    const rows = readRows(rowsText, LINK_WIDTH);
    // New ids and stamps come after all of these (see `CrdtIds`).
    let seen = 0;
    let lastId = "";
    let lastS = 0;
    let lastC = 0;
    let ghost = 0;
    for (const [s, dc, code, as, ac, bs, bc, t, by, q] of rows) {
      const c = s === lastS ? lastC + dc! : dc!;
      const id = idOfColumns(s!, c);
      const anchor =
        (code! & AT_START) !== 0
          ? ""
          : (code! & AFTER_ROW) !== 0
            ? lastId
            : idAt(as!, ac!, s!, c);
      const box = (code! & IN_ROOT) !== 0 ? root.id : idAt(bs!, bc!, s!, c);
      const stamp =
        by === 0
          ? { t: c, s: sessionOf(s!), q: 0 }
          : { t: t! + c, s: sessionOf(by!), q: q! };
      const link = {
        anchor,
        before: (code! & BEFORE) !== 0,
        box,
        stamp,
        moved: by !== 0,
      };
      seen = Math.max(seen, c + 1, stamp.t + 1);
      rowLinks.push([id, link, (code! & DEAD) !== 0]);
      if ((code! & GHOST) !== 0) {
        const entry = ghosts[ghost++];
        if (!entry) throw invalidLinks();
        const [type, state] = entry;
        const node = doc["_insertedNode"](id, type);
        for (const key in state)
          node["_values"]()[key] = parseStateKey(node, key, state[key]!);
        links.ghosts.set(id, node);
      }
      lastId = id;
      lastS = s!;
      lastC = c;
    }
    lastS = 0;
    lastC = 0;
    for (const [s, dc, index, t, by, q] of readRows(stampsText, STAMP_WIDTH)) {
      const c = s === lastS ? lastC + dc! : dc!;
      const id = s === 0 ? root.id : idOfColumns(s!, c);
      const key = keys[index!];
      if (key === undefined) throw invalidLinks();
      let of = links.stamps.get(id);
      if (!of) links.stamps.set(id, (of = new Map<string, Stamp>()));
      of.set(key, { t: t! + c, s: sessionOf(by!), q: q! });
      seen = Math.max(seen, t! + c + 1);
      lastS = s!;
      lastC = c;
    }
    const numbers = readColumn(covered, MAX_STORED_NODES);
    for (let i = 0; i < numbers.length; ) {
      const s = sessionOf(numbers[i++]!);
      const count = numbers[i++]!;
      const pairs: number[] = [];
      let end = 0;
      for (let k = 0; k < count; k++) {
        const from = end + numbers[i++]!;
        end = from + numbers[i++]!;
        pairs.push(from, end);
      }
      seen = Math.max(seen, end);
      links.covered.set(s, pairs);
    }
    doc["_crdt"]!.ids.saw(seen);
    links.pending = pending ?? [];
  }
  // A load that is only read never needs the links of each node: they are
  // made before the first edit or the first use of the links.
  links.later(() => {
    links.loadTree(root);
    for (const [id, link, isDead] of rowLinks) {
      links.put(id, link, true);
      if (isDead) links.dead.add(id);
    }
    links.readOrders();
    links.touched.clear();
  });
}

/** The rows of `width` numbers of a column of `writeColumns`. */
function readRows(text: string | undefined, width: number) {
  if (text === undefined || text === "") return [];
  const columns = readColumns(text, width, MAX_STORED_NODES);
  if (!columns) throw invalidLinks();
  return columns[0]!.map((_, i) => columns.map((column) => column[i]));
}
