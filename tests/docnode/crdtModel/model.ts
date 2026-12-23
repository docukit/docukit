// The reference model of DocNode without a server (variant B, without R1),
// ported from the design notes. It is slow and simple on purpose: the test
// oracle the engine is compared with, never code to ship.
//
// Every edit adds facts with a unique key to a set that only grows, so
// repeats and order cannot matter. The document is a fixed function of that
// set: the newest link wins, the newest life wins, a cycle is cut at its
// newest link. Nodes and letters are items of the same kind of sequence: the
// letters of a text node, or the nodes of a box. They move by the same rule,
// and die and come back by the same one: a delete names the life it ends, an
// undo gives the next one.
//
// Only the 7 operations exist: insert, delete and move nodes, set a state
// value, insert, delete and move letters. Paragraphs live in the root, text
// nodes in paragraphs, letters in text nodes.

export const ROOT = "R";
const PEERS = 8;

/** A total order with no limits: (clock, peer, seq). */
type St = readonly [number, number, number];
const sk = (s: St) => `${s[0]}.${s[1]}.${s[2]}`;
const cmp = (a: St, b: St) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2];

type Ref = { peer: number; n: number };
const rk = (r: Ref) => `${r.peer}:${r.n}`;

// `anchor` "" is the start of `box`. A link with an anchor follows the
// anchor: its box only says where the author saw it.
type Link = {
  t: "link";
  op: Ref;
  child: string;
  anchor: string;
  before: boolean;
  box: string;
  st: St;
  /** Where an insert put the item: any move is newer. */
  ins?: true;
  /** The link of a move: its place among the items that hang from the same one. Without it the item is as typed. */
  slot?: Slot;
  low?: boolean;
};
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
/** An item's place among those that hang from the same one: (clock, person). */
type Slot = readonly [number, number];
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
type Fact = Link | Char | Life | State;

const fkey = (f: Fact) => {
  if (f.t === "link") return `l|${f.child}|${f.ins ? "i" : sk(f.st)}`;
  if (f.t === "char") return `c|${f.id}`;
  if (f.t === "life") return `f|${f.id}|${f.life}|${f.alive}`;
  return `s|${f.node}|${f.key}|${sk(f.st)}`;
};

type UndoEntry =
  | { kind: "del"; op: string; id: string; snapshot: Snapshot }
  | { kind: "delL"; op: string; ids: string[] }
  | { kind: "move"; op: string; rows: Row[] };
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
  facts: Fact[];
  meta: Meta;
};

type Pos = { anchor: string; before: boolean; box: string };

/** A link of a move. */
type Row = Pos & {
  child: string;
  slot: Slot;
  low: boolean;
  /** The items that it moves: `child` and the ones typed right after it. */
  named?: string[] | undefined;
};

/** The id of the item of person `p` with clock `c`. */
const itemId = (c: number, p: number) => `${c}.${p}`;

/** What says where an item goes among the ones that hang from the same one. */
type Rank = { slot: Slot; stamp: St; low: boolean };

/** Whether `a` goes first: not low, then the newest slot, then the newest stamp (`goesFirst` in `seq.ts`). */
const goesFirst = (a: Rank, b: Rank) =>
  a.low !== b.low
    ? b.low
    : (a.slot[0] - b.slot[0] ||
        a.slot[1] - b.slot[1] ||
        cmp(a.stamp, b.stamp)) > 0;

/**
 * The items, as DocNode places them: each hangs after an item, before one, or
 * from the start of its box; the newest link wins (any move beats the insert);
 * a circle is cut at its newest link, which goes to the start of its box.
 */
