import type { Doc } from "../../main.js";
import type { Undone } from "../../undoOwn.js";
import type { DocDraft, Operations } from "../../operations.js";
import type { CrdtDraft, SeqRef } from "./types.js";
import { clockAt, numberToBase64 } from "../../idGenerator.js";
import { addMovedInto } from "../../operations.js";
import { invalid } from "../../wire.js";
import { applyBack, applyMove, deleteRow, insertRow } from "./edit.js";
import {
  check,
  checkNew,
  checkPlace,
  idAt,
  nameIn,
  notA,
  textKeysOf,
} from "./items.js";
import { find } from "./seq.js";
import {
  deleteShown,
  shownIn,
  giveLife,
  insertNodesRow,
  restoreNodes,
  setLocalValues,
  setStamp,
  setValues,
  sync,
} from "./tree.js";
import { decodeCrdtOperations, lengthOf, tickOf, wholeOf } from "./wire.js";

// The batches of others and of this replica.
//
// - Each edit has a tick: the first id that it takes, or one of its own. Its
//   moves and its values have it, so an edit wins or loses as a whole.
// - A batch that only deletes takes no tick (see `isTickless`).
// - A batch that names something this replica does not have yet waits, as the
//   pending structs of Yjs: it applies once what it names is here.
// - So does one that comes before an older one of its session: its head says
//   which clock that one ends at (see `headOf`). So what a replica has of a
//   session is always all of it up to a clock, which `clocks` has, like the
//   state vector of Yjs. Not one that only deletes, as the delete sets of Yjs.

/** A batch that waits, decoded once. */
export type Waiting = {
  /** Its JSON. */
  key: string;
  batch: Operations;
  draft: CrdtDraft;
  /** Its place in the order the batches came in. */
  seq: number;
};

/** What a document knows of the batches: applied, and waiting. */
export class Batches {
  private readonly _doc: Doc;
  /** The clock after the last one of the batches applied, by session. */
  readonly clocks = new Map<number, number>();
  /** The batches that wait for what they name, by their JSON. */
  readonly pending = new Map<string, Waiting>();
  /** The batches that wait, by the id that they need. */
  private readonly _waits = new Map<string, Waiting[]>();
  /** The batches that wait and may have now what they need. */
  private readonly _woken = new Set<Waiting>();
  private _seq = 0;

  constructor(doc: Doc) {
    this._doc = doc;
  }

  /** Whether the item, or the tick, at clock `c` of session `s` was applied. */
  has(s: number, c: number) {
    return c < (this.clocks.get(s) ?? 0);
  }

  /** Records that session `s` was applied up to the clock `last`. */
  cover(s: number, last: number) {
    if (this.has(s, last)) return;
    const from = this.clocks.get(s) ?? 0;
    const crdt = this._doc["_crdt"]!;
    if (crdt.isRemote) crdt.keepIn(this.clocks, s, last + 1);
    // At the commit of an edit of this replica: nothing aborts it any more.
    else this.clocks.set(s, last + 1);
    if (this._waits.size === 0) return;
    // In the shorter way: `ready` looks again at what each one needs.
    if (last - from < this._waits.size)
      for (let c = from; c <= last; c++) this.wake(idAt(this._doc, { s, c }));
    else for (const id of this._waits.keys()) this.wake(id);
  }

  /** What waits for `id`, or for what gives it a life, may be ready now. */
  wake(id: string) {
    for (const entry of this._waits.get(id) ?? [])
      if (this.pending.get(entry.key) === entry) this._woken.add(entry);
    this._waits.delete(id);
  }

  /**
   * `entry` waits for `missing`: it is read again only when that is here, as
   * Yjs retries a pending struct when the clock it misses comes.
   */
  private _wait(entry: Waiting, missing: string) {
    this._waits.set(missing, [...(this._waits.get(missing) ?? []), entry]);
  }

