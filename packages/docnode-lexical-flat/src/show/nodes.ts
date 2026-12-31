import {
  $getEditor,
  $isElementNode,
  $isTextNode,
  $parseSerializedNode,
  ElementNode,
  getRegisteredNode,
  TextNode,
  type LexicalNode,
  type SerializedPartialNode,
} from "lexical";
import {
  $attrsOf,
  $wrapperAttrs,
  apart,
  jsonOf,
  learnSets,
  sameAttrs,
  unwrap,
  without,
  wrapperJson,
  type Attrs,
  type Wrapper,
} from "../attrs.js";
import type { Binding } from "../binding.js";
import { OBJECT } from "../marks.js";
import type { Chunk } from "../ranges.js";
import { isRecord, sameJson, valueOf } from "../json.js";
import { factsOf } from "../structure.js";

/**
 * A node of a line as the document has it: some text or a node without
 * children, or an inline element with some of them.
 */
type Spec = { type: string; attrs: Attrs; text: string } | WrapperSpec;
type WrapperSpec = { type: string; wrapper: Wrapper; children: Spec[] };

/**
 * The nodes for the letters of a line. Of what this app does not have, only the
 * text (see `Binding.has`).
 */
export function $specsOf(chunks: readonly Chunk[], binding: Binding): Spec[] {
  const specs: Spec[] = [];
  /** The elements that the last letter is in. */
  let open: WrapperSpec[] = [];
  for (const { text, attrs } of chunks) {
    const { own, wrappers: all } = unwrap(attrs);
    const wrappers = all
      .filter(({ type }) => binding.has(decodeURIComponent(type)))
      .map((wrapper) => binding.knownWrapper(wrapper));
    const isIn = (wrapper: Wrapper, depth: number) =>
      open[depth]?.wrapper.type === wrapper.type &&
      sameAttrs(open[depth].wrapper.attrs, wrapper.attrs);
    const kept = wrappers.findIndex((wrapper, depth) => !isIn(wrapper, depth));
    open = open.slice(0, kept < 0 ? wrappers.length : kept);
    for (const wrapper of wrappers.slice(open.length)) {
      const type = decodeURIComponent(wrapper.type);
      const spec = { type, wrapper, children: [] };
      (open.at(-1)?.children ?? specs).push(spec);
      open.push(spec);
    }
    (open.at(-1)?.children ?? specs).push(...$leafSpecs(text, own, binding));
  }
  return specs;
}

/** The nodes for letters that have the same. */
function $leafSpecs(text: string, own: Attrs, binding: Binding): Spec[] {
  const attrs = propsOf(own);
  if (typeof own.type === "string" && binding.has(own.type)) {
    const { type } = own;
    if ($isTextType(type)) return [{ type, attrs, text }];
    // Each one is a node.
    return [...text].map((letter) => ({ type, attrs, text: letter }));
  }
  // The object of a node that this app does not have. One of a text is a letter.
  const isText = typeof own.type !== "string";
  return (isText ? text : text.replaceAll(OBJECT, ""))
    .split(/([\n\t])/)
    .filter((part) => part !== "")
    .map((part) => {
      const type = part === "\n" ? "linebreak" : part === "\t" ? "tab" : "text";
      return { type, attrs, text: part };
    });
}

/** What is in the node, without its type and where it is (see `Attrs`). */
const propsOf = (attrs: Attrs) =>
  without(attrs, (name) => name === "type" || name.length === 1);

/** Whether nodes of `type` are `TextNode`s in the current editor. */
function $isTextType(type: string) {
  const klass = getRegisteredNode($getEditor(), type)?.klass;
  return klass === TextNode || klass?.prototype instanceof TextNode;
}

/** Whether the editor has a node with what `attrs` says. */
export const $hasAttrs = (node: LexicalNode, attrs: Attrs, binding: Binding) =>
  sameAttrs(
    propsOf($attrsOf(node, binding.sets)),
    binding.known(propsOf(attrs), node.getType()),
  );

/** Whether `nodes` are the ones that `specs` says. */
export function $areShown(
  nodes: readonly LexicalNode[],
  specs: readonly Spec[],
  binding: Binding,
): boolean {
  return (
    nodes.length === specs.length &&
    specs.every((spec, index) => $isShown(nodes, index, spec, binding))
  );
}

function $isShown(
  nodes: readonly LexicalNode[],
  index: number,
  spec: Spec,
  binding: Binding,
): boolean {
  const node = nodes[index];
  if (node?.getType() !== spec.type) return false;
  if ("wrapper" in spec)
    return (
      $isElementNode(node) &&
      $hasWrapper(node, spec.wrapper) &&
      $areShown(node.getChildren(), spec.children, binding)
    );
  if ($isTextNode(node) && node.getTextContent() !== spec.text) return false;
  if ($isElementNode(node) && node.getChildrenSize() > 0) return false;
  return $hasAttrs(node, spec.attrs, binding);
}

function $hasWrapper(node: ElementNode, { type, attrs }: Wrapper) {
  const has = $wrapperAttrs(node);
  return (
    sameAttrs(has, attrs) ||
    sameAttrs(apart(has, decodeURIComponent(type)), attrs)
  );
}

