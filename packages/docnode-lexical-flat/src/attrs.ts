import {
  $isTextNode,
  getStyleObjectFromCSS,
  TEXT_TYPE_TO_FORMAT,
  type ElementNode,
  type LexicalNode,
  type SerializedPartialNode,
} from "lexical";
import { isList, isRecord, sameJson, stored, toJson, valueOf } from "./json.js";
import { factsOf } from "./structure.js";

/**
 * What a letter, a line or a container has, each thing under a name of its
 * own: two people who change two things of the same place both keep theirs.
 *
 * | Name | What it is |
 * | --- | --- |
 * | `type` | The type of the node, if it is not a text or a paragraph |
 * | `p:url` | A prop of the node |
 * | `$color` | A key of its NodeState |
 * | `#comments:id` | A member of a key of its NodeState that is a set |
 * | `f:bold` | A format of a text |
 * | `s:color` | A property of the style of a text |
 * | `s:` | The order of the ones of another: `font` and `font-size` |
 * | `w:link` | The inline element that a letter is in, with its props |
 * | `w:mark:ids:id` | A member of a prop of that element that is a set |
 * | `+` | Another node than the equal one before it (see `editorLines.ts`) |
 *
 * And of a line:
 *
 * | Name | What it is |
 * | --- | --- |
 * | `g` | The list that it is an item of, with its props |
 * | `l` | How many lists that one is in |
 * | `s` | The level from which its lists are other ones than the ones before |
 * | `c` | It has no letters: it is a container, or a node without children |
 * | `x` | Of an END: the line goes on (see `readLines`) |
 *
 * The values are the ones of the node's compact JSON (`exportJSON(true)`),
 * which leaves out each prop at its default. Nothing here knows the props of
 * a node.
 */
export type Attrs = Readonly<Record<string, unknown>>;
type Draft = Record<string, unknown>;

export const NO_ATTRS: Attrs = {};

/** The types that a letter or a line has without saying it. */
const PLAIN_TYPES = new Set(["text", "linebreak", "tab", "paragraph"]);

/** Formats of a text that go one instead of the other. */
const EITHER = new Map([
  ["subscript", "f:script"],
  ["superscript", "f:script"],
  ["lowercase", "f:case"],
  ["uppercase", "f:case"],
  ["capitalize", "f:case"],
]);

const FORMATS = Object.entries(TEXT_TYPE_TO_FORMAT).map(([name, bit]) => {
  const either = EITHER.get(name);
  return { bit, name: either ?? `f:${name}`, value: either ? name : true };
});

/** What a node has of its own, without what it is in and without its text. */
export function $attrsOf(node: LexicalNode, sets: Set<string>): Attrs {
  const json: Draft = node.exportJSON(true);
  const attrs: Draft = {};
  const { derived } = factsOf(node);
  const isText = $isTextNode(node);
  for (const name in json) {
    const value = json[name];
    if (name === "type") {
      if (typeof value === "string" && !PLAIN_TYPES.has(value))
        attrs.type = value;
    } else if (name === "$") {
      if (isRecord(value)) addState(attrs, node, value, sets);
    } else if (name === "children" || name === "$slots" || derived.has(name))
      continue;
    else if (isText && name === "text") continue;
    else if (isText && name === "format") addFormats(attrs, Number(value));
    else if (isText && name === "style") addStyle(attrs, String(value));
    else {
      const own = toJson(value);
      if (own !== undefined) attrs[`p:${name}`] = stored(own);
    }
  }
  return attrs;
}

function addFormats(attrs: Draft, format: number) {
  let left = format;
  for (const { bit, name, value } of FORMATS)
    if (format & bit) {
      attrs[name] = value;
      left &= ~bit;
    }
  // The ones of a newer Lexical.
  for (let bit = 1; left > 0; bit *= 2)
    if (left & bit) {
      attrs[`f:${bit}`] = true;
      left &= ~bit;
    }
}

function addStyle(attrs: Draft, css: string) {
  const style: Record<string, string> = getStyleObjectFromCSS(css);
  const names = Object.keys(style);
  for (const name of names) attrs[`s:${name}`] = style[name];
  const order = orderOf(names);
  if (order) attrs[ORDER] = order;
}

/** The name of the order of the properties of a style. */
const ORDER = "s:";

/** Whether one of two properties sets the other one too: `font`, `font-size`. */
const areRelated = (a: string, b: string) =>
  `${b}-`.startsWith(`${a}-`) ||
  `${a}-`.startsWith(`${b}-`) ||
  a === "all" ||
  b === "all" ||
  (a.startsWith("border") && b.startsWith("border")) ||
  (a === "font" && b === "line-height") ||
  (a === "line-height" && b === "font");

/**
 * The properties of a style that are of one another, in their order. The other
 * ones go in the order of the alphabet: two people who set a color and a size
 * do not write this.
 */
