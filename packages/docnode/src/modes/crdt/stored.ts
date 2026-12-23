import type { Doc, DocNode } from "../../main.js";
import type { JsonNodeLinks, SeqRef, StoredSeqs } from "./types.js";
import type { Json } from "../../types.js";
import {
  MAX_STORED_NODES,
  readColumn,
  readColumns,
  writeColumn,
  writeColumns,
} from "../../columns.js";
import { MAX_CLOCK } from "../../idGenerator.js";
import { parseStateKey } from "../../operations.js";
import { sizeOf, textOf } from "../../text/runs.js";
import { invalidStored } from "../../utils.js";
import { byName, idAt, isHidden, nameOf, stateOf } from "./items.js";
import {
  NODE,
  Run,
  Seq,
  firstRun,
  isNewer,
  isRestOf,
  isSame,
  linkedTo,
  refOf,
  type Name,
  type Stamp,
} from "./seq.js";
import { isInverse, tickOf } from "./wire.js";

// What `crdt()` adds to a stored document (see `JsonNodeLinks`): rows of
// numbers, written by columns (see `writeColumns`). An id or a stamp is two of
// them: the index of its session in `sessions` plus 1, and its clock from
// another one, which its row says. Two zeros are none.
//
// All the sequences are written the same, one after the other, each as its
// runs (a session, a clock and a length, negative for a mark), and a row in
// `links` for each run whose place does not say what it hangs from: by default
// the last older one before it (see `parentIn`). They go in this order:
//
// 1. The texts of the tree, with their runs in the `letters` column.
// 2. The sequences of the nodes that are out of the tree, in one of their own.
// 3. The children of the nodes of the tree. Their ids are in the document
//    already, so only their marks are written.
//
// "Which run" is always a number that counts them all.

/** The rows of `links`: see `linkRow`. */
const LINK_COLUMNS = 11;

export const invalidLinks = () => invalidStored("its links are not valid");

/** `value`, which a valid stored document has. */
export function must<T>(value: T | undefined): T {
  if (value === undefined) throw invalidLinks();
  return value;
}

/** Adds `name` to the numbers `rows`, its clock from the clock `from`. */
const nameWriter =
  (sessionIndex: (session: number) => number) =>
  (rows: number[], name: Name | undefined, from: number) => {
    if (name && name.s >= 0) rows.push(sessionIndex(name.s) + 1, name.c - from);
    else rows.push(0, 0);
  };

/**
 * The name in the columns `at` and `at + 1` of the row `row`, if any (see
 * `nameWriter`). New ids and stamps come after it (see `CrdtIds`).
 */
function readName(
  doc: Doc,
  sessions: number[],
  columns: number[][],
  row: number,
  at: number,
  from: number,
) {
  const index = columns[at]![row]!;
  if (index === 0) return undefined;
  const c = columns[at + 1]![row]! + from;
  const name = { s: must(sessions[index - 1]), c };
  doc["_crdt"]!.ids.saw(c + 1);
  return name;
}

/** The rows of `width` numbers in `numbers`, by columns, or "" without rows. */
const writeRows = (numbers: readonly number[], width: number) =>
  numbers.length > 0 ? writeColumns(numbers, width) : "";

/**
 * The rows of `width` numbers that `writeRows` wrote as `text`, by columns: an
 * array for each row would take a fifth of the load of an edited text.
 */
const readRows = (text: unknown, width: number) =>
  text === undefined || text === ""
    ? new Array<number[]>(width).fill([])
    : must(readColumns(text, width, MAX_STORED_NODES));

/**
 * The run of `open` that `run`, the next one of its sequence, hangs from if
 * nobody moved it: the last one older than it. The newer ones are done:
 * `open` loses them.
 */
function parentIn(doc: Doc, open: Run[], run: Run) {
  for (;;) {
    const last = open.at(-1);
    if (!last) return undefined;
    if (isNewer(doc, run, { s: last.s, c: last.c + sizeOf(last) - 1 }))
      return last;
    open.pop();
  }
}

