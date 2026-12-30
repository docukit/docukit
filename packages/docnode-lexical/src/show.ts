import type { Doc, DocNode } from "@docukit/docnode";
import {
  _INTERNAL_letterId as letterId,
  _INTERNAL_letterRuns as letterRuns,
} from "@docukit/docnode/internal";
import {
  $getNodeByKey,
  $getRoot,
  $isElementNode,
  $isRootOrShadowRoot,
  $parseSerializedNode,
  ElementNode,
  type LexicalNode,
} from "lexical";

import {
  $inlineChildren,
  $inlineOf,
  $lineOfElement,
  $lineOfRuns,
  isEqualInline,
  isEqualLine,
  jsonOf,
  type Inline,
} from "./letters.js";
import {
  $createLexicalNode,
  $updateProps,
  LexicalDocNode,
} from "./lexicalDocNode.js";
import { longestIncreasing } from "./order.js";
import { isJsonObject } from "./props.js";
import type { Range, Says } from "./says.js";
import type { KeyBinding } from "./types.js";
import { $shownType, $textsOf, $viewChildren, $viewParent } from "./view.js";

/** What the binding of an editor and a document keeps. */
export type Binding = {
  doc: Doc;
  keyBinding: KeyBinding;
  says: Says;
  /**
   * The props that a class of this app does not know, as `type|name`: a newer
   * version of the app wrote them. An edit does not remove them.
   */
  ignored: Set<string>;
  /** The id of the line that shows the letters of each absorbed block. */
  shownIn: Map<string, string>;
};

/** Letters of a line that have ids one after the other. */
export type TextRange = Range & { text: string };

/** The letters of the line of `docNode`, in order. */
export const $lettersOf = (docNode: DocNode): TextRange[] =>
  $textsOf(docNode).flatMap(textRangesOf);

export const textRangesOf = (docNode: DocNode) =>
  letterRuns(docNode, "t").map(({ session, clock, text }) => ({
    session,
    start: clock,
    end: clock + text.length,
    text,
  }));

/** What the document has in the line of `docNode`, as the editor shows it. */
export function $lineOfDoc(
  docNode: DocNode,
  { says, ignored, shownIn }: Binding,
) {
  const texts = $textsOf(docNode);
  for (const { id } of texts)
    if (id !== docNode.id) shownIn.set(id, docNode.id);
  return $lineOfRuns(says.runsOf(texts.flatMap(textRangesOf)), ignored);
}

/** The nodes that have any of the letters of `ranges`. */
export function nodesWith(ranges: Range[], doc: Doc) {
  const nodes = new Set<DocNode>();
  for (const { session, start, end } of ranges)
    for (let clock = start; clock < end; ) {
      const node = doc.getLetterById(letterId(session, clock))?.node;
      // What an open say has comes with its letters.
      if (!node && end === Infinity) break;
      const at = clock++;
      if (!node) continue;
      nodes.add(node);
      const run = textRangesOf(node).find(
        (each) => each.session === session && each.start <= at && at < each.end,
      );
      if (run) clock = run.end;
    }
  return nodes;
}

/**
 * Gives the element of `docNode` the letters that the document has in it.
 * Returns whether it had others.
 */
export function $showLetters(
  docNode: DocNode,
  element: ElementNode,
  binding: Binding,
) {
  if ($isLetterShown(docNode, element, binding)) return false;
  $showLine(element, $lineOfDoc(docNode, binding), binding.ignored);
  return true;
}

/** Whether the element of `docNode` has its letters, before the blocks. */
export function $isLetterShown(
  docNode: DocNode,
  element: ElementNode,
  binding: Binding,
) {
  const inlines = $inlineChildren(element);
  return (
    (inlines.at(-1)?.getIndexWithinParent() ?? -1) === inlines.length - 1 &&
    isEqualLine($lineOfElement(element), $lineOfDoc(docNode, binding))
  );
}

/** Shows `line` in `element`, with the nodes that it has already. */
function $showLine(element: ElementNode, line: Inline[], ignored: Set<string>) {
  const shown = $inlineChildren(element);
  const inlines = shown.map($inlineOf);
  let start = 0;
  let end = 0;
  const isShown = (at: number, inline: Inline | undefined) =>
    inline !== undefined && isEqualInline(inlines[at]!, inline);
  while (start < shown.length && isShown(start, line[start])) start++;
  while (
    end < Math.min(shown.length, line.length) - start &&
    isShown(shown.length - 1 - end, line[line.length - 1 - end])
  )
    end++;

  let next = start;
  const last = shown.length - end;
  const nodes = line.map((inline, i) => {
    if (i < start) return shown[i]!;
    if (i >= line.length - end) return shown[last + i - line.length + end]!;
    let same = next;
    while (same < last && !isShown(same, inline)) same++;
    if (same < last) {
      next = same + 1;
      return shown[same]!;
    }
    const node = shown[next];
    if (next < last && node && inlines[next]!.type === inline.type) next++;
    else return $createInline(inline, ignored);
    $updateInline(node, inline, ignored);
    return node;
  });

  const stays = new Set(nodes.map((node) => node.getKey()));
  for (const node of shown)
    if (!stays.has(node.getKey())) placing.remove.call(node, true);
  let before: LexicalNode | undefined;
  for (const node of nodes) {
    $placeAfter(element, before, node);
    before = node;
  }
}

