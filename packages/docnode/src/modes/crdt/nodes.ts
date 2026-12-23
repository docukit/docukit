import type { Doc, DocNode } from "../../main.js";
import type {
  DeleteNodes,
  DocDraft,
  MoveNodes,
  Operations,
} from "../../operations.js";
import type { CrdtDraft, JsonNodeLinks } from "./types.js";
import type { Json } from "../../types.js";
import { numberToBase64 } from "../../idGenerator.js";
import { MAX_STORED_NODES, readColumn, writeColumn } from "../../columns.js";
import {
  addMovedInto,
  parseStateKey,
  patchOf,
  stateKeyToJson,
} from "../../operations.js";
import {
  detachRange,
  equalJson,
  freezeInDev,
  isObjectEmpty,
} from "../../utils.js";
import { decodeCrdtOperations } from "./wire.js";
import {
  TextState,
  applyLetters,
  circleCuts,
  isNewer,
  type Stamp,
} from "./text.js";
import {
  byId,
  invalidLinks,
  must,
  nameWriter,
  readName,
  readRows,
  trim,
  writeRows,
  type Name,
} from "./stored.js";

// ## Nodes in `crdt()`
//
// In `ordered()`, the operations of nodes apply in the order the server gives
// them. Without one, every replica applies them in any order, and they all
// end the same, as with the letters of texts (see "Links" in `text.ts`):
//
// - A node hangs from a place (its link): right after a node, right before
//   one, or at the start of its parent (its box). The order of a box is what
//   the links say: what goes before a node, the node, what goes after it,
//   and among the ones at the same place, the newest first, as letters (see
//   "Links" in `text.ts`) and `ordered()`: of two nodes that two people add
//   at the same place at once, the later one goes first.
// - A move gives the node a new link. The newest link of a node wins, a move's
//   or its insert's, and so does the newest value of a state key. A stamp says
//   which is newer: its tick, then its session, then its place in its edit.
//   The moves and values of an edit have the same tick, the clock of the
//   edit's first id (`CrdtDoc.txMade`), so an edit wins or loses as a whole. An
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

/** A batch that waits, decoded once (a stored one when first needed). */
type Waiting = {
  /** Its JSON. */
  key: string;
  batch: Operations;
  draft: CrdtDraft | undefined;
  /** Its place in the order the batches came in. */
  seq: number;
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
  /** Of a move, if its `q` is over 0, or else of its insert. */
  stamp: Stamp;
};

/** A place for a link (see `between` in `nodeLinks`). */
type Place = { anchor: string; before: boolean };

/** The `prev` and `next` of the row of an insert at `place`. */
export const rowPlace = ({
  anchor,
  before,
}: Place): [prev: string | 0, next: string | 0] =>
  before ? [0, anchor] : [anchor || 0, 0];

/** The stamp of a node's insert: its id. */
const insertStamp = (node: DocNode): Stamp => ({
  c: node["_clock"],
  s: node["_session"],
  q: 0,
});

/** The id of clock `c` of the session of index `s`. */
const idOf = (doc: Doc, s: number, c: number) =>
  `${doc["_crdt"]!.ids.session(s)}.${numberToBase64(c)}`;

/** The ids from `start` to `end`, of its session (`0` is `start` alone). */
function idsOf(doc: Doc, start: string, end: string | 0) {
  const { ids } = doc["_crdt"]!;
  const s = ids.split(start);
  let c = ids.splitClock;
  ids.split(end || start);
  const list: string[] = [];
  while (c <= ids.splitClock) list.push(idOf(doc, s, c++));
  return list;
}

/** A node and what is in it. */
function subtreeOf(node: DocNode) {
  const nodes: DocNode[] = [];
  node.descendants({ includeSelf: true }).forEach((each) => nodes.push(each));
  return nodes;
}

/**
 * The links, deleted nodes, ghosts and batches of a document of `crdt()`. A
 * closure, not a class: a bundler shortens the names of what it keeps.
 */