/** Whether `run` hangs from the last item of `parent`, or from the start. */
const hangsFrom = (run: Run, parent: Run | undefined) =>
  parent
    ? run.ps === parent.s && run.pc === parent.c + sizeOf(parent) - 1
    : run.ps < 0;

const isSameRef = (a: SeqRef, b: SeqRef) => a[0] === b[0] && a[1] === b[1];

/** The values of a ghost, by key: every replica must store the same. */
function sortedValues(ghost: DocNode) {
  const values = ghost["_stateJson"](false);
  const sorted: typeof values = {};
  for (const key of Object.keys(values).sort()) sorted[key] = values[key]!;
  return sorted;
}

/** The nodes of the tree with `root`, in preorder. */
function* treeNodes(root: DocNode) {
  for (let node: DocNode | undefined = root; node; ) {
    yield node;
    if (node.first) node = node.first;
    else {
      while (node && node !== root && !node.next) node = node.parent;
      node = node === root ? undefined : node?.next;
    }
  }
}

/** The runs of some sequences, as they are written (see `writeIdColumns`). */
type Column = { runs: number[]; nextClocks: number[]; session: number };

/** Writes the sequences of a document (see `TextEngine.lettersWriter`). */
export function seqWriter(sessionIndex: (session: number) => number) {
  const letters: Column = { runs: [], nextClocks: [], session: 0 };
  /** The runs of the sequences that are out of the tree. */
  const others: Column = { runs: [], nextClocks: [], session: 0 };
  /** How many runs are written: the number of the next one. */
  let at = 0;
  const links: number[] = [];
  const refs: SeqRef[] = [];
  let lastLink = 0;
  const lives: number[] = [];
  let lastLife = 0;
  const marks: number[] = [];
  const hidden: number[] = [];
  const keys: string[] = [];
  const hiddenTexts: string[] = [];
  const ghosts: [string, Record<string, Json>][] = [];
  /** The rows of runs that go before an item, until a run older comes. */
  let befores: { row: number; run: Run }[] = [];

  const lifeRow = (life: number) => {
    lives.push(at - lastLife, life);
    lastLife = at;
  };
  const writeName = nameWriter(sessionIndex);
  const linkRow = (doc: Doc, run: Run, inferred: Run | undefined) => {
    const { link } = run;
    // The ones that go before the first item of the next run older than them,
    // as they mostly do (the newer ones after them hang from them), do not say
    // it (`0, 0`), and the reader finds it so. The others wait.
    if (befores.length > 0)
      befores = befores.filter((before) => {
        if (isNewer(doc, run, before.run)) return true;
        if (before.run.ps === run.s && before.run.pc === run.c)
          links[before.row + 3] = links[before.row + 4] = 0;
        return false;
      });
    if (!link && !run.before && hangsFrom(run, inferred)) return;
    if (!link && run.before) befores.push({ row: links.length, run });
    const isOwnRef = !link || isSameRef(link.to, refOf(run.owner));
    if (!isOwnRef) refs.push(link.to);
    const slot = link?.slot;
    // Its own place, its clock (see `movePart`): written as a flag.
    const isOwnSlot = slot && link?.real && isSame(slot, link.real);
    links.push(
      at - lastLink,
      (run.before ? 1 : 0) +
        (link ? 2 : 0) +
        (link?.low ? 4 : 0) +
        (isOwnRef ? 0 : 8) +
        (link ? link.cut * 16 : 0) +
        (isOwnSlot ? 64 : 0) +
        (link ? link.seq * 128 : 0),
      link?.length ?? 0,
    );
    const from = { s: run.ps, c: run.pc };
    for (const name of [
      from,
      link?.real,
      link?.pin,
      isOwnSlot ? undefined : slot,
    ])
      writeName(links, name, run.c);
    lastLink = at;
  };

  /** Writes a sequence with its runs, in `column`. Returns how many. */
  const writeSeq = (seq: Seq, column: Column) => {
    const { doc } = seq.node;
    const { runs, nextClocks } = column;
    const start = at;
    let s = -1;
    let session = 0;
    /** The clock after the last run, and its length as it is written. */
    let end = 0;
    let length = 0;
    let last: Run | undefined;
    const open: Run[] = [];
    // One loop, not a call per run: a save runs it for every run.
    for (const run of seq.tree.runs()) {
      const more = run.gone === 0 ? run.text.length : -run.gone;
      // Runs that follow in clock are written as one.
      if (last && more < 0 === length < 0 && isRestOf(run, last)) {
        length += more;
        runs[runs.length - 1] = length;
        open[open.length - 1] = run;
      } else {
        linkRow(doc, run, parentIn(doc, open, run));
        if (run.life > 0) lifeRow(run.life);
        open.push(run);
        let next = end;
        if (run.s !== s) {
          if (s >= 0) nextClocks[session] = end;
          s = run.s;
          session = sessionIndex(s);
          next = nextClocks[session] ?? 0;
        }
        length = more;
        runs.push(session - column.session, run.c - next, length);
        column.session = session;
        at++;
      }
      last = run;
      end = run.c + Math.abs(more);
    }
    // What is written has a run at least (see `keeps`).
    nextClocks[session] = end;
    befores = [];
    // The run that ends a text has length 0 (the rest of the string), or its
    // length as positive if it is a mark (after all the letters).
    if (seq.key !== undefined) runs[runs.length - 1] = length < 0 ? -length : 0;
    return at - start;
  };

  /**
   * Writes the children of the nodes of the tree: each child has a number, and
   * so do each mark and the end of each box.
   */
  const writeTree = (doc: Doc) => {
    const { seqs } = doc["_crdt"]!;
    const nextClocks: number[] = [];
    let lastMark = at;
    let lastSession = 0;
    for (const node of treeNodes(doc.root)) {
      const seq = seqs.get(node.id);
      let last: Run | undefined;
      const open: Run[] = [];
      let size = 0;
      for (const run of seq?.tree.runs() ?? []) {
        const { s, c, gone, life, text } = run;
        const isRest = last && !last.gone === !gone && isRestOf(run, last);
        if (isRest) open[open.length - 1] = run;
        else {
          linkRow(doc, run, parentIn(doc, open, run));
          open.push(run);
        }
        last = run;
        if (!gone) {
          if (life === 0) at += text.length;
          // A life for each: the next one of its session can have another.
          else
            for (let left = text.length; left > 0; left--) {
              lifeRow(life);
              at++;
            }
          continue;
        }
        const session = sessionIndex(s);
        if (isRest) {
          marks[marks.length - 1] = size += gone;
        } else {
          if (life > 0) lifeRow(life);
          size = gone;
          const next = nextClocks[session] ?? 0;
          marks.push(at - lastMark, session - lastSession, c - next, size);
          lastMark = at++;
          lastSession = session;
        }
        nextClocks[session] = c + gone;
      }
      at++;
    }
  };

  return {
    runs: letters.runs,
    write: (node: DocNode, key: string) => {
      writeSeq(stateOf(node, key), letters);
    },
    keeps: (value: unknown) =>
      value instanceof Seq && firstRun(value.tree) !== undefined,
    /** Writes the other sequences, after the texts of the tree. */
    links(doc: Doc): StoredSeqs {
      const crdt = doc["_crdt"]!;
      const { ids } = crdt;
      const out = [...crdt.seqs.values()].filter(
        (seq) => isHidden(seq) && firstRun(seq.tree),
      );
      // By key, and by node in each: so that the numbers of all repeat.
      const sorted = byName(doc, out, ({ node }) => ({
        s: ids.split(node.id),
        c: ids.splitClock,
      })).sort((a, b) =>
        // Not by `??`: a text can have the key "".
        a.key === b.key
          ? 0
          : a.key === undefined || (b.key !== undefined && a.key < b.key)
            ? -1
            : 1,
      );
      for (const seq of sorted) {
        const own = { s: ids.split(seq.node.id), c: ids.splitClock };
        // It counts from the last run, and its first run from it.
        const session = sessionIndex(own.s);
        writeName(hidden, own, others.nextClocks[session] ?? 0);
        others.nextClocks[session] = own.c + 1;
        const { key } = seq;
        if (key === undefined) {
          hidden.push(-writeSeq(seq, others));
          for (const { s, c, text } of seq.tree.runs())
            for (let i = 0; i < text.length; i++) {
              const ghost = crdt.ghosts.get(idAt(doc, { s, c: c + i }))!;
              ghosts.push([ghost.type, sortedValues(ghost)]);
            }
          continue;
        }
        let index = keys.indexOf(key);
        if (index < 0) index = keys.push(key) - 1;
        const text = textOf(seq);
        hidden.push(2 * index + (text ? 1 : 0));
        if (text) hiddenTexts.push(text);
        writeSeq(seq, others);
      }
      writeTree(doc);
      return {
        marks: writeRows(marks, 4),
        links: writeRows(links, LINK_COLUMNS),
        lives: writeRows(lives, 2),
        hidden: writeRows(hidden, 3),
        runs: writeRows(others.runs, 3),
        keys,
        hiddenTexts,
        refs,
        ghosts,
      };
    },
  };
}

