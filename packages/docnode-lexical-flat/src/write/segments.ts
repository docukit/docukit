import {
  $getNodeByKey,
  $isElementNode,
  type EditorState,
  type LexicalEditor,
  type LexicalNode,
  type NodeKey,
  type NodeMap,
} from "lexical";
import {
  $isGroup,
  $isNest,
  $isZone,
  $lastLineIn,
  $placesOf,
  $readBare,
  $readPlace,
  type EditorLine,
  type Place,
} from "../editorLines.js";
import { sameAttrs } from "../attrs.js";
import { $isBare, $kindOf, factsOf } from "../structure.js";

/** An update of the editor. */
export type EditorUpdate = {
  editor: LexicalEditor;
  prevState: EditorState;
  state: EditorState;
  dirtyElements: ReadonlyMap<NodeKey, boolean>;
  dirtyLeaves: ReadonlySet<NodeKey>;
};

/** Lines side by side of a zone, as they were before an update and are now. */
export type Segment = {
  zone: NodeKey;
  /**
   * The line before them, which did not change: `undefined` at the start of the
   * zone.
   */
  left: NodeKey | undefined;
  /** Only what is in the lines changed: they are where they were. */
  isInPlace: boolean;
  was: EditorLine[];
  now: EditorLine[];
};

/** What an update of the editor changed. */
export type Changes = {
  segments: Segment[];
  /** The containers, and the root, that are new or have other props. */
  holders: Set<NodeKey>;
};

/** Where a node is: the block of a zone that it is in, and the line. */
type Spot = { zone: NodeKey; block: NodeKey; line: NodeKey | undefined };

/** The two states of an update: before, and now. */
const SIDES = [0, 1] as const;
type Side = (typeof SIDES)[number];

/**
 * What an update changed. Lexical marks each node that it writes, and it writes
 * the ones next to a node that comes or goes: so a block that it did not mark is
 * where it was. Only the blocks that changed are read, and the ones between two
 * that did not are compared with the ones that were there (a `Segment`).
 */
