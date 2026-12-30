import type { Json } from "@docukit/docnode";
import {
  $getEditor,
  $isDecoratorNode,
  $isElementNode,
  $isLineBreakNode,
  $isRootNode,
  $isTextNode,
  getRegisteredNode,
  TextNode,
  type ElementNode,
  type LexicalNode,
  type SerializedPartialNode,
} from "lexical";

import {
  equalJson,
  isJsonObject,
  isList,
  jsonOfProps,
  propsOfJson,
} from "./props.js";

// What is in a line. The editor has it as a tree: texts, one for each format,
// inside links and comments. The document has it as letters with attributes,
// so that when one person formats some words, and another one formats a part of
// them or presses Enter there, both changes stay. A line break or an image is
// one letter too.

/**
 * How a letter looks, by name:
 * - `+1`: a format, by its bit in Lexical (bold is 1, italic 2).
 * - `:color`: a style, by its CSS property.
 * - `<link`: an element that it is in, by its type, with its props.
 * - `@id`: a comment (an id of a `MarkNode`), with the type of its element.
 * - `*$markIds@id`: an item of a prop that is a set of strings, as the comments
 *   and the suggestions of Lexical's NodeState: two people can each add one.
 * - `type`: the type of its node, if its character does not say it (see
 *   `typeOf`).
 * - `|`: the first letter of a node, if the letter before it has the same
 *   attributes and is of another node: two tokens of code.
 * - Any other one: a prop of its node (see `propsOfJson`).
 */
export type Attrs = Readonly<Record<string, Json>>;

/** Letters next to each other with the same attributes. */
export type Run = { readonly text: string; readonly attrs: Attrs };

/** What a line has in the editor: a node with letters, or one around some. */
export type Inline = { type: string; attrs: Attrs } & (
  | { text: string; children?: never }
  | { text?: never; children: Inline[] }
);

export const STARTS = "|";

/** The letter of a node that is not a text, nor a line break. */
const OBJECT = "\uFFFC";

/** The type of the node of a letter without a `type`. */
const typeOf = (char: string) =>
  char === "\n" ? "linebreak" : char === "\t" ? "tab" : "text";

/** A format or a style, which only a text can have. */
const isLook = (name: string) => /^[+:]/.test(name);

/** An element around the letter. */
const isAround = (name: string) => /^[<@]/.test(name);

/** Whether the nodes of `type` are texts in this editor. */
function $isTextType(type: string) {
  const klass = getRegisteredNode($getEditor(), type)?.klass;
  return klass === TextNode || klass?.prototype instanceof TextNode;
}

/** Whether a letter with this `type` attribute can be of a text. */
export const $isTextLetter = (type: Json | undefined) =>
  typeof type !== "string" || $isTextType(type);

export const isEqualInline = (a: Inline, b: Inline): boolean =>
  a.type === b.type &&
  a.text === b.text &&
  equalJson(a.attrs, b.attrs) &&
  isEqualLine(a.children ?? [], b.children ?? []);

/** Whether two lines show the same. */
export const isEqualLine = (a: Inline[], b: Inline[]) =>
  a.length === b.length && a.every((inline, i) => isEqualInline(inline, b[i]!));

// ---- From the editor

/** The children of `element` that are letters: none in the root. */
export const $inlineChildren = (element: ElementNode) =>
  $isRootNode(element) ? [] : element.getChildren().filter($isInline);

/** The ones that are not, each one with a DocNode. */
export const $blockChildren = (element: ElementNode) =>
  $isRootNode(element)
    ? element.getChildren()
    : element.getChildren().filter((child) => !$isInline(child));

/** Whether a node is one letter or more of a line, or an element around them. */
export const $isLetter = (node: LexicalNode) =>
  $isInline(node) && !$isRootNode(node.getParent());

const $isInline = (node: LexicalNode) =>
  $isTextNode(node) ||
  $isLineBreakNode(node) ||
  (($isElementNode(node) || $isDecoratorNode(node)) && node.isInline());

/** What the editor shows in the line of `element`. */
export function $lineOfElement(element: ElementNode): Inline[] {
  const line: Inline[] = [];
  let isJoined = false;
  for (const node of $inlineChildren(element)) {
    const inline = $inlineOf(node);
    // Lexical waits to join texts when one of them is being composed.
    const last = line.at(-1);
    const isJoinable =
      $isTextNode(node) && node.isSimpleText() && !node.isUnmergeable();
    if (
      isJoinable &&
      isJoined &&
      last?.text !== undefined &&
      equalJson(last.attrs, inline.attrs)
    )
      last.text += inline.text ?? "";
    else if (inline.text !== "") line.push(inline);
    isJoined = isJoinable;
  }
  return line;
}

