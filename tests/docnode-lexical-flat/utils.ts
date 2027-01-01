import { Doc, type JsonDoc, type Operations } from "@docukit/docnode";
import {
  createLexicalDocNodeConfig,
  syncLexicalWithDoc,
  type PresenceSelection,
} from "@docukit/docnode-lexical-flat";
import { CodeNode } from "@lexical/code-core";
import { AutoLinkNode, LinkNode } from "@lexical/link";
import {
  $createListItemNode,
  $createListNode,
  $isListItemNode,
  $isListNode,
  ListItemNode,
  ListNode,
  type ListType,
} from "@lexical/list";
import { MarkNode } from "@lexical/mark";
import { HeadingNode, QuoteNode } from "@lexical/rich-text";
import {
  $createTableCellNode,
  $createTableNode,
  $createTableRowNode,
  TableCellNode,
  TableNode,
  TableRowNode,
} from "@lexical/table";
import {
  $createParagraphNode,
  $createRangeSelection,
  $createTextNode,
  $getRoot,
  $getSelection,
  $isElementNode,
  $isLineBreakNode,
  $isRangeSelection,
  $isTextNode,
  $setSelection,
  COLLABORATION_TAG,
  createEditor,
  FOCUS_COMMAND,
  REDO_COMMAND,
  UNDO_COMMAND,
  type EditorState,
  type ElementNode,
  type Klass,
  type LexicalEditor,
  type LexicalNode,
  type PointType,
  type RangeSelection,
} from "lexical";
import { expect } from "vitest";
import { isCrdt, testMode } from "../utils/mode.js";
import { withSession } from "../utils/session.js";

/** Somebody with an editor and their copy of the document. */
export type Peer = {
  doc: Doc;
  editor: LexicalEditor;
  options: PeerOptions;
  /** Their changes that the others do not have. */
  sent: Operations[];
  /** The document that all of them had the last time. */
  shared: JsonDoc;
  /** How many times they opened it. */
  opened: number;
  /** The last selection that they sent. */
  presence?: PresenceSelection | undefined;
  unbind: () => void;
};

export type PeerOptions = {
  /** The nodes of the app, besides the ones of Lexical's packages. */
  nodes?: readonly Klass<LexicalNode>[];
  /** Gets the errors of the editor, which are thrown without it. */
  onError?: (error: Error) => void;
  /** Puts the editor in the page, and keeps what it sends of its selection. */
  isInPage?: boolean;
  /** Edits with less time than this between them are one step of the undo. */
  mergeInterval?: number;
};

/** Undoes the last thing that `peer` did, or does it again. */
export const undo = ({ editor }: Peer) =>
  editor.dispatchCommand(UNDO_COMMAND, undefined);
export const redo = ({ editor }: Peer) =>
  editor.dispatchCommand(REDO_COMMAND, undefined);

const EMPTY = open(["docnode-lexical-flat", {}], {}).toJSON();

const CORE_NODES: Klass<LexicalNode>[] = [
  HeadingNode,
  QuoteNode,
  ListNode,
  ListItemNode,
  LinkNode,
  AutoLinkNode,
  MarkNode,
  CodeNode,
  TableNode,
  TableRowNode,
  TableCellNode,
];

const throwIt = (error: Error) => {
  throw error;
};

function open(json: JsonDoc, { mergeInterval = 0 }: PeerOptions) {
  const config = {
    ...createLexicalDocNodeConfig({
      mode: testMode(),
      undoManager: { maxUndoSteps: 100, mergeInterval },
    }),
    id: "01kc52hq510g6y44jhq0wqrjb3",
  };
  const doc = Doc.fromJSON(config, json);
  // Else the first edit, right after this, is one more change of the load.
  doc.forceCommit();
  return doc;
}

/** Somebody who opens the document `json`. */
export function createPeer(json = EMPTY, options: PeerOptions = {}): Peer {
  const { nodes = [], onError = throwIt, isInPage = false } = options;
  const editor = createEditor({
    namespace: "test",
    nodes: [...CORE_NODES, ...nodes],
    onError,
  });
  if (isInPage) {
    // The cursors of other people are drawn next to the root of the editor.
    const parent = document.createElement("div");
    const root = document.createElement("div");
    root.contentEditable = "true";
    parent.append(root);
    document.body.append(parent);
    editor.setRootElement(root);
  }
  // Before the binding, which can show something else then.
  editor.registerUpdateListener(({ editorState, tags }) => {
    if (!tags.has(COLLABORATION_TAG)) edited.set(editor, editorState);
  });
  const peer: Peer = {
    doc: open(json, options),
    editor,
    options,
    sent: [],
    shared: json,
    opened: 1,
    unbind: () => undefined,
  };
  bind(peer);
  return peer;
}

