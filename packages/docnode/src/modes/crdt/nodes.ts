import type { Doc, DocNode } from "../../main.js";
import type {
  DeleteNodes,
  DocDraft,
  DocOperation,
  MoveNodes,
  Operations,
} from "../../operations.js";
import type { CrdtDraft, JsonNodeLinks } from "./types.js";
import type { Json } from "../../types.js";
import { numberToBase64 } from "../../idGenerator.js";
import {
  MAX_STORED_NODES,
  readColumn,
  readColumns,
  writeColumn,
  writeColumns,
} from "../../columns.js";
import {
  addMovedInto,
  parseStateKey,
  patchOf,
  stateKeyToJson,
} from "../../operations.js";
import { equalJson, freezeInDev, isObjectEmpty } from "../../utils.js";
import { decodeCrdtOperations } from "./wire.js";
import { applyMove, deleteRow, insertRow } from "./text.js";

// ## Nodes in `crdt()`
//
// In `ordered()`, the operations of nodes apply in the order the server gives
// them. Without one, every replica applies them in any order, and they all
// end the same, as with the letters of texts (see "Links" in `text.ts`):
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
// - A delete kills the nodes its author saw. An undo of it brings them back
//   with their ids, as with letters (see `Run.life` in `text.ts`): a
//   delete names the life it ends (0 unless the node came back) and an undo
//   gives the next one. Life 0, life 0 deleted, life 1, life 1 deleted, and so
//   on: the greatest wins, so any order gives the same, and so do repeats.
// - A deleted node keeps its link, also when its box is deleted too, so that
//   what hangs from it keeps its place, and so does the node if it comes back.
//   It keeps no values: what brings it back has them. Two people can bring it
//   back at once: each key has the newest value. A value names the life it was
//   set in, and does nothing in a later one.
// - A node that is not deleted but is in a deleted box waits out of the tree,
//   as a ghost, until it moves out of it.
// - A batch that names something this replica does not have yet waits, as
//   the pending structs of Yjs: it applies once what it names is here.
//   `covered` has the clocks of the batches applied, by session, like the
//   state vector of Yjs, so that "not here yet" is told apart from "dropped".

/** Which of two edits is newer (see above). */
type Stamp = { t: number; s: number; q: number };

/**
 * What a batch that waits needs first: clock `c` of the session of index
 * `key`, or a new life of the node `key` (`c` 0). See `NodeLinks.wait`.
 */
type Missing = [key: number | string, c: number];

/** A batch that waits, decoded once (a stored one when first needed). */
type Waiting = {
  batch: Operations;
  draft: CrdtDraft | undefined;
  /** Its place in the order the batches came in. */
  seq: number;
  /** Whether it has all it names (see `readyBatch`). */
  isReady: boolean;
};

/**
 * The life of a node that came back, and the stamp of what gave it: of each of
 * its values that no one set after. None if the node is deleted.
 */
