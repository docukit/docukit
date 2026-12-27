import type { Doc, DocNode } from "../../main.js";
import type { Json } from "../../types.js";
import type { SeqRef } from "./types.js";
import type { Splice } from "../../text/methods.js";
import { lowerBound, valueAt } from "../../text/methods.js";
import { sizeOf } from "../../text/runs.js";
import { Run, Seq, placeOf, record, tailOf, type Name } from "./seq.js";
import { numberToBase64 } from "../../idGenerator.js";
import { parseStateKey } from "../../operations.js";
import { freezeInDev } from "../../utils.js";
import { invalid } from "../../wire.js";

// Where the sequences of a document are, and who has to know when one changes.
//
// - The text of a node that is in the tree is the value of its key, as in
//   `ordered()`.
// - The children of every node, and the texts of the nodes that are out of the
//   tree, are in `CrdtDoc.seqs`, by name (see `nameOf`). A node that is out of
//   it can be in the hands of the app, which writes in it as in a new one: its
//   texts are strings then.

/** The name of a sequence in `CrdtDoc.seqs`. */
export const nameOf = ([node, key]: SeqRef) =>
  key === undefined ? String(node) : `${node} ${key}`;

/** Whether a state value is a text of `crdt()`, not a string yet. */
export const isSeq = (value: unknown) => value instanceof Seq;

const hasItem = (run: Run | undefined, s: number, c: number) =>
  run?.s === s && run.c <= c && c < run.c + sizeOf(run);

/** About how many runs a list of `Items` has. */
const CHUNK = 256;

/** A run by its first place, for the ones that a move made or left. */
type Placed = Name & { run: Run };

/**
 * The runs of all the sequences by session, sorted by clock, to find the one
 * of an id. In lists of some runs, as an insert in a long one would take more
 * than the edit.
 */
export class Items {
  private readonly _sessions = new Map<number, Run[][]>();
  /**
   * The runs that a move made or left, by the session of their places. The
   * place of any other item has its id.
   */
  private readonly _places = new Map<number, Placed[]>();
  /** The run `from` found last. */
  private _last: Run | undefined;

  constructor(runs: Iterable<Run>) {
    const sessions = new Map<number, Run[]>();
    for (const run of runs) {
      if (run.isLeft || run.at) this._addPlace(run);
      if (run.isLeft) continue;
      const own = sessions.get(run.s);
      if (own) own.push(run);
      else sessions.set(run.s, [run]);
    }
    for (const [s, own] of sessions) {
      own.sort((a, b) => a.c - b.c);
      const chunks: Run[][] = [];
      for (let i = 0; i < own.length; i += CHUNK)
        chunks.push(own.slice(i, i + CHUNK));
      this._sessions.set(s, chunks);
    }
  }

  /** The place in `chunks` of the list for clock `c`: none is empty but one alone. */
  private _find(chunks: Run[][], c: number) {
    let from = 0;
    for (let to = chunks.length - 1; from < to; ) {
      const middle = (from + to + 1) >> 1;
      if (chunks[middle]![0]!.c <= c) from = middle;
      else to = middle - 1;
    }
    return from;
  }

  private _addPlace(run: Run) {
    const { s, c } = placeOf(run);
    const own = this._places.get(s);
    const placed = { s, c, run };
    if (own) own.splice(lowerBound(own, c), 0, placed);
    else this._places.set(s, [placed]);
  }

  /** The runs that a move made or left. */
  *placed() {
    for (const own of this._places.values())
      for (const { run } of own) yield run;
  }

  /** The run of the place `c` of session `s`, and which one of it that is. */
  placeAt(s: number, c: number) {
    const own = this._places.get(s);
    if (own) {
      const at = own[lowerBound(own, c + 1) - 1];
      if (at && c < at.c + sizeOf(at.run))
        return { run: at.run, offset: c - at.c };
    }
    const run = this.find(s, c);
    return run && !run.at ? { run, offset: c - run.c } : undefined;
  }

  /** The first place that a move of session `s` made at clock `c` or after it. */
  placeAfter(s: number, c: number) {
    const own = this._places.get(s) ?? [];
    for (let i = lowerBound(own, c); i < own.length; i++)
      if (own[i]!.run.at) return own[i]!.run.at;
    return undefined;
  }