/** The same person with another editor of the same document. */
export function openAgain(peer: Peer): Peer {
  const editor = createEditor({ nodes: CORE_NODES, onError: throwIt });
  return { ...peer, editor, unbind: syncLexicalWithDoc(editor, peer.doc) };
}

const receiving = new WeakSet<Peer>();

function bind(peer: Peer) {
  const { editor, doc, options } = peer;
  const setPresence = (selection: PresenceSelection | undefined) => {
    peer.presence = selection;
  };
  const unsync = syncLexicalWithDoc(
    editor,
    doc,
    options.isInPage ? { setPresence } : {},
  );
  const unlisten = doc.onChange(({ operations }) => {
    if (!receiving.has(peer)) peer.sent.push(operations);
  });
  peer.unbind = () => {
    unlisten();
    unsync();
  };
}

/** Some people, two or `count`, with the document that `$build` makes. */
export function createPeers(
  $build: () => void,
  { count = 2, ...options }: PeerOptions & { count?: number } = {},
): Peer[] {
  const { nodes = [] } = options;
  const json = withSession(0, () => {
    const seed = createPeer(EMPTY, { nodes });
    update(seed, $build);
    // The document has what the editor of its author shows.
    shown(seed);
    return seed.doc.toJSON();
  });
  // The session of each one goes after the one before: of two changes of the
  // same thing at the same time, the one of the last person stays.
  return Array.from({ length: count }, (_, index) =>
    withSession(index + 1, () => createPeer(json, options)),
  );
}

/** What each editor had after the last edit of its user. */
const edited = new WeakMap<LexicalEditor, EditorState>();

/**
 * Does `$edit` in an update of the editor of `peer`. The editor must keep what
 * the user did: it shows the document, which has it.
 */
export function update({ editor }: Peer, $edit: () => void) {
  edited.delete(editor);
  editor.update($edit, { discrete: true });
  const state = edited.get(editor);
  if (state)
    expect(visible(editor.getEditorState())).toStrictEqual(visible(state));
}

/**
 * A state as JSON, without what nobody sees:
 *
 * - The props of what is only there to have a list. An item like that has the
 *   ones of the item that somebody indented, and a list with only such items is
 *   one of the type of its lines.
 * - The look of what is typed in a line once it is empty, if it is not.
 */
function visible(state: EditorState) {
  const json = JSON.stringify(state.toJSON());
  const own: unknown = JSON.parse(json, (_, value: unknown) => {
    if (
      isNest(value) ||
      (isNodeOf(value, "list") && value.children.every(isNest))
    )
      return { type: value.type, children: value.children };
    if (!isRecord(value) || !Array.isArray(value.children)) return value;
    if (value.children.length === 0) return value;
    return { ...value, textFormat: 0, textStyle: "" };
  });
  return own;
}

const isNest = (value: unknown): value is Nested<"listitem"> =>
  isNodeOf(value, "listitem") &&
  value.children.length === 1 &&
  isNodeOf(value.children[0], "list");

type Nested<T> = { type: T; children: unknown[] };

const isNodeOf = <T extends string>(
  value: unknown,
  type: T,
): value is Nested<T> =>
  isRecord(value) && value.type === type && Array.isArray(value.children);

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null;

/**
 * All of them get what the others did. In `ordered()` there is a server that
 * puts the changes in the order of `peers`: who has changes that it does not
 * have yet opens the document again, with those after the ones of the others.
 */
export function syncAll(peers: readonly Peer[]) {
  const sent = peers.map((peer) => ({ peer, batches: peer.sent.splice(0) }));
  for (const [index, { peer, batches }] of sent.entries()) {
    const others = sent.flatMap((own) =>
      own.peer === peer ? [] : own.batches,
    );
    if (others.length === 0) continue;
    if (isCrdt() || batches.length === 0) {
      receive(peer, others);
      continue;
    }
    const isFirst = sent.slice(0, index).every((own) => !own.batches.length);
    if (isFirst) receive(peer, others);
    else {
      const history = peer.doc.undoManager.exportHistory();
      peer.unbind();
      // Another session each time: two letters never have the same id.
      const session = 100 * peer.opened++ + index;
      peer.doc = withSession(session, () => open(peer.shared, peer.options));
      for (const own of sent) receive(peer, own.batches);
      peer.doc.undoManager.importHistory(history);
      bind(peer);
    }
  }
  for (const peer of peers) peer.shared = peer.doc.toJSON();
}