export function nodeLinks(doc: Doc) {
  const root = doc.root.id;
  /** The newest link of each node that has one. */
  const links = new Map<string, NodeLink>();
  /**
   * The nodes that hang from each place, newest first: right after a node
   * (by its id), right before one, or at the start of a box. Plain ids as
   * keys: their hashes are kept, and a load makes no strings for them.
   */
  const after = new Map<string, string[]>();
  const before = new Map<string, string[]>();
  const starts = new Map<string, string[]>();
  /** The nodes whose link is cut, to break a circle. */
  let anchorCuts = new Set<string>();
  /** The nodes whose box is cut, to break a circle of boxes: in the root. */
  const toRoot = new Set<string>();
  /** The order of each box, deleted nodes too. */
  const orders = new Map<string, string[]>();
  /** The box of each node with a place. */
  const boxes = new Map<string, string>();
  /**
   * The deleted nodes. Each keeps its link, as Yjs keeps deleted items:
   * another replica can hang a node from it at the same time, and no one
   * knows when all have seen the delete.
   */
  const dead = new Set<string>();
  /** The lives of the nodes that came back (see `Life`): the others are in 0. */
  const lives = new Map<string, Life>();
  /** The nodes out of the tree that are not deleted. */
  const ghosts = new Map<string, DocNode>();
  /** The stamps of the values set after their node's insert. */
  const stamps = new Map<string, Map<string, Stamp>>();
  /** The clocks of the batches applied, by session: pairs `from, to`. */
  const covered = new Map<number, number[]>();
  /** The batches that wait for what they name, by their JSON. */
  const pending = new Map<string, Waiting>();
  /** The batches that wait, by the id that they need. */
  const waits = new Map<string, Waiting[]>();
  /** The batches that wait and may have now what they need. */
  const woken = new Set<Waiting>();
  let seq = 0;
  /** What undoes each change of the transaction (see `rollback`). */
  let journal: (() => void)[] = [];
  /** The nodes that may have to change in the tree (see `sync`). */
  const changed = new Set<string>();
  /** The nodes that the transaction gave a new link. */
  const relinked = new Set<string>();
  /** The nodes that the transaction inserted. */
  const created = new Set<string>();
  /** The nodes that the transaction brought back. */
  const revived = new Set<string>();
  /** The row of the move of each node that the transaction moved. */
  const moveRows = new Map<string, MoveNodes>();
  /** What a load leaves for later (see `readLinks`). */
  let later: (() => void) | undefined;

  /** Records `undo`, which undoes a change, for `rollback`. */
  const record = (undo: () => void) => {
    journal.push(undo);
  };

  /** Sets `key` of `map`, or takes it out without a `value`. */
  const keepIn = <K, V>(map: Map<K, V>, key: K, value: V | undefined) => {
    const old = map.get(key);
    const set = (now: V | undefined) => {
      if (now === undefined) map.delete(key);
      else map.set(key, now);
    };
    set(value);
    record(() => set(old));
  };

  // ### Links

  /**
   * The map of `after`, `before` or `starts` that node `id` hangs in with
   * `link`, and its key there.
   */
  const placeOf = (
    id: string,
    link: NodeLink,
  ): [Map<string, string[]>, string] => {
    if (toRoot.has(id)) return [starts, root];
    if (link.anchor === "" || anchorCuts.has(id)) return [starts, link.box];
    return [link.before ? before : after, link.anchor];
  };

  const addKid = (id: string, link: NodeLink) => {
    const [map, key] = placeOf(id, link);
    const kids = map.get(key);
    if (!kids) return map.set(key, [id]);
    // Newest first, as letters (RGA) and `ordered()`.
    const at = kids.findIndex((kid) =>
      isNewer(doc, link.stamp, links.get(kid)!.stamp),
    );
    kids.splice(at < 0 ? kids.length : at, 0, id);
  };

  /** The first (or the last) of `id` and what hangs from it, in order. */
  const edge = (id: string, isFirst: boolean) => {
    const map = isFirst ? before : after;
    for (let kids; (kids = map.get(id)); ) id = kids.at(isFirst ? 0 : -1)!;
    return id;
  };

  /** Reads the order of `box`: `kids`, and what hangs from them, in order. */
  const walk = (box: string, kids = starts.get(box)) => {
    const order: string[] = [];
    // Each id, in a list if what hangs from it is in the stack already.
    const stack: (string | [string])[] = [];
    const push = (kids: string[] = []) => {
      for (let i = kids.length - 1; i >= 0; i--) stack.push(kids[i]!);
    };
    push(kids);
    for (let top; (top = stack.pop()); )
      if (typeof top === "string") {
        push(after.get(top));
        stack.push([top]);
        push(before.get(top));
      } else {
        order.push(top[0]);
        boxes.set(top[0], box);
      }
    orders.set(box, order);
  };

  /** Takes `id` and what hangs from it out of its box: returns them. */
  const pull = (id: string) => {
    const [map, key] = placeOf(id, links.get(id)!);
    const kids = map.get(key)!;
    if (kids.length === 1) map.delete(key);
    else kids.splice(kids.indexOf(id), 1);
    let box = boxes.get(id);
    changed.add(id);
    // It hangs from no node, since a load (see `hang`): reads its piece.
    if (box === undefined) walk((box = `,${id}`), [id]);
    const order = orders.get(box)!;
    const end = order.lastIndexOf(edge(id, false));
    const start = order.lastIndexOf(edge(id, true), end);
    return order.splice(start, end - start + 1);
  };

  /** Puts `ids`, which are `id` and what hangs from it, where its link says. */
  const hang = (id: string, ids: string[]) => {
    const link = links.get(id)!;
    addKid(id, link);
    const [map, key] = placeOf(id, link);
    const isStart = map === starts;
    // If it hangs from no node (a batch that does not follow the rules), in a
    // box that has no node either: nobody sees it.
    const box = isStart ? key : (boxes.get(key) ?? `,${key}`);
    const order = orders.get(box) ?? [];
    const kids = map.get(key)!;
    const at = kids.indexOf(id);
    let index = 0;
    // Right after the last of what hangs from the one before it there, or
    // next to its anchor, before what goes before that.
    if (at > 0) index = order.lastIndexOf(edge(kids[at - 1]!, false)) + 1;
    else if (map === after) index = order.lastIndexOf(key) + 1;
    else if (!isStart)
      index = Math.max(
        0,
        order.lastIndexOf(kids.length > 1 ? edge(kids[1]!, true) : key),
      );
    if (ids.length === 1) order.splice(index, 0, id);
    orders.set(
      box,
      ids.length === 1
        ? order
        : [...order.slice(0, index), ...ids, ...order.slice(index)],
    );
    for (const each of ids) {
      boxes.set(each, box);
      changed.add(each);
    }
  };

  /** The node of the newest link of `ids`. */
  const newest = (ids: string[]) =>
    ids.reduce((a, b) =>
      isNewer(doc, links.get(b)!.stamp, links.get(a)!.stamp) ? b : a,
    );

  /** The nodes to cut: the newest link of each circle through `from`. */
  const circles = (from: Iterable<string>) =>
    circleCuts(
      from,
      (id) => {
        const anchor = links.get(id)?.anchor;
        return anchor && links.has(anchor) ? anchor : undefined;
      },
      newest,
    );

  /**
   * Hangs `id`, taken out with `ids`, with the cuts of circles found again:
   * the nodes cut before and now are taken out too, and go back after them.
   * Returns them all.
   */
  const recut = (id: string, ids: string[]) => {
    // Each piece is in a box of its own, which has no node, until then.
    const pieces = new Set<string>();
    const aside = (each: string, piece = pull(each)) => {
      pieces.add(each);
      orders.set(`,${each}`, piece);
      for (const node of piece) boxes.set(node, `,${each}`);
    };
    aside(id, ids);
    for (const cut of anchorCuts) if (!pieces.has(cut)) aside(cut);
    const cuts = circles(pieces);
    for (const cut of cuts) if (!pieces.has(cut)) aside(cut);
    anchorCuts = cuts;
    for (const each of pieces) {
      const piece = orders.get(`,${each}`)!;
      orders.delete(`,${each}`);
      hang(each, piece);
    }
    return [...pieces];
  };

  /** `anchorOf`, without the cuts of circles of boxes. */
  const rawAnchorOf = (id: string) =>
    anchorCuts.has(id) ? "" : (links.get(id)?.anchor ?? "");

  /**
   * Cuts each circle of boxes (A in B and B in A), as the links say without
   * these cuts: at its newest link, of its nodes or of what they hang from
   * in their boxes, whose node goes to the start of the root. The circles
   * can only go through `moved` or the cuts there are.
   */
  const boxCircles = (moved: string[]) => {
    // The nodes that `id` hangs from in its box, it first: the last one's
    // link says the box.
    const pathOf = (id: string) => {
      const path: string[] = [];
      for (let at = id; at !== ""; at = rawAnchorOf(at)) path.push(at);
      return path;
    };
    const cuts = circleCuts(
      [...moved, ...toRoot],
      (id) => {
        let box = boxes.get(id);
        // Where a cut is, a node is in the root (see `placeOf`).
        if (box === root && toRoot.size > 0)
          box = links.get(pathOf(id).at(-1)!)?.box;
        return box === root ? undefined : box;
      },
      (circle) => newest(circle.flatMap(pathOf)),
    );
    for (const id of new Set([...toRoot, ...cuts])) {
      if (toRoot.has(id) === cuts.has(id)) continue;
      const ids = pull(id);
      if (!toRoot.delete(id)) toRoot.add(id);
      hang(id, ids);
    }
  };

  /** Sets the link of `id`. */
  const put = (id: string, link: NodeLink) => {
    const old = links.get(id);
    const ids = old ? pull(id) : [id];
    links.set(id, link);
    let moved = [id];
    if (anchorCuts.size + toRoot.size > 0 || ids.includes(link.anchor))
      moved = recut(id, ids);
    else hang(id, ids);
    if (old) boxCircles(moved);
    relinked.add(id);
    record(() => {
      if (old) return put(id, old);
      pull(id);
      links.delete(id);
      boxes.delete(id);
    });
  };

  /** The order of `box`, deleted nodes too. */
  const orderOf = (box: string): readonly string[] => orders.get(box) ?? [];

  // ### Deletes

  const lifeOf = (id: string) => lives.get(id)?.n ?? 0;

  /** What waits for `id`, or for what gives it a life, may be ready now. */
  const wake = (id: string) => {
    for (const entry of waits.get(id) ?? []) woken.add(entry);
    waits.delete(id);
  };

  /**
   * Sets the life of node `id`, and drops the stamps of its values. It
   * keeps its link.
   */
  const setLife = (id: string, life: Life | undefined) => {
    keepIn(lives, id, life);
    keepIn(stamps, id, undefined);
    wake(id);
    record(() => changed.add(id));
  };

  // ### Batches

  /**
   * `entry` waits for `missing`: it is read again only when that is here, as
   * Yjs retries a pending struct when the clock it misses comes.
   */
  const wait = (entry: Waiting, missing: string) => {
    woken.delete(entry);
    waits.set(missing, [...(waits.get(missing) ?? []), entry]);
  };

  /** The first clock from `from` to `to` of session `s` not applied, or -1. */
  const gap = (s: number, from: number, to: number) => {
    const pairs = covered.get(s) ?? [];
    for (let i = 0; i < pairs.length && pairs[i]! <= from; i += 2)
      if (from <= pairs[i + 1]!)
        return to <= pairs[i + 1]! ? -1 : pairs[i + 1]! + 1;
    return from;
  };

  return {
    links,
    dead,
    lives,
    ghosts,
    stamps,
    covered,
    pending,
    woken,
    changed,
    relinked,
    created,
    revived,
    moveRows,
    record,
    keepIn,
    put,
    orderOf,
    lifeOf,
    gap,
    wait,

    /** The anchor of `id` as the order reads it: none if its link is cut. */
    anchorOf: (id: string) => (toRoot.has(id) ? "" : rawAnchorOf(id)),

    /** The nodes whose link is cut, to break a circle (see `circles`). */
    cuts: () => [...anchorCuts, ...toRoot],

    /** Leaves `make` until the links are needed (see `ready`). */
    later(make: () => void) {
      later = make;
    },

    /** Makes what a load left for later. */
    ready() {
      const make = later;
      later = undefined;
      make?.();
    },

    /**
     * Links each node of the tree of a document being loaded, but the ones
     * that have a stored link, right after the one before it, or at the start
     * of its parent, since its insert. Then reads the order of every box.
     */
    load(root: DocNode) {
      const stack: DocNode[] = [root];
      for (let box; (box = stack.pop()); ) {
        let anchor = "";
        for (let node = box.first; node; node = node.next) {
          const id = node.id;
          if (!links.has(id))
            links.set(id, {
              anchor,
              before: false,
              box: box.id,
              stamp: insertStamp(node),
            });
          if (node.first) stack.push(node);
          anchor = id;
        }
      }
      const moved: string[] = [];
      for (const [id, link] of links) if (link.stamp.q > 0) moved.push(id);
      anchorCuts = circles(moved);
      for (const [id, link] of links) addKid(id, link);
      for (const box of starts.keys()) walk(box);
      boxCircles(moved);
      changed.clear();
    },

    /** The box of `id`, if it has a place. */
    boxOf: (id: string) => boxes.get(id),

    /** Whether node `id` is shown: in the tree. */
    isVisible(id: string) {
      for (let at = id; at !== root; ) {
        const box = dead.has(at) ? undefined : boxes.get(at);
        if (box === undefined) return false;
        at = box;
      }
      return true;
    },

    /**
     * Where something goes right after `left` in `box` ("" for its start):
     * hanging after it, the newest of what hangs there (as letters). Not if
     * the transaction linked the first of those: its stamp can be newer (an
     * insert's stamp is its id, newer than a move of the same transaction).
     * Then right before the node after `left`, which has nothing before it.
     */
    between(box: string, left: string, skip?: ReadonlySet<string>): Place {
      const kids = (left === "" ? starts.get(box) : after.get(left)) ?? [];
      const first = kids.find((kid) => !skip?.has(kid));
      if (first === undefined || !relinked.has(first))
        return { anchor: left, before: false };
      const list = orderOf(box);
      const from = left === "" ? 0 : list.lastIndexOf(left) + 1;
      const next = list.slice(from).find((id) => !skip?.has(id))!;
      return { anchor: next, before: true };
    },

    /**
     * Whether `id` is past its life `life`, alive or deleted:
     * a delete or an insert of that life changes nothing.
     */
    isPast: (id: string, life: number) =>
      life < lifeOf(id) || (life === lifeOf(id) && dead.has(id)),

    /** Gives node `id` the life `n`: the caller puts it where it goes. */
    revive(id: string, n: number, stamp: Stamp) {
      if (dead.delete(id)) record(() => dead.add(id));
      setLife(id, { n, stamp });
      revived.add(id);
      // Made and deleted by the transaction, it is there again.
      doc["_deletedNew"]?.delete(id);
      // Sent even if no one sees it (its box can be deleted), unless the
      // transaction made it.
      if (!created.has(id)) doc["_crdt"]!.hasHiddenChanges = true;
    },

    /**
     * Ends the life `life` of node `id`. `node`, if it is shown, comes back on
     * abort.
     */
    kill(id: string, life: number, node?: DocNode) {
      const ghost = ghosts.get(id);
      // Its values are dropped: whichever came first, its delete or a value.
      setLife(id, life > 0 ? { n: life, stamp: undefined } : undefined);
      dead.add(id);
      ghosts.delete(id);
      changed.add(id);
      record(() => {
        dead.delete(id);
        // Out of the tree: it comes back as a ghost (see `sync`).
        // Also if another one took its place since.
        const back = ghost ?? node;
        const map = doc["_nodeMap"];
        const now = map.get(id);
        if (!back || now === back) return;
        if (now) detachRange(now, now);
        map.delete(id);
        ghosts.set(id, back);
      });
    },

    // ### State values

    /** The stamp of the value of `key` of `node`. */
    stampOf: (node: DocNode, key: string) =>
      stamps.get(node.id)?.get(key) ??
      lives.get(node.id)?.stamp ??
      insertStamp(node),

    /** Sets the stamp of the value of `key` of node `id`. */
    setStamp(id: string, key: string, stamp: Stamp) {
      let keys = stamps.get(id);
      if (!keys) stamps.set(id, (keys = new Map<string, Stamp>()));
      keepIn(keys, key, stamp);
    },

    /** Records that the clocks `from` to `to` of session `s` were applied. */
    cover(s: number, from: number, to: number) {
      const pairs = [...(covered.get(s) ?? [])];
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
      keepIn(covered, s, pairs);
      for (let c = from; waits.size > 0 && c <= to; c++) wake(idOf(doc, s, c));
    },

    // ### Batches that wait

    /**
     * `batch` waits until `missing` is here, unless the same batch waits
     * already. A stored one (without `missing`) is read when first needed.
     * Not undone: a transaction that only keeps a batch changes nothing, and
     * does not abort.
     */
    addPending(batch: Operations, draft?: CrdtDraft, missing?: string) {
      // Not by its head: batches without a tick can have the same one (see
      // `isTickless`).
      const key = JSON.stringify(batch);
      if (pending.has(key)) return;
      const entry = { key, batch, draft, seq: seq++ };
      pending.set(key, entry);
      if (missing) wait(entry, missing);
      else woken.add(entry);
    },

    /** Undoes what the transaction changed. */
    rollback() {
      // Nothing changed since the load that left the links for later.
      if (later || journal.length === 0) return;
      doc["_crdt"]!.letters = undefined;
      const changes = journal;
      journal = [];
      for (let i = changes.length - 1; i >= 0; i--) changes[i]!();
    },

    /** Starts the next transaction. */
    reset() {
      journal = [];
      changed.clear();
      relinked.clear();
      created.clear();
      revived.clear();
      moveRows.clear();
    },
  };
}
export type NodeLinks = ReturnType<typeof nodeLinks>;

