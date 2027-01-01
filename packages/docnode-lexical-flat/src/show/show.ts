import { _INTERNAL_letterCodeAt as letterCodeAt } from "@docukit/docnode/internal";
import {
  $getNodeByKey,
  $isElementNode,
  type ElementNode,
  type LexicalNode,
  type NodeKey,
} from "lexical";
import { jsonOf, NO_ATTRS, sameAttrs, type Attrs } from "../attrs.js";
import type { Binding } from "../binding.js";
import type { Holder } from "../config.js";
import {
  holderIn,
  isBareIn,
  isInDocument,
  readLetters,
  readLines,
  type DocLine,
} from "../docLines.js";
import {
  $isGroup,
  $listProps,
  lineAttrs,
  type MaybeNode,
} from "../editorLines.js";
import { changesLines, isStart, pieceEnd, pieceStart } from "../marks.js";
import { isRangeKey } from "../ranges.js";
import { $spansIn, shownAttrs } from "../spans.js";
import { Dirt, type Part } from "./dirt.js";
import {
  $areShown,
  $create,
  $hasAttrs,
  $place,
  $setAttrs,
  $setChildren,
  $showSpecs,
  $specsOf,
} from "./nodes.js";

/** The letters of a line, or of a container without lines (see `readLetters`). */
type Letters = Pick<DocLine, "text" | "runs"> & Partial<DocLine>;

/** A line that the editor has to show, and whether it changed. */
type Wanted = { line: DocLine; isDirty: boolean };

/**
 * Blocks side by side of a zone, which some lines are now. The ones at its
 * sides did not change, and they are not lists: lines side by side make lists.
 */
type Region = {
  element: ElementNode;
  left: LexicalNode | undefined;
  right: LexicalNode | undefined;
  lines: Wanted[];
};

/** What the editor has to show, once the document changed. */
type Plan = {
  /** Lines where only letters changed. */
  letters: { element: ElementNode; line: Letters }[];
  regions: Region[];
  /** Containers and the root, whose props changed. */
  holders: { node: LexicalNode; attrs: Attrs }[];
  /** The line where the user composes, and what waits until that is done. */
  composed: NodeKey | undefined;
  rest: Dirt;
};

/** Some lines as blocks: a line, or a list of items, each one a line or a list. */
type Block = Wanted | List;
type List = { props: Attrs; items: Block[]; isOwn: boolean };

/** The props of a container, or of the root (see `Attrs`). */
function holderAttrs({ additionalState }: Holder): Attrs {
  const attrs: Record<string, unknown> = {};
  for (const key of additionalState.keys())
    if (!isRangeKey(key)) attrs[key] = additionalState.get(key);
  return attrs;
}

const typeOf = (attrs: Attrs) =>
  typeof attrs.type === "string" ? attrs.type : "paragraph";

/** The lines of a part of a text that this app can show (see `Binding.has`). */
const linesIn = (binding: Binding, holder: Holder, from: number, to: number) =>
  readLines(binding, holder, from, to).filter(({ container, attrs }) => {
    const list = binding.listOf(attrs);
    return (
      binding.has(typeOf(container ? holderAttrs(container) : attrs)) &&
      (!list || binding.has(typeOf(list)))
    );
  });

/** What to show again of what changed. */
export function $planOf(dirt: Dirt, binding: Binding): Plan {
  const plan: Plan = {
    letters: [],
    regions: [],
    holders: [],
    composed: binding.$composed(),
    rest: new Dirt(binding),
  };
  for (const { id } of dirt.holders) {
    const holder = holderIn(binding, id);
    if (!holder) continue;
    const node = binding.$elementOf(holder);
    if (!node) continue;
    const attrs = shownAttrs(holderAttrs(holder), holder, binding);
    if (holder === binding.root || node.getType() === typeOf(attrs))
      plan.holders.push({ node, attrs });
    // Its line is another node.
    else dirt.addLine(holder.state.l.get());
  }
  const all: Part = { from: 0, to: Infinity, hasMarks: true };
  for (const own of new Set([...dirt.whole, ...dirt.parts.keys()])) {
    const holder = holderIn(binding, own.id);
    if (!holder) continue;
    const element = binding.$elementOf(holder);
    // One that is new is shown with the line that it is in.
    if (!element?.isAttached() || !$isElementNode(element)) continue;
    if (!isInDocument(binding, holder)) continue;
    if (isBareIn(binding, holder)) {
      if (element.getKey() === plan.composed) plan.rest.whole.add(holder);
      else plan.letters.push({ element, line: readLetters(binding, holder) });
    } else {
      // It could be shown without lines until now.
      const isWhole = dirt.whole.has(own) || holder.state.i.get();
      const parts = isWhole ? [all] : (dirt.parts.get(own) ?? []);
      const { length } = plan.regions;
      $planZone(holder, element, parts, plan, binding);
      if (holder === binding.root || plan.regions.length === length) continue;
      for (const { node, holder: cell } of $spansIn(element, binding)) {
        const attrs = shownAttrs(holderAttrs(cell), cell, binding);
        if (node.getType() === typeOf(attrs))
          plan.holders.push({ node, attrs });
      }
    }
  }
  return plan;
}

