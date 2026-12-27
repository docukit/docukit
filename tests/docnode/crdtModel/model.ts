// The reference model of DocNode without a server (variant B, without R1),
// ported from the design notes. It is slow and simple on purpose: the test
// oracle the engine is compared with, never code to ship.
//
// Every edit adds facts with a unique key to a set that only grows, so
// repeats and order cannot matter. The document is a fixed function of that
// set. Nodes and letters are items of the same kind of sequence: the letters of
// a text node, or the nodes of a box. They move by the same rule, and die and
// come back by the same one: a delete names the life it ends, an undo gives the
// next one.
//
// An item is not its place. An insert makes the item and its first place, a
// move makes one more place, and the newest one is where the item is. The
// places left behind stay for ever and hold nothing, but others can be next to
// them: so who did not move stays where it was, whatever its neighbours do.
//
// Only the 7 operations exist: insert, delete and move nodes, set a state
// value, insert, delete and move letters. Paragraphs live in the root, text
// nodes in paragraphs, letters in text nodes.

export const ROOT = "R";
const PEERS = 8;

/** A total order with no limits: (clock, peer, seq). */
type St = readonly [number, number, number];
const sk = (s: St) => `${s[0]}.${s[1]}.${s[2]}`;
const cmp = (a: St, b: St) =>
  a[0] - b[0] || rankOf(a[1]) - rankOf(b[1]) || a[2] - b[2];
/** The order of the sessions: the one of the base is the last (see `engine.ts`). */
const rankOf = (peer: number) => peer || 100;

type Ref = { peer: number; n: number };
const rk = (r: Ref) => `${r.peer}:${r.n}`;

/**
 * A place of the item `child`: next to the place `anchor`, or at the start of
 * `box` if it is "". The insert of an item makes the one with its own id.
 */
type Place = {
  t: "place";
  op: Ref;
  id: string;
  child: string;
  anchor: string;
  before: boolean;
  box: string;
  st: St;
  /**
   * The place of the item that it goes with if that leaves, unless the move saw
   * it (see `Stay`): the one that it was put after, also if it is next to the
   * one after that.
   */
  left: string;
  /** Made by a move to the end: after what others put there at the same time. */
  low: boolean;
  /** The turn of its edit, if that moves something after it. */
  turn: number;
};
/** The place `id` does not go with the item that leaves the place `at`. */
type Stay = { t: "stay"; op: Ref; id: string; at: string };
/** A letter, or a node without `ch`: `c` is its clock, `p` its person. */
type Char = {
  t: "char";
  op: Ref;
  id: string;
  ch: string;
  c: number;
  p: number;
};
/** A delete names the life it ends, an undo gives the next one. */
type Life = {
  t: "life";
  op: Ref;
  id: string;
  life: number;
  alive: boolean;
  st: St;
};
type State = {
  t: "state";
  op: Ref;
  node: string;
  key: string;
  val: boolean;
  /** The life of the node it was set in: in a newer one it does nothing. */
  life: number;
  st: St;
};
type Fact = Place | Stay | Char | Life | State;

const fkey = (f: Fact) => {
  if (f.t === "place") return `p|${f.id}`;
  if (f.t === "stay") return `y|${f.id}|${f.at}`;
  if (f.t === "char") return `c|${f.id}`;
  if (f.t === "life") return `f|${f.id}|${f.life}|${f.alive}`;
  return `s|${f.node}|${f.key}|${sk(f.st)}`;
};

type UndoEntry =
  | { kind: "del"; op: string; id: string; snapshot: Snapshot }
  | { kind: "delL"; op: string; ids: string[] }
  | { kind: "move"; op: string; back: Back[] };
/** The text nodes of a deleted paragraph: their letters that were seen. */
type Snapshot = { node: string; bold: boolean; letters: string[] }[];
/** What an edit did to letters and nodes, for the loss check (see `lossesOf`). */
type Notes = {
  /** The letters typed. */
  inserts: string[];
  /** The letters and nodes moved. */
  moves: string[];
  /** Letters removed on purpose: deleted, or in a deleted node. */
  removes: string[];
  revives: string[];
  /** Deleted nodes. */
  deleted: string[];
};
type Meta = { undo?: UndoEntry; undoes?: string; notes: Notes };

/** Whether an edit only deletes: it takes no clock. */
const isOnlyDeletes = (facts: readonly Fact[]) =>
  facts.length > 0 && facts.every((f) => f.t === "life" && !f.alive);

/** An edit as it travels: `ticks` is how far it moves the clock. */
export type Op = {
  peer: number;
  n: number;
  deps: number[];
  clock: number;
  ticks: number;
  /** Its turn: higher than all that its author saw, or 0. */
  turn: number;
  facts: Fact[];
  meta: Meta;
};

type Pos = { anchor: string; before: boolean; box: string; left: string };
/** Where an undo of a move puts an item back: at the place it left. */
type Back = { child: string; place: string };

/** The id of the item of person `p` with clock `c`. */
const itemId = (c: number, p: number) => `${c}.${p}`;

/** Which of two places was made first: by its clock, then its person. */
const older = (a: Place, b: Place) => {
  const [x, y] = [a.id.split(".").map(Number), b.id.split(".").map(Number)];
  return a.turn - b.turn || rankOf(x[1]!) - rankOf(y[1]!) || x[0]! - y[0]!;
};