/** The links of `doc`, a document of `crdt()`. */
const linksOf = (doc: Doc) => {
  const { links } = doc["_crdt"]!;
  links.ready();
  return links;
};

// ### The edits of this replica

/**
 * The stamp of the move number `q` of an edit (see "Stamps"): its tick, but for
 * a node that the edit made, whose id is newer: that.
 */
const moveStamp = (
  { created, links }: NodeLinks,
  id: string,
  tick: { c: number; s: number },
  q: number,
): Stamp => {
  const { c, s } = created.has(id) ? links.get(id)!.stamp : tick;
  return { c, s, q };
};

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
 * after what is before it and what hangs from it, or from the start of its
 * box. All the places are read before the first link: that one can move a
 * cut to a node with its link given already.
 */
function settleCuts(doc: Doc) {
  const links = linksOf(doc);
  const places = links.cuts().map((id) => {
    const box = links.boxOf(id)!;
    const order = links.orderOf(box);
    return [id, box, order[order.findIndex(under(links, id)) - 1] ?? ""];
  });
  for (const [id, box, anchor] of places)
    relink(doc, id!, box!, { anchor: anchor!, before: false });
}

/** Whether a node hangs from `id` through its anchors, or is it. */
function under(links: NodeLinks, id: string) {
  const reaches = new Map([
    ["", false],
    [id, true],
  ]);
  return (start: string) => {
    const path: string[] = [];
    let at = start;
    for (; !reaches.has(at); at = links.anchorOf(at)) path.push(at);
    const result = reaches.get(at)!;
    for (const passed of path) reaches.set(passed, result);
    return result;
  };
}