/**
 * Whether a prop is a set of strings: each of its items is an attribute (see
 * `Attrs`). Only a sorted list: the document does not have their order.
 */
const isSet = (name: string, value: Json): value is readonly string[] =>
  !name.includes("@") &&
  isList(value) &&
  value.length > 0 &&
  value.every(
    (item, i) => typeof item === "string" && (i === 0 || value[i - 1]! < item),
  );

export function $inlineOf(node: LexicalNode): Inline {
  const type = node.getType();
  const json: SerializedPartialNode = node.exportJSON(true);
  const props = propsOfJson(json);
  if (!$isElementNode(node))
    for (const [name, value] of [...props])
      if (isSet(name, value)) {
        props.delete(name);
        for (const item of value) props.set(`*${name}@${item}`, 1);
      }
  if ($isTextNode(node)) {
    const text = props.get("text");
    const format = props.get("format");
    const style = props.get("style");
    props.delete("text");
    if (typeof format === "number") {
      props.delete("format");
      for (let bit = 1; bit <= format; bit *= 2)
        if (format & bit) props.set(`+${bit}`, 1);
    }
    if (typeof style === "string") {
      props.delete("style");
      for (const [name, value] of stylesOf(style)) props.set(`:${name}`, value);
    }
    return {
      type,
      attrs: Object.fromEntries(props),
      // Compact JSON leaves out a text at its default (the one of a tab).
      text: typeof text === "string" ? text : node.getTextContent(),
    };
  }
  if (!$isElementNode(node))
    return {
      type,
      attrs: Object.fromEntries(props),
      text: $isLineBreakNode(node) ? "\n" : OBJECT,
    };
  const children = $lineOfElement(node);
  if (children.length === 0 && node.canBeEmpty())
    return { type, attrs: Object.fromEntries(props), text: OBJECT };
  const attrs: Record<string, Json> = {};
  // Each comment is an attribute: two people can add one to the same letters.
  const ids = props.get("ids");
  if (
    isList(ids) &&
    ids.length > 0 &&
    ids.every((id) => typeof id === "string")
  ) {
    props.delete("ids");
    for (const id of ids) attrs[`@${id}`] = type;
    if (props.size === 0) return { type, attrs, children };
  }
  attrs[`<${type}`] = Object.fromEntries(props);
  return { type, attrs, children };
}

/** The CSS properties of a style. A string or a `url()` can have a `;` in it. */
function* stylesOf(style: string) {
  let part = "";
  let quote = "";
  let depth = 0;
  // An escape is two characters.
  for (const [char] of (style + ";").matchAll(/\\?[\s\S]/g)) {
    if (char !== ";" || quote || depth > 0) {
      part += char;
      if (quote) quote = char === quote ? "" : quote;
      else if (char === '"' || char === "'") quote = char;
      else if (char === "(") depth++;
      else if (char === ")") depth--;
      continue;
    }
    const colon = part.indexOf(":");
    if (colon > 0)
      yield [
        part.slice(0, colon).trim(),
        part.slice(colon + 1).trim(),
      ] as const;
    part = "";
  }
}

// ---- From one form to the other

/** The letters of a line. `around` is what they all are in. */
export function runsOf(
  line: Inline[],
  around: Attrs = {},
  runs: Run[] = [],
): Run[] {
  for (const { type, attrs: own, text, children } of line) {
    const attrs = { ...around, ...own };
    if (children) {
      runsOf(children, attrs, runs);
      continue;
    }
    let isStart = type !== "linebreak" && type !== "tab";
    for (const [part] of text.matchAll(/[\n\t]|[^\n\t]+/g)) {
      const typed = type === typeOf(part) ? attrs : { ...attrs, type };
      const before = runs.at(-1);
      // Two images are never one.
      const starts =
        isStart &&
        part !== OBJECT &&
        before !== undefined &&
        typeOf(before.text) === typeOf(part) &&
        equalJson(withoutStart(before.attrs), typed);
      // Only its first letter: what others type in it does not start one.
      if (starts)
        runs.push({ text: part.slice(0, 1), attrs: { ...typed, [STARTS]: 1 } });
      const rest = part.slice(starts ? 1 : 0);
      if (rest) runs.push({ text: rest, attrs: typed });
      isStart = false;
    }
  }
  return runs;
}

function withoutStart({ [STARTS]: _, ...attrs }: Attrs): Attrs {
  return attrs;
}

/**
 * What the editor shows for the letters of a line, without the props that it
 * does not know (`ignored`, as `type|name`).
 */