/** The items at their places, and the places that they left. */
class Items {
  /** Where each item is. */
  private _live = new Map<string, Place>();
  /** The places that do not count: they would close a circle. */
  voids = new Set<string>();
  /** The places that do not go with their item: they would close a circle. */
  stuck = new Set<string>();
  /** All the places of each box, in order. */
  places = new Map<string, Place[]>();
  /** The items of each box, in order, deleted ones too. */
  lists = new Map<string, string[]>();
  boxOf = new Map<string, string>();
  private _byId = new Map<string, Place>();
  /** The places of each item, the newest one first. */
  private _of = new Map<string, Place[]>();
  private _stays = new Map<string, Place[]>();
  private _kids = new Map<string, Place[]>();
  constructor(
    places: readonly Place[],
    stays: readonly Stay[],
    readonly chars: Map<string, Char>,
  ) {
    for (const p of places) {
      this._byId.set(p.id, p);
      const own = this._of.get(p.child);
      if (own) own.push(p);
      else this._of.set(p.child, [p]);
    }
    for (const own of this._of.values())
      // An insert is older than any move of its item.
      own.sort((a, b) =>
        a.id === a.child ? 1 : b.id === b.child ? -1 : cmp(b.st, a.st),
      );
    for (const { id, at } of stays) {
      const own = this._stays.get(id) ?? [];
      own.push(this._byId.get(at)!);
      this._stays.set(id, own);
    }
    this._settle();
    // In a circle, the newest place that goes with an item does not. If none
    // does, the newest one does not count: its item is where it was.
    for (;;) {
      const found = this._circles();
      if (found.length === 0) break;
      for (const path of found) {
        const carried = path.filter((p) => this._isCarried(p));
        const moved = path.filter((p) => isMove(p) && this.isLive(p));
        const newest = (carried.length > 0 ? carried : moved).reduce((a, b) =>
          cmp(a.st, b.st) > 0 ? a : b,
        );
        (carried.length > 0 ? this.stuck : this.voids).add(newest.id);
      }
      this._settle();
    }
    const ranks = new Map<Place, number>();
    for (const p of places) {
      const { at, before, isCarried } = this.linkOf(p);
      // What came with the item goes before the next one of its move, which
      // was right after it.
      ranks.set(p, p.low ? 3 : isNextOf(p) ? 2 : isCarried ? 1 : 0);
      const k = at ? `${at.id}|${before ? "b" : "a"}` : `^${p.box}`;
      const s = this._kids.get(k);
      if (s) s.push(p);
      else this._kids.set(k, [p]);
    }
    for (const s of this._kids.values())
      s.sort(
        (a, b) =>
          ranks.get(a)! - ranks.get(b)! ||
          // Nodes: the oldest first. All of them were made at the same time.
          (this.isNode(a) ? older(a, b) : older(b, a)),
      );
    for (const key of this._kids.keys()) {
      if (!key.startsWith("^")) continue;
      const box = key.slice(1);
      const out: Place[] = [];
      const walk = (p: Place) => {
        for (const x of this.kids(p, true)) walk(x);
        out.push(p);
        for (const x of this.kids(p, false)) walk(x);
      };
      for (const p of this._kids.get(key)!) walk(p);
      this.places.set(box, out);
      const items = out.filter((p) => this.isLive(p)).map((p) => p.child);
      this.lists.set(box, items);
      for (const x of items) this.boxOf.set(x, box);
    }
  }
  private _settle() {
    for (const [x, own] of this._of)
      this._live.set(
        x,
        own.find((p) => !this.voids.has(p.id)),
      );
  }
  /** The places of each circle, by what is next to what, or in what. */
  private _circles() {
    const found: Place[][] = [];
    const mark = new Map<string, number>();
    for (const id of [...this._byId.keys()].sort()) {
      const path: Place[] = [];
      let at: Place | undefined = this._byId.get(id);
      if (this.voids.has(id)) continue;
      for (; at && !mark.has(at.id); at = this.parentOf(at) ?? this._box(at)) {
        mark.set(at.id, 1);
        path.push(at);
      }
      if (at && mark.get(at.id) === 1) found.push(path.slice(path.indexOf(at)));
      for (const p of path) mark.set(p.id, 2);
    }
    return found;
  }
  private _box({ box }: Place) {
    return this._live.get(box);
  }
  /** The place that `p` is next to: none at the start of its box. */
  parentOf(p: Place) {
    return this.linkOf(p).at;
  }
  /** Where `p` is: before or after the place `at`, and if it came with an item. */
  linkOf(p: Place): { at?: Place; before: boolean; isCarried?: boolean } {
    const { before } = p;
    if (!p.anchor) return { before };
    const next = this._byId.get(p.anchor)!;
    const isMoved = this._isCarried(p);
    const left = isMoved ? this.leftOf(p) : this._byId.get(p.left);
    if (p.left === p.anchor || !left)
      return { at: left ?? next, before, isCarried: isMoved };
    // Before the next one only if that is where the left one is.
    const isThere =
      next.left === p.left ? this.leftOf(next) === left : !isMoved;
    return isThere
      ? { at: next, before }
      : { at: left, before: false, isCarried: true };
  }
  /** Whether `p` is not after the place that it was put after. */
  private _isCarried(p: Place) {
    return !!p.left && !this.stuck.has(p.id) && this.leftOf(p)!.id !== p.left;
  }
  /**
   * The place that `p` is after, if it was inserted after one: where that item
   * is now, or where a move said that it stays. In a circle, where it was put.
   */
  leftOf(p: Place) {
    if (!p.left) return undefined;
    const stay = this.stuck.has(p.id) ? undefined : this.stayOf(p);
    if (stay) return stay;
    const left = this._byId.get(p.left)!;
    return this.goesWith(p) ? this._live.get(left.child)! : left;
  }
  /**
   * Whether `p` goes with the item that it was put after: not if its item left,
   * or a move said that it stays, or put it there after the one before it.
   */
  goesWith(p: Place) {
    return (
      p.left !== "" &&
      this.isLive(p) &&
      !isNextOf(p) &&
      !this._stays.has(p.id) &&
      !this.stuck.has(p.id)
    );
  }
  /** The places that go with the item at `p`. */
  followersOf(p: Place) {
    return [...this._byId.values()].filter(
      (y) => this.goesWith(y) && this.leftOf(y) === p,
    );
  }
  /**
   * The items `taken`, a range, without the letters that a move does not have to
   * name: the ones typed after another one of them, as they go with it.
   */
  withoutTyped(taken: string[]) {
    const row = this.places.get(this.boxOf.get(taken[0]!)!)!;
    const at = (x: string) => row.indexOf(this._live.get(x)!);
    const [from, to] = [at(taken[0]!), at(taken.at(-1)!)];
    /** What something that does not go with it hangs from: the move names it. */
    const holders = new Set<Place>();
    const hold = (p: Place | undefined) => {
      for (let up = p && this.parentOf(p); up; up = this.parentOf(up))
        holders.add(up);
    };
    // The empty places at both ends and in between, and the letters next to
    // them.
    const start = row.slice(0, from).findLastIndex((p) => this.isLive(p));
    for (const p of row.slice(Math.max(start, 0), from)) hold(p);
    for (const p of row.slice(from, to)) if (!this.isLive(p)) hold(p);
    for (const p of row.slice(to + 1)) {
      hold(p);
      if (this.isLive(p)) break;
    }
    for (;;) {
      const { size } = holders;
      const named = this._namedIn(taken, row, holders);
      // The places that they leave stay.
      for (const x of named) hold(this._live.get(x));
      if (holders.size === size) return named;
    }
  }
  private _namedIn(taken: string[], row: Place[], holders: Set<Place>) {
    const named: string[] = [];
    /** The last one named, and the ones after it that are not. */
    let near = new Set<string>();
    // What came with an item goes after what did not. All of them come with
    // it now, so they are in the same order only if they were the same.
    let isFirst = false;
    for (const [i, x] of taken.entries()) {
      const p = this._live.get(x)!;
      const { ch, c, p: peer } = this.chars.get(x)!;
      const last = this.chars.get(named.at(-1) ?? "");
      const isNext = last?.p === peer && last.c + 1 === c;
      const isTyped =
        ch !== "" &&
        !isMove(p) &&
        !(p.before && p.left === p.anchor) &&
        this.goesWith(p);
      const isCarried = this._isCarried(p);
      if (
        isTyped &&
        !isNext &&
        // Not after a place that something left there.
        i > 0 &&
        row[row.indexOf(p) - 1] === this._live.get(taken[i - 1]!) &&
        near.has(this.leftOf(p)!.child) &&
        !(isFirst && isCarried) &&
        !holders.has(p)
      ) {
        near.add(x);
        isFirst ||= !isCarried;
        continue;
      }
      named.push(x);
      near = new Set([x]);
      isFirst = false;
    }
    return named;
  }
  /**
   * Where `p` stays: next to the place that it was put after if a move said
   * that, or else at the newest one of that item.
   */
  stayOf(p: Place) {
    const said = this._stays.get(p.id);
    return (
      said?.find((at) => at.id === p.left) ??
      said?.reduce((a, b) =>
        this._of.get(a.child)!.indexOf(a) < this._of.get(b.child)!.indexOf(b)
          ? a
          : b,
      )
    );
  }
  isNode(p: Place) {
    return this.chars.get(p.child)?.ch === "";
  }
  isLive(p: Place) {
    return this._live.get(p.child) === p;
  }
  /** The place of the item `x`. */
  liveOf(x: string) {
    return this._live.get(x);
  }
  placeOf(id: string) {
    return this._byId.get(id)!;
  }
  list(box: string) {
    return this.lists.get(box) ?? [];
  }
  boxOfPlace(p: Place) {
    return [...this.places].find(([, all]) => all.includes(p))![0];
  }
  lastItem(box: string) {
    return this.list(box).at(-1) ?? "";
  }
  kids(p: Place, before: boolean) {
    return this._kids.get(`${p.id}|${before ? "b" : "a"}`) ?? [];
  }
  /** The item that `x` is next to, or "". */
  parentItem(x: string) {
    const p = this._live.get(x);
    return (p && this.parentOf(p)?.child) ?? "";
  }
  /**
   * Where a new place right after `p` goes (at the start of `box` without it).
   * After it, or before the next place if there is one after it already, as in
   * Fugue: so all the ones next to the same place, on the same side, were put
   * there at the same time. Letters that move only go after it.
   */
  after(p: Place | undefined, box: string, isFugue: boolean): Pos {
    const next = this.next(p, box);
    const isTaken = p ? this.kids(p, false).length > 0 : next !== undefined;
    const left = p?.id ?? "";
    return isFugue && isTaken
      ? { anchor: next!.id, before: true, box, left }
      : { anchor: left, before: false, box, left };
  }
  /** The place that a move made after `p` for its next item, if that is there. */
  nextOfMove({ id }: Place) {
    const [c, peer] = id.split(".").map(Number);
    const next = this._byId.get(itemId(c! + 1, peer!));
    return next && isNextOf(next) && this.isLive(next) ? next : undefined;
  }
  /** The place right after `p`, or the first one of `box` without it. */
  next(p: Place | undefined, box: string) {
    const all = this.places.get(box) ?? [];
    return all[p ? all.indexOf(p) + 1 : 0];
  }
}