  /** Adds a run whose items are not here yet. */
  add(run: Run) {
    if (run.isLeft || run.at) this._addPlace(run);
    if (run.isLeft) return;
    let chunks = this._sessions.get(run.s);
    if (!chunks) this._sessions.set(run.s, (chunks = [[]]));
    const at = this._find(chunks, run.c);
    const chunk = chunks[at]!;
    chunk.splice(lowerBound(chunk, run.c), 0, run);
    if (chunk.length > 2 * CHUNK) chunks.splice(at + 1, 0, chunk.splice(CHUNK));
  }

  remove(run: Run) {
    if (run.isLeft || run.at) {
      const { s, c } = placeOf(run);
      const own = this._places.get(s)!;
      own.splice(lowerBound(own, c), 1);
    }
    if (run.isLeft) return;
    const chunks = this._sessions.get(run.s)!;
    const at = this._find(chunks, run.c);
    const chunk = chunks[at]!;
    chunk.splice(lowerBound(chunk, run.c), 1);
    if (chunk.length === 0 && chunks.length > 1) chunks.splice(at, 1);
    if (this._last === run) this._last = undefined;
  }

  /** The run that has the item at clock `c` of session `s`. */
  find(s: number, c: number) {
    const run = this.from(s, c);
    return hasItem(run, s, c) ? run : undefined;
  }

  /** The first run of session `s` with an item at clock `c` or after it. */
  from(s: number, c: number) {
    if (hasItem(this._last, s, c)) return this._last;
    const chunks = this._sessions.get(s);
    if (!chunks) return undefined;
    const chunk = this._find(chunks, c);
    const runs = chunks[chunk]!;
    const at = lowerBound(runs, c + 1);
    const run = hasItem(runs[at - 1], s, c)
      ? runs[at - 1]
      : (runs[at] ?? chunks[chunk + 1]?.[0]);
    if (run) this._last = run;
    return run;
  }

  /**
   * The runs of session `s` with items from clock `from` to `last`: which of
   * those items each one has, from a clock to the one after them.
   */
  *within(s: number, from: number, last: number) {
    for (let at = from; at <= last; ) {
      const run = this.from(s, at);
      if (!run || run.c > last) return;
      const start = Math.max(at, run.c);
      at = Math.min(last + 1, run.c + sizeOf(run));
      yield [run, start, at] as const;
    }
  }
}

/** The runs of all the sequences of `doc`. */
export function* runsOf(doc: Doc) {
  for (const seq of doc["_crdt"]!.seqs.values()) yield* seq.tree.runs();
  for (const node of doc["_nodeMap"].values())
    for (const key of textKeysOf(node)) {
      const value = valueAt(node, key);
      if (value instanceof Seq) yield* value.tree.runs();
    }
}

/** The items of `doc` by id, which it builds the first time. */
export function itemsOf(doc: Doc) {
  const crdt = doc["_crdt"]!;
  if (!crdt.items) {
    crdt.ready();
    crdt.items = new Items(runsOf(doc));
  }
  return crdt.items;
}

/** The id of the item `name`. */
export const idAt = (doc: Doc, { s, c }: Name) =>
  `${doc["_crdt"]!.ids.session(s)}.${numberToBase64(c)}`;

/** The ids of the nodes of `run` that are there. */
export function idsOf(doc: Doc, { s, c, text }: Pick<Run, "s" | "c" | "text">) {
  const ids: string[] = [];
  for (let i = 0; i < text.length; i++) ids.push(idAt(doc, { s, c: c + i }));
  return ids;
}

/** The id of the last item of `run`. */
export const lastIdOf = (doc: Doc, run: Run) => idAt(doc, tailOf(run));

/** The place `id`, if it is here: its run and its offset there. */
export function placeIn(doc: Doc, id: string) {
  const { s, c } = nameIn(doc, id);
  return itemsOf(doc).placeAt(s, c);
}

/** The name of the item `id`. */
export const nameIn = (doc: Doc, id: string): Name => {
  const { ids } = doc["_crdt"]!;
  return { s: ids.split(id), c: ids.splitClock };
};

