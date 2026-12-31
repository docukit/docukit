import {
  $isElementNode,
  $isLineBreakNode,
  $isRootNode,
  $isTextNode,
  INTERNAL_isInlineContent,
  type ElementNode,
  type LexicalNode,
  type NodeKey,
} from "lexical";
import {
  $attrsOf,
  $wrapperAttrs,
  apart,
  NO_ATTRS,
  sameAttrs,
  without,
  type Attrs,
} from "./attrs.js";
import { OBJECT, withoutMarks } from "./marks.js";
import { $kindOf, factsOf } from "./structure.js";

/** The letters of a text node, or of any other node without children. */
export type Leaf = {
  key: NodeKey;
  text: string;
  attrs: Attrs;
  /** What other people changed in it and the editor does not show yet. */
  theirs?: readonly string[];
};

/** Where a line is in the editor, without what is in it. */
export type Place = {
  key: NodeKey;
  node: LexicalNode;
  /** The list that it is an item of. */
  list?: ListPlace;
  /** Inline nodes that are in a zone, without a block. */
  loose?: LexicalNode[];
};

/**
 * The list of a line, which is in `level` other ones. The first `shared` of all
 * of them are the ones of the line before, and `isNew` if the document would
 * take the next one for the same too (see `group`).
 */
type ListPlace = {
  props: Attrs;
  level: number;
  shared: number;
  isNew: boolean;
};

/** A list that a line is in, and whether a line before is an item of it. */
type OpenList = { list: ElementNode; isOwn: boolean };

/** A line of the editor. */
export type EditorLine = {
  key: NodeKey;
  attrs: Attrs;
  text: string;
  leaves: Leaf[];
  /** How many of the lists that it is in are the ones of the line before. */
  shared: number;
  /** It has no letters: a table, a horizontal rule (see `Attrs`). */
  isClosed: boolean;
  container: ElementNode | undefined;
  /** All of what is in an element, which has no lines (see `$isBare`). */
  isBare: boolean;
};

/** The props of a list, as each one of its lines has them (`g`). */
export const $listProps = (list: LexicalNode, sets: Set<string>): Attrs => ({
  type: list.getType(),
  ...$attrsOf(list, sets),
});

/** A node, or none, as the checks of Lexical take it. */
export type MaybeNode = Parameters<typeof $isElementNode>[0];

export const $isGroup = (node: MaybeNode): node is ElementNode =>
  $isElementNode(node) && $kindOf(node) === "group";

/** The places of the lines of some blocks side by side of a zone. */
export function $placesOf(
  blocks: readonly LexicalNode[],
  sets: Set<string>,
): Place[] {
  const places: Place[] = [];
  /** The lists of the line before, by level. */
  let last: OpenList[] = [];
  const propsOf = new Map<NodeKey, Attrs>();
  const $props = (list: ElementNode) => {
    let props = propsOf.get(list.getKey());
    if (!props) propsOf.set(list.getKey(), (props = $listProps(list, sets)));
    return props;
  };
  /** Adds the lines of the last one of some lists, each one in the one before. */
  const $addList = (lists: readonly ElementNode[]) => {
    const level = lists.length - 1;
    const list = lists[level]!;
    const props = $props(list);
    for (const item of list.getChildren()) {
      if (!$isNest(item)) {
        const other = lists.findIndex((own, i) => !last[i]?.list.is(own));
        const shared = other < 0 ? lists.length : other;
        const before = last[shared];
        const isNew =
          before !== undefined &&
          shared <= level &&
          (shared < level ||
            !before.isOwn ||
            sameAttrs($props(before.list), props));
        $add(item, { props, level, shared, isNew });
        last = lists.map((own, i) => ({
          list: own,
          isOwn: i === level || (i < shared && last[i]?.isOwn === true),
        }));
      }
      if ($isElementNode(item))
        for (const inner of item.getChildren().filter($isGroup))
          $addList([...lists, inner]);
    }
  };
  const $add = (node: LexicalNode, list?: Place["list"]) => {
    const key = node.getKey();
    // A command can put blocks in a line (a paste in code): they are lines of
    // their own, before or after it.
    const children =
      $isElementNode(node) && $kindOf(node) === "line"
        ? node.getChildren()
        : [];
    const first = Math.max(0, children.findIndex(INTERNAL_isInlineContent));
    const $addOthers = (nodes: readonly LexicalNode[]) => {
      for (const child of nodes)
        if (!INTERNAL_isInlineContent(child) && !(list && $isGroup(child)))
          $addBlock(child);
    };
    $addOthers(children.slice(0, first));
    places.push({ key, node, ...(list && { list }) });
    $addOthers(children.slice(first));
  };
  const $addBlock = (block: LexicalNode) => {
    if ($isGroup(block)) $addList([block]);
    else {
      last = [];
      $add(block);
    }
  };

  const before = blocks[0]?.getPreviousSibling() ?? null;
  if ($isGroup(before)) last = $lastLists(before);
  let loose: LexicalNode[] | undefined;
  for (const block of blocks) {
    if (!INTERNAL_isInlineContent(block)) {
      loose = undefined;
      $addBlock(block);
    } else if (loose) loose.push(block);
    else {
      loose = [block];
      last = [];
      places.push({ key: block.getKey(), node: block, loose });
    }
  }
  return places;
}

/** An item that is only there to have a list: it is not a line. */
export const $isNest = (item: MaybeNode) =>
  $isElementNode(item) &&
  !item.isEmpty() &&
  item.getChildren().every((child) => $isGroup(child));