function $createInline(inline: Inline, ignored: Set<string>) {
  const node = $parseSerializedNode(jsonOf(inline));
  $findIgnored(node, inline, ignored);
  if (inline.children && $isElementNode(node))
    placing.append.call(
      node,
      ...inline.children.map((child) => $createInline(child, ignored)),
    );
  return node;
}

function $updateInline(
  node: LexicalNode,
  inline: Inline,
  ignored: Set<string>,
) {
  if ($updateProps(node, jsonOf(inline))) $findIgnored(node, inline, ignored);
  if (inline.children && $isElementNode(node))
    $showLine(node, inline.children, ignored);
}

/** Finds the props that a node was given and does not have (see `Binding`). */
function $findIgnored(
  node: LexicalNode,
  { type, attrs }: Inline,
  ignored: Set<string>,
) {
  const names = Object.keys(attrs).filter((name) => !/^[+:@]/.test(name));
  if (names.length === 0) return;
  // The JSON of an old version of a node has its old NodeState.
  const { attrs: known } = $inlineOf(node.getLatest());
  for (const name of names) {
    const value = attrs[name];
    if (!(name in known)) ignored.add(`${type}|${name}`);
    else if (name.startsWith("<") && isJsonObject(value))
      for (const key of Object.keys(value))
        if (!isJsonObject(known[name]) || !(key in known[name]))
          ignored.add(`${type}|${key}`);
  }
}

/** Puts `node` right after `before` in `element`, or first, if it is not. */
function $placeAfter(
  element: ElementNode,
  before: LexicalNode | undefined,
  node: LexicalNode,
) {
  const first = before ? before.getNextSibling() : element.getFirstChild();
  if (first?.is(node)) return;
  if (before) placing.insertAfter.call(before, node);
  else if (first) placing.insertBefore.call(first, node);
  else placing.append.call(element, node);
}

/** Shows the letters and the children of each of `docNodes`. */
export function $showElements(docNodes: Iterable<DocNode>, binding: Binding) {
  const { keyBinding } = binding;
  const $depth = (docNode: DocNode): number => {
    const parent = $viewParent(docNode);
    return parent ? $depth(parent) + 1 : 0;
  };
  // From the top down: what an element gets is not above it any more.
  const sorted = [...docNodes]
    .map((docNode) => ({ docNode, depth: $depth(docNode) }))
    .sort((a, b) => a.depth - b.depth);
  const $elementOf = (docNode: DocNode) =>
    docNode === docNode.doc.root
      ? $getRoot()
      : $lexicalNodeOf(docNode, keyBinding);
  const left: [LexicalNode, ElementNode][] = [];
  for (const { docNode } of sorted) {
    const element = $elementOf(docNode);
    if (!$isElementNode(element)) continue;
    $showLetters(docNode, element, binding);
    for (const node of $showChildren(docNode, element, binding))
      left.push([node, element]);
  }
  // The ones that no element got: deleted, or a block that is absorbed.
  for (const [node, element] of left)
    if (node.getParent()?.is(element)) placing.remove.call(node);
  for (const { docNode } of sorted) {
    const element = $elementOf(docNode);
    if ($isElementNode(element) && element.isEmpty() && $cannotBeEmpty(element))
      element.remove();
  }
}

/**
 * Gives the element of `docNode` the children that the document shows in it
 * (see `$viewChildren`), each with the type that it has there. One without a
 * Lexical node gets one, with its children. Only the ones that are not in
 * their order move. The ones that the document does not show in it stay, and
 * are returned: they can go to another element.
 */