class Items {
  eff = new Map<string, Link>();
  cut = new Set<string>();
  lists = new Map<string, string[]>();
  boxOf = new Map<string, string>();
  private _kids = new Map<string, string[]>();
  /** Items whose run ends before them (see `endsBefore`). */
  private _splits = new Set<string>();
  constructor(
    links: Iterable<Link>,
    readonly chars: Map<string, Char>,
  ) {
    const all: Link[] = [];
    for (const l of links) {
      all.push(l);
      const o = this.eff.get(l.child);
      const isNewer = !o || (o.ins ? !l.ins : !l.ins && cmp(o.st, l.st) < 0);
      if (isNewer) this.eff.set(l.child, l);
    }
    // The runs DocNode keeps: an item hung before one, or after one but the
    // next as typed, or a move's first item, ends a run.
    for (const l of all) {
      if (l.slot) this._splits.add(l.child);
      if (!l.anchor) continue;
      if (l.before) this._splits.add(l.anchor);
      else {
        const a = this.chars.get(l.anchor);
        const next = a && itemId(a.c + 1, a.p);
        if (next !== l.child) this._splits.add(`>${l.anchor}`);
      }
    }
    // A circle is cut at its newest link.
    const mark = new Map<string, number>();
    for (const id of [...this.eff.keys()].sort()) {
      const path: string[] = [];
      let at = id;
      while (at && this.eff.has(at) && !mark.has(at)) {
        mark.set(at, 1);
        path.push(at);
        at = this.eff.get(at)!.anchor;
      }
      if (at && mark.get(at) === 1) {
        const circle = path
          .slice(path.indexOf(at))
          .map((x) => this.eff.get(x)!);
        const linked = circle.filter((l) => l.slot);
        const cut = (linked.length ? linked : circle).reduce((a, b) =>
          cmp(a.st, b.st) > 0 ? a : b,
        );
        this.cut.add(cut.child);
        this.eff.set(cut.child, { ...cut, anchor: "", before: false });
      }
      for (const p of path) mark.set(p, 2);
    }
    for (const l of this.eff.values()) {
      // Its anchor has no place (yet): not placed.
      if (l.anchor && !this.eff.has(l.anchor)) continue;
      const k = l.anchor ? `${l.anchor}|${l.before ? "b" : "a"}` : `^${l.box}`;
      const s = this._kids.get(k);
      if (s) s.push(l.child);
      else this._kids.set(k, [l.child]);
    }
    for (const s of this._kids.values())
      s.sort((a, b) => {
        const [ra, rb] = [this.rank(a), this.rank(b)];
        return goesFirst(ra, rb) ? -1 : goesFirst(rb, ra) ? 1 : 0;
      });
    const boxes = [
      ...new Set(
        [...this.eff.values()].filter((l) => !l.anchor).map((l) => l.box),
      ),
    ].sort();
    for (const box of boxes) {
      const out: string[] = [];
      const walk = (id: string) => {
        for (const x of this.kids(id, true)) walk(x);
        out.push(id);
        this.boxOf.set(id, box);
        for (const x of this.kids(id, false)) walk(x);
      };
      for (const x of this._kids.get(`^${box}`) ?? []) walk(x);
      this.lists.set(box, out);
    }
  }
  list(box: string) {
    return this.lists.get(box) ?? [];
  }
  /** The items that hang from `id` (or from the start of box `id` if `root`), in order. */
  kids(id: string, before: boolean, root = false) {
    return (
      this._kids.get(root ? `^${id}` : `${id}|${before ? "b" : "a"}`) ?? []
    );
  }
  rank(x: string): Rank {
    const l = this.eff.get(x)!;
    if (l.slot) return { slot: l.slot, stamp: l.st, low: l.low ?? false };
    const { c, p } = this.chars.get(x)!;
    return { slot: [c, p], stamp: [c, p, 0], low: false };
  }
  /** The item `x` hangs from, if not from the start of its box. */
  parent(x: string) {
    return this.eff.get(x)!.anchor || undefined;
  }
  isBefore(x: string) {
    return this.eff.get(x)!.before;
  }
  /** Whether `x` hangs after `parent` (from the start of its box without it). */
  isAfter(x: string, parent: string | undefined) {
    const l = this.eff.get(x)!;
    return !l.before && l.anchor === (parent ?? "");
  }
  /** The last item of what hangs from `x`. */
  lastOf(x: string): string {
    const after = this.kids(x, false);
    return after.length ? this.lastOf(after.at(-1)!) : x;
  }
  /** The first item of what hangs from `x`. */
  firstOf(x: string): string {
    const before = this.kids(x, true);
    return before.length ? this.firstOf(before[0]!) : x;
  }
  /** Whether `y` goes on right after `x` as typed (`isRestOf`), with the same life. */
  isRestOf(y: string, x: string, life: (id: string) => number) {
    const [a, b] = [this.chars.get(x)!, this.chars.get(y)!];
    const l = this.eff.get(y)!;
    return (
      a.p === b.p &&
      b.c === a.c + 1 &&
      life(x) === life(y) &&
      l.anchor === x &&
      !l.before &&
      !l.slot
    );
  }
  /** Whether DocNode keeps `y`, the next item after `x`, out of the run of `x`. */
  endsBefore(y: string, x: string) {
    return this._splits.has(y) || this._splits.has(`>${x}`);
  }
}