const listOf = (value: unknown): unknown[] =>
  Array.isArray(value) ? value : [];
const isRef = (ref: unknown): ref is SeqRef => Array.isArray(ref);

/**
 * Reads what `seqWriter` wrote (see `TextEngine.lettersReader`), with the last
 * part of the document, `last`.
 */
export function seqReader(
  column: unknown,
  sessions: number[],
  last?: JsonNodeLinks,
) {
  // Not a list before the format changed (see `CrdtDoc.read`).
  const stored: Partial<JsonNodeLinks> = Array.isArray(last) ? last : [];
  const [, linkRows, marks, , keys, lifeRows, hiddenRows, runRows] = stored;
  const [, , , , , , , , more, refs, ghosts] = stored;
  const links = readRows(linkRows, LINK_COLUMNS);
  const lives = readRows(lifeRows, 2);
  // The next row of each, and the run it is of, if any.
  let row = 0;
  let rowRun = links[0]![0] ?? NaN;
  let lifeRow = 0;
  let lifeRun = lives[0]![0] ?? NaN;
  let ref = 0;
  /** The number of the next run. */
  let at = 0;
  const befores: Run[] = [];
  const cuts: Run[] = [];
  /** Runs that go before the first next run older than them. */
  let beforeNext: Run[] = [];
  /** The runs that the next one can hang from (see `parentIn`). */
  const open: Run[] = [];

  /** What the run `at` hangs from: its row, or else what its place says. */
  const hang = (doc: Doc, run: Run) => {
    if (beforeNext.length > 0)
      beforeNext = beforeNext.filter((before) => {
        if (isNewer(doc, run, before)) return true;
        before.ps = run.s;
        before.pc = run.c;
        return false;
      });
    if (at === lifeRun) {
      run.life = lives[1]![lifeRow++]!;
      lifeRun = at + (lives[0]![lifeRow] ?? NaN);
    }
    const inferred = parentIn(doc, open, run);
    if (at !== rowRun) {
      if (inferred) {
        run.ps = inferred.s;
        run.pc = inferred.c + sizeOf(inferred) - 1;
      }
      return;
    }
    const name = (column: number) =>
      readName(doc, sessions, links, row, column, run.c);
    const flags = links[1]![row]!;
    const parent = name(3);
    if (parent) {
      run.ps = parent.s;
      run.pc = parent.c;
    }
    run.before = (flags & 1) > 0;
    if (run.before) befores.push(run);
    if (run.before && !parent && (flags & 2) === 0) beforeNext.push(run);
    if ((flags & 2) > 0) {
      const real = name(5);
      const pin = name(7);
      const to = (flags & 8) > 0 ? refs?.[ref++] : refOf(run.owner);
      const cut = (flags >> 4) & 3;
      must(real ?? pin);
      if (!isRef(to) || cut === 3) throw invalidLinks();
      if (cut > 0) cuts.push(run);
      run.link = {
        slot: (flags & 64) > 0 ? real : name(9),
        real,
        pin,
        seq: Math.floor(flags / 128),
        low: (flags & 4) > 0,
        cut: cut === 0 ? 0 : cut === 1 ? 1 : 2,
        to,
        length: links[2]![row]!,
      };
    }
    rowRun = at + (links[0]![++row] ?? NaN);
  };

  // The runs, by column and not by row, for a faster load: the step of its
  // session, of its clock, and its length.
  let [steps, skips, lengths] = readRows(column, 3);
  let nextClocks = sessions.map(() => 0);
  let session = 0;
  /** The number of the first run of the column. */
  let from = 0;
  /** Reads a sequence with its runs: `count`, or as many as `text` needs. */
  const read = (
    node: DocNode,
    key: string | undefined,
    text: string,
    count = -1,
  ) => {
    // Most texts have one run: `push` would make room for 17, a fifth of what
    // a load allocates, and an `open` for each text as much.
    const runs = new Array<Run>(1);
    const seq = new Seq(node, key, runs, text);
    if (open.length > 0) open.length = 0;
    let index = 0;
    for (let start = 0, isLast = false; !isLast; at++) {
      session += must(steps![at - from]);
      const length = lengths![at - from]!;
      const s = must(sessions[session]);
      const c = nextClocks[session]! + skips![at - from]!;
      const left = text.length - start;
      // A mark: a negative length, or a positive one after all the letters,
      // in the mark that ends its text.
      const isEnd = count < 0 && length > 0 && left === 0;
      const isMark = length < 0 || isEnd;
      isLast = count < 0 ? length === 0 || isEnd : index + 1 === count;
      const size = Math.abs(length) || left;
      const end = c + size;
      if (
        size === 0 ||
        (count < 0 && !isMark && size > left) ||
        c < 0 ||
        end - 1 > MAX_CLOCK
      )
        throw invalidLinks();
      nextClocks[session] = end;
      const items = isMark
        ? ""
        : count < 0
          ? text.slice(start, (start += size))
          : NODE.repeat(size);
      const run = new Run(s, c, items, seq);
      if (isMark) run.gone = size;
      hang(node.doc, run);
      if (!isLast) open.push(run);
      runs[index++] = run;
      // New items come after all of these (see `CrdtIds.saw`).
      node.doc["_crdt"]!.ids.saw(end);
    }
    if (beforeNext.length > 0) throw invalidLinks();
    return seq;
  };
  const finish = (doc: Doc) => {
    const crdt = doc["_crdt"]!;
    if (at !== steps!.length) throw invalidLinks();
    [steps, skips, lengths] = readRows(runRows, 3);
    nextClocks = sessions.map(() => 0);
    session = 0;
    from = at;

    let textAt = 0;
    let ghostAt = 0;
    const hidden = readRows(hiddenRows, 3);
    for (const [i, session] of hidden[0]!.entries()) {
      const last = nextClocks[session - 1]!;
      const own = must(readName(doc, sessions, hidden, i, 0, last));
      nextClocks[session - 1] = own.c + 1;
      const id = idAt(doc, own);
      const code = hidden[2]![i]!;
      const node = doc["_storedNode"](id, doc.root.type, -1, 0);
      const key = code < 0 ? undefined : listOf(keys)[code >> 1];
      const text = code > 0 && code & 1 ? listOf(more)[textAt++] : "";
      if ((code >= 0 && typeof key !== "string") || typeof text !== "string")
        throw invalidLinks();
      const seq =
        code < 0
          ? read(node, undefined, "", -code)
          : read(node, String(key), text);
      crdt.seqs.set(nameOf([id, seq.key]), seq);
      if (code < 0)
        for (const { s, c, text } of seq.tree.runs())
          for (let k = 0; k < text.length; k++) {
            const [type, state] = must(ghosts?.[ghostAt++]);
            const ghost = doc["_insertedNode"](
              idAt(doc, { s, c: c + k }),
              type,
            );
            for (const key in state)
              ghost["_values"]()[key] = parseStateKey(ghost, key, state[key]!);
            crdt.ghosts.set(ghost.id, ghost);
          }
    }
    if (at - from !== steps!.length) throw invalidLinks();
    // The children of the nodes of the tree.
    const readTree = () => {
      const [skips, steps, clocks, sizes] = readRows(marks, 4);
      const nextClocks = sessions.map(() => 0);
      let mark = 0;
      let markAt = at + (skips![0] ?? NaN);
      let session = 0;
      for (const box of treeNodes(doc.root)) {
        if (open.length > 0) open.length = 0;
        const runs: Run[] = [];
        // Only its id counts (see `Seq`).
        const seq = new Seq(box, undefined, runs);
        let node = box.first;
        let last: Run | undefined;
        for (; node || at === markAt; at++) {
          if (at === markAt) {
            session += steps![mark]!;
            const s = must(sessions[session]);
            const c = nextClocks[session]! + clocks![mark]!;
            last = new Run(s, c, "", seq);
            last.gone = sizes![mark]!;
            nextClocks[session] = c + last.gone;
            crdt.ids.saw(c + last.gone);
            markAt = at + (skips![++mark] ?? NaN);
          } else {
            const s = must(node)["_session"];
            const c = must(node)["_clock"];
            node = node!.next;
            const life = at === lifeRun ? lives[1]![lifeRow]! : 0;
            // As the writer: the rest of the ones before.
            if (
              last &&
              !last.gone &&
              at !== rowRun &&
              last.s === s &&
              last.c + last.text.length === c &&
              last.life === life
            ) {
              last.text += NODE;
              if (life > 0) lifeRun = at + (lives[0]![++lifeRow] ?? NaN);
              continue;
            }
            last = new Run(s, c, NODE, seq);
          }
          hang(doc, last);
          open.push(last);
          runs.push(last);
        }
        // The end of the box.
        at++;
        if (!last) continue;
        // Now that it has its runs.
        seq.tree["_rootOf"]();
        crdt.seqs.set(box.id, seq);
      }
      if (mark !== skips!.length || !Number.isNaN(rowRun)) throw invalidLinks();
      for (const run of cuts) crdt.cuts.add(run);
      // They are in the order of the texts.
      for (const run of befores) {
        const parent = run.link?.cut ? undefined : linkedTo(doc, run);
        if (parent) {
          (parent.befores ??= []).push(run);
          run.target = parent;
        }
      }
    };
    // Mostly they say nothing that the tree does not: then only when they are
    // needed, as a load that is only read never needs them.
    const isPlain = !marks && Number.isNaN(rowRun) && Number.isNaN(lifeRun);
    if (isPlain) crdt.later(readTree);
    else readTree();
    return column !== undefined && column !== "";
  };
  return {
    read,
    finish,
    empty: true,
    // Not yet: the texts of the nodes that are out come after these.
    end: () => undefined,
  };
}