export function $changesOf(update: EditorUpdate, sets: Set<string>): Changes {
  const { editor, prevState, state } = update;
  const maps: [NodeMap, NodeMap] = [prevState._nodeMap, state._nodeMap];
  const $in = <T>(side: Side, $read: () => T): T =>
    side ? $read() : prevState.read($read, { editor });

  const holders = new Set<NodeKey>();
  /** The blocks that changed place, or are new, by zone. */
  const blocks = [
    new Map<NodeKey, Set<NodeKey>>(),
    new Map<NodeKey, Set<NodeKey>>(),
  ] as const;
  /** The lines where only what is in them changed, and their zones. */
  const lines = new Map<NodeKey, Spot>();
  /** The zones to read whole. */
  const whole = new Set<NodeKey>();
  const zones = new Set<NodeKey>();

  const $spotOf = (side: Side, key: NodeKey) => {
    const spot = $in(side, () => $spot(key));
    if (spot) zones.add(spot.zone);
    return spot;
  };
  /** Adds the block of a node, where it was and where it is. */
  const $addBlock = (first: NodeKey) => {
    const keys = [first];
    for (const key of keys)
      for (const side of SIDES) {
        const spot = $spotOf(side, key);
        if (!spot) continue;
        let set = blocks[side].get(spot.zone);
        if (!set) blocks[side].set(spot.zone, (set = new Set()));
        if (set.has(spot.block)) continue;
        set.add(spot.block);
        keys.push(spot.block);
      }
  };

  const touched = touchedKeys(update, maps);
  for (const key of touched.keys()) {
    if (!touched.get(key)) continue;
    const [was, now] = [maps[0].get(key), maps[1].get(key)];
    if (key === "root") {
      holders.add(key);
      continue;
    }
    const kinds = SIDES.map((side) =>
      $in(side, () => {
        const node = $getNodeByKey(key);
        return node && $kindOf(node);
      }),
    );
    const kind = kinds[1] ?? kinds[0];
    if (now && kind === "container") holders.add(key);
    const isPlaced =
      was !== undefined &&
      was.__parent === now?.__parent &&
      was.__prev === now.__prev &&
      was.__next === now.__next &&
      was.__type === now.__type;
    // An item that only has a list is no line, whatever Lexical writes in it.
    const areNests = SIDES.map((side) =>
      $in(side, () => $isNest($getNodeByKey(key))),
    );
    if (isPlaced && !areNests.includes(false)) continue;
    if (
      kind !== "inline" &&
      (!isPlaced || kind === "group" || areNests.includes(true))
    ) {
      $addBlock(key);
      continue;
    }
    if (kind === "container") {
      zones.add(key);
      continue;
    }
    const before = was && $spotOf(0, key);
    const after = now && $spotOf(1, key);
    if (before?.line !== after?.line || !after?.line) {
      if (before) $addBlock(before.line ?? before.block);
      if (after) $addBlock(after.line ?? after.block);
    } else if (maps[0].has(after.line) && maps[1].has(after.line))
      lines.set(after.line, after);
    else $addBlock(after.line);
  }

  // An element without lines (see `$isBare`), or that was one.
  for (const zone of zones) {
    if (zone === "root") continue;
    const areBare = SIDES.map((side) =>
      $in(side, () => {
        const node = $getNodeByKey(zone);
        return $isElementNode(node) ? $isBare(node) : undefined;
      }),
    );
    if (areBare.includes(true)) whole.add(zone);
  }

  $grow(blocks, lines, maps, $in, $addBlock);

  // Now the lines of each part.
  const segments: Segment[] = [];
  const isClean = (key: NodeKey) => !touched.has(key);
  for (const zone of whole) {
    const [was = [], now = []] = SIDES.map((side) =>
      $in(side, () => {
        const node = $getNodeByKey(zone);
        if (!$isElementNode(node)) return undefined;
        if ($isBare(node)) return [$readBare(node, sets)];
        return $placesOf(node.getChildren(), sets).map((place) =>
          $readPlace(place, sets),
        );
      }),
    );
    segments.push({ zone, left: undefined, isInPlace: false, was, now });
  }
  for (const zone of new Set([...blocks[0].keys(), ...blocks[1].keys()])) {
    if (whole.has(zone)) continue;
    const [was, now] = SIDES.map((side) =>
      runsOf(maps[side], blocks[side].get(zone)),
    );
    for (const at of new Set([...was!.keys(), ...now!.keys()])) {
      const places = [was, now].map((runs, side) =>
        $in(side === 0 ? 0 : 1, () => $placesOf(runs?.get(at) ?? [], sets)),
      );
      const [a = [], b = []] = places;
      const { start, end } = trim(a, b, isClean);
      const left =
        a[start - 1]?.key ??
        $in(1, () => {
          const node = at === "" ? undefined : $getNodeByKey(at);
          return node ? $lastLineIn(node) : undefined;
        });
      const read = (side: Side, all: Place[]) =>
        $in(side, () =>
          all
            .slice(start, all.length - end)
            .map((place) => $readPlace(place, sets)),
        );
      const segment = {
        zone,
        left,
        isInPlace: false,
        was: read(0, a),
        now: read(1, b),
      };
      if (segment.was.length + segment.now.length > 0) segments.push(segment);
    }
  }
  for (const [key, { zone, block }] of lines) {
    if (whole.has(zone) || blocks[1].get(zone)?.has(block)) continue;
    const read = (side: Side) =>
      $in(side, () => {
        const node = $getNodeByKey(key);
        return node
          ? $placesOf([node], sets).map((x) => $readPlace(x, sets))
          : [];
      });
    segments.push({
      zone,
      left: undefined,
      isInPlace: true,
      was: read(0),
      now: read(1),
    });
  }
  return { segments, holders };
}

function $spot(key: NodeKey): Spot | undefined {
  let line: NodeKey | undefined;
  let block = $getNodeByKey(key);
  while (block) {
    if (line === undefined && $kindOf(block) !== "inline")
      line = block.getKey();
    const parent = parentOf(block);
    if (!parent) return undefined;
    if ($isZone(parent))
      return { zone: parent.getKey(), block: block.getKey(), line };
    block = parent;
  }
  return undefined;
}

const parentOf = (node: LexicalNode) => node.getParent() ?? undefined;

/**
 * The nodes that an update changed (`true`), and the ones that they are in
 * (`false`). Lexical writes the number of all the items after one that comes or
 * goes: that is no change.
 */