const isMove = (p: Place) => p.id !== p.child;

/** Whether a move put `p` after the one that it moved before it. */
const isNextOf = (p: Place) => {
  const [a, b] = [p.anchor.split("."), p.id.split(".")];
  const isNext = a[1] === b[1] && Number(a[0]) + 1 === Number(b[0]);
  return isMove(p) && !p.before && isNext;
};

class View {
  lives = new Map<string, { life: number; dead: Set<number> }>();
  states = new Map<string, State>();
  chars = new Map<string, Char>();
  items: Items;
  private _vis = new Map<string, boolean>();
  constructor(facts: Iterable<Fact>) {
    const places: Place[] = [];
    const stays: Stay[] = [];
    for (const f of facts) {
      if (f.t === "place") places.push(f);
      else if (f.t === "stay") stays.push(f);
      else if (f.t === "char") this.chars.set(f.id, f);
      else if (f.t === "life") {
        let o = this.lives.get(f.id);
        if (!o) this.lives.set(f.id, (o = { life: 0, dead: new Set() }));
        o.life = Math.max(o.life, f.life);
        if (!f.alive) o.dead.add(f.life);
      } else {
        const k = `${f.node}|${f.key}`;
        const o = this.states.get(k);
        if (!o || (o.life - f.life || cmp(o.st, f.st)) < 0)
          this.states.set(k, f);
      }
    }
    this.items = new Items(places, stays, this.chars);
  }
  /** The life of `id`: how many times it came back. */
  life(id: string) {
    return this.lives.get(id)?.life ?? 0;
  }
  alive(id: string) {
    const o = this.lives.get(id);
    return !o?.dead.has(o.life);
  }
  /** Whether letter `x` is seen. */
  visibleLetter(x: string) {
    const t = this.items.boxOf.get(x);
    return t !== undefined && this.alive(x) && this.visibleNode(t);
  }
  visibleNode(id: string): boolean {
    if (id === ROOT) return true;
    let v = this._vis.get(id);
    if (v === undefined) {
      const box = this.items.boxOf.get(id);
      v = this.alive(id) && box !== undefined && this.visibleNode(box);
      this._vis.set(id, v);
    }
    return v;
  }
  bold(t: string) {
    const bold = this.states.get(`${t}|bold`);
    return bold?.life === this.life(t) && bold.val;
  }
  paras() {
    return this.items.list(ROOT).filter((p) => this.visibleNode(p));
  }
  texts(p: string) {
    return this.items.list(p).filter((t) => this.visibleNode(t));
  }
  ids(t: string) {
    return this.items.list(t).filter((x) => this.alive(x));
  }
  /** Each paragraph as its texts: `*` marks a bold one. */
  show() {
    return this.paras().map((p) =>
      this.texts(p).map((t) => {
        const letters = this.ids(t).map((x) => this.chars.get(x)?.ch ?? "?");
        return `${this.bold(t) ? "*" : ""}${letters.join("")}`;
      }),
    );
  }
}