function $planZone(
  holder: Holder,
  element: ElementNode,
  parts: readonly Part[],
  plan: Plan,
  binding: Binding,
) {
  const text = holder.state.t;
  const { length } = text;
  /** The parts, as pieces of the text. */
  const dirty = parts
    .map(({ from, to, hasMarks, isEdited }) => ({
      hasMarks: hasMarks || (isEdited && changesLines(text, from, to)),
      from: pieceStart(text, Math.max(0, Math.min(from, length) - 1)),
      to:
        to >= length
          ? length
          : isStart(letterCodeAt(text, to))
            ? to
            : pieceEnd(text, to),
    }))
    .sort((a, b) => a.from - b.from);
  const isDirty = (line: DocLine) =>
    dirty.some(({ from, to }) => line.from < to && line.to > from);
  const isMoved = (line: DocLine) =>
    dirty.some(
      ({ from, to, hasMarks }) => hasMarks && line.from < to && line.to > from,
    );
  /** The node of a piece that is one line that the editor has. */
  const $shownAt = (from: number, to: number) => {
    const [line, other] = readLines(binding, holder, from, to);
    if (!line?.start || !line.end || other) return undefined;
    const node = binding.$nodeOf(line.name);
    return node?.isAttached() ? { line, node } : undefined;
  };
  /** A block at a side of a region: it did not change, and it is no list. */
  const $sideAt = (from: number, to: number) => {
    const shown = $shownAt(from, to);
    return shown &&
      !binding.listOf(shown.line.attrs) &&
      !isDirty(shown.line) &&
      element.is(shown.node.getParent())
      ? shown.node
      : undefined;
  };
  // Where the last region ends: the piece there did not change.
  let done = -1;
  for (const { from, to, hasMarks } of dirty) {
    if (from < done) continue;
    let start = from;
    // Only letters changed: the lines are the ones that were there.
    while (!hasMarks && start < to) {
      const next = pieceEnd(text, start);
      const shown = $shownAt(start, next);
      if (!shown || shown.line.attrs.c || !$isElementNode(shown.node)) break;
      const { attrs, text: letters } = shown.line;
      if (shown.node.getType() !== typeOf(attrs)) break;
      // One that is empty now shows the look of an empty line too.
      if (letters === "") break;
      if (shown.node.getKey() !== plan.composed)
        plan.letters.push({ element: shown.node, line: shown.line });
      else plan.rest.addLine(shown.line.name, false);
      start = next;
    }
    if (from < start && start === to) continue;
    let left: LexicalNode | undefined;
    while (start > 0 && !left) {
      const before = pieceStart(text, start - 1);
      left = $sideAt(before, start);
      if (!left) start = before;
    }
    let right: LexicalNode | undefined;
    done = to;
    while (done < length && !right) {
      const next = pieceEnd(text, done);
      right = $sideAt(done, next);
      if (!right) done = next;
    }
    const found = linesIn(binding, holder, start, done);
    /** The line where the user composes, or the container that has it. */
    const composed = $composedIn(element, left, right, plan, binding);
    if (composed) {
      const line = found.find(({ name }) =>
        binding.$nodeOf(name)?.is(composed),
      );
      // Its node would go, or be another line: it all waits, or the editor would
      // show some letters twice.
      if (!line || isMoved(line)) {
        plan.rest.add(holder, { from: start, to: done, hasMarks: true });
        continue;
      }
    }
    const lines = found.map((line) => {
      const isWaiting =
        plan.composed !== undefined &&
        binding.keys.get(line.name) === plan.composed;
      if (isWaiting) plan.rest.addLine(line.name, false);
      return { line, isDirty: !isWaiting && isDirty(line) };
    });
    plan.regions.push({ element, left, right, lines });
  }
}