function touchedKeys(
  { dirtyElements, dirtyLeaves }: EditorUpdate,
  maps: [NodeMap, NodeMap],
) {
  const touched = new Map<NodeKey, boolean>();
  const touch = (key: NodeKey) => {
    const [was, now] = [maps[0].get(key), maps[1].get(key)];
    if (isSameNode(was, now)) return;
    touched.set(key, true);
    for (const map of maps)
      for (
        let parent = map.get(key)?.__parent;
        parent && !touched.has(parent);
        parent = map.get(parent)?.__parent
      )
        touched.set(parent, false);
  };
  // A state that was set whole (`setEditorState`) has no marks, or only the ones
  // of its own nodes if it was made from JSON.
  const root = maps[0].get("root");
  const first = $isElementNode(root) ? root.__first : null;
  const isWhole =
    (dirtyLeaves.size === 0 && dirtyElements.size <= 1) ||
    (first !== null &&
      !maps[1].has(first) &&
      !dirtyElements.has(first) &&
      !dirtyLeaves.has(first));
  if (isWhole)
    for (const key of new Set([...maps[0].keys(), ...maps[1].keys()]))
      touch(key);
  else {
    // Also the ones that Lexical has as `false`: a transform that writes a child
    // leaves its parent so, new or not.
    for (const key of dirtyElements.keys()) touch(key);
    for (const key of dirtyLeaves) touch(key);
  }
  return touched;
}

function isSameNode(
  was: LexicalNode | undefined,
  now: LexicalNode | undefined,
) {
  if (was === now) return true;
  // It is not enumerable.
  if (!was || !now || was.__state !== now.__state) return false;
  const { derived } = factsOf(now);
  const [a, b]: Record<string, unknown>[] = [{ ...was }, { ...now }];
  return Object.keys({ ...a, ...b }).every(
    (name) => a![name] === b![name] || derived.has(name.slice(2)),
  );
}

/**
 * Adds what is next to the blocks that changed and can change with them.
 *
 * - A line whose letters changed: they can go from one line to the other, as in
 *   a join with the first item of a list.
 * - The list after another one: whether it is one more list, or goes on with
 *   that one, is in its first line.
 */
function $grow(
  blocks: readonly [Map<NodeKey, Set<NodeKey>>, Map<NodeKey, Set<NodeKey>>],
  lines: ReadonlyMap<NodeKey, Spot>,
  maps: [NodeMap, NodeMap],
  $in: <T>(side: Side, $read: () => T) => T,
  $addBlock: (key: NodeKey) => void,
) {
  for (const side of SIDES)
    for (const set of [...blocks[side].values()])
      for (const key of [...set]) {
        const next = maps[side].get(key)?.__next;
        if (!next || set.has(next)) continue;
        const areLists = $in(
          side,
          () => $isGroup($getNodeByKey(key)) && $isGroup($getNodeByKey(next)),
        );
        if (areLists) $addBlock(next);
      }
  const rest = new Map(lines);
  for (let isMore = true; isMore; ) {
    isMore = false;
    for (const [key, { zone, block }] of rest) {
      const isNext = SIDES.some((side) => {
        const set = blocks[side].get(zone);
        const { __prev: prev, __next: next } = maps[side].get(block) ?? {};
        return set && [prev, next].some((other) => other && set.has(other));
      });
      if (!isNext) continue;
      $addBlock(key);
      rest.delete(key);
      isMore = true;
    }
  }
}

/**
 * The blocks of a set that are side by side, by the block before them, which
 * did not change: `""` at the start of the zone.
 */
function runsOf(map: NodeMap, set: ReadonlySet<NodeKey> = new Set()) {
  const runs = new Map<NodeKey, LexicalNode[]>();
  const seen = new Set<NodeKey>();
  for (const key of set) {
    if (seen.has(key)) continue;
    let node = map.get(key);
    while (node?.__prev && set.has(node.__prev)) node = map.get(node.__prev);
    if (!node) continue;
    const run: LexicalNode[] = [];
    runs.set(node.__prev ?? "", run);
    while (node && set.has(node.__key)) {
      run.push(node);
      seen.add(node.__key);
      node = node.__next === null ? undefined : map.get(node.__next);
    }
  }
  return runs;
}

/** How many lines are the same at the start and at the end. */
function trim(
  was: readonly Place[],
  now: readonly Place[],
  isClean: (key: NodeKey) => boolean,
) {
  const isSame = (a: Place | undefined, b: Place | undefined) =>
    a !== undefined &&
    a.key === b?.key &&
    !a.loose &&
    isClean(a.key) &&
    a.list?.level === b.list?.level &&
    a.list?.shared === b.list?.shared &&
    a.list?.isNew === b.list?.isNew &&
    (!a.list || !b.list || sameAttrs(a.list.props, b.list.props));
  const most = Math.min(was.length, now.length);
  let start = 0;
  while (start < most && isSame(was[start], now[start])) start++;
  let end = 0;
  while (end < most - start && isSame(was.at(-1 - end), now.at(-1 - end)))
    end++;
  return { start, end };
}