/** A person (or a replica that only receives): their facts and what waits. */
export class Replica {
  facts = new Map<string, Fact>();
  seen: number[] = new Array<number>(PEERS).fill(0);
  buffer: Op[] = [];
  clock = 1;
  turn = 0;
  undoStack: UndoEntry[] = [];
  private _view: View | undefined;
  private _cur:
    | {
        ref: Ref;
        clock: number;
        deps: number[];
        facts: Fact[];
        meta: Meta;
        ids: number;
      }
    | undefined;
  private _seq = 0;
  constructor(readonly peer: number) {}
  view() {
    return (this._view ??= new View(this.facts.values()));
  }

  // Delivery: causal, with a buffer for early ops; repeats are ignored.
  receive(op: Op) {
    if (op.n <= this.seen[op.peer]!) return;
    if (!this._ready(op)) {
      if (!this.buffer.some((b) => b.peer === op.peer && b.n === op.n))
        this.buffer.push(op);
      return;
    }
    this._apply(op);
    for (let again = true; again; ) {
      again = false;
      for (const b of this.buffer) {
        const done = b.n <= this.seen[b.peer]!;
        if (!done && !this._ready(b)) continue;
        this.buffer.splice(this.buffer.indexOf(b), 1);
        if (!done) this._apply(b);
        again = true;
        break;
      }
    }
  }
  private _ready(op: Op) {
    if (op.n !== this.seen[op.peer]! + 1) return false;
    for (let q = 0; q < PEERS; q++)
      if (q !== op.peer && op.deps[q]! > this.seen[q]!) return false;
    return true;
  }
  private _apply(op: Op) {
    for (const f of op.facts) this._add(f);
    this.seen[op.peer] = op.n;
    if (op.peer === this.peer)
      this.clock = Math.max(this.clock, op.clock + op.ticks);
    this.turn = Math.max(this.turn, op.turn);
    if (op.peer === this.peer) this._track(op.meta);
  }
  private _track(m: Meta) {
    if (m.undo) this.undoStack.push(m.undo);
    if (m.undoes)
      this.undoStack = this.undoStack.filter((u) => u.op !== m.undoes);
  }
  private _add(f: Fact) {
    const k = fkey(f);
    if (this.facts.has(k)) return;
    this.facts.set(k, f);
    this._view = undefined;
  }

