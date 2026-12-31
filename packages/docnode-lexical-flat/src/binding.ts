import type { Doc } from "@docukit/docnode";
import {
  $getNodeByKey,
  $getRoot,
  getRegisteredNode,
  INTERNAL_isInlineContent,
  type LexicalEditor,
  type LexicalNode,
  type NodeKey,
} from "lexical";
import { without, type Attrs, type Wrapper } from "./attrs.js";
import { LexicalDocNode, rootOf, type Holder } from "./config.js";
import { holderIn } from "./docLines.js";
import { Ranges, type Run } from "./ranges.js";
import { isRecord } from "./json.js";
import type { Kept } from "./selection.js";
import { listTypes } from "./structure.js";
import { newNote, type Note } from "./undoStep.js";

/** A line, or the letters of a container without lines, as the editor shows it. */
export type Shown = {
  /** The ids of its marks, if it had them. */
  start: string | undefined;
  end: string | undefined;
  text: string;
  runs: readonly Run[];
  isContainer: boolean;
};

type Typist = { session: string; clock: number };
/** All the editors of a document type in the same session. */
const typists = new WeakMap<Doc, Typist>();

/** 9 random letters: two bindings with the same ones could write one range. */
function newTag() {
  const [a = 0, b = 0] = crypto.getRandomValues(new Uint32Array(2));
  return (a * 2 ** 14 + (b >>> 18)).toString(36).padStart(9, "0");
}

/**
 * An editor and its document, and which line of the document each block of the
 * editor is. The NAME of a line is the id of its START, or of its END if
 * somebody deleted that one, or of its first letter.
 */
export class Binding {
  readonly root: Holder;
  readonly ranges: Ranges;
  /** The names of the lines that the editor shows, and their nodes. */
  readonly names = new Map<NodeKey, string>();
  readonly keys = new Map<string, NodeKey>();
  /**
   * The letters of each line that the editor shows. The document can have other
   * ones already: another person changed it, and the editor has not shown it.
   */
  readonly shown = new Map<NodeKey, Shown>();
  /** The same of the containers without lines (see `$isBare`). */
  readonly bare = new Map<NodeKey, Shown>();
  /**
   * The ids of the containers of the document (see `LexicalDocNode`), by their
   * line. Not the nodes: an abort of `ordered()` makes them again.
   */
  readonly containers = new Map<string, string>();
  /** The keys of NodeState that are sets (see `$attrsOf`). */
  readonly sets = new Set<string>();
  private readonly _listTypes: ReadonlyMap<string, string>;
  /**
   * What the nodes of this app do not keep, as `type name`: an app of another
   * version wrote it. It stays in the document.
   */
  private readonly _unknown = new Set<string>();
  /** The types of the document that this app does not have: see `has`. */
  readonly missing = new Set<string>();
  /** The last letter that the user typed, in any editor of the document. */
  readonly typist: Typist;
  /** What the last edit of the user did. */
  note: Note = newNote();
  /** The selection after the last update of the editor. */
  kept: Kept | undefined;
  /** Of the keys of the ranges that this binding makes. */
  private readonly _tag = newTag();
  private _count = 0;

  constructor(
    readonly editor: LexicalEditor,
    readonly doc: Doc,
  ) {
    this._listTypes = listTypes(editor);
    this.typist = typists.get(doc) ?? { session: "", clock: -1 };
    typists.set(doc, this.typist);
    this.root = rootOf(doc);
    this.ranges = new Ranges(this.root.additionalState);
    for (let node = this.root.first; node; node = node.next)
      if (node.is(LexicalDocNode))
        this.containers.set(node.state.l.get(), node.id);
  }

  bind(name: string, key: NodeKey) {
    const oldKey = this.keys.get(name);
    if (oldKey !== undefined) this.names.delete(oldKey);
    const oldName = this.names.get(key);
    if (oldName !== undefined) this.keys.delete(oldName);
    this.names.set(key, name);
    this.keys.set(name, key);
  }

  /** The editor does not have a node any more. */
  forget(key: NodeKey) {
    const name = this.names.get(key);
    if (name !== undefined && this.keys.get(name) === key)
      this.keys.delete(name);
    this.names.delete(key);
    this.shown.delete(key);
    this.bare.delete(key);
  }

