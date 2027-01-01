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
import { sameEnds } from "../align.js";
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

/** Something of both states of an update: before, and now. */
type Both<T> = readonly [was: T, now: T];

/**
 * What an update changed. Lexical marks each node that it writes, and it writes
 * the ones next to a node that comes or goes: so a block that it did not mark is
 * where it was. Only the blocks that changed are read, and the ones between two
 * that did not are compared with the ones that were there (a `Segment`).
 */
export function $changesOf(update: EditorUpdate, sets: Set<string>): Changes {
  const { editor, prevState, state } = update;
  const maps: Both<NodeMap> = [prevState._nodeMap, state._nodeMap];
  const $both = <T>($read: (side: 0 | 1) => T): Both<T> => [
    prevState.read(() => $read(0), { editor }),
    $read(1),
  ];

  const holders = new Set<NodeKey>();
  /** The blocks that changed place, or are new, by zone. */
  const blocks = new Map<NodeKey, Both<Set<NodeKey>>>();
  /** The lines where only what is in them changed, and their zones. */
  const lines = new Map<NodeKey, NodeKey>();
  const zones = new Set<NodeKey>();

  const $spotsOf = (key: NodeKey) => {
    const spots = $both(() => $spot(key));
    for (const spot of spots) if (spot) zones.add(spot.zone);
    return spots;
  };
  /** Adds the block of a node, where it was and where it is. */
  const $addBlock = (first: NodeKey) => {
    const keys = [first];
    for (const key of keys) {
      const spots = $spotsOf(key);
      for (const side of [0, 1] as const) {
        const spot = spots[side];
        if (!spot) continue;
        const both = blocks.get(spot.zone) ?? [new Set(), new Set()];
        blocks.set(spot.zone, both);
        if (both[side].has(spot.block)) continue;
        both[side].add(spot.block);
        keys.push(spot.block);
      }
    }
  };

  const touched = touchedKeys(update, maps);
  for (const [key, isOwn] of touched) {
    if (!isOwn) continue;
    if (key === "root") {
      holders.add(key);
      continue;
    }
    const [was, now] = [maps[0].get(key), maps[1].get(key)];
    const kinds = $both(() => {
      const node = $getNodeByKey(key);
      return node && $kindOf(node);
    });
    const kind = kinds[1] ?? kinds[0];
    if (now && kind === "container") holders.add(key);
    const isPlaced =
      was !== undefined &&
      was.__parent === now?.__parent &&
      was.__prev === now.__prev &&
      was.__next === now.__next &&
      was.__type === now.__type;
    // An item that only has a list is no line, whatever Lexical writes in it.
    const areNests = $both(() => $isNest($getNodeByKey(key)));
    if (isPlaced && !areNests.includes(false)) continue;
    const isLine = isPlaced && kind !== "group" && !areNests.includes(true);
    const [before, after] = $spotsOf(key);
    if (isLine && kind === "container") zones.add(key);
    else if (kind !== "inline" && !isLine) $addBlock(key);
    else if (after?.line && before?.line === after.line)
      lines.set(after.line, after.zone);
    else
      for (const spot of [before, after])
        if (spot) $addBlock(spot.line ?? spot.block);
  }
  // Letters can go from a line to the one next to it, as in a join with the first
  // item of a list.
  for (const [key, zone] of lines) if (blocks.has(zone)) $addBlock(key);
  // The list after another one: whether it is one more list, or goes on with that
  // one, is in its first line.
  for (const both of blocks.values())
    for (const side of [0, 1] as const)
      for (const key of both[side]) {
        const next = maps[side].get(key)?.__next;
        if (
          $isGroup(maps[side].get(key)) &&
          next &&
          $isGroup(maps[side].get(next))
        )
          $addBlock(next);
      }

  const segments: Segment[] = [];
  const add = (
    zone: NodeKey,
    [was, now]: Both<EditorLine[]>,
    isInPlace = false,
    left?: NodeKey,
  ) => {
    if (was.length + now.length > 0)
      segments.push({ zone, left, isInPlace, was, now });
  };
  const $read = (places: readonly Place[]) =>
    places.map((place) => $readPlace(place, sets));
  /** The zones that are read whole. */
  const whole = new Set<NodeKey>();
  // An element without lines (see `$isBare`), or that was one.
  for (const zone of zones) {
    if (zone === "root") continue;
    const $isBareNow = () => {
      const node = $getNodeByKey(zone);
      return $isElementNode(node) && $isBare(node);
    };
    if (!$both($isBareNow).includes(true)) continue;
    whole.add(zone);
    add(
      zone,
      $both(() => {
        const node = $getNodeByKey(zone);
        if (!$isElementNode(node)) return [];
        if ($isBare(node)) return [$readBare(node, sets)];
        return $read($placesOf(node.getChildren(), sets));
      }),
    );
  }
  for (const [zone, both] of blocks) {
    if (whole.has(zone)) continue;
    const runs = [runsOf(maps[0], both[0]), runsOf(maps[1], both[1])] as const;
    for (const at of new Set([...runs[0].keys(), ...runs[1].keys()])) {
      const places = $both((side) => $placesOf(runs[side].get(at) ?? [], sets));
      const { start, end } = trim(...places, (key) => !touched.has(key));
      const before = at === "" ? null : $getNodeByKey(at);
      add(
        zone,
        $both((side) =>
          $read(places[side].slice(start, places[side].length - end)),
        ),
        false,
        places[0][start - 1]?.key ?? (before ? $lastLineIn(before) : undefined),
      );
    }
  }
  for (const [key, zone] of lines)
    if (!whole.has(zone) && !blocks.has(zone))
      add(
        zone,
        $both(() => $read($placesOf([$getNodeByKey(key)!], sets))),
        true,
      );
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
  maps: Both<NodeMap>,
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
 * The blocks of a set that are side by side, by the block before them, which
 * did not change: `""` at the start of the zone.
 */
function runsOf(map: NodeMap, set: ReadonlySet<NodeKey>) {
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
  return sameEnds(was.length, now.length, (i, j) => isSame(was[i], now[j]));
}