  // Authoring.
  private _stamp(): St {
    return [this.turn + 1, this.peer, this._seq++];
  }
  private _put(f: Fact) {
    this._cur!.facts.push(f);
    this._add(f);
  }
  private get _notes() {
    return this._cur!.meta.notes;
  }
  private get _ref() {
    return this._cur!.ref;
  }
  private _edit(f: () => void) {
    const ref = { peer: this.peer, n: this.seen[this.peer]! + 1 };
    const meta: Meta = {
      notes: { inserts: [], moves: [], removes: [], revives: [], deleted: [] },
    };
    this._cur = {
      ref,
      clock: this.clock,
      deps: [...this.seen],
      facts: [],
      meta,
      ids: 0,
    };
    this._seq = 0;
    f();
    const c = this._cur;
    this._cur = undefined;
    const isOwn = (id: string) =>
      c.facts.some((f) => f.t === "char" && f.id === id);
    const isTurn = c.facts.some(
      (f) =>
        (f.t === "place" && isMove(f)) ||
        (f.t === "life" &&
          f.alive &&
          this.view().items.chars.get(f.id)?.ch === "") ||
        (f.t === "state" && !isOwn(f.node)),
    );
    const turn = isTurn ? this.turn + 1 : 0;
    let isBeforeMove = false;
    for (const f of [...c.facts].reverse())
      if (f.t === "place") {
        isBeforeMove ||= isMove(f);
        const isNode = this.view().items.chars.get(f.child)?.ch === "";
        f.turn = isMove(f) || (isBeforeMove && isNode) ? turn : 0;
      }
    this._view = undefined;
    this.turn = Math.max(this.turn, turn);
    const op: Op = {
      turn,
      peer: this.peer,
      n: ref.n,
      deps: c.deps,
      clock: c.clock,
      // An edit takes one clock at least, and one per id it makes. One
      // that only deletes takes none, as the engine's batch.
      ticks: isOnlyDeletes(c.facts) ? 0 : Math.max(1, c.ids),
      facts: c.facts,
      meta,
    };
    this.seen[this.peer] = ref.n;
    this.clock = c.clock + op.ticks;
    this._track(meta);
    return op;
  }
  private _insertNode(box: string, left: string) {
    const L = this.view().items;
    return this._insert(L.after(L.liveOf(left), box, true), "");
  }
  /** A new item at `at`: it takes the next clock of the edit. */
  private _insert(at: Pos, ch: string) {
    const c = this._cur!.clock + this._cur!.ids++;
    const id = itemId(c, this.peer);
    const st: St = [0, this.peer, c];
    const op = this._ref;
    this._put({
      t: "place",
      op,
      id,
      child: id,
      ...at,
      st,
      low: false,
      turn: 0,
    });
    this._put({ t: "char", op: this._ref, id, ch, c, p: this.peer });
    return id;
  }
  /**
   * Letters typed at `k`: next to the letter before, or before the first one. At
   * the start of a text that shows none: what is there is deleted.
   */
  private _typeAt(t: string, k: number, text: string) {
    const v = this.view();
    const L = v.items;
    const ids = v.ids(t);
    const first = L.liveOf(ids[0] ?? "");
    const left = L.liveOf(ids[k - 1] ?? "");
    let at: Pos =
      first && !left
        ? { anchor: first.id, before: true, box: t, left: first.id }
        : L.after(left, t, left !== undefined);
    for (const ch of text) {
      const id = this._insert(at, ch);
      this._notes.inserts.push(id);
      at = { anchor: id, before: false, box: t, left: id };
    }
  }
  /** Visible letters [from, to) of `t` to the end of `u`. */
  private _moveLetters(t: string, from: number, to: number, u: string) {
    if (from >= to) return;
    const v = this.view();
    const ids = v.ids(t);
    const all = v.items.list(t);
    const isWhole = from === 0 && to === ids.length;
    const a = isWhole ? 0 : all.indexOf(ids[from]!);
    const b = to === ids.length ? all.length : all.indexOf(ids[to - 1]!) + 1;
    this._move(all.slice(a, b), v.ids(u).at(-1) ?? "", u, true);
  }
  /** The nodes from `n` to `last` after the item `left` of `box` (at its end without it). */
  private _moveNodes(n: string, last: string, box: string, left?: string) {
    const L = this.view().items;
    const all = L.list(L.boxOf.get(n)!);
    const taken = all.slice(all.indexOf(n), all.indexOf(last) + 1);
    const end = L.list(box).filter((x) => !taken.includes(x));
    return this._move(taken, left ?? end.at(-1) ?? "", box, false);
  }
  /** The items `taken` to right after the item `target` of `box`. */
  private _move(taken: string[], target: string, box: string, low: boolean) {
    const L = this.view().items;
    const at = L.after(L.liveOf(target), box, !low);
    const isLow = low && at.anchor !== "";
    return this._places(taken, at, isLow, L.withoutTyped(taken));
  }
  /**
   * New places for `named`, in a row from `at` on: the rest of `taken` goes with
   * them. Returns the places that they had.
   */
  private _places(
    taken: string[],
    at: Pos,
    low = false,
    named = taken,
    isUndo = false,
  ) {
    const L = this.view().items;
    const moved = new Set(taken);
    const facts: Fact[] = [];
    const op = this._ref;
    const back: Back[] = [];
    // Next to a place that one of them left, as an undo: it stays there.
    const start = at.left;
    const isBack = start !== "" && named.includes(L.placeOf(start).child);
    /** What the item at `from` leaves where it is. */
    const stayAll = (from: Place) => {
      // It went with the item it was typed after: the place it leaves is here.
      const left = L.goesWith(from) ? L.leftOf(from)! : undefined;
      if (left && left.id !== from.left)
        facts.push({ t: "stay", op, id: from.id, at: left.id });
      const next = L.nextOfMove(from);
      const isInside = next !== undefined && moved.has(next.child);
      for (const y of L.followersOf(from)) {
        // What came with it goes back in an undo, and what is between them.
        const goes =
          y.left !== from.id || (isInside && this.view().alive(y.child));
        if (!moved.has(y.child) && !(isUndo && goes))
          facts.push({ t: "stay", op, id: y.id, at: from.id });
      }
    };
    for (const id of [...L.stuck].sort()) {
      const { left } = L.placeOf(id);
      facts.push({ t: "stay", op, id, at: left });
    }
    // What does not count now stays so, also when the circle goes away.
    for (const id of [...L.voids].sort()) {
      const { child } = L.placeOf(id);
      if (moved.has(child)) continue;
      const live = L.liveOf(child)!;
      moved.add(child);
      const at = L.after(live, L.boxOf.get(child)!, L.isNode(live));
      stayAll(live);
      this._skipNext(at);
      facts.push(...this._place(child, at));
      const last = facts.at(-1);
      if (last?.t !== "place") throw new Error("no place");
      facts.push({ t: "stay", op, id: last.id, at: live.id });
    }
    this._skipNext(at);
    for (const x of named) {
      const from = L.liveOf(x)!;
      back.push({ child: x, place: from.id });
      stayAll(from);
      facts.push(...this._place(x, at, low));
      const last = facts.at(-1);
      if (last?.t !== "place") throw new Error("no place");
      if (isBack && x === taken[0])
        facts.push({ t: "stay", op, id: last.id, at: start });
      at = { anchor: last.id, before: false, box: at.box, left: last.id };
      this._notes.moves.push(x);
    }
    for (const f of facts) this._put(f);
    return back;
  }
  /**
   * The first place of a move does not take the clock right after the one of the
   * place `at`: it would be the next one of the same move (see `isNextOf`).
   */
  private _skipNext({ anchor, before }: Pos) {
    const c = this._cur!;
    if (!before && anchor === itemId(c.clock + c.ids - 1, this.peer)) c.ids++;
  }
  private _place(child: string, at: Pos, low = false): Fact[] {
    const seq = this._cur!.ids++;
    const id = itemId(this._cur!.clock + seq, this.peer);
    // The stamp of its edit: an edit wins or loses as a whole.
    const st: St = [this.turn + 1, this.peer, seq];
    return [
      {
        t: "place",
        op: this._ref,
        id,
        child,
        ...at,
        st,
        low,
        turn: this.turn + 1,
      },
    ];
  }
  /** The items of `back` to right after the places that they left. */
  private _putBack(back: Back[]) {
    for (let i = 0; i < back.length; ) {
      const L = this.view().items;
      const taken = [back[i]!.child];
      let at = L.placeOf(back[i]!.place);
      const box = L.boxOfPlace(at);
      // The ones that left a row of places go back as a row.
      for (i++; back[i]; i++) {
        const next = L.next(at, box);
        if (next?.id !== back[i]!.place) break;
        at = next;
        taken.push(back[i]!.child);
      }
      this._places(taken, L.after(at, box, L.isNode(at)), false, taken, true);
    }
  }
  private _setBold(t: string, val: boolean) {
    this._put({
      t: "state",
      op: this._ref,
      node: t,
      key: "bold",
      val,
      life: this.view().life(t),
      // The values of a new node are older than any that is set later.
      st: this._cur!.facts.some((f) => f.t === "char" && f.id === t)
        ? [0, this.peer, this._seq++]
        : this._stamp(),
    });
  }
  /** `ids` get a life, or end the one they have. */
  private _live(ids: readonly string[], alive: boolean) {
    for (const id of ids)
      this._put({
        t: "life",
        op: this._ref,
        id,
        life: this.view().life(id) + (alive ? 1 : 0),
        alive,
        st: this._stamp(),
      });
  }
  /** Paragraph `p` with the text nodes and letters seen in it. */
  private _deleteNode(p: string, undoable: boolean) {
    const v = this.view();
    const snapshot = v
      .texts(p)
      .map((t) => ({ node: t, bold: v.bold(t), letters: v.ids(t) }));
    const nodes = [p, ...snapshot.map((s) => s.node)];
    const letters = snapshot.flatMap((s) => s.letters);
    this._live(letters, false);
    this._live(nodes, false);
    this._notes.deleted.push(...nodes);
    // Also the ones deleted before: an undo of that delete leaves them here.
    this._notes.removes.push(...nodes.flatMap((t) => v.items.list(t)));
    if (undoable)
      this._cur!.meta.undo = {
        kind: "del",
        op: rk(this._ref),
        id: p,
        snapshot,
      };
  }

