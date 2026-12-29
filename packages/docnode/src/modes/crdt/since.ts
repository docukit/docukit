import type { Doc, DocNode } from "../../main.js";
import type { Operations } from "../../operations.js";
import type { Json } from "../../types.js";
import { readSessions, writeSessions } from "../../columns.js";
import { MAX_CLOCK } from "../../idGenerator.js";
import { stateKeyToJson } from "../../operations.js";
import { sizeOf } from "../../text/runs.js";
import { invalid } from "../../wire.js";
import { checkSeq } from "./batch.js";
import {
  Items,
  check,
  checkPlace,
  idAt,
  idsOf,
  itemsOf,
  mapIn,
  nameIn,
  nodeAt,
  readValues,
  runsOf,
} from "./items.js";
import { inOrder, isNodes, type State } from "./merge.js";
import {
  NODE,
  Run,
  Seq,
  placeOf,
  refOf,
  type Name,
  type Stamp,
} from "./seq.js";
import { nameWriter, readName, readRows, writeRows } from "./stored.js";
import { decodeCrdtOperations, encodeLoad, isInverse } from "./wire.js";

// What a replica has that another one does not, for two that were apart: each
// one says what it has (`versionOf`), and gets the rest (`operationsSince`). As
// `encodeStateVector` and `encodeStateAsUpdate` of Yjs.
//
// No log of batches is kept: what a document is now says all that they did. So
// it is a part of its state, merged as a whole one is (see `merge.ts`): the
// places that are new for the other one, with their items as they are now, and
// the values with a new stamp. A delete has no clock (see `isTickless`): all
// of them go, as the delete set of Yjs, and so do the items that came back.
// What the other one has already changes nothing.

/**
 * What a document of `crdt()` has of each session that edited it (see
 * `versionOf`): the clock after its last id, and the turn of its last value, or
 * 0. The turns of a session only grow, so what has a higher one is not there. It
 * is plain JSON.
 *
 * @experimental As `crdt()`.
 */
export type Version = Readonly<
  Record<string, readonly [clock: number, turn: number]>
>;

/** The operation of a part of a state. */
const PART = 11;

const PLACE = 1;
const ITEMS = 2;
const GONE = 4;
const NODES = 8;
const START = 16;
const LOW = 32;
const FLAGS = 64;

const RUN_COLUMNS = 16;
const STAMP_COLUMNS = 5;
const CLOCK_COLUMNS = 3;

/** What `operationsSince` sends, the parts at the end that are empty left out. */
type Part = [
  sessions: string,
  /** Up to where each session is here: its index, from which clock, how many. */
  clocks: string,
  /** The runs (see `writeRun`), the ones with a new place first, in order. */
  runs: string,
  /** The letters of the runs, one after the other. */
  text: string,
  /** The nodes of the runs, in order. */
  nodes: [type: string, state: Record<string, Json>][],
  /** The keys of texts and values. */
  keys: string[],
  /** The stamps: a node, the index of its key (-1 for its life), the stamp. */
  stamps: string,
  /** The value of each stamp that has a key. */
  values: Json[],
  /** The batches that wait. */
  pending: Operations[],
];

/** What `doc` keeps for `crdt()`, once it is all read and no edit is open. */
function crdtOf(doc: Doc) {
  const crdt = doc["_crdt"];
  if (!crdt)
    throw new Error("versionOf and operationsSince need a document of crdt().");
  doc["_checkSettled"]();
  crdt.ready();
  return crdt;
}

/**
 * What `doc`, of `mode: crdt()`, has: send it to another copy, for it to
 * answer with `operationsSince`.
 *
 * @experimental As `crdt()`.
 *
 * @example
 * ```ts
 * // Two copies that were apart:
 * a.applyOperations(operationsSince(b, versionOf(a)));
 * b.applyOperations(operationsSince(a, versionOf(b)));
 * ```
 */
export function versionOf(doc: Doc): Version {
  const { batches, births, ids, stamps } = crdtOf(doc);
  const turns = new Map<number, number>();
  for (const own of [births, ...stamps.values()])
    for (const { s, c } of own.values())
      turns.set(s, Math.max(turns.get(s) ?? 0, c));
  const version: Record<string, [clock: number, turn: number]> = {};
  for (const [s, end] of batches.clocks)
    version[ids.session(s)] = [end, turns.get(s) ?? 0];
  return version;
}

