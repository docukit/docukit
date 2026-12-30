import type { DocNode } from "@docukit/docnode";
import {
  $getEditor,
  ElementNode,
  getRegisteredNode,
  type LexicalEditor,
} from "lexical";

import { LexicalDocNode, OWN_KEY } from "./lexicalDocNode.js";

// The editor does not always show the tree of the document as it is.
//
// When a block leaves the editor because what it had went to another one
// (Backspace at the start of a line, a list that becomes paragraphs), its
// DocNode is not deleted: what other people write in it at the same time would
// be lost. It moves into the block that got its content, and is absorbed
// there: it has no Lexical node, and its letters and children show as the ones
// of that block.
//
// Then a new block of someone else (Enter in the line that was joined) can be
// inside a line. It is misplaced: it shows after that line.
//
// Everything that goes from the document to the editor or back reads the
// document with these functions, so all the editors show the same.

/**
 * What a node is for its place: a list and its items, a line (which never has
 * a block inside), the other blocks with children, and one without them (a
 * rule).
 */
type Role = "root" | "list" | "item" | "line" | "quote" | "block" | "rule";

/** The roles of the types of an editor, by type: it cannot get new types. */
const roles = new WeakMap<LexicalEditor, Map<string, Role>>();

/** The role of the nodes of `type`. Only their class can say it. */
function $roleOfType(type: string): Role {
  const editor = $getEditor();
  let known = roles.get(editor);
  if (!known) roles.set(editor, (known = new Map<string, Role>()));
  const role = known.get(type);
  if (role) return role;
  const prototypeOf = (name: string): unknown =>
    getRegisteredNode(editor, name)?.klass.prototype;
  const prototype = prototypeOf(type);
  const isA = (name: string) => {
    const klass = getRegisteredNode(editor, name)?.klass;
    return klass !== undefined && (type === name || prototype instanceof klass);
  };
  let found: Role = "rule";
  if (isA("list")) found = "list";
  else if (isA("listitem")) found = "item";
  else if (isA("paragraph") || isA("heading")) found = "line";
  else if (isA("quote")) found = "quote";
  else if (prototype instanceof ElementNode) found = "block";
  known.set(type, found);
  return found;
}

function $storedRole(docNode: DocNode): Role {
  if (!docNode.is(LexicalDocNode)) return "root";
  const role = $roleOfType(docNode.state.k.get());
  if (role !== "quote") return role;
  // One of the two kinds of quote has blocks inside.
  return docNode.additionalState.get("shadowRoot") ? "block" : "line";
}

/**
 * The role of `docNode` where it is. A list item cannot be out of a list: it
 * is a paragraph there.
 */
function $roleOf(docNode: DocNode): Role {
  const role = $storedRole(docNode);
  if (role !== "item") return role;
  const owner = $ownerOf(docNode);
  return owner && $storedRole(owner) !== "list" ? "line" : role;
}

/** The type that the editor shows `docNode` with (see `$roleOf`). */
export function $shownType(docNode: DocNode<typeof LexicalDocNode>): string {
  const type = docNode.state.k.get();
  return $roleOfType(type) === "item" && $roleOf(docNode) === "line"
    ? "paragraph"
    : type;
}

const blockRoles = new Set<Role>(["list", "item", "line", "block"]);

/** Whether `docNode` is a block with children, as a paragraph. */
export const $isBlock = (docNode: DocNode) =>
  blockRoles.has($storedRole(docNode));

/** Whether `docNode` is a block that text goes in. */
export const $isLine = (docNode: DocNode) =>
  $isBlock(docNode) && $storedRole(docNode) !== "list";

/** Whether `docNode` is in the block that got its content (see above). */
export const $isAbsorbed = (docNode: DocNode) =>
  $absorption(docNode) !== undefined;

/** How a block is absorbed: what the document stores, as short as it can. */
export const IN_LINE = 1;
export const BETWEEN_BLOCKS = 2;
export type Absorption = typeof IN_LINE | typeof BETWEEN_BLOCKS;

/**
 * How `docNode` is absorbed, if it is. Someone else can move it, or what it is
 * in, at the same time: it is not absorbed in a place where its text cannot
 * be.
 *
 * It depends on how its parent is absorbed, so what goes down a tree gives that
 * as `$around`. Joining lines from the last one up puts each one in the next:
 * going up from each of them again is slow with hundreds.
 */
export function $absorption(
  docNode: DocNode,
  $around = (parent: DocNode) => $absorption(parent),
): Absorption | undefined {
  const { parent } = docNode;
  if (!parent || !docNode.is(LexicalDocNode)) return undefined;
  const absorbed = docNode.additionalState.get(OWN_KEY);
  // What others write in one between blocks at the same time has to show.
  if (absorbed === BETWEEN_BLOCKS)
    return docNode.state.t.length === 0 ? absorbed : undefined;
  if (absorbed !== IN_LINE) return undefined;
  const around = $around(parent);
  const isLine = around ? around === IN_LINE : $isLine(parent);
  return isLine ? absorbed : undefined;
}

/** Says how `docNode` is absorbed where it is now, or that it is not. */
export function setAbsorbed(docNode: DocNode, how?: Absorption) {
  if (!docNode.is(LexicalDocNode)) return;
  const { additionalState } = docNode;
  const absorbed = how ?? null;
  if (additionalState.get(OWN_KEY) !== absorbed)
    additionalState.set(OWN_KEY, absorbed);
}