  // The user's edits.
  start(paras: string[]) {
    return this._edit(() => {
      let left = "";
      for (const s of paras) {
        left = this._insertNode(ROOT, left);
        this._typeAt(this._insertNode(left, ""), 0, s);
      }
    });
  }
  type(t: string, k: number, text: string) {
    return this._edit(() => this._typeAt(t, k, text));
  }
  deleteLetters(t: string, i: number, j: number) {
    return this._edit(() => {
      const v = this.view();
      const ids = v.ids(t).slice(i, j);
      this._live(ids, false);
      this._notes.removes.push(...ids);
      this._cur!.meta.undo = { kind: "delL", op: rk(this._ref), ids };
    });
  }
  bold(p: string, t: string, i: number, j: number) {
    return this._edit(() => {
      const n = this.view().ids(t).length;
      const mid = i > 0 ? this._insertNode(p, t) : t;
      const end = j < n ? this._insertNode(p, mid) : "";
      if (end) this._moveLetters(t, j, n, end);
      if (i > 0) this._moveLetters(t, i, j, mid);
      const was = this.view().bold(t);
      if (end) this._setBold(end, was);
      this._setBold(mid, !was);
    });
  }
  enter(p: string, t: string, k: number) {
    return this._edit(() => {
      const v = this.view();
      const rest = v.texts(p).slice(v.texts(p).indexOf(t) + 1);
      const q = this._insertNode(ROOT, p);
      // At the start of a text node, Enter moves the node itself, as the Lexical binding does.
      if (k === 0) {
        this._moveNodes(t, rest.at(-1) ?? t, q);
        return;
      }
      const u = this._insertNode(q, "");
      this._moveLetters(t, k, v.ids(t).length, u);
      if (v.bold(t)) this._setBold(u, true);
      if (rest[0]) this._moveNodes(rest[0], rest.at(-1)!, q);
    });
  }
  join(l: string, j: string) {
    return this._edit(() => {
      let last = this.view().texts(l).at(-1);
      for (const t of [...this.view().texts(j)]) {
        const v = this.view();
        if (last && v.bold(last) === v.bold(t)) {
          this._moveLetters(t, 0, v.ids(t).length, last);
          this._moveNodes(t, t, l);
        } else {
          this._moveNodes(t, t, l);
          last = t;
        }
      }
      this._deleteNode(j, false);
    });
  }
  /** Letters [i, j) of `t` to the end of the last text node of paragraph `q`. */
  moveLettersTo(t: string, i: number, j: number, q: string) {
    return this._edit(() => {
      const u = this.view().texts(q).at(-1);
      if (u) this._moveLetters(t, i, j, u);
    });
  }
  /** Text node `t` to the end of paragraph `q`. */
  moveText(t: string, q: string) {
    return this._edit(() => void this._moveNodes(t, t, q));
  }
  deleteParagraph(p: string) {
    return this._edit(() => this._deleteNode(p, true));
  }
  moveParagraph(p: string, left: string) {
    return this._edit(() => {
      const back = this._moveNodes(p, p, ROOT, left);
      this._cur!.meta.undo = { kind: "move", op: rk(this._ref), back };
    });
  }
  pasteReplace(paras: string[]) {
    return this._edit(() => {
      for (const p of this.view().paras()) this._deleteNode(p, false);
      let left = this.view().items.lastItem(ROOT);
      for (const s of paras) {
        left = this._insertNode(ROOT, left);
        this._typeAt(this._insertNode(left, ""), 0, s);
      }
    });
  }
  undo() {
    const u = this.undoStack.at(-1);
    if (!u) return undefined;
    return this._edit(() => {
      this._cur!.meta.undoes = u.op;
      if (u.kind === "move") {
        // Back to right after the places they left.
        this._putBack(u.back);
        return;
      }
      if (u.kind === "del") {
        // The same nodes and letters come back, where they are now, with the
        // values they had. What is back already stays as it is.
        const isDead = (id: string) => !this.view().alive(id);
        const back = u.snapshot.filter((s) => isDead(s.node));
        const nodes = [u.id, ...u.snapshot.map((s) => s.node)].filter(isDead);
        this._live(nodes, true);
        for (const s of back) this._setBold(s.node, s.bold);
        this._revive(u.snapshot.flatMap((s) => s.letters));
        return;
      }
      this._revive(u.ids);
    });
  }
  /** The letters `ids` that are still deleted come back in their next life. */
  private _revive(ids: string[]) {
    const v = this.view();
    const back = ids.filter((id) => !v.alive(id));
    this._notes.revives.push(...back);
    this._live(back, true);
  }
  /** Whether the last edit of this person can be undone (some edits cannot). */
  canUndoLast() {
    const u = this.undoStack.at(-1);
    return u?.op === `${this.peer}:${this.seen[this.peer]}`;
  }
}