/** The line of a region that is the one where the user composes, or has it. */
function $composedIn(
  element: ElementNode,
  left: LexicalNode | undefined,
  right: LexicalNode | undefined,
  { composed }: Plan,
  binding: Binding,
) {
  let node = composed === undefined ? null : $getNodeByKey(composed);
  let line: LexicalNode | undefined;
  while (node && !element.is(node.getParent())) {
    if (binding.names.has(node.getKey())) line = node;
    node = node.getParent();
  }
  if (
    !node ||
    (left && !left.isBefore(node)) ||
    (right && !node.isBefore(right))
  )
    return undefined;
  return binding.names.has(node.getKey()) ? node : line;
}

/**
 * Some lines as blocks (see `Block`). A line goes on with the lists of the one
 * before (see `ListPlace`). A list has the props of its lines: until there is
 * one, the ones of the list in it.
 */
function group(lines: readonly Wanted[], binding: Binding): Block[] {
  const blocks: Block[] = [];
  /** The lists that the last line is in, by level. */
  const open: List[] = [];
  for (const wanted of lines) {
    const { l: level, s: newAt } = wanted.line.attrs;
    const props = binding.listOf(wanted.line.attrs);
    if (!props) {
      open.length = 0;
      blocks.push(wanted);
      continue;
    }
    const depth = typeof level === "number" ? Math.min(level, 100) : 0;
    const most = typeof newAt === "number" ? newAt : depth + 1;
    open.length = Math.max(0, Math.min(open.length, depth + 1, most));
    const last = open[depth];
    if (last && !last.isOwn) {
      last.props = props;
      last.isOwn = true;
    } else if (last && !sameAttrs(last.props, props)) open.length = depth;
    while (open.length <= depth) {
      const isOwn = open.length === depth;
      const list: List = { props, items: [], isOwn };
      (open.at(-1)?.items ?? blocks).push(list);
      open.push(list);
    }
    open.at(-1)?.items.push(wanted);
  }
  return blocks;
}

/**
 * Whether the editor shows all of a plan, as it does after most local edits.
 * Then it notes which letters they are.
 */
export function $isPlanShown(plan: Plan, binding: Binding) {
  const isShown = $isShown(plan, binding);
  if (!isShown) return false;
  for (const { element, line } of plan.letters) note(element, line, binding);
  for (const { lines } of plan.regions)
    for (const { line, isDirty } of lines) {
      const node = isDirty && binding.$nodeOf(line.name);
      if (node) note(node, line, binding);
    }
  return true;
}

/** Keeps the ids of the letters that a node shows (see `Binding.shown`). */
function note(node: LexicalNode, line: Letters, binding: Binding) {
  const { name, start, end, text, runs, container } = line;
  const isContainer = container !== undefined;
  (name === undefined ? binding.bare : binding.shown).set(node.getKey(), {
    ...{ start, end, text, runs, isContainer },
  });
  if (name !== undefined && !isContainer) binding.bare.delete(node.getKey());
}

function $isShown(plan: Plan, binding: Binding) {
  return (
    plan.holders.every(({ node, attrs }) => $hasAttrs(node, attrs, binding)) &&
    plan.letters.every(({ element, line }) =>
      $hasLetters(element, line, binding),
    ) &&
    plan.regions.every((region) => $isRegionShown(region, binding))
  );
}

const $hasLetters = (
  element: ElementNode,
  { text, runs }: Letters,
  binding: Binding,
) =>
  $areShown(
    element.getChildren(),
    $specsOf(binding.ranges.chunksOf(text, runs), binding),
    binding,
  );

function $isRegionShown(
  { element, left, right, lines }: Region,
  binding: Binding,
) {
  const blocks = group(lines, binding);
  const nodes: LexicalNode[] = [];
  let node = left ? left.getNextSibling() : element.getFirstChild();
  for (; node && !node.is(right ?? null); node = node.getNextSibling())
    nodes.push(node);
  return (
    $areBlocks(blocks, nodes, binding) &&
    lines.every(
      ({ line, isDirty }) =>
        !isDirty || $isLineShown(line, binding.$nodeOf(line.name), binding),
    )
  );
}