export function $lineOfRuns(runs: Run[], ignored: Set<string>): Inline[] {
  const leaves: { leaf: Inline & { text: string }; around: Attrs }[] = [];
  for (const { text, attrs } of runs)
    for (const [part] of text.matchAll(/[\n\t]|[^\n\t]+/g)) {
      const type = typeof attrs.type === "string" ? attrs.type : typeOf(part);
      const isText = $isTextType(type);
      const own: Record<string, Json> = {};
      const around: Record<string, Json> = {};
      for (const [name, value] of Object.entries(attrs))
        if (isAround(name)) around[name] = knownOf(name, value, ignored);
        // A link or a bold that others put around an image, or a line break.
        else if (
          name !== "type" &&
          name !== STARTS &&
          (isText || !isLook(name)) &&
          !ignored.has(`${type}|${name}`)
        )
          own[name] = value;
      const last = leaves.at(-1);
      if (
        isText &&
        type !== "tab" &&
        !attrs[STARTS] &&
        last?.leaf.type === type &&
        equalJson(last.leaf.attrs, own) &&
        equalJson(last.around, around)
      )
        last.leaf.text += part;
      else
        for (const letters of isText ? [part] : part)
          leaves.push({ leaf: { type, attrs: own, text: letters }, around });
    }

  // The comments are in the links: the same for everyone.
  const types = new Map<string, boolean>();
  for (const { around } of leaves)
    for (const [name, value] of Object.entries(around)) {
      const type = typeAround(name, value);
      if (!types.get(type)) types.set(type, name.startsWith("@"));
    }
  const order = [...types].sort(
    ([a, isCommentA], [b, isCommentB]) =>
      Number(isCommentA) - Number(isCommentB) || (a < b ? -1 : 1),
  );
  const wrap = (inside: typeof leaves, level: number): Inline[] => {
    const [type] = order[level] ?? [];
    if (type === undefined) return inside.map(({ leaf }) => leaf);
    const attrsOf = ({ around }: (typeof leaves)[number]): Attrs =>
      Object.fromEntries(
        Object.entries(around).filter(
          ([name, value]) => typeAround(name, value) === type,
        ),
      );
    const line: Inline[] = [];
    for (let i = 0; i < inside.length; ) {
      const attrs = attrsOf(inside[i]!);
      let end = i + 1;
      while (end < inside.length && equalJson(attrsOf(inside[end]!), attrs))
        end++;
      const children = wrap(inside.slice(i, end), level + 1);
      if (Object.keys(attrs).length > 0) line.push({ type, attrs, children });
      else line.push(...children);
      i = end;
    }
    return line;
  };
  return wrap(leaves, 0);
}

/** The props of an element around letters that the editor knows. */
function knownOf(name: string, value: Json, ignored: Set<string>): Json {
  if (!isJsonObject(value) || ignored.size === 0) return value;
  const type = name.slice(1);
  return Object.fromEntries(
    Object.entries(value).filter(([key]) => !ignored.has(`${type}|${key}`)),
  );
}

/** The type of the element that an attribute is (see `isAround`). */
const typeAround = (name: string, value: Json) =>
  typeof value === "string" ? value : name.slice(1);

// ---- To the editor

/** The JSON of a node of a line, without what is in it. */
export function jsonOf({ type, attrs, text }: Inline) {
  const props: [string, Json][] = [];
  const ids: string[] = [];
  const sets = new Map<string, string[]>();
  let format = 0;
  let style = "";
  // The same order for everyone.
  for (const name of Object.keys(attrs).sort()) {
    const value = attrs[name] ?? null;
    if (name.startsWith("+")) format |= Number(name.slice(1));
    else if (name.startsWith(":")) {
      if (typeof value === "string") style += `${name.slice(1)}: ${value};`;
    } else if (name.startsWith("@")) ids.push(name.slice(1));
    else if (name.startsWith("*")) {
      const at = name.indexOf("@");
      const items = sets.get(name.slice(1, at)) ?? [];
      sets.set(name.slice(1, at), [...items, name.slice(at + 1)]);
    } else if (!name.startsWith("<")) props.push([name, value]);
    else if (isJsonObject(value))
      for (const [key, item] of Object.entries(value))
        if (item !== undefined) props.push([key, item]);
  }
  if (format) props.push(["format", format]);
  if (style) props.push(["style", style]);
  if (ids.length > 0) props.push(["ids", ids]);
  const json = jsonOfProps(type, [...props, ...sets]);
  if (text === undefined) json.children = [];
  else if ($isTextType(type)) json.text = text;
  return json;
}