type Life = { n: number; stamp: Stamp | undefined };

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
type Place = { anchor: string; before: boolean };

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
  /** The lives of the nodes that came back (see `Life`): the others are in 0. */
  readonly lives = new Map<string, Life>();
  /** The nodes out of the tree that are not deleted. */
  readonly ghosts = new Map<string, DocNode>();
  /** The stamps of the values set after their node's insert. */
  readonly stamps = new Map<string, Map<string, Stamp>>();
  /** The clocks of the batches applied, by session: pairs `from, to`. */
  readonly covered = new Map<number, number[]>();
  /** The batches that wait for what they name, by head. */
  readonly pending = new Map<string, Waiting[]>();
  /** The batches that wait, by what they need (see `Missing`). */
  private readonly _waits = new Map<number | string, Map<number, Waiting[]>>();
  /** The batches that wait and may have now what they need. */
  readonly woken = new Set<Waiting>();
  private _seq = 0;
  /** What undoes each change of the transaction (see `rollback`). */
  private _journal: (() => void)[] = [];
  /** The boxes whose children in the tree may have to change (see `sync`). */
  readonly touched = new Set<string>();
  /**
   * The new nodes of a batch of others, and the ones it deletes, whose boxes
   * need no more than them put in or taken out (see `sync`).
   */
  readonly added = new Set<string>();
  readonly killed = new Set<string>();
  /** The nodes that the transaction gave a new link. */
  readonly relinked = new Set<string>();
  /** The nodes that the transaction inserted. */
  readonly created = new Set<string>();
  /** The nodes that the transaction brought back. */
  readonly revived = new Set<string>();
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
    if (this._doc["_crdt"]!.isRemote) this.added.add(id);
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
        !this.linkedBefore(next, skip)
      )
        return { anchor: next, before: true };
    }
    return { anchor: left, before: false };
  }

  /** Whether the transaction linked a node, not of `skip`, right before `id`. */
  linkedBefore(id: string, skip?: ReadonlySet<string>) {
    const kids = this._before.get(id) ?? [];
    return kids.some((kid) => !skip?.has(kid) && this.relinked.has(kid));
  }

  // ### Deletes

  lifeOf(id: string) {
    return this.lives.get(id)?.n ?? 0;
  }

  /**
   * Whether `id` is past its life `life`, alive or, with `isDelete`, deleted:
   * a delete or an insert of that life changes nothing.
   */
  isPast(id: string, life: number) {
    const now = this.lifeOf(id);
    return life < now || (life === now && this.dead.has(id));
  }

  /**
   * Sets the life of node `id`, and drops the stamps of its values. Returns
   * its box: it keeps its link.
   */
  private _setLife(id: string, life: Life | undefined) {
    const box = this.boxOf(id)!;
    const old = this.lives.get(id);
    const stamps = this.stamps.get(id);
    if (life) this.lives.set(id, life);
    this.stamps.delete(id);
    this._wake(id, 0, 0);
    this._journal.push(() => {
      if (old) this.lives.set(id, old);
      else this.lives.delete(id);
      if (stamps) this.stamps.set(id, stamps);
      this.touched.add(box);
    });
    return box;
  }

  /** Gives node `id` the life `n`: the caller puts it where it goes. */
  revive(id: string, n: number, stamp: Stamp) {
    const isBack = this.dead.delete(id);
    if (isBack) this._journal.push(() => this.dead.add(id));
    this._setLife(id, { n, stamp });
    this.revived.add(id);
    // Made and deleted by the transaction, it is there again.
    this._doc["_deletedNew"]?.delete(id);
    // Sent even if no one sees it (its box can be deleted), unless the
    // transaction made it.
    if (!this.created.has(id)) this._doc["_crdt"]!.hasHiddenChanges = true;
  }

  /**
   * Ends the life `life` of node `id`. `node`, if it is shown, comes back on
   * abort.
   */
  kill(id: string, life: number, node?: DocNode) {
    const ghost = this.ghosts.get(id);
    // Its values are dropped: whichever came first, its delete or a value.
    const box = this._setLife(
      id,
      life > 0 ? { n: life, stamp: undefined } : undefined,
    );
    this.dead.add(id);
    this.ghosts.delete(id);
    if (this._doc["_crdt"]!.isRemote) this.killed.add(id);
    else this.touched.add(box);
    this._journal.push(() => {
      this.dead.delete(id);
      // Out of the tree: it comes back as a ghost (see `sync`).
      const back = ghost ?? node;
      if (back && !this._doc["_nodeMap"].has(id)) this.ghosts.set(id, back);
    });
  }

  // ### State values

  /** The stamp of the value of `key` of `node`. */
  stampOf(node: DocNode, key: string) {
    const { id } = node;
    return (
      this.stamps.get(id)?.get(key) ??
      this.lives.get(id)?.stamp ??
      insertStamp(node)
    );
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

  /** `node` waits out of the tree until a sync shows it. */
  addGhost(id: string, node: DocNode) {
    this.ghosts.set(id, node);
    this._journal.push(() => this.ghosts.delete(id));
  }

  /** Takes `id` out of the ghosts. */
  removeGhost(id: string) {
    const node = this.ghosts.get(id);
    if (!node) return;
    this.ghosts.delete(id);
    this._journal.push(() => this.ghosts.set(id, node));
  }

  /** Whether the clocks `from` to `to` of session `s` were applied. */
  covers(s: number, from: number, to = from) {
    return this.gap(s, from, to) < 0;
  }

  /** The first clock from `from` to `to` of session `s` not applied, or -1. */
  gap(s: number, from: number, to: number) {
    const pairs = this.covered.get(s) ?? [];
    for (let i = 0; i < pairs.length && pairs[i]! <= from; i += 2)
      if (from <= pairs[i + 1]!)
        return to <= pairs[i + 1]! ? -1 : pairs[i + 1]! + 1;
    return from;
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
    this._wake(s, from, to);
    this._journal.push(() => {
      if (old) this.covered.set(s, old);
      else this.covered.delete(s);
    });
  }

  // ### Batches that wait

  /**
   * `batch` waits until `missing` is here, unless the same batch waits
   * already. A stored one (without `missing`) is read when first needed.
   * Not undone: a transaction that only keeps a batch changes nothing, and
   * does not abort.
   */
  addPending(batch: Operations, draft?: CrdtDraft, missing?: Missing) {
    const head = batch[0];
    // Only batches without a tick can have the same head (see `isTickless`).
    const list = this.pending.get(head) ?? [];
    const json = list.length > 0 ? JSON.stringify(batch) : "";
    if (list.some((entry) => JSON.stringify(entry.batch) === json)) return;
    const entry = { batch, draft, seq: this._seq++, isReady: false };
    this.pending.set(head, [...list, entry]);
    if (missing) this.wait(entry, missing);
    else this.woken.add(entry);
  }

  /**
   * Takes `entry` out of the batches that wait. With `undo`, an abort puts
   * it back.
   */
  removePending(entry: Waiting, undo: boolean) {
    const head = entry.batch[0];
    const old = this.pending.get(head)!;
    const list = old.filter((other) => other !== entry);
    if (list.length > 0) this.pending.set(head, list);
    else this.pending.delete(head);
    this.woken.delete(entry);
    if (undo) this._journal.push(() => this.pending.set(head, old));
  }

  /**
   * `entry` waits for `missing`: it is read again only when that is here, as
   * Yjs retries a pending struct when the clock it misses comes.
   */
  wait(entry: Waiting, [key, c]: Missing) {
    let clocks = this._waits.get(key);
    if (!clocks) this._waits.set(key, (clocks = new Map<number, Waiting[]>()));
    clocks.set(c, [...(clocks.get(c) ?? []), entry]);
  }

  /** What waits for clocks `from` to `to` of `key` may be ready now. */
  private _wake(key: number | string, from: number, to: number) {
    const clocks = this._waits.get(key);
    if (!clocks) return;
    for (let c = from; c <= to; c++) {
      for (const entry of clocks.get(c) ?? []) this.woken.add(entry);
      clocks.delete(c);
    }
    if (clocks.size === 0) this._waits.delete(key);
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
    this.added.clear();
    this.killed.clear();
    this.relinked.clear();
    this.created.clear();
    this.revived.clear();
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

/** Gives node `id` a new link at `place` in `box`: a row for the others. */
function relink(doc: Doc, id: string, box: string, place: Place) {
  const links = linksOf(doc);
  // Only the last move of a node in an edit counts: an earlier one leaves
  // the batch (Lexical moves a node twice when it joins paragraphs).
  const earlier = links.moveRows.get(id);
  if (earlier) dropMove(doc, earlier);
  const parent = box === doc.root.id ? 0 : box;
  const row: MoveNodes = [2, id, 0, parent, ...rowPlace(place)];
  doc["_operations"][0].push(row);
  links.moveRows.set(id, row);
  links.put(id, { ...place, box, stamp: moveStamp(doc, id), moved: true });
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
 * The node that an insert into `parent` right before `next`, or at its end,
 * goes after ("" for its start): the one before it there, deleted nodes too,
 * unless the edit said which (`CrdtDoc.left`).
 */
export function insertLeft(
  doc: Doc,
  parent: DocNode,
  next: DocNode | undefined,
) {
  const crdt = doc["_crdt"]!;
  const { left } = crdt;
  crdt.left = undefined;
  if (left !== undefined) return left;
  const list = linksOf(doc).orderOf(parent.id);
  return (next ? list[list.lastIndexOf(next.id) - 1] : list.at(-1)) ?? "";
}

/**
 * Gives node `id` its next life (see above): a row for the others, one for
 * all the nodes that come back one after the other to the same life.
 */
function revive(doc: Doc, id: string, type: string) {
  const links = linksOf(doc);
  const rows = doc["_operations"][0];
  const last = rows[rows.length - 1];
  const life = links.lifeOf(id) + 1;
  if (last?.[0] === 0 && last[5] === life) last[1].push([id, type]);
  else rows.push([0, [[id, type]], 0, 0, 0, life]);
  const s = doc["_crdt"]!.ids["_index"];
  links.revive(id, life, { t: doc["_crdt"]!.txMade, s, q: 0 });
}

/**
 * The app inserts `node` again, which it deleted or which is in a deleted box,
 * into `box`: with its id, and with the values it has now. It goes after
 * `left` ("" for its start), where `prev` is the one shown before it, unless
 * it is there already. With `undo`, an undo deletes it.
 */
export function putBack(
  doc: Doc,
  node: DocNode,
  box: string,
  left: string,
  prev: string | undefined,
  undo: boolean,
) {
  const links = linksOf(doc);
  const id = node.id;
  const inverse = doc["_inverseOperations"][0];
  const wasDead = links.dead.has(id);
  links.removeGhost(id);
  revive(doc, id, node.type);
  // Whether the one shown before it is the one that the app wants there.
  const order = links.orderOf(box);
  let at = order.indexOf(id) - 1;
  while (links.dead.has(order[at]!) || links.ghosts.has(order[at]!)) at--;
  const isThere = links.boxOf(id) === box && order[at] === prev;
  // The undo goes the other way: back to its place, then deleted.
  if (wasDead && (undo || !isThere)) inverse.push([1, id, 0]);
  if (isThere) return;
  inverse.push(rowBack(doc, id));
  linkBetween(doc, id, box, left, undefined);
}

/**
 * Puts in `box`, which the app inserts again, what others put in it while it
 * was deleted (see `putBack`).
 */
export function adopt(doc: Doc, box: DocNode) {
  const links = linksOf(doc);
  const kids = new Map<string, DocNode>();
  box.children().forEach((kid) => kids.set(kid.id, kid));
  const ghosts: DocNode[] = [];
  let prev: DocNode | undefined;
  for (const id of links.orderOf(box.id)) {
    if (links.dead.has(id)) continue;
    let node = kids.get(id);
    if (!node) {
      node = links.ghosts.get(id)!;
      ghosts.push(node);
      asRemote(doc, () => show(doc, node!));
    }
    node["_set"]("parent", box);
    node["_set"]("prev", prev);
    node["_set"]("next", undefined);
    if (prev) prev["_set"]("next", node);
    else box["_set"]("first", node);
    prev = node;
  }
  box["_set"]("last", prev);
  for (const ghost of ghosts) adopt(doc, ghost);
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
 * Links a move of `nodes` into `parent`, one after the other: after `target`,
 * at the start of `parent`, or right before `target` or at the end of
 * `parent`, after their deleted nodes too. The inverse puts each one back
 * where it is seen now, not its link: other nodes can have moved since.
 */
export function linkMoved(
  doc: Doc,
  nodes: readonly DocNode[],
  parent: DocNode,
  position: "append" | "prepend" | "before" | "after",
  target: DocNode,
) {
  const inverse = doc["_inverseOperations"][0];
  // From the last one: the undo reverses them, and puts back each one after
  // the one before it.
  const last = nodes.at(-1)!.id;
  for (let i = nodes.length - 1; i >= 0; i--)
    inverse.push(rowBack(doc, nodes[i]!.id, last));
  let left =
    position === "after" ? target.id : position === "prepend" ? "" : undefined;
  const right = position === "before" ? target.id : undefined;
  for (const { id } of nodes) {
    linkBetween(doc, id, parent.id, left, right);
    left = id;
  }
}

/**
 * The row that puts node `id` back where it is now: after the one before it
 * there, and before the one after `last`. Deleted nodes too: they can come
 * back.
 */
function rowBack(doc: Doc, id: string, last = id): MoveNodes {
  const links = linksOf(doc);
  const box = links.boxOf(id)!;
  const order = links.orderOf(box);
  const prev = order[order.indexOf(id) - 1] ?? 0;
  const next = order[order.indexOf(last) + 1] ?? 0;
  return [2, id, 0, box === doc.root.id ? 0 : box, prev, next];
}

/**
 * Links a move of node `id` into `box`: right after `left` ("" for its
 * start), or else right before `right`, or else at its end. The nodes that
 * hang from it stay where they are seen (see `pinStays`).
 */
function linkBetween(
  doc: Doc,
  id: string,
  box: string,
  left: string | undefined,
  right: string | undefined,
) {
  const links = linksOf(doc);
  pinStays(doc, id);
  if (left === undefined) {
    const list = links.orderOf(box).filter((x) => x !== id);
    left = list[(right ? list.indexOf(right) : list.length) - 1] ?? "";
  }
  relink(doc, id, box, links.between(box, left, new Set([id])));
}

/**
 * Pins where they are seen the nodes that hang from `id`, which moves: the
 * ones right on it go one after the other where it was, and those whose cut
 * link hangs from it go where they are.
 */
function pinStays(doc: Doc, id: string) {
  settleCuts(doc);
  const links = linksOf(doc);
  const box = links.boxOf(id)!;
  const all = links.orderOf(box);
  const under = new Set(all.filter(reacher(links, id)));
  const prev = all[all.findIndex((x) => under.has(x)) - 1] ?? "";
  const stays = all.filter((x) => x !== id && links.anchorOf(x) === id);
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
    relink(doc, stay, box, at);
  }
}

/**
 * The rows that kill `nodes` (and what is in them): runs of ids of a
 * session in the same life, each with no other node between its ends that the
 * row would delete, all of batches applied, or all of this one.
 */
export function killRows(doc: Doc, tops: readonly DocNode[]) {
  settleCuts(doc);
  const links = linksOf(doc);
  const nodes = tops.flatMap(subtreeOf);
  const lives = new Map(nodes.map((node) => [node, links.lifeOf(node.id)]));
  const sorted = [...nodes].sort(
    (a, b) =>
      lives.get(a)! - lives.get(b)! ||
      a["_session"] - b["_session"] ||
      a["_clock"] - b["_clock"],
  );
  /** Whether a delete of the life `life` changes `id`. */
  const changes = (id: string, life: number) =>
    links.links.has(id) && !links.isPast(id, life);
  const isOld = (node: DocNode) => !links.created.has(node.id);
  const rows: DeleteNodes[] = [];
  let start: DocNode | undefined;
  let end: DocNode | undefined;
  let life = 0;
  const close = () => {
    if (start) rows.push([1, start.id, end === start ? 0 : end!.id, life]);
  };
  for (const node of sorted) {
    const s = node["_session"];
    const c = node["_clock"];
    let joins =
      lives.get(node) === life &&
      end?.["_session"] === s &&
      isOld(end) === isOld(node) &&
      (!isOld(node) || links.covers(s, end["_clock"], c));
    for (let k = end ? end["_clock"] + 1 : c; joins && k < c; k++)
      if (changes(idOf(doc, s, k), life)) joins = false;
    if (joins) end = node;
    else {
      close();
      start = end = node;
      life = lives.get(node)!;
    }
  }
  close();
  for (const node of nodes) links.kill(node.id, lives.get(node)!, node);
  return rows;
}

// ### The edits of others

/**
 * Applies a batch of another replica, or keeps it until what it names is
 * here (see `readyBatch`). A batch applied already does nothing.
 */
export function receive(
  doc: Doc,
  operations: Operations,
  draft = decodeCrdtOperations(operations),
) {
  const links = linksOf(doc);
  const { s, t } = headOf(doc, operations, draft);
  if (s >= 0 && links.covers(s, t)) return;
  const missing = missingOf(doc, draft, s, t);
  if (!missing) return applyRemote(doc, draft, s, t);
  links.addPending(operations, draft, missing);
}

/**
 * The first batch that waited and has now what it names, if any. Only the
 * ones whose missing ids came are read again (see `NodeLinks.wait`).
 */
export function readyBatch(doc: Doc) {
  const links = linksOf(doc);
  let first: Waiting | undefined;
  for (const entry of links.woken) {
    if (!entry.isReady) {
      const draft = (entry.draft ??= decodeCrdtOperations(entry.batch));
      const { s, t } = headOf(doc, entry.batch, draft);
      const missing = missingOf(doc, draft, s, t);
      if (missing) {
        links.woken.delete(entry);
        links.wait(entry, missing);
        continue;
      }
      entry.isReady = true;
    }
    if (!first || entry.seq < first.seq) first = entry;
  }
  return first;
}

/** Applies `entry`, which waited (see `readyBatch`), if it is not yet. */
export function applyReady(doc: Doc, entry: Waiting) {
  linksOf(doc).removePending(entry, true);
  receive(doc, entry.batch, entry.draft);
}

/** Forgets `entry`, which waited and failed: it does not wait any more. */
export function dropBatch(doc: Doc, entry: Waiting) {
  linksOf(doc).removePending(entry, false);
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
function headOf(doc: Doc, operations: Operations, draft: CrdtDraft) {
  if (isTickless(draft)) return { s: -1, t: 0 };
  const ids = doc["_crdt"]!.ids;
  const s = ids.split(operations[0]);
  return { s, t: ids.splitClock };
}

/**
 * What a batch names that this replica does not have, if anything: it has
 * nodes and letters of batches applied, and the batch's own (every id of its
 * head's session from its tick `t` on). A delete of a range needs every id
 * in it: one that is not here yet would be left out.
 */
function missingOf(
  doc: Doc,
  [ordered, patch]: CrdtDraft,
  s: number,
  t: number,
): Missing | undefined {
  const links = linksOf(doc);
  const ids = doc["_crdt"]!.ids;
  const root = doc.root.id;
  let missing: Missing | undefined;
  const has = (id: string | 0, length = 1) => {
    if (id === 0 || id === root) return true;
    const session = ids.split(id);
    const from = ids.splitClock;
    // The batch's own ids, from its tick on.
    const to =
      s >= 0 && session === s
        ? Math.min(from + length, t) - 1
        : from + length - 1;
    const gap = to < from ? -1 : links.gap(session, from, to);
    if (gap >= 0) missing = [session, gap];
    return gap < 0;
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
  for (const op of ordered) {
    let names: (string | 0)[];
    switch (op[0]) {
      case 0:
        names = op[5] ? op[1].map(([id]) => id) : [op[2], op[3], op[4]];
        break;
      case 3: {
        // The lives of its values: they wait for what gives them.
        const late = op[1].find(([id, life]) => links.lifeOf(id) < life);
        if (late) return [late[0], 0];
        names = [];
        break;
      }
      case 1:
      case 8:
        if (!hasRange(op[1], op[2])) return missing;
        names = [];
        break;
      case 2:
        names = [op[1], op[3], op[4], op[5]];
        break;
      case 7: {
        const [, start, text, parent, prev, next, life] = op;
        if (life > 0 && !has(start, text.length)) return missing;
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
    if (!names.every((id) => has(id))) return missing;
  }
  for (const id of patch.keys()) if (!has(id)) return missing;
  return undefined;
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
 * `text.ts` applies.
 */
function applyRemote(doc: Doc, draft: CrdtDraft, s: number, t: number) {
  const ids = doc["_crdt"]!.ids;
  const links = linksOf(doc);
  const root = doc.root.id;
  const [ordered, patch] = draft;
  const created = links.fresh;
  created.clear();
  /** The lives that its values name, if not 0. */
  let lives = new Map<string, number>();
  // The tick of the batch's edit: its moves of letters have it too.
  doc["_crdt"]!.txMade = t;
  let moves = 0;
  let isSynced = true;
  for (const op of ordered) {
    // A node that comes back leaves the tree first, as its author's did.
    if ((op[0] >= 7 || (op[0] === 0 && op[5])) && !isSynced) {
      sync(doc);
      isSynced = true;
    }
    switch (op[0]) {
      case 0: {
        const [, list, parent, prev, next, life] = op;
        isSynced = false;
        if (life) {
          for (const [id, type] of list) {
            giveLife(doc, id, type, life, patch.get(id) ?? {}, { t, s, q: 0 });
            lives.set(id, -1);
          }
          break;
        }
        const box = parent === 0 ? root : parent;
        let place = placeOfRow(prev, next);
        for (const [id, type] of list) {
          const node = doc["_insertedNode"](id, type);
          links.addGhost(id, node);
          created.add(id);
          links.created.add(id);
          const stamp = insertStamp(node);
          links.put(id, { ...place, box, stamp, moved: false });
          place = { anchor: id, before: false };
        }
        break;
      }
      case 1:
        killRun(doc, op[1], op[2], op[3]!);
        isSynced = false;
        break;
      case 3:
        lives = new Map([...lives, ...op[1]]);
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
    // Of a life that ended, or given with the life (see `giveLife`).
    if ((lives.get(id) ?? 0) < links.lifeOf(id)) continue;
    setValues(doc, node, state, created.has(id) ? undefined : { t, s, q: 0 });
  }
  if (s < 0) return;
  const last = lastClock(doc, draft, s, t);
  links.cover(s, t, last);
  doc["_crdt"]!.ids.saw(last + 1);
}

/** Ends the life `life` of the nodes `start` to `end` (see `killRows`). */
function killRun(doc: Doc, start: string, end: string | 0, life: number) {
  const links = linksOf(doc);
  const ids = doc["_crdt"]!.ids;
  const s = ids.split(start);
  const from = ids.splitClock;
  ids.split(end || start);
  const to = ids.splitClock;
  for (let c = from; c <= to; c++) {
    const id = idOf(doc, s, c);
    if (!links.links.has(id) || links.isPast(id, life)) continue;
    const node = doc.getNodeById(id);
    if (!node && links.fresh.has(id)) forgetFresh(doc, id);
    // With the node, for an abort to put it back.
    links.kill(id, life, node);
  }
}

/**
 * Another replica gives node `id` the life `life`, with the values `state`
 * (see above). If someone else gave it the same one, each key has the newest
 * value.
 */
function giveLife(
  doc: Doc,
  id: string,
  type: string,
  life: number,
  state: Record<string, Json>,
  stamp: Stamp,
) {
  const links = linksOf(doc);
  // No node has this id: a batch that does not follow the rules.
  if (!links.links.has(id) || links.isPast(id, life)) return;
  const now = links.lives.get(id);
  const kept = new Map<string, Stamp>();
  if (now?.n === life) {
    // Its values are never older than its life.
    if (!isNewer(doc, stamp, now.stamp!)) return;
    for (const [key, own] of links.stamps.get(id) ?? [])
      if (isNewer(doc, own, stamp)) kept.set(key, own);
  }
  let node = doc.getNodeById(id) ?? links.ghosts.get(id);
  if (node) links.touched.add(links.boxOf(id)!);
  else {
    node = doc["_insertedNode"](id, type);
    links.addGhost(id, node);
    links.added.add(id);
  }
  links.revive(id, life, stamp);
  const textKeys = doc["_resolvedNodeDefs"].get(type)!.textKeys;
  for (const key in { ...node["_values"](), ...state })
    if (!textKeys?.includes(key) && !kept.has(key))
      setValue(doc, node, key, state[key]);
  for (const [key, own] of kept) links.setStamp(id, key, own);
}

/**
 * A node that the batch being applied made and deletes while it is out of
 * the tree here (it went into a box deleted at the same time): as `hide`
 * does with one in the tree, its texts go, with what the batch typed in
 * them, unless it moved older letters into them (see `isDeletedNew` in
 * `text.ts`).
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
  for (const key in state) {
    if (textKeys?.includes(key)) continue;
    if (stamp) {
      if (isNewer(doc, links.stampOf(node, key), stamp)) continue;
      links.setStamp(node.id, key, stamp);
    }
    setValue(doc, node, key, state[key]);
  }
}

/** Sets a value that another replica gives, or its default without it. */
function setValue(
  doc: Doc,
  node: DocNode,
  key: string,
  value: Json | undefined,
) {
  const values = node["_values"]();
  const had = key in values;
  const old = values[key];
  if (value === undefined) Reflect.deleteProperty(values, key);
  else if (equalJson(stateKeyToJson(node, key), value)) return;
  else values[key] = freezeInDev(parseStateKey(node, key, value));
  // An abort puts it back, or its default: the undo of a batch of others is
  // not recorded.
  linksOf(doc).record(() => {
    if (had) values[key] = old;
    else Reflect.deleteProperty(values, key);
  });
  const { inserted, updated } = doc["_diff"];
  const { id } = node;
  if (doc.getNodeById(id) === node && !inserted.has(id)) updated.add(id);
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
  const added = [...links.added].filter(
    (id) => !links.dead.has(id) && only(id),
  );
  const killed = [...links.killed].filter((id) => map.has(id) && only(id));
  links.touched.clear();
  links.added.clear();
  links.killed.clear();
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
  asRemote(doc, () => {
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
  });
}

/** Runs `change`, of the tree: what it does to texts makes no operations. */
function asRemote(doc: Doc, change: () => void) {
  const crdt = doc["_crdt"]!;
  const { isRemote } = crdt;
  crdt.isRemote = true;
  try {
    change();
  } finally {
    crdt.isRemote = isRemote;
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
  links.removeGhost(id);
  node["_set"]("first", undefined);
  node["_set"]("last", undefined);
  // Its texts come back from the hidden ones before it is in the map: the
  // text engine tells a node that comes back from a loaded one by that.
  const textKeys = doc["_resolvedNodeDefs"].get(node.type)!.textKeys;
  if (textKeys) {
    // Not from the strings that the node has since it left (see `detach`).
    for (const key of textKeys) Reflect.deleteProperty(node["_values"](), key);
    doc["_textEngine"]!.attach(node, textKeys, []);
  }
  doc["_nodeMap"].set(id, node);
  const deleted = diff.deleted.get(id);
  if (deleted) {
    diff.deleted.delete(id);
    diff.moved.add(id);
    (doc["_reinserted"] ??= new Map()).set(id, deleted);
  } else diff.inserted.add(id);
  // One that was there before, or that has letters that were, is not new: what
  // the edit changes in it now needs an inverse.
  if (!links.created.has(id) || doc["_crdt"]!.oldLettersInto?.has(id))
    addMovedInto(node, doc.root);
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
 * Applies operations of this replica that are not made through the API: an
 * undo or a redo. An insert of deleted nodes brings them back, with their
 * values and in their place (see `revive`), if no one else did. A move puts a
 * node back between the nodes that were around it (see `rowBack`).
 */
export function applyLocal(doc: Doc, [ordered, patch]: DocDraft) {
  const root = doc.root.id;
  const links = linksOf(doc);
  const inverse = doc["_inverseOperations"][0];
  /** The nodes that its inserts bring back with their values. */
  const inserted = new Set<string>();
  for (const op of ordered) {
    switch (op[0]) {
      case 0: {
        const back = new Set<string>();
        for (const [id, type] of op[1]) {
          inserted.add(id);
          if (!links.dead.has(id)) continue;
          const node = doc["_insertedNode"](id, type);
          const state = patch.get(id);
          for (const key in state)
            node["_values"]()[key] = freezeInDev(
              parseStateKey(node, key, state[key]!),
            );
          const values = node["_stateJson"](false);
          if (!isObjectEmpty(values)) doc["_operations"][1].set(id, values);
          revive(doc, id, type);
          links.addGhost(id, node);
          links.added.add(id);
          back.add(id);
          // The delete of its box deletes it too.
          if (!back.has(links.boxOf(id)!)) inverse.push([1, id, 0]);
        }
        sync(doc);
        break;
      }
      case 1: {
        const ids = doc["_crdt"]!.ids;
        const s = ids.split(op[1]);
        const from = ids.splitClock;
        ids.split(op[2] || op[1]);
        for (let c = from, to = ids.splitClock; c <= to; c++) {
          const id = idOf(doc, s, c);
          const ghost = links.ghosts.get(id);
          if (ghost) deleteGhost(doc, ghost);
          else doc.getNodeById(id)?.delete();
        }
        break;
      }
      case 2: {
        const [, id, , parent, prev, next] = op;
        // Also a deleted node: others hang from it, and it can come back.
        doc["_crdt"]!.hasHiddenChanges = true;
        inverse.push(rowBack(doc, id));
        const box = parent === 0 ? root : parent;
        const from = doc.getNodeById(id)?.parent;
        const to = doc.getNodeById(box);
        if (from && to) addMovedInto(to, from);
        // After the one that was before it, or at the start without one. If
        // that one is in another box now, before the one that was after it.
        const inBox = (ref: string | 0) =>
          ref !== 0 && links.boxOf(ref) === box ? ref : undefined;
        const left = prev === 0 ? "" : inBox(prev);
        linkBetween(doc, id, box, left, inBox(next));
        sync(doc);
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
  for (const [id, state] of patch) {
    const node = doc.getNodeById(id);
    if (node && !inserted.has(id)) setLocalValues(doc, node, state);
  }
}

/** Deletes a node that no one sees, as its box is deleted: it could come back. */
function deleteGhost(doc: Doc, node: DocNode) {
  const { id, type } = node;
  const links = linksOf(doc);
  const life = links.lifeOf(id);
  doc["_operations"][0].push([1, id, 0, life]);
  doc["_inverseOperations"][0].push([0, [[id, type]], 0, 0, 0]);
  doc["_inverseOperations"][1].set(id, node["_stateJson"](false));
  links.kill(id, life);
  doc["_crdt"]!.hasHiddenChanges = true;
}

/** Sets values of this replica on `node`, with their records and stamps. */
function setLocalValues(doc: Doc, node: DocNode, state: Record<string, Json>) {
  const operations = doc["_operations"][1];
  const inverse = doc["_inverseOperations"][1];
  for (const key in state) {
    const value = state[key]!;
    const current = stateKeyToJson(node, key);
    if (equalJson(current, value)) continue;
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
  if (links.created.has(node.id) || links.revived.has(node.id)) return;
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
  // The letters that the transaction made go last (see `drop` in
  // `text.ts`): what puts others back can need them.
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
  const { links } = linksOf(doc);
  doc["_crdt"]!.letters = undefined;
  const hidden = doc["_crdt"]!.hiddenTexts;
  if (!hidden) return;
  for (const name of hidden.keys())
    if (!links.has(name.slice(0, name.indexOf(" ")))) hidden.delete(name);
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
  const lives: [string, number][] = [];
  for (const [id, patch] of doc["_operations"][1]) {
    if (links.created.has(id) || links.revived.has(id)) continue;
    for (const key in patch) links.setStamp(id, key, { t, s, q: 0 });
    if (links.lifeOf(id) > 0) lives.push([id, links.lifeOf(id)]);
  }
  if (lives.length > 0) doc["_operations"][0].push([3, lives]);
  // What the others will cover when they apply the batch.
  linksOf(doc).cover(s, t, lastClock(doc, doc["_operations"], s, t));
  return idOf(doc, s, t);
}

// ### Stored

/** Whether the document has links or waiting batches to store (see `writeLinks`). */
export function hasLinks(doc: Doc) {
  const links = linksOf(doc);
  return (
    links.links.size > 0 || links.covered.size > 0 || links.pending.size > 0
  );
}

/**
 * The bits of the code of a stored link (see `JsonNodeLinks`), where it is
 * not a deleted node of the root that hangs after the last row before it in
 * its box, or from its start if there is none: its box is the node of the
 * row before, its box is in its columns, it hangs from the start of its box,
 * its anchor is in its columns, it goes before its anchor, its node is not
 * deleted, it is a ghost.
 */
const IN_ROW = 1;
const HAS_BOX = 2;
const AT_START = 4;
const HAS_ANCHOR = 8;
const BEFORE = 16;
const ALIVE = 32;
const GHOST = 64;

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
  const lastIn = new Map<string, string>();
  for (const { id, s: own, c } of byId(kept)) {
    const link = links.links.get(id)!;
    const ghost = links.ghosts.get(id);
    const s = sessionIndex(own) + 1;
    const { anchor, box } = link;
    const code =
      (box === root ? 0 : box === lastId ? IN_ROW : HAS_BOX) |
      (anchor === (lastIn.get(box) ?? "")
        ? 0
        : anchor === ""
          ? AT_START
          : HAS_ANCHOR) |
      (link.before ? BEFORE : 0) |
      (links.dead.has(id) ? 0 : ALIVE) |
      (ghost ? GHOST : 0);
    lastIn.set(box, id);
    const { t, s: by, q } = link.stamp;
    rows.push(
      s,
      s === lastS ? c - lastC : c,
      code,
      ...((code & HAS_ANCHOR) !== 0 ? idColumns(anchor, s, c) : [0, 0]),
      ...((code & HAS_BOX) !== 0 ? idColumns(box, s, c) : [0, 0]),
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
  const named = new Set([...links.stamps.keys(), ...links.lives.keys()]);
  named.delete(root);
  const stamped = byId([...named]);
  if (links.stamps.has(root))
    stamped.unshift({ id: root, s: 0, c: 0, session: "" });
  for (const { id, s: own, c } of stamped) {
    const s = id === root ? 0 : sessionIndex(own) + 1;
    const write = (index: number, stamp: Stamp | undefined, life: number) => {
      stamps.push(
        s,
        s === lastS ? c - lastC : c,
        index,
        ...(stamp ? [stamp.t - c, sessionIndex(stamp.s) + 1] : [0, 0]),
        life,
      );
      lastS = s;
      lastC = c;
    };
    // The life first, then the values set after it.
    const life = links.lives.get(id);
    if (life) write(0, life.stamp, life.n);
    const of = links.stamps.get(id) ?? new Map<string, Stamp>();
    for (const key of [...of.keys()].sort()) {
      let index = keys.indexOf(key);
      if (index < 0) index = keys.push(key) - 1;
      write(index, of.get(key), 0);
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
  const pending = [...links.pending.values()]
    .flat()
    .map(({ batch }) => [JSON.stringify(batch), batch] as const)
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
    const lastIn = new Map<string, string>();
    let lastS = 0;
    let lastC = 0;
    let ghost = 0;
    for (const [s, dc, code, as, ac, bs, bc, t, by, q] of rows) {
      const c = s === lastS ? lastC + dc! : dc!;
      const id = idOfColumns(s!, c);
      const box =
        (code! & HAS_BOX) !== 0
          ? idAt(bs!, bc!, s!, c)
          : (code! & IN_ROW) !== 0
            ? lastId
            : root.id;
      const anchor =
        (code! & HAS_ANCHOR) !== 0
          ? idAt(as!, ac!, s!, c)
          : (code! & AT_START) !== 0
            ? ""
            : (lastIn.get(box) ?? "");
      lastIn.set(box, id);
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
      rowLinks.push([id, link, (code! & ALIVE) === 0]);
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
    for (const row of readRows(stampsText, STAMP_WIDTH)) {
      const [s, dc, index, t, by, life] = row;
      const c = s === lastS ? lastC + dc! : dc!;
      const id = s === 0 ? root.id : idOfColumns(s!, c);
      const stamp =
        life! > 0 && by === 0
          ? undefined
          : { t: t! + c, s: sessionOf(by!), q: 0 };
      if (life! > 0) links.lives.set(id, { n: life!, stamp });
      else {
        const key = keys[index!];
        if (key === undefined) throw invalidLinks();
        let of = links.stamps.get(id);
        if (!of) links.stamps.set(id, (of = new Map<string, Stamp>()));
        of.set(key, stamp!);
      }
      seen = Math.max(seen, (stamp?.t ?? 0) + 1);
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
    for (const batch of pending ?? []) links.addPending(batch);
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