/**
 * The operations that a copy with `version` needs to have all that `doc`, of
 * `mode: crdt()`, has. That copy applies them with `applyOperations`: what it has
 * already changes nothing.
 *
 * @experimental As `crdt()`.
 */
export function operationsSince(doc: Doc, version: Version): Operations {
  const crdt = crdtOf(doc);
  const { batches, births, ids, stamps } = crdt;
  // All of it: the stored document says the same in fewer bytes.
  if (Object.keys(version).length === 0) {
    const json = doc.toJSON();
    if (json.length > 2) return encodeLoad(json);
  }
  const since = (s: number) => version[ids.session(s)]?.[0] ?? 0;

  const sessions: string[] = [];
  const indexes = new Map<number, number>();
  const sessionIndex = (s: number) => {
    let index = indexes.get(s);
    if (index === undefined) {
      index = sessions.push(ids.session(s)) - 1;
      indexes.set(s, index);
    }
    return index;
  };
  const writeName = nameWriter(sessionIndex);
  const keys: string[] = [];
  const keyIndex = (key: string) => {
    const index = keys.indexOf(key);
    return index < 0 ? keys.push(key) - 1 : index;
  };

  /** The runs with a place that is new for the other one. */
  const placed = new Set<Run>();
  const all: Run[] = [];
  for (const run of runsOf(doc)) {
    const { s, c } = placeOf(run);
    if (c + sizeOf(run) > since(s)) placed.add(run);
    all.push(run);
  }

  const rows: number[] = [];
  let text = "";
  const nodes: Part[4] = [];
  const stampRows: number[] = [];
  const values: Json[] = [];
  /** The next clock of each session, mostly. */
  const nexts = new Map<number, number>();
  const writeStamp = (id: string, key: number, stamp: Stamp) => {
    writeName(stampRows, id === doc.root.id ? undefined : nameIn(doc, id), 0);
    stampRows.push(key);
    writeName(stampRows, stamp, 0);
  };
  /** Writes the items of `run` from the clock `from` to `to`. */
  const writeRun = (run: Run, from: number, to: number, isPlaced: boolean) => {
    const { s, c, at, gone, life, isLeft, before } = run;
    // The rest of a run goes after the item before it.
    const isFirst = from === c;
    const stay = isFirst ? run.stay : undefined;
    const isKnown = to <= since(s);
    // Whether the other one may not know what its items are now.
    const hasItems = !isLeft && (gone > 0 || life > 0 || !isKnown);
    if (!isPlaced && !hasItems && !stay) return;
    const isNode = isNodes(run);
    const isStart = isPlaced && isFirst && run.ls < 0;
    rows.push(sessionIndex(s), from - (nexts.get(s) ?? 0), to - from);
    nexts.set(s, to);
    rows.push(
      (isPlaced ? PLACE : 0) +
        (hasItems ? ITEMS : 0) +
        (hasItems && gone > 0 ? GONE : 0) +
        (isNode ? NODES : 0) +
        (isStart ? START : 0) +
        (at?.isLow ? LOW : 0),
      life,
    );
    if (isStart) {
      const [id, key] = refOf(run.owner);
      writeName(rows, id === 0 ? undefined : nameIn(doc, id), from);
      rows.push(key === undefined ? 0 : keyIndex(key) + 1);
    } else {
      const left = isFirst ? { s: run.ls, c: run.lc } : { s, c: from - 1 };
      writeName(rows, isPlaced ? left : undefined, from);
      rows.push(0);
    }
    const hasNext = isPlaced && isFirst && before;
    writeName(rows, hasNext ? { s: run.ps, c: run.pc } : undefined, from);
    writeName(rows, at, from);
    rows.push(at ? at.seq : 0, at ? at.p - at.c : 0);
    writeName(rows, stay, from);
    if (!hasItems || gone > 0) return;
    const items = run.text.slice(from - c, to - c);
    if (!isNode) text += items;
    else
      for (const id of idsOf(doc, { s, c: from, text: items })) {
        const node = nodeAt(doc, id)!;
        nodes.push([node.type, node["_stateJson"](false)]);
        if (life > 0) writeStamp(id, -1, births.get(id)!);
      }
  };
  // A run that goes on from what the other one has is cut there. Not one of a
  // move, which is applied whole.
  const cutOf = ({ s, c, at }: Run) => (at ? c : Math.max(c, since(s)));
  for (const run of inOrder(itemsOf(doc), all, placed))
    writeRun(run, cutOf(run), run.c + sizeOf(run), true);
  for (const run of all) {
    const to = placed.has(run) ? cutOf(run) : run.c + sizeOf(run);
    if (to > run.c) writeRun(run, run.c, to, false);
  }

  for (const [id, own] of stamps)
    for (const [key, stamp] of own) {
      if (stamp.c <= (version[ids.session(stamp.s)]?.[1] ?? 0)) continue;
      writeStamp(id, keyIndex(key), stamp);
      const node = id === doc.root.id ? doc.root : nodeAt(doc, id)!;
      values.push(stamp.held ?? stateKeyToJson(node, key));
    }

  const clocks: number[] = [];
  for (const [s, end] of batches.clocks) {
    const from = Math.min(since(s), end);
    // Also one that only has what is named here: a copy without it would leave
    // out what names it, and not ask for it again.
    if (end > from || indexes.has(s))
      clocks.push(sessionIndex(s), from, end - from);
  }
  const part: Part = [
    writeSessions(sessions),
    writeRows(clocks, CLOCK_COLUMNS),
    writeRows(rows, RUN_COLUMNS),
    text,
    nodes,
    keys,
    writeRows(stampRows, STAMP_COLUMNS),
    values,
    [...batches.pending.values()].map(({ batch }) => batch),
  ];
  while (part.at(-1)?.length === 0) part.pop();
  return encodeLoad(part, PART);
}