// ### Batches and stamps

/** The numbers of a row of stamps (see `JsonNodeLinks`). */
const STAMP_WIDTH = 5;

/** The last part of a stored document (see `JsonNodeLinks`). */
export function writeLinks(
  doc: Doc,
  seqs: StoredSeqs,
  sessionIndex: (session: number) => number,
): JsonNodeLinks {
  const { batches, births, ids, stamps } = doc["_crdt"]!;
  const { keys } = seqs;
  const root = doc.root.id;
  const write = nameWriter(sessionIndex);
  const rows: number[] = [];
  const held: Json[] = [];
  let last = 0;
  // The root first, without an id: its own need not be session.clock.
  const named = [...new Set([...stamps.keys(), ...births.keys()])]
    .filter((id) => id !== root)
    .map((id) => ({ id, s: ids.split(id), c: ids.splitClock }));
  for (const own of [
    { id: root, s: -1, c: 0 },
    ...byName(doc, named, (name) => name),
  ]) {
    const row = (index: number, stamp: Stamp) => {
      write(rows, own, last);
      last = own.c;
      rows.push(index);
      write(rows, stamp, own.c);
    };
    // What brought it back first, then the values set after it.
    const birth = births.get(own.id);
    if (birth) row(-1, birth);
    for (const [key, stamp] of [...(stamps.get(own.id) ?? [])].sort(
      ([a], [b]) => (a < b ? -1 : 1),
    )) {
      let index = keys.indexOf(key);
      if (index < 0) index = keys.push(key) - 1;
      if (stamp.held === undefined) row(index, stamp);
      else {
        row(-2 - index, stamp);
        held.push(stamp.held);
      }
    }
  }
  const covered: number[] = [];
  // The ones that no node or letter has get their index by name.
  const sessions = [...batches.covered]
    .sort(([a], [b]) => (ids.session(a) < ids.session(b) ? -1 : 1))
    .map(([s, end]) => ({ at: sessionIndex(s), end }))
    .sort((a, b) => a.at - b.at);
  let next = 0;
  for (const { at, end } of sessions) {
    covered.push(at - next, end);
    next = at + 1;
  }
  // In the order that they were made in, as far as their clocks say.
  const pending = [...batches.pending.values()]
    .map(({ key, batch }) => {
      const s = ids.split(tickOf(batch[0]));
      return { key, batch, s, c: ids.splitClock };
    })
    .sort((a, b) =>
      isNewer(doc, a, b) || (!isNewer(doc, b, a) && a.key > b.key) ? 1 : -1,
    )
    .map(({ batch }) => batch);
  const stored: JsonNodeLinks = [
    writeColumn(covered),
    seqs.links,
    seqs.marks,
    writeRows(rows, STAMP_WIDTH),
    keys,
    seqs.lives,
    seqs.hidden,
    seqs.runs,
    seqs.hiddenTexts,
    seqs.refs,
    seqs.ghosts,
    pending,
    held,
  ];
  // Without the parts at the end that are empty.
  while (stored.at(-1)?.length === 0) stored.pop();
  return stored;
}