/** Gives node `id` a new link at `place` in `box`: a row for the others. */
function relink(doc: Doc, id: string, box: string, place: Place) {
  const links = linksOf(doc);
  // Only the last move of a node in an edit counts: an earlier one leaves
  // the batch (Lexical moves a node twice when it joins paragraphs).
  const ordered = doc["_operations"][0];
  const earlier = links.moveRows.get(id);
  if (earlier) ordered.splice(ordered.indexOf(earlier), 1);
  const parent = box === doc.root.id ? 0 : box;
  const row: MoveNodes = [2, id, 0, parent, ...rowPlace(place)];
  ordered.push(row);
  links.moveRows.set(id, row);
  // Its place counts from 1: after its insert's (0).
  const crdt = doc["_crdt"]!;
  const tick = { c: crdt.txMade, s: crdt.ids["_index"] };
  const stamp = moveStamp(links, id, tick, ++crdt.moves);
  links.put(id, { ...place, box, stamp });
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
  links.revive(id, life, { c: doc["_crdt"]!.txMade, s, q: 0 });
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
  links.keepIn(links.ghosts, id, undefined);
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
  const { changed, ghosts } = linksOf(doc);
  // The tree has the changes of this edit already, and the map of nodes takes
  // the ones inserted after this.
  changed.clear();
  for (const node of subtreeOf(box)) doc["_nodeMap"].set(node.id, node);
  for (const id of linksOf(doc).orderOf(box.id))
    if (ghosts.has(id)) changed.add(id);
  sync(doc);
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
    links.put(id, { ...at, box, stamp: insertStamp(node) });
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
  const piece = new Set(all.filter(under(links, id)));
  const seen = all.filter((x) => x !== id);
  // Right after what is seen before it: after the one before, also what
  // hangs from that one, whose stamps can go before its new link.
  for (const stay of all.filter((x) => x !== id && links.anchorOf(x) === id)) {
    const left = seen[seen.findIndex(under(links, stay)) - 1] ?? "";
    relink(doc, stay, box, links.between(box, left, piece));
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
      (!isOld(node) || links.gap(s, end["_clock"], c) < 0);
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
  if (s >= 0 && links.gap(s, t, t) < 0) return;
  const missing = missingOf(doc, draft, s, t);
  if (!missing) return applyRemote(doc, draft, s, t);
  links.addPending(operations, draft, missing);
}

/**
 * The first batch that waited and has now what it names, if any. Only the
 * ones whose missing ids came are read again (see `wait`).
 */
export function readyBatch(doc: Doc) {
  const links = linksOf(doc);
  for (;;) {
    let first: Waiting | undefined;
    for (const entry of links.woken)
      if (!first || entry.seq < first.seq) first = entry;
    if (!first) return undefined;
    const draft = (first.draft ??= decodeCrdtOperations(first.batch));
    const { s, t } = headOf(doc, first.batch, draft);
    const missing = missingOf(doc, draft, s, t);
    if (!missing) return first;
    links.wait(first, missing);
  }
}

/**
 * Applies `entry`, which waited (see `readyBatch`), if it is not yet. If it
 * fails, it does not wait any more.
 */
export function applyReady(doc: Doc, entry: Waiting) {
  const { pending, woken } = linksOf(doc);
  pending.delete(entry.key);
  woken.delete(entry);
  receive(doc, entry.batch, entry.draft);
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
) {
  const links = linksOf(doc);
  const ids = doc["_crdt"]!.ids;
  const root = doc.root.id;
  let missing: string | undefined;
  const name = (id: string | 0, length = 1) => {
    if (missing || id === 0 || id === root) return;
    const session = ids.split(id);
    const from = ids.splitClock;
    // The batch's own ids, from its tick on, are not missing.
    const end = from + length;
    const to = (session === s ? Math.min(end, t) : end) - 1;
    const gap = to < from ? -1 : links.gap(session, from, to);
    if (gap >= 0) missing = idOf(doc, session, gap);
  };
  for (const op of ordered)
    switch (op[0]) {
      case 0:
        if (op[5]) for (const [id] of op[1]) name(id);
        else for (const id of [op[2], op[3], op[4]]) name(id);
        break;
      case 1:
      case 8: {
        // The ids from its start to its end, of one session (see `idsOf`). A
        // row whose ends are of two sessions names only them.
        const session = ids.split(op[2] || op[1]);
        const to = ids.splitClock;
        const isRange = ids.split(op[1]) === session;
        name(op[1], isRange ? to - ids.splitClock + 1 : 1);
        name(op[2]);
        break;
      }
      case 2:
        for (const id of [op[1], op[3], op[4], op[5]]) name(id);
        break;
      case 3: {
        // The lives of its values: they wait for what gives them.
        const late = op[1].find(([id, life]) => links.lifeOf(id) < life);
        if (late) missing ??= late[0];
        break;
      }
      case 7: {
        const [, start, text, life, place] = op;
        if (life > 0) name(start, text.length);
        name(typeof place === "object" ? place[0] : place);
        break;
      }
      case 9:
        for (const { text, letter, length, parent, slot, real } of op[1]) {
          // Every letter that it moves: one that came later would not know
          // that this move took it, and an older one could win there.
          name(letter, length);
          for (const id of [text[0], letter, parent, slot, real ?? 0]) name(id);
        }
    }
  for (const id of patch.keys()) name(id);
  return missing;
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
    else if (op[0] === 7 && op[3] === 0) see(op[1], op[2].length);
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
  const links = linksOf(doc);
  const root = doc.root.id;
  const [ordered, patch] = draft;
  const { created } = links;
  const tick: Stamp = { c: t, s, q: 0 };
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
            giveLife(doc, id, type, life, patch.get(id) ?? {}, tick);
            lives.set(id, -1);
          }
          break;
        }
        const box = parent === 0 ? root : parent;
        let place = placeOfRow(prev, next);
        for (const [id, type] of list) {
          const node = doc["_insertedNode"](id, type);
          links.keepIn(links.ghosts, id, node);
          created.add(id);
          const stamp = insertStamp(node);
          links.put(id, { ...place, box, stamp });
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
        const stamp = moveStamp(links, id, tick, ++moves);
        // Its link is here, also if it was deleted: none is dropped.
        const old = links.links.get(id)!;
        if (isNewer(doc, old.stamp, stamp)) break;
        const box = parent === 0 ? root : parent;
        links.put(id, { ...placeOfRow(prev, next), box, stamp });
        isSynced = false;
        break;
      }
      default:
        applyLetters(doc, op);
    }
  }
  if (!isSynced) sync(doc);
  for (const [id, state] of patch) {
    const node = doc.getNodeById(id) ?? links.ghosts.get(id);
    // A node deleted in this transaction is still in the tree until it ends.
    if (!node || links.dead.has(id)) continue;
    // Of a life that ended, or given with the life (see `giveLife`).
    if ((lives.get(id) ?? 0) < links.lifeOf(id)) continue;
    setValues(doc, node, state, created.has(id) ? undefined : tick);
  }
  if (s < 0) return;
  const last = lastClock(doc, draft, s, t);
  links.cover(s, t, last);
  doc["_crdt"]!.ids.saw(last + 1);
}