function $isLineShown(
  line: DocLine,
  node: LexicalNode | undefined,
  binding: Binding,
) {
  if (!node) return false;
  if (line.container)
    return node.getType() === typeOf(holderAttrs(line.container));
  return (
    node.getType() === typeOf(line.attrs) &&
    $hasAttrs(node, lineAttrs(line.attrs, line.text), binding) &&
    (!$isElementNode(node) || $hasLetters(node, line, binding))
  );
}

const $areBlocks = (
  blocks: readonly Block[],
  nodes: readonly LexicalNode[],
  binding: Binding,
): boolean =>
  blocks.length === nodes.length &&
  blocks.every((block, index) => $isBlock(block, nodes[index]!, binding));

/** Whether a node is a line, or a list with the same lines. */
function $isBlock(block: Block, node: LexicalNode, binding: Binding): boolean {
  if ("line" in block)
    return binding.$nodeOf(block.line.name)?.is(node) ?? false;
  if (!$isGroup(node)) return false;
  const items = node.getChildren();
  return (
    $hasListProps(node, block.props, binding) &&
    items.length === block.items.length &&
    $isNumbered(node) &&
    block.items.every((item, index) =>
      "line" in item
        ? $isBlock(item, items[index]!, binding)
        : $areBlocks([item], $listsIn(items[index]!, binding), binding),
    )
  );
}

const $hasListProps = (list: LexicalNode, props: Attrs, binding: Binding) =>
  sameAttrs($listProps(list, binding.sets), {
    type: list.getType(),
    ...binding.known(props, list.getType()),
  });

/** The list in an item that is only there to have it. */
const $listsIn = (item: LexicalNode, binding: Binding): LexicalNode[] =>
  $isElementNode(item) && $hasAttrs(item, NO_ATTRS, binding)
    ? item.getChildren()
    : [];

/** An item with one list and nothing else, as `Show` makes them. */
const $isNest = (item: LexicalNode) =>
  $isElementNode(item) &&
  item.getChildrenSize() === 1 &&
  $isGroup(item.getFirstChild());

/** Shows a plan. */
export function $showPlan(plan: Plan, binding: Binding) {
  for (const { node, attrs } of plan.holders) $setAttrs(node, attrs, binding);
  for (const { element, line } of plan.letters)
    $showLetters(element, line, binding);
  const show = new Show(binding);
  for (const region of plan.regions) show.$region(region);
}

/** Shows all of the document in an empty editor. */
export function $showDocument(root: ElementNode, binding: Binding) {
  $setAttrs(root, holderAttrs(binding.root), binding);
  new Show(binding).$zone(binding.root, root);
}

function $showLetters(element: ElementNode, line: Letters, binding: Binding) {
  const { text, runs } = line;
  note(element, line, binding);
  const specs = $specsOf(binding.ranges.chunksOf(text, runs), binding);
  if (!$areShown(element.getChildren(), specs, binding))
    $showSpecs(element, specs, binding);
}

/** An update of the editor that shows some lines. */
class Show {
  /** The lists and items that have their place already. */
  private readonly _used = new Set<NodeKey>();

  constructor(private readonly _binding: Binding) {}

  $region({ element, left, right, lines }: Region) {
    $place(element, left, right, this._$nodesOf(lines));
  }

  /** All of what is in a zone. */
  $zone(holder: Holder, element: ElementNode) {
    const { _binding: binding } = this;
    if (isBareIn(binding, holder))
      return $showLetters(element, readLetters(binding, holder), binding);
    const lines = linesIn(binding, holder, 0, holder.state.t.length);
    const wanted = lines.map((line) => ({ line, isDirty: true }));
    $setChildren(element, this._$nodesOf(wanted));
  }

  private _$nodesOf(lines: readonly Wanted[]) {
    // The nodes first: a list is the one that its items are in.
    const nodes = new Map<DocLine, LexicalNode>();
    for (const wanted of lines) nodes.set(wanted.line, this._$node(wanted));
    return group(lines, this._binding).map((block) =>
      this._$block(block, nodes),
    );
  }