export function $showChildren(
  docNode: DocNode,
  element: ElementNode,
  binding: Binding,
): LexicalNode[] {
  const { keyBinding } = binding;
  const children = $viewChildren(docNode);
  // The ones at the start and at the end that are shown already stay: in a
  // long document, most of them.
  const isShown = (child: DocNode | undefined, node: LexicalNode) =>
    child?.is(LexicalDocNode) &&
    keyBinding.docNodeIdToLexicalKey.get(child.id) === node.getKey() &&
    node.getType() === $shownType(child);
  const letters = $inlineChildren(element);
  let prev = letters.at(-1);
  let first = prev ? prev.getNextSibling() : element.getFirstChild();
  let start = 0;
  for (; first && isShown(children[start], first); start++) {
    prev = first;
    first = first.getNextSibling();
  }
  let last = first && element.getLastChild();
  let end = children.length;
  for (; last && end > start && isShown(children[end - 1], last); end--)
    last = last.is(first) ? null : last.getPreviousSibling();
  const shown: LexicalNode[] = [];
  for (let node = last && first; node; node = node.getNextSibling()) {
    shown.push(node);
    if (node.is(last)) break;
  }

  const created: [DocNode, ElementNode][] = [];
  const nodes: LexicalNode[] = [];
  for (const child of children.slice(start, end)) {
    if (!child.is(LexicalDocNode))
      throw new Error("Expected child to be a LexicalDocNode");
    let node = $lexicalNodeOf(child, keyBinding);
    if (node && node.getType() !== $shownType(child))
      node = $retype(child, node, keyBinding);
    if (!node) {
      node = $createLexicalNode(child);
      if ($isElementNode(node)) {
        if ($isHidden(child, node)) continue;
        created.push([child, node]);
      }
      bind(child, node, keyBinding);
    }
    nodes.push(node);
  }

  if (shown.length === 0)
    placing.splice.call(element, letters.length + start, 0, nodes);
  else $placeInOrder(element, prev, shown, nodes);
  for (const [child, node] of created) {
    $showLetters(child, node, binding);
    $showChildren(child, node, binding);
  }

  const stays = new Set(nodes.map((node) => node.getKey()));
  return shown.filter((node) => !stays.has(node.getKey()));
}

/** Puts `nodes` after `prev` in `element`, which shows `shown` there. */
function $placeInOrder(
  element: ElementNode,
  prev: LexicalNode | undefined,
  shown: LexicalNode[],
  nodes: LexicalNode[],
) {
  const index = new Map(shown.map((node, i) => [node.getKey(), i]));
  const stays = longestIncreasing(
    nodes.map((node) => index.get(node.getKey()) ?? -1),
  );
  let before = prev;
  nodes.forEach((node, i) => {
    if (!stays.has(i)) $placeAfter(element, before, node);
    before = node;
  });
}

/** Maps `docNode` to its new Lexical node. */
function bind(
  docNode: DocNode,
  node: LexicalNode,
  { lexicalKeyToDocNodeId, docNodeIdToLexicalKey }: KeyBinding,
) {
  const oldKey = docNodeIdToLexicalKey.get(docNode.id);
  if (oldKey !== undefined) lexicalKeyToDocNodeId.delete(oldKey);
  lexicalKeyToDocNodeId.set(node.getKey(), docNode.id);
  docNodeIdToLexicalKey.set(docNode.id, node.getKey());
}

/**
 * Whether Lexical removes an element with its last child: a list or a link,
 * but not a table cell. Its commands expect one to have a child. The same
 * rule as Lexical's `$removeNode`, so that an editor that loads the document
 * shows the same as one that gets its changes.
 */
const $cannotBeEmpty = (node: ElementNode) =>
  !node.canBeEmpty() && !$isRootOrShadowRoot(node);

/**
 * Whether the Lexical `node` of a DocNode is not shown: an element that cannot
 * be empty (see `$cannotBeEmpty`) with nothing shown in it.
 */
function $isHidden(docNode: DocNode, node: LexicalNode): boolean {
  if (!$isElementNode(node) || !$cannotBeEmpty(node)) return false;
  return (
    $textsOf(docNode).every((text) => text.state.t.length === 0) &&
    $viewChildren(docNode).every(
      (child) =>
        !child.is(LexicalDocNode) ||
        $isHidden(child, $createLexicalNode(child)),
    )
  );
}

/**
 * Has the methods that only place or remove a node. A list item has its own
 * ones: they take the children out of a paragraph, or split or join lists.
 */
export const placing = ElementNode.prototype;

/**
 * Puts a node of the type that `docNode` has now in the place of `old`, with
 * its children: a Lexical node cannot change its type.
 */
function $retype(
  docNode: DocNode<typeof LexicalDocNode>,
  old: LexicalNode,
  keyBinding: KeyBinding,
) {
  const node = $createLexicalNode(docNode);
  placing.insertAfter.call(old, node);
  if ($isElementNode(old) && $isElementNode(node))
    placing.append.call(node, ...old.getChildren());
  old.remove(true);
  bind(docNode, node, keyBinding);
  return node;
}

/** The Lexical node of a DocNode, if it has one in the editor. */
export function $lexicalNodeOf(
  docNode: DocNode,
  { docNodeIdToLexicalKey }: KeyBinding,
) {
  const key = docNodeIdToLexicalKey.get(docNode.id);
  const node = key === undefined ? null : $getNodeByKey(key);
  return node?.isAttached() ? node : undefined;
}