/** An edit named by positions in the author's view, so that a history can be replayed. */
export type Desc =
  | { k: "type"; p: number; t: number; at: number; text: string }
  | { k: "enter"; p: number; t: number; at: number }
  | { k: "bold"; p: number; t: number; i: number; j: number }
  | { k: "delL"; p: number; t: number; i: number; j: number }
  | { k: "back"; p: number }
  | { k: "del"; p: number }
  // `to`: the index among the other paragraphs to go after, -1 is first.
  | { k: "move"; p: number; to: number }
  | { k: "mvL"; p: number; t: number; i: number; j: number; q: number }
  | { k: "mvN"; p: number; t: number; q: number }
  | { k: "undo" }
  | { k: "paste"; paras: string[] };

/** The edit `d` of `r`, or nothing if it cannot be made on what `r` sees. */
export function resolve(r: Replica, d: Desc) {
  const v = r.view();
  const ps = v.paras();
  const p = "p" in d ? ps[d.p] : undefined;
  if ("p" in d && !p) return undefined;
  const ts = p ? v.texts(p) : [];
  const t = "t" in d ? ts[d.t] : undefined;
  if ("t" in d && !t) return undefined;
  const n = t ? v.ids(t).length : 0;
  switch (d.k) {
    case "type":
      return d.at <= n ? r.type(t!, d.at, d.text) : undefined;
    case "enter":
      return d.at <= n ? r.enter(p!, t!, d.at) : undefined;
    case "bold":
      return d.i < d.j && d.j <= n ? r.bold(p!, t!, d.i, d.j) : undefined;
    case "delL":
      return d.i < d.j && d.j <= n ? r.deleteLetters(t!, d.i, d.j) : undefined;
    case "back":
      return d.p > 0 ? r.join(ps[d.p - 1]!, p!) : undefined;
    case "del":
      return r.deleteParagraph(p!);
    case "move": {
      const others = ps.filter((x) => x !== p);
      if (d.to < -1 || d.to >= others.length) return undefined;
      const left = d.to < 0 ? "" : others[d.to]!;
      if (left === (ps[d.p - 1] ?? "")) return undefined;
      return r.moveParagraph(p!, left);
    }
    case "mvL": {
      const q = ps[d.q];
      if (!q || q === p || d.i >= d.j || d.j > n) return undefined;
      return v.texts(q).length ? r.moveLettersTo(t!, d.i, d.j, q) : undefined;
    }
    case "mvN": {
      const q = ps[d.q];
      return q && q !== p ? r.moveText(t!, q) : undefined;
    }
    case "undo":
      return r.canUndoLast() ? r.undo() : undefined;
    case "paste":
      return r.pasteReplace(d.paras);
  }
}