function receive(peer: Peer, batches: readonly Operations[]) {
  receiving.add(peer);
  for (const batch of batches)
    peer.doc.applyOperations(batch, { skipUndo: true });
  peer.doc.forceCommit();
  receiving.delete(peer);
}

/**
 * What the editor shows, one line for each block: `heading: some [bold]text`.
 * Somebody who opens the document now must see the same.
 */
export function shown({ doc, editor, options }: Peer) {
  const state = editor.getEditorState();
  const { nodes = [] } = options;
  const other = createPeer(doc.toJSON(), { nodes });
  expect(visible(other.editor.getEditorState())).toStrictEqual(visible(state));
  return state.read(() => $getRoot().getChildren().map($print).join("\n"));
}

/** What all of them see, which must be the same. */
export function shownByAll(peers: readonly Peer[]) {
  const [first = "", ...others] = peers.map(shown);
  for (const other of others) expect(other).toBe(first);
  return first;
}

const FORMATS = [
  "bold",
  "italic",
  "strikethrough",
  "underline",
  "code",
] as const;

function $print(node: LexicalNode): string {
  if ($isTextNode(node)) {
    const marks: string[] = FORMATS.filter((format) => node.hasFormat(format));
    if (node.getStyle()) marks.push(node.getStyle());
    if (node.getType() !== "text") marks.push(node.getType());
    const text = node.getTextContent();
    return marks.length > 0 ? `[${marks.join(" ")}]${text}[/]` : text;
  }
  if ($isLineBreakNode(node)) return "⏎";
  const type = $isListNode(node)
    ? node.getListType()
    : node.getType() === "paragraph"
      ? "p"
      : node.getType();
  if (!$isElementNode(node)) return `(${type})`;
  const children = node.getChildren().map($print);
  if (node.isInline()) return `[${type}]${children.join("")}[/]`;
  if ($isListItemNode(node))
    return $isListNode(node.getFirstChild())
      ? children.join("\n")
      : `${node.getValue()}. ${children.join("")}`.trimEnd();
  if (node.getChildren().every($isInLine))
    return `${type}: ${children.join("")}`.trimEnd();
  const lines = children.join("\n").split("\n");
  return [`${type}:`, ...lines.map((line) => `  ${line}`)].join("\n");
}

const $isInLine = (node: LexicalNode) =>
  $isElementNode(node) ? node.isInline() : !node.isInline || node.isInline();

/** The lines of the editor, wherever they are: paragraphs, items... */
export function $lines(): ElementNode[] {
  const $in = (node: LexicalNode): ElementNode[] => {
    if (!$isElementNode(node)) return [];
    const isLine =
      !["root", "list", "table", "tablerow", "tablecell"].includes(
        node.getType(),
      ) && node.getChildren().every((child) => $isInLine(child));
    return isLine ? [node] : node.getChildren().flatMap($in);
  };
  return $in($getRoot());
}

/** The first line with the text `text`. */
export function $line(text: string) {
  const line = $lines().find((node) => node.getTextContent() === text);
  if (!line) throw new Error(`No line "${text}"`);
  return line;
}

export const $paragraph = (text = "") =>
  $createParagraphNode().append(...(text ? [$createTextNode(text)] : []));

export const $paragraphs = (...texts: string[]) =>
  $getRoot().append(...texts.map($paragraph));

/** A list, with an item for each text: two spaces before one are a level. */
export function $list(type: ListType, ...texts: string[]) {
  const list = $createListNode(type);
  for (const text of texts) {
    const own = text.trimStart();
    const item = $createListItemNode().append($createTextNode(own));
    list.append(item);
    item.setIndent((text.length - own.length) / 2);
  }
  return list;
}

/** The item with the text `text`. */
export function $item(text: string) {
  const item = $line(text);
  if (!$isListItemNode(item)) throw new Error(`"${text}" is not an item`);
  return item;
}

/** A table with a paragraph in each cell. */
export const $table = (rows: readonly (readonly string[])[]) =>
  $createTableNode().append(
    ...rows.map((cells) =>
      $createTableRowNode().append(
        ...cells.map((text) => $createTableCellNode().append($paragraph(text))),
      ),
    ),
  );

/**
 * Selects what `marked` says: the texts of all the lines of the editor, with `|`
 * where the caret is, or `[` and `]` where the selection starts and ends. A
 * backward selection has `]` before `[`.
 */