  /**
   * `batch` waits until `missing` is here, unless the same batch waits
   * already. Without `missing`, it may be ready.
   */
  private _add(batch: Operations, draft: CrdtDraft, missing?: string) {
    // Not by its head: batches without a tick can have the same one.
    const key = JSON.stringify(batch);
    if (this.pending.has(key)) return;
    const entry = { key, batch, draft, seq: this._seq++ };
    this.pending.set(key, entry);
    // Of a state that is merged: what aborts it takes this too.
    this._doc["_crdt"]!.onAbort(() => {
      this.pending.delete(key);
      this._woken.delete(entry);
    });
    if (missing) this._wait(entry, missing);
    else this._woken.add(entry);
  }

  /**
   * Applies a batch of another replica, or keeps it until what it names is
   * here (see `ready`), or for a transaction of its own (`isLater`). A batch
   * applied already does nothing.
   */
  receive(
    batch: Operations,
    draft = decodeCrdtOperations(batch),
    isLater = false,
  ) {
    const doc = this._doc;
    const head = headOf(doc, batch, draft);
    if (this.has(head.s, head.t)) return;
    const missing = missingOf(doc, draft, head);
    if (missing || isLater) this._add(batch, draft, missing);
    else applyRemote(doc, draft, head);
  }

  /**
   * The batches that waited and have now what they name, in the order they came
   * in, with what applying one of them wakes. None is given again, unless
   * something wakes it.
   */
  *ready() {
    const doc = this._doc;
    while (this._woken.size > 0) {
      let first: Waiting | undefined;
      for (const entry of this._woken)
        if (!first || entry.seq < first.seq) first = entry;
      const { batch, draft } = first!;
      this._woken.delete(first!);
      const missing = missingOf(doc, draft, headOf(doc, batch, draft));
      if (missing) this._wait(first!, missing);
      else yield first!;
    }
  }

  /**
   * Applies `entry` (see `ready`). If it cannot be applied, nobody can, and it
   * does not wait any more. If what it does is undone, it waits again, for who
   * undoes it to try again (see `CrdtDoc._make`).
   */
  applyReady(entry: Waiting) {
    this.pending.delete(entry.key);
    this.receive(entry.batch, entry.draft);
    this._doc["_crdt"]!.onAbort(() => this.pending.set(entry.key, entry));
  }
}

/**
 * Whether a batch only deletes. It takes no tick: a delete names the life it
 * ends, so it does the same in any order and again, and it has no stamp. Its
 * head is its first item, as with a server, which saves the id of a tick in the
 * most common batch after typing.
 */
const isTickless = ([ordered, patch]: DocDraft) =>
  patch.size === 0 && ordered.every((op) => op[0] === 8);

/**
 * Whether a batch changes something that another one can change too, so that the
 * newest one wins: it has a turn (see `Stamp` in `seq.ts`).
 */
function needsTurn(doc: Doc, [ordered, patch]: DocDraft, s: number, t: number) {
  const { ids } = doc["_crdt"]!;
  for (const op of ordered)
    if (op[0] === 9 || op[0] === 3 || (op[0] === 0 && op[5])) return true;
  // Not the values of the nodes that it inserts.
  for (const id of patch.keys())
    if (ids.split(id) !== s || ids.splitClock < t) return true;
  return false;
}

/** What the head of a batch says (see `headOf`). */
type Head = {
  s: number;
  t: number;
  /** The clock after the last one of the batch before it of its session. */
  from: number;
  /** Its turn: mostly its tick (see `needsTurn`). */
  p: number;
};

/**
 * The session and the tick of a batch: those of its head. A batch without a
 * tick (see `isTickless`) has none: session -1. So has one without rows, as the
 * event of a replica that applies batches of others.
 */