/** Every edit that `r` can make as the `step`th edit of a history. */
export function descs(r: Replica, step: number) {
  const v = r.view();
  const ps = v.paras();
  const out: Desc[] = [];
  const ch = "xyz"[step]!;
  ps.forEach((p, pi) => {
    out.push({ k: "del", p: pi });
    if (pi > 0) out.push({ k: "back", p: pi });
    for (let to = -1; to < ps.length - 1; to++)
      out.push({ k: "move", p: pi, to });
    v.texts(p).forEach((t, ti) => {
      const n = v.ids(t).length;
      for (let at = 0; at <= n; at++) {
        out.push({ k: "type", p: pi, t: ti, at, text: ch });
        out.push({ k: "enter", p: pi, t: ti, at });
      }
      for (let i = 0; i < n; i++)
        for (let j = i + 1; j <= n; j++) {
          out.push({ k: "bold", p: pi, t: ti, i, j });
          if (j === i + 1 || (i === 0 && j === n))
            out.push({ k: "delL", p: pi, t: ti, i, j });
          for (let q = 0; q < ps.length; q++)
            if (q !== pi && j === i + 1)
              out.push({ k: "mvL", p: pi, t: ti, i, j, q });
        }
      for (let q = 0; q < ps.length; q++)
        if (q !== pi) out.push({ k: "mvN", p: pi, t: ti, q });
    });
  });
  if (r.canUndoLast()) out.push({ k: "undo" });
  out.push({ k: "paste", paras: [ch.toUpperCase()] });
  return out;
}

/** Who makes an edit, and which earlier edits (indices) they had received. */
export type Shape = { peer: number; sees: number[] }[];

/**
 * Every "who saw what" of `n` edits by up to 3 people: each sees their own
 * earlier edits, and only causally closed sets.
 */
export function* shapes(n: number, prev: Shape = []): Generator<Shape> {
  if (prev.length === n) {
    yield prev;
    return;
  }
  const i = prev.length;
  const maxPeer = Math.min(3, Math.max(0, ...prev.map((s) => s.peer)) + 1);
  for (let peer = 1; peer <= maxPeer; peer++)
    for (let mask = 0; mask < 1 << i; mask++) {
      const sees = [...Array(i).keys()].filter((j) => mask & (1 << j));
      if (prev.some((s, j) => s.peer === peer && !sees.includes(j))) continue;
      if (sees.some((j) => prev[j]!.sees.some((k) => !sees.includes(k))))
        continue;
      yield* shapes(n, [...prev, { peer, sees }]);
    }
}

/** Whether the author of `a` had received `b` (or `a` is `b`). */
const saw = (a: Op, b: Op) =>
  b.n <= a.deps[b.peer]! || (a.peer === b.peer && a.n === b.n);
const concurrent = (a: Op, b: Op) => !saw(a, b) && !saw(b, a);

/**
 * Why a letter that nobody removed is not seen: the accepted losses are an
 * insert into a node deleted at the same time, and a move into a node deleted at the same
 * time (Backspace into a deleted paragraph), with what follows the moved
 * letters.
 */
export type Loss = "insert-into-deleted" | "moved-into-deleted" | "other";

/**
 * The letters of `ops` that are not seen although no edit removed them, and
 * how many are seen although an edit removed them (a move out of a node
 * deleted at the same time). A letter removed by an edit whose undo brought
 * it back counts as not removed. This does not look at the order of letters.
 */
export function lossesOf(ops: Op[]) {
  const final = new Replica(7);
  for (const op of ops) final.receive(op);
  const v = final.view();
  const removed = (x: string) =>
    ops.some(
      (r) =>
        r.meta.notes.removes.includes(x) &&
        !ops.some(
          (u) => u.meta.undoes === rk(r) && u.meta.notes.revives.includes(x),
        ),
    );
  const deletes = ops.filter((o) => o.meta.notes.deleted.length > 0);
  /** A delete at the same time as `op` of the node `box` or `para`. */
  const isDeletedWith = (op: Op, box: string, para: string) =>
    deletes.some(
      (d) =>
        concurrent(d, op) &&
        (d.meta.notes.deleted.includes(box) ||
          d.meta.notes.deleted.includes(para)),
    );
  const lost: Loss[] = [];
  let cameBack = 0;
  for (const op of ops)
    for (const id of op.meta.notes.inserts) {
      const [isShown, isRemoved] = [v.visibleLetter(id), removed(id)];
      if (isShown && isRemoved) cameBack++;
      if (isShown || isRemoved) continue;
      // Where it is: its text node and paragraph.
      const box = v.items.boxOf.get(id) ?? "";
      const para = v.items.boxOf.get(box) ?? "";
      if (isDeletedWith(op, box, para)) {
        lost.push("insert-into-deleted");
        continue;
      }
      // What it follows: the letters it hangs from, its node and the nodes
      // that hangs from, and its paragraph.
      const chain: string[] = [];
      const follow = (from: string) => {
        for (let x = from; x && !chain.includes(x); x = v.items.parentItem(x))
          chain.push(x);
      };
      follow(id);
      follow(box);
      chain.push(para);
      // One of them moved at the same time as a delete of where it is now.
      const isMovedInto = ops.some((m) =>
        m.meta.notes.moves.some((x) => {
          if (!chain.includes(x)) return false;
          const at = v.items.boxOf.get(x) ?? "";
          return isDeletedWith(m, at, v.items.boxOf.get(at) ?? "");
        }),
      );
      lost.push(isMovedInto ? "moved-into-deleted" : "other");
    }
  return { lost, cameBack };
}