/** Gives an element the nodes that `specs` says: it keeps the ones it has. */
export function $showSpecs(
  element: ElementNode,
  specs: readonly Spec[],
  binding: Binding,
) {
  const nodes = element.getChildren();
  let start = 0;
  while (start < specs.length && $isShown(nodes, start, specs[start]!, binding))
    start++;
  let end = 0;
  while (
    end < specs.length - start &&
    end < nodes.length - start &&
    $isShown(nodes, nodes.length - 1 - end, specs.at(-1 - end)!, binding)
  )
    end++;
  const rest = nodes.slice(start, nodes.length - end);
  const wanted = specs.slice(start, specs.length - end);
  $setChildren(element, [
    ...nodes.slice(0, start),
    ...wanted.map((spec, index) => $nodeFor(spec, rest[index], binding)),
    ...nodes.slice(nodes.length - end),
  ]);
}

/** The node for `spec`: `node`, if it can be. */
function $nodeFor(
  spec: Spec,
  node: LexicalNode | undefined,
  binding: Binding,
): LexicalNode {
  const isSame = node?.getType() === spec.type;
  if ("wrapper" in spec) {
    const json = wrapperJson(spec.wrapper);
    const has = isSame && $isElementNode(node) ? node : undefined;
    if (has && !$hasWrapper(has, spec.wrapper))
      has.getWritable().updateFromJSON(json);
    const element = has ?? $parseSerializedNode(json);
    if ($isElementNode(element)) $learnWrapper(element, spec.wrapper, binding);
    if ($isElementNode(element)) $showSpecs(element, spec.children, binding);
    return element;
  }
  const json = jsonOf(spec.attrs, spec.type);
  if ($isTextType(spec.type)) json.text = spec.text;
  if (!isSame || !$isTextNode(node)) return $create(json, spec.attrs, binding);
  return $update(node, json, spec.attrs, binding);
}

/** A new node with what `attrs` says, which `json` has too. */
export function $create(
  json: SerializedPartialNode,
  attrs: Attrs,
  binding: Binding,
) {
  return $learn($parseSerializedNode(json), attrs, binding);
}

function $update(
  node: LexicalNode,
  json: SerializedPartialNode,
  attrs: Attrs,
  binding: Binding,
) {
  return $learn(node.getWritable().updateFromJSON(json), attrs, binding);
}

/** Compares what a node was made with and what it has (see `Binding.learn`). */
function $learn(node: LexicalNode, attrs: Attrs, binding: Binding) {
  learnSets(attrs, binding.sets);
  const has = $attrsOf(node, binding.sets);
  const made = propsOf(attrs);
  for (const name in made)
    if (
      !(name in has) &&
      !(name.startsWith("p:") && isHidden(node, name.slice(2), made[name]))
    )
      binding.learn(node.getType(), name);
  return node;
}

/** The same of an inline element. */
function $learnWrapper(
  element: ElementNode,
  { attrs }: Wrapper,
  binding: Binding,
) {
  const has = $wrapperAttrs(element);
  for (const name in attrs) {
    const [made, own] = [attrs[name], has[name] ?? {}];
    if (!isRecord(made) || !isRecord(own)) continue;
    for (const prop in made)
      if (
        prop !== "+" &&
        !(prop in own) &&
        !isHidden(element, prop, made[prop])
      )
        binding.learn(name, prop);
  }
}

/**
 * Whether a node has a prop that it does not say where it is now: an item only
 * says that it is `checked` in a check list.
 */
const isHidden = (node: LexicalNode, name: string, value: unknown) =>
  Object.entries(node).some(
    ([field, own]) => field.slice(2) === name && sameJson(own, valueOf(value)),
  );

/** Gives a node the props of `attrs`, and no others. */
export function $setAttrs(node: LexicalNode, attrs: Attrs, binding: Binding) {
  if ($hasAttrs(node, attrs, binding)) return;
  const json = jsonOf(attrs, node.getType());
  // The ones that its own code works out stay: any other level, also none,
  // would move a list item to another list.
  const own: Record<string, unknown> = node.exportJSON();
  for (const name of factsOf(node).derived) json[name] = own[name];
  $update(node, json, attrs, binding);
}

// The nodes of Lexical have code of their own for their children: the `append`
// of a list makes items, the `remove` of an item joins the lists around it. The
// document does not have that, so they go in with the ones of `ElementNode`.
const { prototype: plain } = ElementNode;

/** Gives an element some children. The ones that it has stay where they are. */
export function $setChildren(
  element: ElementNode,
  nodes: readonly LexicalNode[],
) {
  const keys = element.getChildrenKeys();
  const isIn = (index: number, node: LexicalNode | undefined) =>
    node !== undefined && keys[index] === node.getKey();
  let start = 0;
  while (start < keys.length && isIn(start, nodes[start])) start++;
  let end = 0;
  while (
    end < keys.length - start &&
    end < nodes.length - start &&
    isIn(keys.length - 1 - end, nodes.at(-1 - end))
  )
    end++;
  const size = keys.length - start - end;
  const added = nodes.slice(start, nodes.length - end);
  if (size > 0 || added.length > 0)
    plain.splice.call(element, start, size, added);
}

/** Puts `nodes` between two blocks of `element`, in the place of the others. */
export function $place(
  element: ElementNode,
  left: LexicalNode | undefined,
  right: LexicalNode | undefined,
  nodes: readonly LexicalNode[],
) {
  let at = left ? left.getNextSibling() : element.getFirstChild();
  for (const node of nodes)
    if (at?.is(node)) at = at.getNextSibling();
    else if (at) plain.insertBefore.call(at, node, false);
    else plain.append.call(element, node);
  while (at && !at.is(right ?? null)) {
    const next = at.getNextSibling();
    plain.remove.call(at, true);
    at = next;
  }
}