function orderOf(names: readonly string[]) {
  const related = names.filter((name, i) =>
    names.some((other, j) => i !== j && areRelated(name, other)),
  );
  return related.join(" ") || undefined;
}

/** The properties of a style of the document, in their order. */
function styleNames(attrs: Attrs) {
  const names = Object.keys(attrs)
    .filter((name) => name.startsWith(ORDER) && name !== ORDER)
    .map((name) => name.slice(2))
    .sort();
  const order = typeof attrs[ORDER] === "string" ? attrs[ORDER].split(" ") : [];
  const first = order.filter((name) => names.includes(name));
  return [...new Set([...first, ...names])];
}

/**
 * `attrs` of the document with the order that its style has. Another person can
 * have set or taken out a property at the same time.
 */
export function withOrder(attrs: Attrs): Attrs {
  let count = 0;
  for (const name in attrs) if (name.startsWith(ORDER)) count++;
  if (count < 2) return ORDER in attrs ? without(attrs, isOrder) : attrs;
  const order = orderOf(styleNames(attrs));
  if (order === attrs[ORDER]) return attrs;
  const rest = without(attrs, isOrder);
  return order ? { ...rest, [ORDER]: order } : rest;
}

const isOrder = (name: string) => name === ORDER;

function addState(
  attrs: Draft,
  node: LexicalNode,
  state: Draft,
  sets: Set<string>,
) {
  const { derived } = factsOf(node);
  for (const key in state) {
    if (derived.has(key)) continue;
    const value = state[key];
    if (isSetIn(node, key, value, sets))
      for (const member of value) attrs[`#${key}:${member}`] = true;
    else {
      const own = toJson(value);
      if (own !== undefined) attrs[`$${key}`] = stored(own);
    }
  }
}

/**
 * Whether a key of NodeState is a set, of which each member goes under a name
 * of its own: the app says it with `arraySetValue`, or the document has it as
 * one (an app of another version wrote it).
 */
function isSetIn(
  node: LexicalNode,
  key: string,
  value: unknown,
  sets: Set<string>,
): value is string[] {
  if (!isStringList(value) || key.includes(":")) return false;
  if (sets.has(key)) return true;
  for (const config of node.__state?.knownState.keys() ?? [])
    if (config.key === key && config.schema?.meta.kind === "set") {
      sets.add(key);
      return true;
    }
  return false;
}

const isStringList = (value: unknown): value is string[] =>
  isList(value) && value.every((member) => typeof member === "string");

/** The name of the element that a letter is in: `w:link`. */
const wrapperName = (type: string) => `w:${encodeURIComponent(type)}`;

/** What an inline element gives to each one of its letters. */
export function $wrapperAttrs(element: ElementNode): Attrs {
  const {
    type,
    children: _,
    $slots: _slots,
    ...json
  } = element.exportJSON(true);
  const { derived, sets } = factsOf(element);
  const name = wrapperName(type);
  const attrs: Draft = {};
  const props: Draft = {};
  for (const [prop, value] of Object.entries(json)) {
    // Lexical works them out from the text of the element.
    if (prop === "textFormat" || prop === "textStyle" || derived.has(prop))
      continue;
    if (sets.has(prop) && isStringList(value) && value.length > 0) {
      for (const member of value)
        attrs[`${name}:${encodeURIComponent(prop)}:${member}`] = true;
      continue;
    }
    const own = toJson(value);
    if (own !== undefined) props[prop] = own;
  }
  if (Object.keys(attrs).length === 0 || Object.keys(props).length > 0)
    attrs[name] = props;
  return attrs;
}

/**
 * `attrs` of an inline element (see `$wrapperAttrs`) for one after another that
 * has the same: they are two. The ones that are only lists of ids are one.
 */
export function apart(attrs: Attrs, type: string): Attrs {
  const name = wrapperName(type);
  const props = attrs[name];
  return isRecord(props)
    ? { ...attrs, [name]: { ...props, "+": true } }
    : attrs;
}

/** An inline element of some letters: its type, and what it has. */
export type Wrapper = { type: string; attrs: Attrs };

/**
 * The inline elements that a letter is in, the outer one first: always in the
 * same order, whoever made each one. And what the letter has of its own.
 */
export function unwrap(attrs: Attrs): { own: Attrs; wrappers: Wrapper[] } {
  let byType: Map<string, Draft> | undefined;
  for (const name in attrs)
    if (name.startsWith("w:")) {
      byType ??= new Map();
      const [type = ""] = name.slice(2).split(":", 1);
      const wrapper = byType.get(type);
      if (wrapper) wrapper[name] = attrs[name];
      else byType.set(type, { [name]: attrs[name] });
    }
  if (!byType) return { own: attrs, wrappers: [] };
  const own: Draft = {};
  for (const name in attrs) if (!name.startsWith("w:")) own[name] = attrs[name];
  const wrappers = [...byType]
    .sort(([a], [b]) => (a < b ? -1 : 1))
    .map(([type, wrapper]) => ({ type, attrs: wrapper }));
  return { own, wrappers };
}