function headOf(doc: Doc, operations: Operations, draft: CrdtDraft): Head {
  if (isTickless(draft)) return { s: -1, t: 0, from: 0, p: 0 };
  const { ids } = doc["_crdt"]!;
  const [head] = operations;
  const tick = tickOf(head);
  const s = ids.split(tick);
  const t = ids.splitClock;
  let from = t;
  const whole = wholeOf(head);
  if (tick !== whole) {
    // With a comma alone, there is none before it: up to the start.
    const at = tick.length;
    from = at === whole.length - 1 ? 0 : t - clockAt(whole, at);
  }
  const p = whole === head ? t : clockAt(head, whole.length);
  if (
    s < 0 ||
    from < 0 ||
    from > t ||
    p < 0 ||
    (whole !== head && (p === t || !needsTurn(doc, draft, s, t)))
  )
    throw invalid(`'${head}' is not the id of an edit`);
  return { s, t, from, p };
}

/**
 * What a batch needs that this replica does not have, if anything: the one of
 * its session before it, and what it names of other sessions.
 */
function missingOf(doc: Doc, [ordered, patch]: CrdtDraft, { s, from }: Head) {
  const { batches, ids } = doc["_crdt"]!;
  const root = doc.root.id;
  let missing: string | undefined;
  const need = (session: number, c: number) => {
    if (c >= 0 && !batches.has(session, c))
      missing ??= idAt(doc, { s: session, c });
  };
  need(s, from - 1);
  /** The last one of a range: the ones before it are here if it is. */
  const name = (id: string | 0 | undefined, length = 1) => {
    if (missing || !id || id === root) return;
    const session = ids.split(id);
    // The ones of its own session are here, or its own.
    if (session !== s) need(session, ids.splitClock + length - 1);
  };
  for (const op of ordered)
    switch (op[0]) {
      case 0:
        if (op[5]) for (const [id] of op[1]) name(id);
        for (const id of op.slice(2, 5)) if (typeof id === "string") name(id);
        break;
      case 3:
        // The lives of its values: they wait for what gives them.
        for (const [id, life] of op[1]) {
          name(id);
          const run = find(doc, id)?.run;
          // Not one of a letter, which never comes (see `checkRow`).
          if (run && run.owner.key === undefined && run.life < life)
            missing ??= id;
        }
        break;
      case 7: {
        const [, start, text, life, left, next] = op;
        if (life > 0) name(start, text.length);
        name(typeof left === "object" ? left[0] : left);
        name(next);
        break;
      }
      case 8:
        name(op[1]);
        name(op[2]);
        break;
      case 9: {
        const [, items, left, next, , stays] = op;
        // Every item that it moves: one that came later would not know that
        // this move took it, and an older one could win there.
        for (const [id, length] of items) name(id, length);
        name(typeof left === "object" ? left[0] : left);
        name(next);
        for (const [id, at] of stays) {
          name(id);
          name(at);
        }
      }
    }
  for (const id of patch.keys()) name(id);
  return missing;
}

/** The last clock of session `s` that a batch takes, from `t` on. */
function lastClock(doc: Doc, [ordered, patch]: DocDraft, s: number, t: number) {
  const { ids } = doc["_crdt"]!;
  let end = t + 1;
  for (const op of ordered)
    if (op[0] === 0)
      for (const [id] of op[1]) end = Math.max(end, ids.endIn(s, id, 1));
    else if (op[0] === 7 && op[3] === 0)
      end = Math.max(end, ids.endIn(s, op[1], op[2].length));
    else if (op[0] === 9)
      end = Math.max(end, ids.endIn(s, op[6], lengthOf(op[1])));
  for (const id of patch.keys()) end = Math.max(end, ids.endIn(s, id, 1));
  return end - 1;
}

/**
 * Throws if `ref` is not a sequence. One of a node that is deleted can have the
 * key of any type: nobody knows its own any more.
 */
export function checkSeq(doc: Doc, [id, key]: SeqRef) {
  const { root } = doc;
  const isRoot = id === 0 || id === root.id;
  if (!isRoot) check(doc, id, true);
  if (key === undefined) return;
  const defs = doc["_resolvedNodeDefs"].values();
  if (
    isRoot
      ? !textKeysOf(root).includes(key)
      : ![...defs].some(({ textKeys }) => textKeys?.includes(key))
  )
    throw invalid(`'${key}' is not a text`);
}