/** Node `id`, in the tree or out of it. */
export const nodeAt = (doc: Doc, id: string) =>
  doc.getNodeById(id) ?? doc["_crdt"]!.ghosts.get(id);

/**
 * What puts `key` of `values` back as it is now. Of that key alone: a copy of
 * all of them for each one that changes would be quadratic.
 */
export function keepKey(values: Record<string, unknown>, key: string) {
  const old = key in values ? { value: values[key] } : undefined;
  return () => {
    if (old) values[key] = old.value;
    else Reflect.deleteProperty(values, key);
  };
}

/** Sets the values of `state` on `node`, or in `values`. */
export function readValues(
  node: DocNode,
  state: Record<string, Json> | undefined,
  values = node["_values"](),
) {
  for (const key in state)
    values[key] = freezeInDev(parseStateKey(node, key, state[key]!));
}

/** Puts `key` of `values` back as it is in `old`. */
export function putKey(
  values: Record<string, unknown>,
  old: Readonly<Record<string, unknown>>,
  key: string,
) {
  if (key in old) values[key] = old[key];
  else Reflect.deleteProperty(values, key);
}

/**
 * The text of the node's key, which must be in the tree or being inserted. A
 * text that was never edited there is a string (the default, the string of a
 * copy, or one edited before the node was inserted): it becomes a `Seq` here,
 * its letters taking new ids of the document's session. The document does not
 * have those letters yet: `crdtTexts.attach` adds them.
 */
export function stateOf(node: DocNode, key: string) {
  const value = valueAt(node, key);
  if (value instanceof Seq) return value;
  const text = typeof value === "string" ? value : "";
  const seq = new Seq(node, key, [], text);
  if (text !== "") {
    const { ids } = node.doc["_crdt"]!;
    seq.tree.insert(
      undefined,
      new Run(ids["_index"], ids.take(text.length), text, seq),
    );
  }
  setText(seq, node, seq);
  return seq;
}

/**
 * Sets the value of `node` for the key of `seq`: `seq`, or its string. An
 * abort puts back what was there.
 */
export function setText(seq: Seq, node: DocNode, value: Seq | string) {
  const key = seq.key!;
  const values = node["_values"]();
  const putBack = keepKey(values, key);
  values[key] = value;
  record(seq, putBack);
}

/**
 * The sequence that `ref` names. One of a node whose type does not have its
 * key (no one writes it) is hidden, as if the node were deleted: then nobody
 * knows its type any more, and all the replicas have to end the same.
 */
export function seqOf(doc: Doc, ref: SeqRef) {
  const [id, key] = ref;
  if (key !== undefined) {
    const node = id === 0 ? doc.root : doc.getNodeById(id);
    if (node && textKeysOf(node).includes(key)) return stateOf(node, key);
  }
  const { seqs } = doc["_crdt"]!;
  const own = id === 0 ? doc.root.id : id;
  const name = nameOf([own, key]);
  let seq = seqs.get(name);
  if (!seq) {
    seq = new Seq(doc["_storedNode"](own, doc.root.type, -1, 0), key);
    doc["_crdt"]!.keepIn(seqs, name, seq);
  }
  return seq;
}

/** Throws unless the batch being applied made the item `name`, of id `id`. */
export function checkNew(doc: Doc, id: string, name: Name) {
  if (!isNew(doc, name)) throw invalid(`'${id}' is not an id of its batch`);
}

/** Whether two JSON values are written the same, also the order of their keys. */
export const sameJson = (a: Json | undefined, b: Json | undefined) =>
  a === b || (typeof a === "object" && JSON.stringify(a) === JSON.stringify(b));

export const notA = (id: string, isNode: boolean) =>
  invalid(`'${id}' is not a ${isNode ? "node" : "letter"}`);

/**
 * Throws unless the `length` items from `id` on are all nodes (`isNode`), or
 * all letters. If they are the ones of an insert (`isInsert`), some may not be
 * here.
 */
