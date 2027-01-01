import {
  $isElementNode,
  getComposedSchemaFields,
  getDeclaredNodeStructure,
  INTERNAL_isInlineContent,
  type ElementNode,
  type Klass,
  type LexicalEditor,
  type LexicalNode,
} from "lexical";

/**
 * What a node is for the document. It comes from what its class declares in
 * `$config()` (`inline`, `children`, `mergeAdjacent`), as in `@lexical/y`: no
 * class is named here, so the nodes of an app are stored as the ones of
 * Lexical.
 *
 * - `inline`: what goes in a line: a text, a line break, a link, an icon.
 * - `line`: a block that holds inline content: a paragraph, a list item.
 * - `group`: a list. The document does not have it: each one of its lines says
 *   which list it is in.
 * - `leaf`: a block without children: a horizontal rule, a video. It is a line
 *   without letters.
 * - `container`: any other element: a table, a row, a cell, two columns. It is
 *   a line without letters too, and a DocNode, whose text has the lines that
 *   are in it (see `LexicalDocNode`).
 */
export type Kind = "inline" | "line" | "group" | "leaf" | "container";

type Structure = ReturnType<typeof getDeclaredNodeStructure>;

type ClassFacts = {
  kind: "line" | "group" | "container";
  /** It holds blocks, whatever they are: its text is a zone. */
  holdsBlocks: boolean;
  /** Its props that are sets: two people can add a member at the same time. */
  sets: ReadonlySet<string>;
  /** Its props that its own code works out (the number of a list item). */
  derived: ReadonlySet<string>;
  /** Two of them side by side with the same props are one (a link). */
  isMerged: boolean;
};

const factsByClass = new WeakMap<Klass<LexicalNode>, ClassFacts>();

/** What the class of a node declares. */
export function factsOf(node: LexicalNode): ClassFacts {
  const klass = node.constructor;
  let facts = factsByClass.get(klass);
  if (!facts) {
    const declared = getDeclaredNodeStructure(klass);
    facts = {
      kind: isLine(declared)
        ? "line"
        : isGroup(declared)
          ? "group"
          : "container",
      holdsBlocks: declared.children === "block",
      sets: setsOf(klass),
      derived: declared.derived,
      isMerged: declared.mergeAdjacent !== undefined,
    };
    factsByClass.set(klass, facts);
  }
  return facts;
}

/** The props that a class declares with `arraySetValue`. */
function setsOf(klass: Klass<LexicalNode>) {
  const fields = Object.entries(getComposedSchemaFields(klass));
  const sets = new Set(
    fields.filter(([, { meta }]) => meta.kind === "set").map(([name]) => name),
  );
  // `MarkNode` declares its ids as a list, and they are a set (`addID`).
  if ("addID" in klass.prototype) sets.add("ids");
  return sets;
}

/** The type of a list for each type of line that only a list can have. */
export function listTypes({ _nodes: nodes }: LexicalEditor) {
  const types = new Map<string, string>();
  for (const { klass } of nodes.values()) {
    const { children } = getDeclaredNodeStructure(klass);
    if (!isList(children) || !isGroup(getDeclaredNodeStructure(klass)))
      continue;
    for (const { klass: item } of nodes.values())
      if (
        !types.has(item.getType()) &&
        children.some(
          (child) =>
            child === item ||
            (child !== "inline" && item.prototype instanceof child),
        )
      )
        types.set(item.getType(), klass.getType());
  }
  return types;
}

export function $kindOf(node: LexicalNode): Kind {
  if (INTERNAL_isInlineContent(node)) return "inline";
  return $isElementNode(node) ? factsOf(node).kind : "leaf";
}

/** Lists: they hold only lines, and two side by side are one. */
const isGroup = ({ children, mergeAdjacent }: Structure) =>
  isList(children) &&
  children.length > 0 &&
  mergeAdjacent !== undefined &&
  children.every(
    (child) =>
      child !== "inline" && holdsInline(getDeclaredNodeStructure(child)),
  );

/** Inline content, and maybe lists of more of them, as a list item. */
const isLine = (structure: Structure) =>
  holdsInline(structure) &&
  (!isList(structure.children) ||
    structure.children.every(
      (child) => child === "inline" || isGroup(getDeclaredNodeStructure(child)),
    ));

const holdsInline = ({ children }: Structure) =>
  children === "inline" || (isList(children) && children.includes("inline"));

const isList = (
  children: Structure["children"],
): children is Exclude<Structure["children"], string | undefined> =>
  Array.isArray(children);

/**
 * Whether an element that its class says nothing about has only inline content
 * now: its text is only letters then, without lines.
 */
export function $isBare(element: ElementNode) {
  if (factsOf(element).kind !== "container" || factsOf(element).holdsBlocks)
    return false;
  const children = element.getChildren();
  return children.length > 0 && children.every(INTERNAL_isInlineContent);
}