/**
 * Throws if a row of another replica names an item as what it is not, or one
 * that never was, or makes one with an id that is not of its batch: no one
 * writes it, and what it would do is not the same in every order. An item is
 * always a node or always a letter, so every replica throws, whatever else it
 * has.
 */
function checkRow(doc: Doc, op: CrdtDraft[0][number]) {
  const { ids } = doc["_crdt"]!;
  /** An id that the row takes, for a node or as a stamp. */
  const checkOwn = (id: string) =>
    checkNew(doc, id, { s: ids.split(id), c: ids.splitClock });
  if (op[0] === 0) {
    // The ones that come back are checked as they do.
    if (!op[5]) {
      checkSeq(doc, [op[2]]);
      for (const [id] of op[1]) checkOwn(id);
    }
    for (const id of [op[3], op[4]]) if (id) checkPlace(doc, id, true);
  } else if (op[0] === 3) for (const [id] of op[1]) check(doc, id, true);
  else if (op[0] === 7) {
    // Its letters, and the one that new ones hang from, as they are looked up
    // (see `insertRow`): most batches are one of these.
    if (typeof op[4] === "object") checkSeq(doc, op[4]);
    else if (op[4] && op[5]) checkPlace(doc, op[4], false);
  } else if (op[0] === 9) {
    const [, items, left, next, , stays, stamp] = op;
    checkOwn(stamp);
    const first = nameIn(doc, items[0]![0]);
    const isNode = find(doc, idAt(doc, first))?.run.owner.key === undefined;
    for (const [id, length] of items) check(doc, id, isNode, length);
    if (next) checkPlace(doc, next, isNode);
    if (typeof left === "string") checkPlace(doc, left, isNode);
    else if (left) {
      checkSeq(doc, left);
      if ((left[1] === undefined) !== isNode) throw notA(items[0]![0], !isNode);
    }
    // Nodes too in a move of letters, if there was a circle (see `moveTo`).
    for (const [id, at] of stays) checkPlace(doc, at, checkPlace(doc, id));
  }
}

/**
 * Applies a batch of another replica: its rows change the sequences, and then
 * the tree takes what they say (`sync`).
 */
function applyRemote(doc: Doc, draft: CrdtDraft, { s, t, p }: Head) {
  const crdt = doc["_crdt"]!;
  const root = doc.root.id;
  const [ordered, patch] = draft;
  crdt.edit = { s, c: t, p };
  if (s >= 0 && needsTurn(doc, draft, s, t)) crdt.ids.saw(p);
  crdt.lastMove = 0;
  for (const op of ordered)
    if (op[0] === 9) crdt.lastMove = nameIn(doc, op[6]).c;
  const stamp = { s, c: p, q: 0 };
  /** The lives that its values name, if not 0: made if there is one. */
  let lives: Map<string, number> | undefined;
  for (const op of ordered) {
    checkRow(doc, op);
    switch (op[0]) {
      case 0: {
        const [, list, parent, prev, next, life] = op;
        if (!life)
          insertNodesRow(doc, list, {
            left: prev || (next ? 0 : [parent || root]),
            next,
          });
        else
          for (const [id, type] of list) {
            giveLife(doc, id, type, life, patch.get(id) ?? {}, stamp);
            // Its values are set already.
            (lives ??= new Map()).set(id, -1);
          }
        break;
      }
      case 3:
        lives = new Map([...(lives ?? []), ...op[1]]);
        break;
      case 7:
        insertRow(doc, op);
        break;
      case 8:
        deleteRow(doc, op);
        break;
      case 9:
        // What undoes a move is not sent (see `decodeCrdtOperations`).
        applyMove(doc, op);
    }
  }
  sync(doc);
  for (const [id, state] of patch)
    setValues(doc, id, state, lives?.get(id) ?? 0, stamp);
  if (s < 0) return;
  crdt.batches.cover(s, lastClock(doc, draft, s, t));
}