/** The node that `docNode` is in, without the absorbed ones. */
export function $ownerOf(docNode: DocNode) {
  let owner = docNode.parent;
  const above: DocNode[] = [];
  while (owner?.is(LexicalDocNode) && owner.additionalState.get(OWN_KEY)) {
    above.push(owner);
    owner = owner.parent;
  }
  // From the top down (see `$absorption`).
  let around: Absorption | undefined;
  for (const node of above.reverse()) {
    around = $absorption(node, () => around);
    if (!around) owner = node;
  }
  return owner;
}

/**
 * Whether `docNode` is a block where one cannot be (see above). It only
 * depends on `docNode` and what it is in: nobody has to look at its siblings
 * again when one of them comes or leaves.
 */
function $isMisplaced(docNode: DocNode, ownerRole: Role) {
  const role = $roleOf(docNode);
  if (ownerRole === "line") return true;
  if (ownerRole === "list") return role !== "item";
  // Lexical takes the text out of a paragraph that goes in an item.
  return ownerRole === "item" && role === "line";
}

/** What is misplaced in a list or an item shows out of the whole list. */
const isListRole = (role: Role) => role === "list" || role === "item";

/** The children that the editor shows in the element of `docNode`, in order. */
export function $viewChildren(docNode: DocNode): DocNode[] {
  const children: DocNode[] = [];
  const role = $roleOf(docNode);
  const $addShown = (from: DocNode, around?: Absorption) => {
    for (let child = from.first; child; child = child.next) {
      const absorption = $absorption(child, () => around);
      if (absorption) $addShown(child, absorption);
      else if (!$isMisplaced(child, role)) {
        children.push(child);
        if (!isListRole(role) && child.first) $addMisplaced(child, child);
      }
    }
  };
  /** Adds what is misplaced in `owner`, from the children of `from` on. */
  const $addMisplaced = (
    from: DocNode,
    owner: DocNode,
    around?: Absorption,
  ) => {
    const ownerRole = $roleOf(owner);
    for (let child = from.first; child; child = child.next) {
      const absorption = $absorption(child, () => around);
      if (absorption) $addMisplaced(child, owner, absorption);
      else if ($isMisplaced(child, ownerRole)) {
        children.push(child);
        $addMisplaced(child, child);
      } else if (isListRole(ownerRole)) $addMisplaced(child, child);
    }
  };
  $addShown(docNode, $absorption(docNode));
  return children;
}

/**
 * The nodes with the letters of the line of `docNode`, in order: it, and the
 * ones that are absorbed in it.
 */
export function $textsOf(docNode: DocNode) {
  const texts: LexicalDocNode[] = [];
  const $add = (node: DocNode, around?: Absorption) => {
    if (!node.is(LexicalDocNode)) return;
    texts.push(node);
    for (let child = node.first; child; child = child.next)
      if ($absorption(child, () => around) === IN_LINE) $add(child, IN_LINE);
  };
  $add(docNode, $absorption(docNode));
  return texts;
}

/** The node whose element shows `docNode`. */
export function $viewParent(docNode: DocNode): DocNode | undefined {
  let owner = $ownerOf(docNode);
  if (!owner || !$isMisplaced(docNode, $roleOf(owner))) return owner;
  // After the line, and out of the list that the line is in.
  do owner = $viewParent(owner);
  while (owner && isListRole($roleOf(owner)));
  return owner;
}

/**
 * The nodes whose elements can change when `docNode` comes, leaves or is
 * absorbed: the one that it is in, and the one that shows what is misplaced in
 * that one.
 */
export function $placesOf(docNode: DocNode): DocNode[] {
  let place = $ownerOf(docNode);
  const shownIn = $viewParent(docNode);
  const places = [place, shownIn].filter((node) => node !== undefined);
  do {
    place = place && $viewParent(place);
    if (place) places.push(place);
  } while (place && isListRole($roleOf(place)));
  return places;
}

/** Whether `docNode` shows in `parent`, and is in it in the document too. */
export function $isInPlace(docNode: DocNode, parent: DocNode) {
  return (
    $ownerOf(docNode) === parent && !$isMisplaced(docNode, $roleOf(parent))
  );
}

/** The nodes that show right before and right after `docNode`. */
export function $viewSiblings(docNode: DocNode) {
  const { prev, next, parent } = docNode;
  const isPlain = (sibling: DocNode | undefined) =>
    !sibling || !$isAbsorbed(sibling);
  if (parent && !$isAbsorbed(parent) && isPlain(prev) && isPlain(next))
    return { prev, next };
  const shownIn = $viewParent(docNode);
  const siblings = shownIn ? $viewChildren(shownIn) : [];
  const index = siblings.indexOf(docNode);
  return { prev: siblings[index - 1], next: siblings[index + 1] };
}

/** Whether there is anything to see in `docNode`: a letter, an image. */
export function $hasContent(docNode: DocNode): boolean {
  if (!docNode.is(LexicalDocNode)) return true;
  if (docNode.state.t.length > 0) return true;
  for (let child = docNode.first; child; child = child.next)
    if ($hasContent(child)) return true;
  return $storedRole(docNode) === "rule";
}