  /** A key for a new range (see `ranges.ts`), which nobody else has. */
  newKey() {
    const { additionalState } = this.root;
    let key: string;
    do key = `~${this._tag}${(this._count++).toString(36)}`;
    while (additionalState.get(key) !== null);
    return key;
  }

  /** The node of the line `name`, if the editor has it. */
  $nodeOf(name: string): LexicalNode | undefined {
    const key = this.keys.get(name);
    return key === undefined ? undefined : ($getNodeByKey(key) ?? undefined);
  }

  /** The container that a line is. */
  containerOf(name: string): Holder | undefined {
    const id = this.containers.get(name);
    return id === undefined ? undefined : holderIn(this, id);
  }

  /** The holder of the text of a zone of the editor (see `LexicalDocNode`). */
  holderOf(key: NodeKey): Holder | undefined {
    if (key === "root") return this.root;
    const name = this.names.get(key);
    return name === undefined ? undefined : this.containerOf(name);
  }

  /** The element of the editor that shows the text of `holder`. */
  $elementOf(holder: Holder): LexicalNode | undefined {
    if (holder === this.root) return $getRoot();
    return this.isIn(holder) ? this.$nodeOf(holder.state.l.get()) : undefined;
  }

  /**
   * The line that the user composes a letter in (Japanese, or any word on
   * Android). A change of its nodes would end that, so what other people do in
   * it is shown once it is done.
   */
  $composed(): NodeKey | undefined {
    const key = this.editor._compositionKey;
    let node = key === null ? null : $getNodeByKey(key);
    while (node && !this.names.has(node.getKey())) {
      if (!INTERNAL_isInlineContent(node)) return undefined;
      node = node.getParent();
    }
    return node?.getKey();
  }

  /**
   * The list of a line, if it is an item. Of two people who change what the
   * line is, one can leave its type and the other one its list.
   */
  listOf({ type, g: props }: Attrs): Attrs | undefined {
    const list = typeof type === "string" && this._listTypes.get(type);
    if (!list) return undefined;
    return isRecord(props) ? props : { type: list };
  }

  /** Whether this app has a type of node. The editor shows the rest without it. */
  has(type: string) {
    const isHere = getRegisteredNode(this.editor, type) !== undefined;
    if (!isHere) this.missing.add(type);
    return isHere;
  }

  isIn(holder: Holder) {
    return this.doc.getNodeById(holder.id) === holder;
  }

  /** Whether the nodes of this app keep all that the document has. */
  get knowsAll() {
    return this._unknown.size === 0;
  }

  /** `attrs` as a node of this app has them once it is made with them. */
  known(attrs: Attrs, type: string): Attrs {
    if (this.knowsAll) return attrs;
    return without(attrs, (name) => this._unknown.has(`${type} ${name}`));
  }

  /** What a node of this app does not keep of `attrs`. */
  unknown(attrs: Attrs, type: string): Attrs {
    return without(attrs, (name) => !this._unknown.has(`${type} ${name}`));
  }

  /** An inline element as a node of this app has it (see `known`). */
  knownWrapper({ type, attrs }: Wrapper): Wrapper {
    if (this.knowsAll) return { type, attrs };
    const known: Record<string, unknown> = {};
    for (const name in attrs) {
      const props = attrs[name];
      known[name] = isRecord(props)
        ? without(props, (prop) => this._unknown.has(`${name} ${prop}`))
        : props;
    }
    return { type, attrs: known };
  }

  /** `attrs` with what this app does not know of the same inline elements. */
  withUnknown(attrs: Attrs, has: Attrs): Attrs {
    const all: Record<string, unknown> = { ...attrs };
    for (const name in attrs) {
      const [own, old] = [attrs[name], has[name]];
      if (!name.startsWith("w:") || !isRecord(own) || !isRecord(old)) continue;
      const isKnown = (prop: string) => !this._unknown.has(`${name} ${prop}`);
      all[name] = { ...own, ...without(old, isKnown) };
    }
    return all;
  }

  /** The nodes of a type do not keep a prop. */
  learn(type: string, name: string) {
    this._unknown.add(`${type} ${name}`);
  }
}