export function check(
  doc: Doc,
  id: string,
  isNode: boolean,
  length = 1,
  isInsert = false,
) {
  const { s, c } = nameIn(doc, id);
  const end = c + length;
  let next = isInsert ? end : c;
  for (const [{ owner }, from, to] of itemsOf(doc).within(s, c, end - 1)) {
    if ((owner.key === undefined) !== isNode) throw notA(id, isNode);
    if (from === next) next = to;
  }
  if (next < end) throw notA(id, isNode);
}

/**
 * Throws unless the place `id` is of a node (`isNode`), or of a letter: of any
 * of them without it. Returns whether it is of a node.
 */
export function checkPlace(doc: Doc, id: string, isNode?: boolean) {
  const run = placeIn(doc, id)?.run;
  const isOfNode = run?.owner.key === undefined;
  if (!run || (isNode ?? isOfNode) !== isOfNode) throw notA(id, !!isNode);
  return isOfNode;
}

/** The children of the node `id`. */
export const childrenOf = (doc: Doc, id: string) => seqOf(doc, [id]);

/** The keys of the texts of `node`. */
export const textKeysOf = (node: DocNode) =>
  node.doc["_resolvedNodeDefs"].get(node.type)!.textKeys ?? [];

/**
 * Whether nobody sees `seq`: its node is out of the tree, or does not have its
 * key (see `seqOf`).
 */
export function isHidden({ node, key, isAside }: Seq) {
  const shown = node.doc.getNodeById(node.id);
  return isAside || (key === undefined ? !shown : shown !== node);
}

/** Whether the edit that is being made or applied made the item `name`. */
export const isNew = (doc: Doc, { s, c }: Name) => {
  const { edit } = doc["_crdt"]!;
  return s === edit.s && c >= edit.c;
};

/** The name of the item of `node`. */
export const nameOfNode = (node: DocNode): Name => ({
  s: node["_session"],
  c: node["_clock"],
});

/** Whether that edit made the node of `seq`. */
export function isInNew({ node }: Seq) {
  const { doc, id } = node;
  // Every insert of letters asks it: mostly of a node that knows its name.
  const name = node["_session"] < 0 ? nameIn(doc, id) : nameOfNode(node);
  return name.s >= 0 && isNew(doc, name);
}

/**
 * Whether that edit made all that is in `seq`: a delete of its node undoes
 * what was put in it. Not next to an old item: the undo moves it back first,
 * with what hangs from it.
 */
export const isAllNew = (seq: Seq) =>
  isInNew(seq) && !seq.node.doc["_crdt"]!.mixed.has(seq);

/** The nodes of `run` may have to change in the tree (see `sync`). */
export function touch(run: Run) {
  const { doc } = run.owner.node;
  for (const id of idsOf(doc, run)) doc["_crdt"]!.touch(id);
}

/** Adds the node of a text that changes to `diff.updated`, if not new. */
export function addUpdated(seq: Seq) {
  const { doc, id } = seq.node;
  // Nobody sees it here, but the others need its operations.
  if (isHidden(seq)) doc["_crdt"]!.isDirty = true;
  else if (seq.key !== undefined && !doc["_diff"].inserted.has(id))
    doc["_diff"].updated.add(id);
}

/** The map of `key` in `maps`. */
export function mapIn<K, L, V>(maps: Map<K, Map<L, V>>, key: K) {
  let map = maps.get(key);
  if (!map) maps.set(key, (map = new Map<L, V>()));
  return map;
}

/** Keeps a change of a text for `changes` and `getPrev`. */
export function addChange(seq: Seq, splice: Splice) {
  addUpdated(seq);
  if (isHidden(seq)) return;
  const { node } = seq;
  const { doc } = node;
  doc["_textChanges"] ??= new Map();
  const byKey = mapIn(doc["_textChanges"], node);
  const splices = byKey.get(seq.key!);
  if (splices) splices.push(splice);
  else byKey.set(seq.key!, [splice]);
}

/** `items` in the order of the ids that `of` gives. */
export const byName = <T>(
  doc: Doc,
  items: Iterable<T>,
  of: (item: T) => Name,
) =>
  [...items].sort((a, b) => {
    const [x, y] = [of(a), of(b)];
    if (x.s === y.s) return x.c - y.c;
    const { ids } = doc["_crdt"]!;
    return ids.session(x.s) < ids.session(y.s) ? -1 : 1;
  });