/** Reads the batches and stamps that `writeLinks` wrote. */
export function readLinks(
  doc: Doc,
  sessions: number[],
  stored: Partial<JsonNodeLinks> = [],
) {
  const { batches, births, ids, stamps } = doc["_crdt"]!;
  const [covered = "", , , stampRows, keys = []] = stored;
  const rows = readRows(stampRows, STAMP_WIDTH);
  const held = stored[12] ?? [];
  let heldAt = 0;
  let last = 0;
  for (let row = 0; row < rows[0]!.length; row++) {
    const own = readName(doc, sessions, rows, row, 0, last);
    last = own?.c ?? 0;
    const id = own ? idAt(doc, own) : doc.root.id;
    const index = rows[2]![row]!;
    const stamp: Stamp = {
      ...must(readName(doc, sessions, rows, row, 3, last)),
      q: 0,
    };
    if (index === -1) births.set(id, stamp);
    else {
      if (index < 0) stamp.held = must(held[heldAt++]);
      let of = stamps.get(id);
      if (!of) stamps.set(id, (of = new Map<string, Stamp>()));
      of.set(must(keys[index < 0 ? -2 - index : index]), stamp);
    }
  }
  const numbers = readColumn(covered, MAX_STORED_NODES);
  for (let i = 0, next = 0; i < numbers.length; i += 2) {
    const at = next + numbers[i]!;
    const end = must(numbers[i + 1]);
    if (end > MAX_CLOCK) throw invalidLinks();
    batches.covered.set(must(sessions[at]), end);
    ids.saw(end);
    next = at + 1;
  }
  // All of them are read now: a load with one that is not valid throws.
  for (const batch of stored[11] ?? []) {
    if (!Array.isArray(batch) || isInverse(batch)) throw invalidLinks();
    batches.receive(batch, undefined, true);
  }
}