/** The JSON of an inline element, without children. */
export function wrapperJson({ type, attrs }: Wrapper): SerializedPartialNode {
  const json: SerializedPartialNode = {
    type: decodeURIComponent(type),
    children: [],
  };
  const lists = new Map<string, string[]>();
  for (const name of Object.keys(attrs).sort()) {
    const [prop, member] = split(name.slice(type.length + 3));
    if (member !== undefined) {
      const list = lists.get(prop);
      if (list) list.push(member);
      else lists.set(prop, [member]);
      continue;
    }
    const props = attrs[name];
    if (isRecord(props))
      for (const key of Object.keys(props))
        if (key !== "+") json[key] = copyOf(props[key]);
  }
  for (const [prop, list] of lists) json[decodeURIComponent(prop)] = list;
  return json;
}

/** What is before the first `:` of a name, and what is after it. */
function split(name: string): [string, string?] {
  const at = name.indexOf(":");
  return at < 0 ? [name] : [name.slice(0, at), name.slice(at + 1)];
}

/** A value of the document can be frozen, and Lexical keeps what it gets. */
const copyOf = (value: unknown) =>
  typeof value === "object" ? toJson(value) : value;

/** The JSON of a node of type `type` that has `attrs`. */
export function jsonOf(attrs: Attrs, type: string): SerializedPartialNode {
  const json: SerializedPartialNode = { type };
  const state: Draft = {};
  let format = 0;
  for (const name of Object.keys(attrs).sort()) {
    const value = attrs[name];
    const key = name.slice(2);
    if (name.startsWith("p:")) json[key] = copyOf(valueOf(value));
    else if (name.startsWith("$"))
      state[name.slice(1)] = copyOf(valueOf(value));
    else if (name.startsWith("#")) {
      const [set, member] = split(name.slice(1));
      const members = state[set];
      state[set] = [...(isList(members) ? members : []), member];
    } else if (name.startsWith("f:"))
      format |=
        FORMATS.find((x) => x.name === name && x.value === value)?.bit ??
        (Number(key) || 0);
  }
  const style = styleNames(attrs)
    .map((name) => `${name}: ${String(attrs[`s:${name}`])};`)
    .join("");
  if (format) json.format = format;
  if (style) json.style = style;
  if (Object.keys(state).length > 0) json.$ = state;
  return json;
}

/** Keeps the names of the sets of NodeState that `attrs` has (see `isSetIn`). */
export function learnSets(attrs: Attrs, sets: Set<string>) {
  for (const name in attrs)
    if (name.startsWith("#")) sets.add(split(name.slice(1))[0]);
}

/** Letters side by side have the same object nearly always. */
export function sameAttrs(left: Attrs, right: Attrs) {
  if (left === right) return true;
  for (const name in left)
    if (!(name in right) || !sameJson(left[name], right[name])) return false;
  for (const name in right) if (!(name in left)) return false;
  return true;
}

/** What `left` must get to be `right`: `null` for what it must lose. */
export function difference(left: Attrs, right: Attrs): Attrs | undefined {
  if (left === right) return undefined;
  let diff: Draft | undefined;
  for (const name in right)
    if (!(name in left) || !sameJson(left[name], right[name]))
      (diff ??= {})[name] = right[name];
  for (const name in left) if (!(name in right)) (diff ??= {})[name] = null;
  return diff;
}

/**
 * `has` with what changed from `was` to `now`, also in the props of one value: a
 * change by somebody who does not see all that it has.
 */
export function merge(now: Attrs, was: Attrs, has: Attrs): Attrs {
  const all: Draft = { ...has };
  for (const name in { ...was, ...now }) {
    const [value, old] = [now[name], was[name]];
    if (sameJson(value, old)) continue;
    const own = has[name];
    if (isRecord(value) && isRecord(own))
      all[name] = merge(value, isRecord(old) ? old : NO_ATTRS, own);
    else if (value === undefined) delete all[name];
    else all[name] = value;
  }
  return all;
}

/** `attrs` without the ones that `isOut` says. */
export function without(attrs: Attrs, isOut: (name: string) => boolean): Attrs {
  let rest: Draft | undefined;
  for (const name in attrs)
    if (isOut(name)) {
      rest ??= { ...attrs };
      delete rest[name];
    }
  return rest ?? attrs;
}

/** What makes a node of some letters: a text typed inside a mention is not one. */
export const isOfNode = (name: string) =>
  name === "type" || name === "+" || name.startsWith("p:");

export const isFormat = (name: string) =>
  name.startsWith("f:") || name.startsWith("s:");

/** The look of a text, which a line break does not have. */
export const isLook = (name: string) => isFormat(name) || name.startsWith("p:");