const notValid = () => invalid("they are not the ones of operationsSince");

/** `value`, which `operations` must have. */
function needed<T>(value: T | undefined) {
  if (value === undefined) throw notValid();
  return value;
}

const isList = (value: unknown): value is readonly Json[] =>
  Array.isArray(value);

const listIn = (value: Json | undefined) => {
  if (value !== undefined && !isList(value)) throw notValid();
  return value ?? [];
};

const isBatch = (value: unknown): value is Operations =>
  Array.isArray(value) && typeof value[0] === "string";

const isState = (value: unknown): value is Record<string, Json> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const textIn = (value: Json | undefined) => {
  if (value !== undefined && typeof value !== "string") throw notValid();
  return value ?? "";
};

/** What `operationsSince` wrote in `operations`, if they are of it. */
export function readPart(doc: Doc, operations: Operations): State | undefined {
  const [head, op, json] = operations;
  if (head !== "=" || op !== PART) return undefined;
  const { batches, ids } = doc["_crdt"]!;
  const part = listIn(json);
  const names = needed(readSessions(textIn(part[0])));
  const sessions = names.map((name) => ids.register(name));
  const clocks = new Map<number, number>();
  const clockRows = readRows(part[1], CLOCK_COLUMNS);
  clockRows[0]!.forEach((index, row) => {
    const s = needed(sessions[index]);
    const from = clockRows[1]![row]!;
    if (from > 0 && !batches.has(s, from - 1))
      throw invalid("this document does not have the version they start from");
    const end = from + clockRows[2]![row]!;
    if (end > MAX_CLOCK) throw notValid();
    clocks.set(s, end);
  });
  const isKnown = ({ s, c }: Name) => c < (clocks.get(s) ?? 0);

  const text = textIn(part[3]);
  let textAt = 0;
  const nodeList = listIn(part[4]);
  let nodeAtRow = 0;
  const keys = listIn(part[5]).map((key) => textIn(key));
  const nodes = new Map<string, DocNode>();
  /** The sequences of runs that do not say theirs. */
  const [ofLetters, ofNodes] = [
    new Seq(doc.root, ""),
    new Seq(doc.root, undefined),
  ];
  const runs: Run[] = [];
  const sorted: Run[] = [];
  const nexts = new Map<number, number>();
  const rows = readRows(part[2], RUN_COLUMNS);
  rows[0]!.forEach((index, row) => {
    const at = (column: number) => rows[column]![row]!;
    const s = needed(sessions[index]);
    const c = (nexts.get(s) ?? 0) + at(1);
    const [size, flags, life] = [at(2), at(3), at(4)];
    if (c < 0 || size < 1 || life < 0 || flags < 0 || flags >= FLAGS)
      throw notValid();
    nexts.set(s, c + size);
    const has = (flag: number) => (flags & flag) !== 0;
    const nameAt = (column: number) => readName(sessions, rows, row, column, c);
    const isNode = has(NODES);
    const run = new Run(s, c, "", isNode ? ofNodes : ofLetters, life);
    const left = nameAt(5);
    if (has(START)) {
      const key = at(7) === 0 ? undefined : needed(keys[at(7) - 1]);
      const id = left ? idAt(doc, left) : doc.root.id;
      const node = doc["_storedNode"](id, doc.root.type, -1, 0);
      run.owner = new Seq(node, key);
      if ((key === undefined) !== isNode) throw notValid();
    } else if (left) [run.ls, run.lc] = [left.s, left.c];
    const next = nameAt(8);
    if (next) [run.before, run.ps, run.pc] = [true, next.s, next.c];
    const place = nameAt(10);
    if (place) {
      const [seq, p] = [at(12), place.c + at(13)];
      if (seq < 0 || p < 0) throw notValid();
      run.at = { ...place, seq, p, isLow: has(LOW), isVoid: false };
    }
    run.stay = nameAt(14);
    // One whose items are not said is as one that they left.
    run.isLeft = !has(ITEMS);
    if (run.isLeft || has(GONE)) run.gone = size;
    else if (isNode) {
      if (size > nodeList.length) throw notValid();
      run.text = NODE.repeat(size);
      for (const id of idsOf(doc, run)) {
        const [type, state] = listIn(needed(nodeList[nodeAtRow++]));
        const node = doc["_insertedNode"](id, textIn(type));
        if (!isState(state)) throw notValid();
        readValues(node, state);
        nodes.set(id, node);
      }
    } else {
      run.text = text.slice(textAt, (textAt += size));
      if (run.text.length < size) throw notValid();
    }
    if (has(PLACE)) {
      const own = placeOf(run);
      if (!isKnown({ s: own.s, c: own.c + size - 1 })) throw notValid();
      if (!has(START) && !left) throw notValid();
      sorted.push(run);
    }
    runs.push(run);
  });

  const stamps = new Map<string, Map<string, Stamp>>();
  const births = new Map<string, Stamp>();
  const values = listIn(part[7]);
  let valueAt = 0;
  const stampRows = readRows(part[6], STAMP_COLUMNS);
  stampRows[2]!.forEach((index, row) => {
    const own = readName(sessions, stampRows, row, 0, 0);
    const id = own ? idAt(doc, own) : doc.root.id;
    const name = needed(readName(sessions, stampRows, row, 3, 0));
    ids.saw(name.c);
    if (index === -1) births.set(id, { ...name, q: 0 });
    else {
      const held = needed(values[valueAt++]);
      mapIn(stamps, id).set(needed(keys[index]), { ...name, q: 0, held });
    }
  });
  const pending = listIn(part[8]).map((batch) => {
    if (!isBatch(batch) || isInverse(batch)) throw notValid();
    return { batch, draft: decodeCrdtOperations(batch) };
  });

  /** Throws if `run` names what is not here, or as what it is not. */
  const checkRun = (run: Run, isPlace: boolean) => {
    const { ls, lc, ps, pc, at, isLeft, stay } = run;
    const isNode = isNodes(run);
    const names = isPlace
      ? [
          { s: ls, c: lc },
          { s: ps, c: pc },
        ]
      : stay
        ? [placeOf(run), stay]
        : [];
    for (const name of names)
      if (name.s >= 0) checkPlace(doc, idAt(doc, name), isNode);
    // The node of a sequence can come after what is in it.
    if (!isPlace && run.owner !== ofLetters && run.owner !== ofNodes)
      checkSeq(doc, refOf(run.owner));
    if (isPlace ? at : !isLeft) check(doc, idAt(doc, run), isNode, sizeOf(run));
  };
  return {
    crdt: { births, stamps, ghosts: new Map(), items: new Items(runs) },
    clocks,
    pending,
    nodes,
    runs,
    sorted,
    checkRun,
  };
}