/** The lists that the last line of `list` is in, by level. */
function $lastLists(list: ElementNode): OpenList[] {
  let item = list.getFirstChild();
  while ($isNest(item)) item = item?.getNextSibling() ?? null;
  const last = list.getLastChild();
  const inner = $isElementNode(last) ? last.getLastChild() : null;
  return [
    { list, isOwn: item !== null },
    ...($isGroup(inner) ? $lastLists(inner) : []),
  ];
}

/** The last line of a block, by the key of its node. */
export function $lastLineIn(block: LexicalNode): NodeKey {
  const list = $isGroup(block) ? $lastLists(block).at(-1)?.list : undefined;
  return (list?.getLastChild() ?? block).getKey();
}

/** What is in a line. */
export function $readPlace(place: Place, sets: Set<string>): EditorLine {
  const { key, node, list, loose } = place;
  const line: EditorLine = {
    key,
    attrs: NO_ATTRS,
    text: "",
    leaves: [],
    shared: list?.shared ?? 0,
    isClosed: false,
    container: undefined,
    isBare: false,
  };
  if (loose) $pushLeaves(loose, NO_ATTRS, line.leaves, sets);
  else if ($isElementNode(node) && $kindOf(node) !== "container") {
    $pushLeaves(node.getChildren(), NO_ATTRS, line.leaves, sets);
    line.attrs = $attrsOf(node, sets);
  } else if ($isElementNode(node)) {
    // What the container has is in its DocNode.
    line.isClosed = true;
    line.container = node;
    line.attrs = { c: true };
  } else {
    line.isClosed = true;
    line.attrs = { ...$attrsOf(node, sets), c: true };
  }
  for (const { text } of line.leaves) line.text += text;
  line.attrs = lineAttrs(line.attrs, line.text);
  if (list)
    line.attrs = {
      ...line.attrs,
      g: list.props,
      ...(list.level > 0 && { l: list.level }),
      ...(list.isNew && { s: list.shared }),
    };
  return line;
}

/** The letters of an element that has no lines (see `$isBare`). */
export function $readBare(element: ElementNode, sets: Set<string>): EditorLine {
  const line = $readPlace(
    { key: element.getKey(), node: element, loose: element.getChildren() },
    sets,
  );
  return { ...line, isBare: true };
}

/** The look that what is typed in a line without text gets. */
export const LOOK_OF_EMPTY = ["p:textFormat", "p:textStyle"];

/** The look of an empty line is of no use once it has text: Lexical writes it with each key. */
export const lineAttrs = (attrs: Attrs, text: string) =>
  text === "" ? attrs : without(attrs, (name) => LOOK_OF_EMPTY.includes(name));

/** Adds the letters of some inline nodes, which are in `around`. */
function $pushLeaves(
  nodes: readonly LexicalNode[],
  around: Attrs,
  leaves: Leaf[],
  sets: Set<string>,
) {
  /** The element before, if there is nothing between them. */
  let before: { attrs: Attrs; isApart: boolean } | undefined;
  for (const node of nodes) {
    if (!INTERNAL_isInlineContent(node)) continue;
    const key = node.getKey();
    if ($isElementNode(node)) {
      const attrs = $wrapperAttrs(node);
      // Two equal ones side by side which Lexical does not join.
      const isApart =
        before !== undefined &&
        !before.isApart &&
        !factsOf(node).isMerged &&
        sameAttrs(before.attrs, attrs);
      const count = leaves.length;
      const own = isApart ? apart(attrs, node.getType()) : attrs;
      $pushLeaves(node.getChildren(), { ...around, ...own }, leaves, sets);
      if (leaves.length > count) before = { attrs, isApart };
      // Without letters, it is one.
      else
        pushLeaf(leaves, key, OBJECT, around, {
          type: node.getType(),
          ...$attrsOf(node, sets),
        });
      continue;
    }
    before = undefined;
    const attrs = $attrsOf(node, sets);
    if ($isLineBreakNode(node)) pushLeaf(leaves, key, "\n", around, attrs);
    else if (!$isTextNode(node))
      pushLeaf(leaves, key, OBJECT, around, { type: node.getType(), ...attrs });
    else {
      const text = withoutMarks(node.getTextContent());
      const isPlain = node.getType() !== "text" || !/[\n\t]/.test(text);
      pushLeaf(
        leaves,
        key,
        text,
        around,
        isPlain ? attrs : { ...attrs, type: "text" },
      );
    }
  }
}

function pushLeaf(
  leaves: Leaf[],
  key: NodeKey,
  text: string,
  around: Attrs,
  own: Attrs,
) {
  if (text === "") return;
  let attrs = around === NO_ATTRS ? own : { ...around, ...own };
  const last = leaves.at(-1);
  // Two texts with the same that Lexical does not join are two (a mention).
  if (
    last &&
    isJoined(last.text) &&
    isJoined(text) &&
    sameAttrs(last.attrs, attrs)
  )
    attrs = { ...attrs, "+": true };
  leaves.push({ key, text, attrs });
}

/** Whether letters with the same would be one node (see `specsOf`). */
const isJoined = (text: string) =>
  text !== "\n" && text !== "\t" && text !== OBJECT;

/** The zone that a node is in: the root, or a container. */
export function $isZone(node: LexicalNode) {
  return $isRootNode(node) || $kindOf(node) === "container";
}