class View {
  lives = new Map<string, { life: number; dead: Set<number> }>();
  states = new Map<string, State>();
  chars = new Map<string, Char>();
  items: Items;
  private _vis = new Map<string, boolean>();
  constructor(facts: Iterable<Fact>) {
    const links: Link[] = [];
    for (const f of facts) {
      if (f.t === "link") links.push(f);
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
    this.items = new Items(links, this.chars);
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
    this.clock = Math.max(this.clock, op.clock + op.ticks);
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
    return [this._cur!.clock, this.peer, this._seq++];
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
    const op: Op = {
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
    return this._insert({ anchor: left, before: false, box }, "");
  }
  /** A new item at `at`: it takes the next clock of the edit. */
  private _insert(at: Pos, ch: string) {
    const c = this._cur!.clock + this._cur!.ids++;
    const id = itemId(c, this.peer);
    const st: St = [c, this.peer, 0];
    this._put({ t: "link", op: this._ref, child: id, ...at, st, ins: true });
    this._put({ t: "char", op: this._ref, id, ch, c, p: this.peer });
    return id;
  }
  /** Where letters typed at `k` go, as DocNode's `originAt`. */
  private _typeAt(t: string, k: number, text: string) {
    const v = this.view();
    const L = v.items;
    const ids = v.ids(t);
    let at: Pos;
    if (ids.length === 0) at = { anchor: "", before: false, box: t };
    else if (k === 0) at = { anchor: ids[0]!, before: true, box: t };
    else {
      // After the letter before, or before the next one if somebody typed
      // there already (not the rest of what was typed with it).
      const x = ids[k - 1]!;
      const all = L.list(t);
      const y = all[all.indexOf(x) + 1];
      const isBefore =
        y !== undefined &&
        L.kids(y, true).length === 0 &&
        (L.isBefore(y) ||
          (!L.eff.get(y)!.slot &&
            L.isAfter(y, x) &&
            !L.isRestOf(y, x, (id) => v.life(id))));
      at = isBefore
        ? { anchor: y, before: true, box: t }
        : { anchor: x, before: false, box: t };
    }
    for (const ch of text) {
      const id = this._insert(at, ch);
      this._notes.inserts.push(id);
      at = { anchor: id, before: false, box: t };
    }
  }
  /** Visible letters [from, to) of `t` to the end of `u`. */
  private _moveLetters(t: string, from: number, to: number, u: string) {
    if (from >= to) return;
    const v = this.view();
    const L = v.items;
    const ids = v.ids(t);
    const all = L.list(t);
    const isWhole = from === 0 && to === ids.length;
    const a = isWhole ? 0 : all.indexOf(ids[from]!);
    const b = to === ids.length ? all.length : all.indexOf(ids[to - 1]!) + 1;
    const target = v.ids(u).at(-1);
    // At the end of a text, after what others type there at the same time.
    let low = target !== undefined;
    if (target !== undefined) {
      const next = L.kids(target, false)[0];
      if (next) low = L.rank(next).low;
    }
    this._links(this._rowsOf(t, a, b, u, target, low));
  }
  /** The nodes from `n` to `last` after the item `left` of `box` (at its end without it). */
  private _moveNodes(n: string, last: string, box: string, left?: string) {
    const L = this.view().items;
    const from = L.boxOf.get(n)!;
    const all = L.list(from);
    const [a, b] = [all.indexOf(n), all.indexOf(last) + 1];
    const taken = all.slice(a, b);
    const end = L.list(box).filter((x) => !taken.includes(x));
    const target = left ?? end.at(-1);
    return this._links(this._rowsOf(from, a, b, box, target, false));
  }
  /**
   * The move of the items from `a` to `b` of `t`, deleted ones too, to right
   * after the item `target` of `u`, or to its start: as DocNode's `linksOf`.
   */
  private _rowsOf(
    t: string,
    a: number,
    b: number,
    u: string,
    target: string | undefined,
    low: boolean,
  ) {
    const v = this.view();
    const L = v.items;
    const all = L.list(t);
    const taken = new Set(all.slice(a, b));
    const tops = [...taken].filter((x) => {
      const parent = L.parent(x);
      return !parent || !taken.has(parent);
    });
    // What hangs from them and stays: before them, then after them.
    const befores = new Set<string>();
    const starts = new Set<string>();
    for (const x of taken)
      for (const y of L.kids(x, true))
        if (!taken.has(y)) {
          befores.add(y);
          starts.add(L.firstOf(y));
        }
    const stays: string[] = [];
    let hole = a - 1;
    while (hole >= 0 && starts.size > 0) {
      const x = all[hole]!;
      if (befores.has(x)) stays.unshift(x);
      starts.delete(x);
      hole--;
    }
    for (let i = b; i < all.length; ) {
      let x = all[i]!;
      for (;;) {
        const parent = L.parent(x);
        if (parent && taken.has(parent)) break;
        if (!parent || !L.isBefore(x)) {
          x = "";
          break;
        }
        x = parent;
      }
      if (!x) break;
      stays.push(x);
      i = all.indexOf(L.lastOf(x)) + 1;
    }
    const old = all[hole];
    // They take the place among the others of the last top, if it is there.
    const top = tops.at(-1)!;
    const place = L.rank(top);
    let inherits = stays.length > 0 && L.isAfter(top, old);
    if (inherits)
      for (const y of old ? L.kids(old, false) : L.kids(t, false, true)) {
        const { slot } = L.rank(y);
        if (y !== top && slot[0] === place.slot[0] && slot[1] === place.slot[1])
          inherits = false;
        if ((place.slot[0] - slot[0] || place.slot[1] - slot[1]) > 0) break;
      }
    const own: Slot = [this._cur!.clock, this.peer];
    const rows: Row[] = [];
    for (const x of stays.reverse())
      rows.push({
        child: x,
        anchor: old ?? "",
        before: false,
        box: t,
        slot: inherits ? place.slot : own,
        low: inherits && place.low,
      });
    for (const x of tops.reverse()) {
      // Its run: the letters typed right after it, that DocNode keeps with it.
      const named = [x];
      for (let i = all.indexOf(x) + 1; i < b; i++) {
        const [prev, y] = [named.at(-1)!, all[i]!];
        if (
          !L.isRestOf(y, prev, (id) => v.life(id)) ||
          v.alive(y) !== v.alive(prev) ||
          L.endsBefore(y, prev)
        )
          break;
        named.push(y);
      }
      rows.push({
        child: x,
        anchor: target ?? "",
        before: false,
        box: u,
        slot: own,
        low,
        named,
      });
    }
    return rows;
  }
  /** Makes the links `rows`. Returns the ones that put back what they move. */
  private _links(rows: Row[]) {
    const L = this.view().items;
    const own = (slot: Slot) =>
      slot[0] === this._cur!.clock && slot[1] === this.peer;
    // What is cut now stays so, also when the circle goes away.
    for (const x of [...L.cut].sort())
      if (!rows.some((row) => row.child === x)) {
        const l = L.eff.get(x)!;
        rows.push({
          child: x,
          anchor: "",
          before: false,
          box: l.box,
          slot: l.slot!,
          low: l.low ?? false,
        });
      }
    // Where each is now, after the ones that share its slot: the newest link
    // goes first, so the last one is of the first.
    const rowOf = (child: string): Row => {
      const { anchor, before, box } = L.eff.get(child)!;
      const { slot, low } = L.rank(child);
      return { child, anchor, before, box, slot, low };
    };
    let back = rows
      .map((row): Row => ({ ...rowOf(row.child), named: row.named }))
      .reverse();
    for (const { child } of rows) {
      const { anchor, before, box, slot, low } = rowOf(child);
      const all = L.kids(anchor || box, before, !anchor);
      const tie = all.slice(0, all.indexOf(child) + 1).filter((x) => {
        const other = L.rank(x);
        return other.low === low && String(other.slot) === String(slot);
      });
      if (tie.length < 2) continue;
      const tied = tie.map(
        (x) => back.find((row) => row.child === x) ?? rowOf(x),
      );
      back = back.filter((row) => !tie.includes(row.child));
      back.push(...tied.reverse());
    }
    for (const { named, ...row } of rows) {
      const st: St = [this._cur!.clock, this.peer, this._cur!.ids++];
      // Its own clock in the edit (`slot` in `text.ts`), unless it keeps
      // the place of another.
      if (own(row.slot)) row.slot = [st[0] + st[2], this.peer];
      for (const x of named ?? [row.child]) this._notes.moves.push(x);
      this._put({ t: "link", op: this._ref, st, ...row });
      // The rest of its run goes on after it, as typed.
      for (let i = 1; i < (named?.length ?? 0); i++)
        this._put({
          t: "link",
          op: this._ref,
          child: named![i]!,
          anchor: named![i - 1]!,
          before: false,
          box: row.box,
          st,
        });
    }
    return back;
  }
  private _setBold(t: string, val: boolean) {
    this._put({
      t: "state",
      op: this._ref,
      node: t,
      key: "bold",
      val,
      life: this.view().life(t),
      st: this._stamp(),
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
      const rows = this._moveNodes(p, p, ROOT, left);
      this._cur!.meta.undo = { kind: "move", op: rk(this._ref), rows };
    });
  }
  pasteReplace(paras: string[]) {
    return this._edit(() => {
      for (const p of this.view().paras()) this._deleteNode(p, false);
      let left = this.view().items.list(ROOT).at(-1) ?? "";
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
        // Back to the links they had: with what hangs from them now.
        this._links(u.rows);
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
        for (
          let x = from;
          x && !chain.includes(x);
          x = v.items.eff.get(x)?.anchor ?? ""
        )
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