  /** The node of a line: the one that it has, if it can be. */
  private _$node({ line, isDirty }: Wanted): LexicalNode {
    const { _binding: binding } = this;
    const { name, container, text } = line;
    const found = binding.$nodeOf(name);
    if (found && !isDirty) return found;
    const attrs = container
      ? shownAttrs(holderAttrs(container), container, binding)
      : line.attrs;
    const type = typeOf(attrs);
    const isElement = container !== undefined || !attrs.c;
    if (found?.getType() === type) {
      if (container || !$isElementNode(found)) note(found, line, binding);
      if (container) return found;
      // The letters first: a node with text does not say the look of an empty
      // line (see `lineAttrs`).
      if ($isElementNode(found)) $showLetters(found, line, binding);
      $setAttrs(found, lineAttrs(attrs, text), binding);
      return found;
    }
    const json = jsonOf(lineAttrs(attrs, text), type);
    if (isElement) json.children = [];
    const node = $create(json, lineAttrs(attrs, text), binding);
    binding.bind(name, node.getKey());
    note(node, line, binding);
    if (container && $isElementNode(node)) this.$zone(container, node);
    else if ($isElementNode(node)) $showLetters(node, line, binding);
    return node;
  }

  private _$block(
    block: Block,
    nodes: ReadonlyMap<DocLine, LexicalNode>,
  ): LexicalNode {
    if ("line" in block) return nodes.get(block.line)!;
    const { _binding: binding, _used: used } = this;
    const { props, items } = block;
    // The list that they are in, if it is free.
    const parents = items.flatMap((item) =>
      "line" in item ? (nodes.get(item.line)?.getParent() ?? []) : [],
    );
    const free = parents.find(
      (parent) =>
        $isGroup(parent) &&
        !used.has(parent.getKey()) &&
        $hasListProps(parent, props, binding),
    );
    const json = { ...jsonOf(props, typeOf(props)), children: [] };
    const list = free ?? $create(json, props, binding);
    // The ones around it too: a list cannot go inside itself.
    for (const node of [list, ...list.getParents()]) used.add(node.getKey());
    if (!$isGroup(list)) return list;
    const nests = list.getChildren().filter($isNest);
    $setChildren(
      list,
      items.map((item) => {
        const node = this._$block(item, nodes);
        return "line" in item
          ? node
          : this._$nest(node, typeOfItems(item), nests);
      }),
    );
    $number(list);
    return list;
  }

  /** The item that a list inside another one is in. */
  private _$nest(list: LexicalNode, type: string, nests: LexicalNode[]) {
    const { _binding: binding, _used: used } = this;
    const isFree = (node: MaybeNode) =>
      $isElementNode(node) && !used.has(node.getKey()) && $isNest(node);
    const parent = list.getParent();
    const item =
      (isFree(parent) ? parent : nests.find(isFree)) ??
      $create({ type, children: [] }, NO_ATTRS, binding);
    used.add(item.getKey());
    if ($isElementNode(item)) $setChildren(item, [list]);
    $setAttrs(item, NO_ATTRS, binding);
    return item;
  }
}

/** The type of the lines of a list. */
function typeOfItems(block: Block): string {
  if ("line" in block) return typeOf(block.line.attrs);
  return typeOfItems(block.items[0]!);
}

// The number of an item is a prop that the list works out (`derived`). An item
// that only has a list has the one of the next.

type Numbered = LexicalNode & {
  getValue(): number;
  setValue(value: number): unknown;
};

const hasNumber = (node: LexicalNode): node is Numbered =>
  "getValue" in node && "setValue" in node;

const hasStart = (
  node: LexicalNode,
): node is LexicalNode & { getStart(): number } => "getStart" in node;

function $numbersOf(list: ElementNode) {
  let number = hasStart(list) ? list.getStart() : 1;
  return list
    .getChildren()
    .filter(hasNumber)
    .map((item) => [item, $isNest(item) ? number : number++] as const);
}

const $isNumbered = (list: ElementNode) =>
  $numbersOf(list).every(([item, number]) => item.getValue() === number);

function $number(list: ElementNode) {
  for (const [item, number] of $numbersOf(list))
    if (item.getValue() !== number) item.setValue(number);
}