/** Ends the life `life` of the nodes `start` to `end` (see `killRows`). */
function killRun(doc: Doc, start: string, end: string | 0, life: number) {
  const links = linksOf(doc);
  for (const id of idsOf(doc, start, end)) {
    if (!links.links.has(id) || links.isPast(id, life)) continue;
    const node = doc.getNodeById(id);
    if (!node && links.created.has(id)) forgetFresh(doc, id);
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
  if (!node) {
    node = doc["_insertedNode"](id, type);
    links.keepIn(links.ghosts, id, node);
    links.changed.add(id);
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
  const { hiddenTexts, links, oldLettersInto } = doc["_crdt"]!;
  if (oldLettersInto?.has(id)) return;
  for (const name of hiddenTexts.keys())
    if (name.slice(0, name.indexOf(" ")) === id)
      links.keepIn(hiddenTexts, name, undefined);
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
  const before = stateKeyToJson(node, key);
  if (value === undefined) Reflect.deleteProperty(values, key);
  else if (equalJson(before, value)) return;
  else values[key] = freezeInDev(parseStateKey(node, key, value));
  // An abort puts it back, or its default: the undo of a batch of others is
  // not recorded.
  linksOf(doc).record(() => {
    if (had) values[key] = old;
    else Reflect.deleteProperty(values, key);
  });
  const { inserted, updated } = doc["_diff"];
  const { id } = node;
  if (doc.getNodeById(id) !== node || inserted.has(id)) return;
  updated.add(id);
  // What it was before the transaction: a batch of others, which has one
  // transaction, sets each key once.
  const crdt = doc["_crdt"]!;
  crdt.prevValues ??= new Map();
  patchOf(crdt.prevValues, id)[key] = before;
}

// ### The tree

/**
 * Makes the tree what the links say, where they changed: each box in the tree
 * has its nodes that are not deleted, in order. A node that leaves the tree
 * takes what is in it, and waits as a ghost unless it is deleted; a ghost
 * that comes back comes with its texts.
 */
export function sync(doc: Doc) {
  const links = linksOf(doc);
  const map = doc["_nodeMap"];
  const diff = doc["_diff"];
  const { changed, dead } = links;
  /** The changed nodes of the tree that are not in their place yet. */
  const out = new Set<DocNode>();
  for (const id of changed) {
    const node = map.get(id);
    // What is in a box that leaves the tree leaves with it, unless it moved.
    if (!node || !links.isVisible(node.parent!.id)) continue;
    out.add(node);
    detachRange(node, node);
  }
  let at = 0;
  asRemote(doc, () => {
    // It grows as ghosts come back: the loop reaches what is in them too.
    for (const id of changed) {
      const boxId = links.boxOf(id) ?? "";
      const box = map.get(boxId);
      if (!box || dead.has(id) || !links.isVisible(boxId)) continue;
      const order = links.orderOf(boxId);
      // Mostly, right after the last one.
      at = order[at + 1] === id ? at + 1 : order.lastIndexOf(id);
      let prev: DocNode | undefined;
      for (let i = at; i > 0 && !prev; ) {
        prev = map.get(order[--i]!);
        if (prev && (prev.parent !== box || out.has(prev))) prev = undefined;
      }
      let node = map.get(id);
      if (node) {
        if (!diff.inserted.has(id)) diff.moved.add(id);
        if (!out.delete(node)) detachRange(node, node);
      } else {
        node = links.ghosts.get(id)!;
        show(doc, node);
        for (const kid of links.orderOf(id)) {
          changed.delete(kid);
          changed.add(kid);
        }
      }
      putIn(box, node, prev, prev ? prev.next : box.first);
    }
    for (const node of out) hide(doc, node);
  });
  changed.clear();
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

/** Puts `node` in `box`, between `prev` and `next`. */
function putIn(
  box: DocNode,
  node: DocNode,
  prev: DocNode | undefined,
  next: DocNode | undefined,
) {
  node["_set"]("parent", box);
  node["_set"]("prev", prev);
  node["_set"]("next", next);
  if (prev) prev["_set"]("next", node);
  else box["_set"]("first", node);
  if (next) next["_set"]("prev", node);
  else box["_set"]("last", node);
}

/** Puts a ghost in the tree (its children come with its box). */
function show(doc: Doc, node: DocNode) {
  const links = linksOf(doc);
  const id = node.id;
  const diff = doc["_diff"];
  links.keepIn(links.ghosts, id, undefined);
  node["_set"]("first", undefined);
  node["_set"]("last", undefined);
  // Its texts come back from the hidden ones before it is in the map: the
  // text engine tells a node that comes back from a loaded one by that.
  const textKeys = doc["_resolvedNodeDefs"].get(node.type)!.textKeys;
  if (textKeys && !doc["_crdt"]!.isAborting) {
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
    if (links.created.has(id) && (links.dead.has(id) || !links.links.has(id)))
      (doc["_deletedNew"] ??= new Set()).add(id);
    const textKeys = doc["_resolvedNodeDefs"].get(each.type)!.textKeys;
    // An abort put its texts back already (see `rollback`).
    if (textKeys && !doc["_crdt"]!.isAborting)
      doc["_textEngine"]!.detach(each, textKeys);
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
          links.keepIn(links.ghosts, id, node);
          links.changed.add(id);
          back.add(id);
          // The delete of its box deletes it too.
          if (!back.has(links.boxOf(id)!)) inverse.push([1, id, 0]);
        }
        sync(doc);
        break;
      }
      case 1: {
        for (const id of idsOf(doc, op[1], op[2])) {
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
      default:
        applyLetters(doc, op);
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
 * Rolls back the transaction: the values that `patch`, of its inverse, has,
 * then what the links recorded, and the tree as they say.
 *
 * A node that it made leaves the document, but the app can still have it, and
 * insert it again: it keeps the letters typed in it, like its other values,
 * and not the older ones that were moved to it. As in `ordered()`.
 */
export function rollback(doc: Doc, [, patch]: DocDraft) {
  const links = linksOf(doc);
  const typed: [Record<string, unknown>, string, string][] = [];
  for (const id of links.created) {
    const values = doc.getNodeById(id)?.["_values"]();
    for (const key in values) {
      const state = values[key];
      if (!(state instanceof TextState)) continue;
      const own = state.tree
        .runs()
        .filter((run) => run.c >= doc["_crdt"]!.txMade);
      typed.push([values, key, own.map((run) => run.text).join("")]);
    }
  }
  // Set after the values of the batches of others, which the links put back.
  for (const [id, state] of patch) {
    const node = doc.getNodeById(id) ?? doc["_diff"].deleted.get(id);
    // Not a ghost that an undo deleted: its values did not change.
    if (node)
      for (const key in state)
        node["_values"]()[key] = parseStateKey(node, key, state[key]!);
  }
  links.rollback();
  sync(doc);
  for (const [values, key, text] of typed) values[key] = text;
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
  // the transaction, which it does not send. Also in a transaction of
  // others: what normalize sets after their batches.
  const links = linksOf(doc);
  const lives: [string, number][] = [];
  for (const [id, patch] of doc["_operations"][1]) {
    if (links.created.has(id) || links.revived.has(id)) continue;
    for (const key in patch) links.setStamp(id, key, { c: t, s, q: 0 });
    if (links.lifeOf(id) > 0) lives.push([id, links.lifeOf(id)]);
  }
  if (lives.length > 0) doc["_operations"][0].push([3, lives]);
  // The place of each move in its edit, as the others count them from the
  // batch: some left it (see `relink`).
  let moves = 0;
  for (const op of doc["_operations"][0])
    if (op[0] === 2) links.links.get(op[1])!.stamp.q = ++moves;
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
 * The bits of the code of a stored link (see `JsonNodeLinks`): it hangs from
 * the node of the last row of its box, its box is the node of the last row, it
 * goes before its anchor, it is a ghost, its node is not deleted.
 */
const AFTER_LAST = 1;
const IN_LAST = 2;
const BEFORE = 4;
const GHOST = 8;
const ALIVE = 16;

/** The numbers of a row of links (see `JsonNodeLinks`). */
const LINK_WIDTH = 10;
/** The numbers of a row of stamps (see `JsonNodeLinks`). */
const STAMP_WIDTH = 5;

/**
 * The values of a ghost, by key: the order in which they were set depends
 * on the order in which batches came, and every replica must store the same.
 */
function sortedValues(ghost: DocNode) {
  const values = ghost["_stateJson"](false);
  const sorted: typeof values = {};
  for (const key of Object.keys(values).sort()) sorted[key] = values[key]!;
  return sorted;
}

/**
 * The links of a stored document that its tree does not say (see
 * `JsonNodeLinks`): a node in the tree hangs by default from the one before
 * it, or from the start of its parent, since its insert. `sessionIndex`
 * gives the index in the stored `sessions` of a session of `NodeIds`.
 */
export function writeLinks(
  doc: Doc,
  sessionIndex: (session: number) => number,
) {
  const links = linksOf(doc);
  const ids = doc["_crdt"]!.ids;
  const root = doc.root.id;
  const write = nameWriter(sessionIndex);
  const nameOf = (id: string) =>
    id ? { s: ids.split(id), c: ids.splitClock } : undefined;
  const rows: number[] = [];
  const ghosts: [string, Record<string, Json>][] = [];
  const kept = [...links.links.keys()].filter((id) => {
    const link = links.links.get(id)!;
    const node = doc.getNodeById(id);
    return !(
      node &&
      link.stamp.q === 0 &&
      !link.before &&
      link.anchor === (node.prev?.id ?? "") &&
      link.box === node.parent!.id
    );
  });
  let last = 0;
  /** The node of the last row, and the ones of the last row of each box. */
  let lastId = "";
  const lastIn = new Map<string, string>();
  for (const own of byId(doc, kept, (id) => id)) {
    const { item: id, c } = own;
    const { anchor, before, box, stamp } = links.links.get(id)!;
    const ghost = links.ghosts.get(id);
    const isAfterLast = anchor === lastIn.get(box);
    const isInLast = box === lastId;
    write(rows, own, last);
    rows.push(
      (isAfterLast ? AFTER_LAST : 0) |
        (isInLast ? IN_LAST : 0) |
        (before ? BEFORE : 0) |
        (links.dead.has(id) ? 0 : ALIVE) |
        (ghost ? GHOST : 0),
      stamp.q,
    );
    write(rows, isAfterLast ? undefined : nameOf(anchor), c);
    write(rows, isInLast || box === root ? undefined : nameOf(box), c);
    lastIn.set(box, id);
    lastId = id;
    last = c;
    write(rows, stamp.q > 0 ? stamp : undefined, c);
    if (ghost) ghosts.push([ghost.type, sortedValues(ghost)]);
  }
  const stamps: number[] = [];
  const keys: string[] = [];
  last = 0;
  const named = new Set([...links.stamps.keys(), ...links.lives.keys()]);
  // The root first, without an id: its own need not be session.clock.
  named.delete(root);
  for (const own of [undefined, ...byId(doc, named, (id) => id)]) {
    const id = own?.item ?? root;
    const c = own?.c ?? 0;
    const row = (index: number, stamp: Stamp | undefined) => {
      write(stamps, own, last);
      last = c;
      stamps.push(index);
      write(stamps, stamp, c);
    };
    // The life first, then the values set after it.
    const life = links.lives.get(id);
    if (life) row(-life.n, life.stamp);
    for (const [key, stamp] of [...(links.stamps.get(id) ?? [])].sort(
      ([a], [b]) => (a < b ? -1 : 1),
    )) {
      let index = keys.indexOf(key);
      if (index < 0) index = keys.push(key) - 1;
      row(index, stamp);
    }
  }
  // It starts with a 0, which a column of before the format changed never
  // does: that one throws, and is not read as this one.
  const covered = links.covered.size > 0 ? [0] : [];
  // The ones that no node or letter has get their index by name.
  const sessions = [...links.covered]
    .sort(([a], [b]) => (ids.session(a) < ids.session(b) ? -1 : 1))
    .map(([s, pairs]) => ({ at: sessionIndex(s), pairs }))
    .sort((a, b) => a.at - b.at);
  let session = 0;
  for (const { at, pairs } of sessions) {
    let end = 0;
    for (let i = 0; i < pairs.length; i += 2) {
      covered.push(at - session, pairs[i]! - end, pairs[i + 1]! - pairs[i]!);
      session = at;
      end = pairs[i + 1]!;
    }
  }
  const pending = [...links.pending.keys()]
    .sort()
    .map((key) => links.pending.get(key)!.batch);
  const stored: JsonNodeLinks = [
    writeColumn(covered),
    writeRows(rows, LINK_WIDTH),
    ghosts,
    writeRows(stamps, STAMP_WIDTH),
    keys,
    pending,
  ];
  trim(stored);
  return stored;
}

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
  const [covered = "", rows, ghosts = [], stamps, keys = [], pending = []] =
    stored ?? [];
  const linkRows = readRows(rows, LINK_WIDTH);
  const rowLinks: [string, NodeLink][] = [];
  const stampRows = readRows(stamps, STAMP_WIDTH);
  const idAt = (name: Name | undefined, none: string) =>
    name ? idOf(doc, name.s, name.c) : none;
  let last = 0;
  let lastId = "";
  const lastIn = new Map<string, string>();
  let ghost = 0;
  for (let row = 0; row < linkRows[0]!.length; row++) {
    const read = (at: number, from: number) =>
      readName(doc, sessions, linkRows, row, at, from);
    const own = must(read(0, last));
    const { s, c } = own;
    const code = linkRows[2]![row]!;
    const id = idOf(doc, s, c);
    const none = (code & IN_LAST) > 0 ? lastId : root.id;
    const box = idAt(read(6, c), none);
    const after = (code & AFTER_LAST) > 0 ? must(lastIn.get(box)) : "";
    const anchor = idAt(read(4, c), after);
    const stamp = read(8, c) ?? own;
    const link = {
      anchor,
      before: (code & BEFORE) > 0,
      box,
      stamp: { c: stamp.c, s: stamp.s, q: linkRows[3]![row]! },
    };
    rowLinks.push([id, link]);
    lastIn.set(box, id);
    lastId = id;
    last = c;
    if ((code & ALIVE) === 0) links.dead.add(id);
    if ((code & GHOST) > 0) {
      const [type, state] = must(ghosts[ghost++]);
      const node = doc["_insertedNode"](id, type);
      for (const key in state)
        node["_values"]()[key] = parseStateKey(node, key, state[key]!);
      links.ghosts.set(id, node);
    }
  }
  last = 0;
  for (let row = 0; row < stampRows[0]!.length; row++) {
    const own = readName(doc, sessions, stampRows, row, 0, last);
    last = own?.c ?? 0;
    const id = idAt(own, root.id);
    const index = stampRows[2]![row]!;
    const at = readName(doc, sessions, stampRows, row, 3, last);
    const stamp = at && { ...at, q: 0 };
    if (index < 0) links.lives.set(id, { n: -index, stamp });
    else {
      let of = links.stamps.get(id);
      if (!of) links.stamps.set(id, (of = new Map<string, Stamp>()));
      of.set(must(keys[index]), must(stamp));
    }
  }
  const numbers = readColumn(covered, MAX_STORED_NODES);
  if (numbers[0]) throw invalidLinks();
  let session = 0;
  for (let i = 1; i < numbers.length; i += 3) {
    const s = must(sessions[(session += numbers[i]!)]);
    const pairs = links.covered.get(s) ?? [];
    const from = (pairs.at(-1) ?? 0) + must(numbers[i + 1]);
    const to = from + must(numbers[i + 2]);
    pairs.push(from, to);
    links.covered.set(s, pairs);
    doc["_crdt"]!.ids.saw(to + 1);
  }
  for (const batch of pending) links.addPending(batch);
  // A load that is only read never needs the links of each node: they are
  // made before the first edit or the first use of the links.
  links.later(() => {
    for (const [id, link] of rowLinks) links.links.set(id, link);
    links.load(root);
  });
}