export function $select(marked: string): RangeSelection {
  const places = new Map<string, [line: number, offset: number]>();
  for (const [index, line] of marked.split("\n").entries()) {
    let offset = 0;
    for (const char of line)
      if ("|[]".includes(char)) places.set(char, [index, offset]);
      else offset += char.length;
  }
  const anchor = places.get("|") ?? places.get("[");
  const focus = places.get("|") ?? places.get("]");
  if (!anchor || !focus) throw new Error(`No selection in "${marked}"`);
  const selection = $createRangeSelection();
  $setPoint(selection.anchor, anchor);
  $setPoint(selection.focus, focus);
  $setSelection(selection);
  // As `onSelectionChange` of Lexical: what is typed there has the same.
  const [start, end] = selection.isBackward()
    ? [selection.focus, selection.anchor]
    : [selection.anchor, selection.focus];
  const texts = selection.getNodes().filter($isTextNode);
  const [first, ...others] = selection.isCollapsed()
    ? texts
    : texts.filter(
        (x) =>
          !(x.is(start.getNode()) && start.offset === x.getTextContentSize()) &&
          !(x.is(end.getNode()) && end.offset === 0),
      );
  if (first) {
    selection.setFormat(
      others.reduce((format, x) => format & x.getFormat(), first.getFormat()),
    );
    selection.setStyle(first.getStyle());
  }
  return selection;
}

function $setPoint(point: PointType, [index, offset]: [number, number]) {
  const line = $lines()[index];
  if (!line) throw new Error(`No line ${index}`);
  let left = offset;
  for (const node of line.getAllTextNodes()) {
    const size = node.getTextContentSize();
    if (left <= size) return point.set(node.getKey(), left, "text");
    left -= size;
  }
  point.set(line.getKey(), 0, "element");
}

/** Selects what `marked` says, and does `$edit` there, as a person does. */
export function editAt(
  peer: Peer,
  marked: string,
  $edit: (selection: RangeSelection) => void,
) {
  update(peer, () => $edit($select(marked)));
}

/** Types `text` where `marked` says. */
export const typeAt = (peer: Peer, marked: string, text: string) =>
  editAt(peer, marked, (selection) => selection.insertText(text));

/** Types each letter of `text` in an update of its own, where the caret is. */
export function typeKeys(peer: Peer, text: string) {
  for (const letter of text)
    update(peer, () => {
      const selection = $getSelection();
      if (!$isRangeSelection(selection)) throw new Error("No selection");
      selection.insertText(letter);
    });
}

/** The lines of the editor with the selection, as `$select` reads it. */
export function selected({ editor }: Peer) {
  return editor.getEditorState().read(() => {
    const selection = $getSelection();
    const lines = $lines().map((line) => line.getTextContent());
    if (!$isRangeSelection(selection)) return lines.join("\n");
    const { anchor, focus } = selection;
    const marks = selection.isCollapsed()
      ? [{ mark: "|", ...$placeOf(anchor) }]
      : [
          { mark: "[", ...$placeOf(anchor) },
          { mark: "]", ...$placeOf(focus) },
        ];
    if (selection.isBackward()) marks.reverse();
    for (const { mark, line, offset } of marks.reverse()) {
      const text = lines[line] ?? "";
      lines[line] = text.slice(0, offset) + mark + text.slice(offset);
    }
    return lines.join("\n");
  });
}

/** The line of a point, and how many letters are before it there. */
function $placeOf({ key, offset, type }: PointType) {
  for (const [line, node] of $lines().entries()) {
    if (node.getKey() === key) {
      const before = node.getChildren().slice(0, offset);
      return {
        line,
        offset: before.map((x) => x.getTextContent()).join("").length,
      };
    }
    let before = 0;
    for (const text of node.getAllTextNodes()) {
      if (type === "text" && text.getKey() === key)
        return { line, offset: before + offset };
      before += text.getTextContentSize();
    }
  }
  throw new Error(`The selection is in no line: ${key} ${offset} ${type}`);
}

/** The selection that `peer` sends to the others, once their editor has the focus. */
export function presenceOf(peer: Peer) {
  peer.editor.dispatchCommand(FOCUS_COMMAND, new FocusEvent("focus"));
  if (!peer.presence) throw new Error("No presence");
  return peer.presence;
}

/** What `peer` draws of the person named `name`: who they are, and where. */
export function cursorOf({ editor }: Peer, name: string) {
  const labels = editor
    .getRootElement()
    ?.parentElement?.querySelectorAll("span");
  const label = [...(labels ?? [])].find((span) => span.textContent === name);
  // The first one with the text is the last box of the selection.
  const box = label?.style.width ? label : undefined;
  const names = label?.querySelectorAll("span") ?? [];
  const own = [...names].at(-1);
  if (!box || !own) return undefined;
  const placeOf = (element: Element) => {
    const { top, bottom, left, right } = element.getBoundingClientRect();
    return { top, bottom, left, right };
  };
  return { name: placeOf(own), box: placeOf(box) };
}