/**
 * Applies operations of this replica that are not made through the API: an
 * undo or a redo. What it inserted is deleted as the app would do it,
 * but not what others put in it.
 */
export function applyLocal(
  doc: Doc,
  [ordered, patch]: DocDraft,
  undone?: Undone,
) {
  /** The nodes that its inserts bring back with their values. */
  const inserted = new Set<string>();
  for (const op of ordered)
    if (op[0] === 0) for (const [id] of op[1]) inserted.add(id);
  /** The ones that it did not insert yet. */
  const coming = new Set(inserted);
  /**
   * The nodes that it deletes, until all is moved or one comes back: a move after
   * one can take something out of it, which would be deleted with it.
   */
  let deletes: (() => void)[] = [];
  const deleteAll = () => {
    for (const act of deletes) act();
    deletes = [];
  };
  if (undone)
    for (const op of ordered)
      if (op[0] === 8) for (const id of shownIn(doc, op)) undone.gone.add(id);
  for (const op of ordered) {
    if (op[0] === 0) {
      deleteAll();
      restoreNodes(doc, op[1], patch);
      for (const [id] of op[1]) coming.delete(id);
      continue;
    }
    if (op[0] === 7) insertRow(doc, op);
    if (op[0] === 8) {
      const act = () => {
        deleteShown(doc, op, undone);
        sync(doc);
      };
      if (find(doc, op[1])!.run.owner.key === undefined) deletes.push(act);
      else act();
    }
    if (op[0] === 11) {
      applyBack(doc, op, inserted, coming, undone);
      // What the edit moved can be old: its new place is not all new.
      for (const [id] of op[1]) {
        const { owner } = find(doc, id)!.run;
        const box = doc.getNodeById(owner.node.id);
        if (box) addMovedInto(box, doc.root);
      }
    }
    sync(doc);
  }
  deleteAll();
  for (const [id, state] of patch) {
    const node = doc.getNodeById(id);
    if (node && !inserted.has(id)) setLocalValues(doc, node, state);
  }
}

/**
 * Takes the tick of a transaction of this replica, if it took no id, and
 * records what it covers. Returns the head of its batch, or `undefined` for the
 * usual one (see `isTickless`).
 */
export function commit(doc: Doc) {
  const operations = doc["_operations"];
  if (isTickless(operations)) return undefined;
  const { batches, births, edit, ids, revived } = doc["_crdt"]!;
  // What only sets values takes no id.
  if (operations[1].size > 0) doc["_crdt"]!.goAbove(edit.p - 1);
  const { s, c, p } = edit;
  if (ids["_made"] === c) ids.take(1);
  // The values it sends take its tick: not one set back to what it was in the
  // transaction, which it does not send. Also in a transaction of others: what
  // normalize sets after their batches.
  const lives: [string, number][] = [];
  for (const [id, patch] of operations[1]) {
    const own = ids.split(id) === s && ids.splitClock >= c;
    if (own || revived.has(id)) continue;
    for (const key in patch) setStamp(doc, id, key, { s, c: p, q: 0 });
    // Most nodes have the first one: they are not looked up.
    if (births.has(id)) lives.push([id, find(doc, id)!.run.life]);
  }
  if (lives.length > 0) operations[0].push([3, lives]);
  const from = batches.clocks.get(s);
  let head = idAt(doc, edit);
  if (c !== (from ?? 0)) head += `,${from ? numberToBase64(c - from) : ""}`;
  if (needsTurn(doc, operations, s, c)) {
    if (p !== c) head += `:${numberToBase64(p)}`;
    ids.saw(p);
  }
  // What the others will cover when they apply the batch.
  batches.cover(s, lastClock(doc, operations, s, c));
  return head;
}
