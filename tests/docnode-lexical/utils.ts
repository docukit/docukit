import {
  Doc,
  type DocNode,
  type JsonDoc,
  type JsonDocNode,
  type Operations,
  operationsSince,
  versionOf,
} from "@docukit/docnode";
import {
  _INTERNAL_decodeCrdtOperations as decodeCrdt,
  _INTERNAL_decodeOperations as decodeOrdered,
  _INTERNAL_mergeOperations as mergeOperations,
} from "@docukit/docnode/internal";
import {
  LexicalDocNode,
  createLexicalDocNodeConfig,
  syncLexicalWithDoc,
  type PresenceSelection,
} from "@docukit/docnode-lexical";
import { AutoLinkNode, LinkNode } from "@lexical/link";
import { ListItemNode, ListNode } from "@lexical/list";
import { MarkNode } from "@lexical/mark";
import { HeadingNode, QuoteNode } from "@lexical/rich-text";
import {
  $createParagraphNode,
  $createRangeSelection,
  $createTextNode,
  $getRoot,
  $getSelection,
  $isElementNode,
  $isParagraphNode,
  $isRangeSelection,
  $isTextNode,
  $parseSerializedNode,
  $setSelection,
  createEditor,
  FOCUS_COMMAND,
  type Klass,
  type LexicalEditor,
  type LexicalNode,
  type PointType,
  type RangeSelection,
} from "lexical";
import { expect } from "vitest";
import { isCrdt, testMode } from "../utils/mode.js";
import { withSession } from "../utils/session.js";

export const createLexicalDoc = ({
  enableUndoManager = true,
  mergeInterval = 0,
}: { enableUndoManager?: boolean; mergeInterval?: number } = {}): Doc => {
  const doc = Doc.fromJSON(
    {
      ...createLexicalDocNodeConfig({
        type: "root",
        mode: testMode(),
        undoManager: {
          maxUndoSteps: enableUndoManager ? 100 : 0,
          mergeInterval,
        },
      }),
      id: "01kc52hq510g6y44jhq0wqrjb3",
    },
    ["root", {}],
  );
  doc.forceCommit();
  return doc;
};

/**
 * A replica: a document, its editor, the batches its own edits made, and the
 * document it started from. With presence, the selection it sent last.
 */
export type Peer = {
  doc: Doc;
  editor: LexicalEditor;
  sent: Operations[];
  start: JsonDoc;
  presence?: PresenceSelection | undefined;
};

/**
 * What a replica has besides its editor: undo (`doc.undoManager`), and
 * presence, whose editor is in the page (a browser test).
 */
export type PeerOptions = {
  undo?: boolean;
  presence?: boolean;
  /** Gets the errors of the editor, which are thrown without it. */
  onError?: (error: Error) => void;
};

const peerConfig = {
  ...createLexicalDocNodeConfig({ type: "root", mode: testMode() }),
  id: "01kc52hq510g6y44jhq0wqrjb3",
};

/** The core nodes of Lexical's packages, which every test editor has. */
const CORE_NODES: Klass<LexicalNode>[] = [
  HeadingNode,
  QuoteNode,
  ListNode,
  ListItemNode,
  LinkNode,
  AutoLinkNode,
  MarkNode,
];

/** A replica of the stored document `json`, with the `nodes` of its editor. */
export function createPeer(
  json: JsonDoc,
  nodes: Klass<LexicalNode>[] = [],
  { undo = false, presence = false, onError }: PeerOptions = {},
): Peer {
  const config = undo
    ? { ...peerConfig, undoManager: { maxUndoSteps: 100, mergeInterval: 0 } }
    : peerConfig;
  const doc = Doc.fromJSON(config, json);
  doc.forceCommit();
  const editor = createEditor({
    namespace: "test",
    nodes: [...CORE_NODES, ...nodes],
    onError:
      onError ??
      ((error) => {
        throw error;
      }),
  });
  const peer: Peer = { doc, editor, sent: [], start: json };
  if (presence) {
    // The cursors of other people are drawn next to the editor's root.
    const parent = document.createElement("div");
    const root = document.createElement("div");
    root.contentEditable = "true";
    parent.append(root);
    document.body.append(parent);
    editor.setRootElement(root);
  }
  syncLexicalWithDoc(
    editor,
    doc,
    presence ? { setPresence: (selection) => (peer.presence = selection) } : {},
  );
  doc.onChange(({ operations }) => {
    if (!applying.has(peer)) peer.sent.push(operations);
  });
  return peer;
}

const applying = new WeakSet<Peer>();

/** `count` replicas of a paragraph with one text node of `text`. */
export function createTextPeers(
  text: string,
  count = 2,
  nodes: Klass<LexicalNode>[] = [],
): Peer[] {
  return createParagraphPeers([text], count, {}, nodes);
}

/** `count` replicas of one paragraph per text, each with one text node. */
export function createParagraphPeers(
  texts: string[],
  count = 2,
  options: PeerOptions = {},
  nodes: Klass<LexicalNode>[] = [],
): Peer[] {
  return createPeers(
    () => {
      $getRoot().append(
        ...texts.map((text) =>
          $createParagraphNode().append($createTextNode(text)),
        ),
      );
    },
    count,
    nodes,
    options,
  );
}

/** `count` replicas of the editor `$build` makes, with `nodes`. */
export function createPeers(
  $build: () => void,
  count = 2,
  nodes: Klass<LexicalNode>[] = [],
  options: PeerOptions = {},
): Peer[] {
  // Each session is after the one before: in crdt(), when edits made at once
  // tie, the one of the last replica is the newer one.
  const json = withSession(0, () => seedOf($build, nodes)).doc.toJSON();
  return Array.from({ length: count }, (_, i) =>
    withSession(i + 1, () => createPeer(json, nodes, options)),
  );
}

/**
 * Writes the JSON of a Lexical block into a DocNode, as the binding stores
 * it: its compact JSON, with its type in `k`, and each other prop under its
 * name. Its line is the `text` of the JSON.
 */
export function setLexicalJson(
  docNode: DocNode,
  json: { type: string; text?: string } & Record<string, unknown>,
) {
  if (!docNode.is(LexicalDocNode)) throw new Error("Expected a LexicalDocNode");
  const { text, ...block } = json;
  let compact: Record<string, unknown> = {};
  jsonEditor.update(
    () => {
      compact = { ...$parseSerializedNode(block).exportJSON(true) };
    },
    { discrete: true },
  );
  const { type, children: _children, ...props } = compact;
  if (typeof type === "string") docNode.state.k.set(type);
  if (typeof text === "string") docNode.state.t.set(text);
  for (const [name, value] of Object.entries(props))
    docNode.additionalState.set(name, value);
}

/** An editor that reads JSON for `setLexicalJson`. */
const jsonEditor = createEditor({
  nodes: CORE_NODES,
  onError: (error) => {
    throw error;
  },
});

/** A replica of the editor `$build` makes, with `nodes`. */
function seedOf($build: () => void, nodes: Klass<LexicalNode>[] = []) {
  const seed = createPeer(["root", {}], nodes);
  update(seed, $build);
  return seed;
}

/** The inserts, deletes and moves that the peer sent, in order. */
function operationsSent(peer: Peer, of: "nodes" | "letters") {
  if (!isCrdt()) {
    const kinds =
      of === "nodes"
        ? ["insert", "delete", "move"]
        : [, , , , "insert", "delete", "move", "move"];
    return peer.sent.flatMap((batch) =>
      decodeOrdered(batch)[0].flatMap(([tag]) => kinds[tag] ?? []),
    );
  }
  // The rows of crdt() do not say if an id is of a node or of a letter.
  const start = Doc.fromJSON(peerConfig, peer.start);
  const inserted = new Set<string>();
  const isNode = (id: string) => inserted.has(id) || !!start.getNodeById(id);
  return peer.sent.flatMap((batch) =>
    decodeCrdt(batch)[0].flatMap((row) => {
      if (row[0] === 0) for (const [id] of row[1]) inserted.add(id);
      const kind = row[0] === 9 ? "move" : row[0] === 8 ? "delete" : "insert";
      const id = row[0] === 9 ? row[1][0]![0] : row[0] === 8 ? row[1] : "";
      const isOfNodes = row[0] === 0 || isNode(id);
      return isOfNodes === (of === "nodes") ? kind : [];
    }),
  );
}

/** The inserts, deletes and moves of nodes the peer sent, in order. */
export const nodeOperationsSent = (peer: Peer) => operationsSent(peer, "nodes");

/**
 * The text of each paragraph of the editor. The document must give the same
 * editor when it is loaded again.
 */
export function paragraphsOf(peer: Peer) {
  const state = peer.editor.getEditorState();
  expect(
    createPeer(peer.doc.toJSON()).editor.getEditorState().toJSON(),
  ).toStrictEqual(state.toJSON());
  return state.read(() =>
    $getRoot()
      .getChildren()
      .map((paragraph) => paragraph.getTextContent()),
  );
}

/**
 * The text of each paragraph of the document, and then the ones of the
 * paragraphs that were joined to it.
 */
export function docTextsOf(peer: Peer) {
  const texts: string[][] = [];
  const add = (node: DocNode, to: string[]) => {
    if (node.is(LexicalDocNode)) to.push(node.state.t.get());
    node.children().forEach((child) => add(child, to));
  };
  peer.doc.root.children().forEach((paragraph) => {
    const own: string[] = [];
    add(paragraph, own);
    texts.push(own);
  });
  return texts;
}

/** The letter inserts, deletes and moves the peer sent, in order. */
export const letterOperationsSent = (peer: Peer) =>
  operationsSent(peer, "letters");

/** Runs `fn` in a discrete update of the peer's editor. */
export function update(peer: Peer, fn: () => void) {
  peer.editor.update(fn, { discrete: true });
}

/** The paragraph at `index` of the root. */
export function $paragraphAt(index: number) {
  const paragraph = $getRoot().getChildAtIndex(index);
  if (!$isParagraphNode(paragraph)) throw new Error(`No paragraph ${index}`);
  return paragraph;
}

/** The text node at `child` of the paragraph at `index`. */
export function $textAt(index: number, child = 0) {
  const text = $paragraphAt(index).getChildAtIndex(child);
  if (!$isTextNode(text)) throw new Error(`No text at ${index}, ${child}`);
  return text;
}

/**
 * Replaces the letters from `start` to `end` of the paragraph's first text
 * node with `text`, with the cursor (or selection) there, as typing does.
 */
export function typeAt(peer: Peer, start: number, end: number, text: string) {
  peer.editor.update(
    () => {
      const node = $textAt(0);
      node.select(start, end).insertText(text);
    },
    { discrete: true },
  );
}

/** Deletes the letters from `start` to `end` of the paragraph's first text node. */
export function deleteAt(peer: Peer, start: number, end: number) {
  peer.editor.update(
    () => {
      $textAt(0).select(start, end).removeText();
    },
    { discrete: true },
  );
}

/**
 * Sends the batches of each peer to the others, the peers in order (the
 * server order). The edits must not touch the same letters: a central server
 * would also rebase the peers that have batches it did not confirm yet.
 */
export function sync(peers: Peer[]) {
  for (const from of peers) {
    for (const batch of from.sent)
      for (const to of peers) if (to !== from) apply(to, batch);
    from.sent.length = 0;
  }
  for (const peer of peers) peer.start = peer.doc.toJSON();
}

/** Sends the batches of `from` to `to` only, one by one. */
export function syncTo(from: Peer, to: Peer) {
  for (const batch of from.sent) apply(to, batch);
  from.sent.length = 0;
}

/** Sends the batches of `from` to `to` as one batch, as one change. */
export function syncAsOne(from: Peer, to: Peer) {
  const batch = isCrdt()
    ? operationsSince(from.doc, versionOf(to.doc))
    : mergeOperations(...from.sent);
  apply(to, batch);
  from.sent.length = 0;
}

/**
 * Base mode: the server applies the batches of `first`, then those of
 * `second`, on the document both started from. `first` gets the batches of
 * `second` on top of its own; `second` starts again from that document,
 * applies the batches of `first`, then its own pending ones on top; the
 * `others` get both. Returns that new replica of `second`, which has the
 * server's document.
 */
export function serverOrder(
  first: Peer,
  second: Peer,
  others: Peer[] = [],
  nodes: Klass<LexicalNode>[] = [],
): Peer {
  const rebased = createPeer(second.start, nodes);
  for (const batch of first.sent)
    for (const to of [rebased, ...others]) apply(to, batch);
  for (const batch of second.sent)
    for (const to of [first, rebased, ...others]) apply(to, batch);
  first.sent.length = 0;
  second.sent.length = 0;
  return rebased;
}

/**
 * Two people edit replicas of the editor `$build` makes at once, `a` and
 * `b`. Returns a replica with the server's document for each order a server
 * can give their batches: `a` first, and `b` first.
 */
export function replicasInServerOrders(
  $build: () => void,
  a: (peer: Peer) => void,
  b: (peer: Peer) => void,
) {
  return [false, true].map((bFirst) => {
    const [peerA, peerB] = createPeers($build);
    a(peerA!);
    b(peerB!);
    return bFirst ? serverOrder(peerB!, peerA!) : serverOrder(peerA!, peerB!);
  });
}

/** Applies a batch of another replica to `to`, which cannot undo it. */
function apply(to: Peer, batch: Operations) {
  applying.add(to);
  to.doc.applyOperations(batch, { skipUndo: true });
  to.doc.forceCommit();
  applying.delete(to);
}

/**
 * Two people edit replicas of a paragraph of `text` at once, `a` and `b`,
 * and the server applies their batches in each order (see `serverOrder`),
 * with new replicas for each. Both editors must end the same. Returns the
 * text nodes of the paragraph for `a` first and for `b` first, as
 * `text{format}` (see `runsOf`).
 */
export function serverOrders(
  text: string,
  a: (peer: Peer) => void,
  b: (peer: Peer) => void,
) {
  return ["a first", "b first"].map((order) => {
    const [peerA, peerB] = createTextPeers(text);
    a(peerA!);
    b(peerB!);
    const [first, second] =
      order === "a first" ? [peerA!, peerB!] : [peerB!, peerA!];
    const rebased = serverOrder(first, second);
    expect(editorJsonOf(rebased)).toStrictEqual(editorJsonOf(first));
    return runsOf(rebased);
  });
}

/**
 * The text nodes of the first paragraph, as `text{format}` (`text` when the
 * format is 0). The document must give the same editor when it is loaded
 * again.
 */
export function runsOf(peer: Peer) {
  paragraphsOf(peer);
  return peer.editor.getEditorState().read(() =>
    $paragraphAt(0)
      .getChildren()
      .map((node) => {
        const format = $isTextNode(node) ? node.getFormat() : 0;
        const text = node.getTextContent();
        return format ? `${text}{${format}}` : text;
      }),
  );
}

/** The text of the editor, and of the document, which must be the same. */
export function textOf(peer: Peer) {
  const editorText = peer.editor
    .getEditorState()
    .read(() => $getRoot().getTextContent());
  const node = peer.doc.root.first;
  if (!node?.is(LexicalDocNode)) throw new Error("Expected a LexicalDocNode");
  expect(node.state.t.get()).toBe(editorText);
  return editorText;
}

/**
 * The editor's JSON. The stored document must give the same editor when it
 * is loaded again, with the same `nodes`.
 */
export function editorJsonOf(peer: Peer, nodes: Klass<LexicalNode>[] = []) {
  const json = peer.editor.getEditorState().toJSON();
  expect(
    createPeer(peer.doc.toJSON(), nodes).editor.getEditorState().toJSON(),
  ).toStrictEqual(json);
  return json;
}

/** The state keys of each node in each batch the peer sent, in order. */
export function stateKeysSent(peer: Peer) {
  const decode = isCrdt() ? decodeCrdt : decodeOrdered;
  return peer.sent.flatMap((batch) =>
    [...decode(batch)[1].values()].map((patch) => Object.keys(patch)),
  );
}

/**
 * What the node at `path` (a child index for each level, from the root)
 * stores: its state values that are not the default.
 */
export function storedAt(peer: Peer, ...path: number[]): JsonDocNode[2] {
  let node: DocNode | undefined = peer.doc.root;
  for (const index of path) {
    node = node?.first;
    for (let i = 0; i < index; i++) node = node?.next;
  }
  if (!node) throw new Error(`No node at ${path.join(", ")}`);
  return node.toJSON()[2];
}

/**
 * What the root stores of the looks of letters, from the oldest one: the
 * attributes of each run of letters that has some.
 */
export function looksStored(peer: Peer) {
  const looks: { n: number; attrs: unknown }[] = [];
  for (const [key, value] of Object.entries(storedAt(peer))) {
    if (!key.startsWith("~") || !Array.isArray(value)) continue;
    const stored: unknown[] = value;
    const [n, attrs] = stored;
    if (typeof n === "number") looks.push({ n, attrs });
  }
  return looks.sort((a, b) => a.n - b.n).map(({ attrs }) => attrs);
}

/**
 * The selection of a text with marks, one line per paragraph: `|` is a
 * caret, `[` the anchor and `]` the focus of a range (`]` first in a
 * backward one). As `markedTextOf` writes it.
 */
function marksOf(marked: string) {
  const marks = new Map<string, [paragraph: number, offset: number]>();
  marked.split("\n").forEach((line, paragraph) => {
    let offset = 0;
    for (const char of line)
      if ("|[]".includes(char)) marks.set(char, [paragraph, offset]);
      else offset += char.length;
  });
  const caret = marks.get("|");
  const anchor = caret ?? marks.get("[");
  const focus = caret ?? marks.get("]");
  if (!anchor || !focus) throw new Error(`No selection in "${marked}"`);
  return { anchor, focus };
}

/** The point at `offset` of the text of the paragraph at `index`. */
function $pointAt([index, offset]: [number, number]) {
  const paragraph = $paragraphAt(index);
  let left = offset;
  for (const node of paragraph.getAllTextNodes()) {
    if (left <= node.getTextContentSize())
      return { key: node.getKey(), offset: left, type: "text" as const };
    left -= node.getTextContentSize();
  }
  return { key: paragraph.getKey(), offset: 0, type: "element" as const };
}

/** Selects what `marked` marks (see `marksOf`), in an update of the peer. */
export function select(peer: Peer, marked: string) {
  update(peer, () => void $select(marked));
}

/**
 * Selects what `marked` marks (see `marksOf`) and runs `edit` on that
 * selection, in one update of the peer, as a person does.
 */
export function editAt(
  peer: Peer,
  marked: string,
  edit: (selection: RangeSelection) => void,
) {
  update(peer, () => edit($select(marked)));
}

function $select(marked: string) {
  const { anchor, focus } = marksOf(marked);
  const selection = $createRangeSelection();
  const [a, f] = [$pointAt(anchor), $pointAt(focus)];
  selection.anchor.set(a.key, a.offset, a.type);
  selection.focus.set(f.key, f.offset, f.type);
  $setSelection(selection);
  return selection;
}

/**
 * The text of the peer's editor with its selection marked (see `marksOf`),
 * one line per paragraph.
 */
export function markedTextOf(peer: Peer) {
  return peer.editor.getEditorState().read(() => {
    const lines = $getRoot()
      .getChildren()
      .map((paragraph) => paragraph.getTextContent());
    const selection = $getSelection();
    if (!$isRangeSelection(selection)) return lines.join("\n");
    const marks: [paragraph: number, offset: number, mark: string][] =
      selection.isCollapsed()
        ? [[...$placeOf(selection.anchor), "|"]]
        : [
            [...$placeOf(selection.anchor), "["],
            [...$placeOf(selection.focus), "]"],
          ];
    // The last mark first, so that the offsets of the others still hold.
    marks.sort((a, b) => b[0] - a[0] || b[1] - a[1]);
    for (const [paragraph, offset, mark] of marks) {
      const line = lines[paragraph]!;
      lines[paragraph] = line.slice(0, offset) + mark + line.slice(offset);
    }
    return lines.join("\n");
  });
}

/** The paragraph of a point and its offset in the paragraph's text. */
function $placeOf(point: PointType): [paragraph: number, offset: number] {
  const node = point.getNode();
  const paragraph = node.getTopLevelElementOrThrow();
  let offset = 0;
  if ($isTextNode(node)) {
    for (const text of paragraph.getAllTextNodes()) {
      if (text.is(node)) break;
      offset += text.getTextContentSize();
    }
    offset += point.offset;
  } else if ($isElementNode(node))
    for (const child of node.getChildren().slice(0, point.offset))
      offset += child.getTextContentSize();
  return [paragraph.getIndexWithinParent(), offset];
}

/** The selection the peer sends as presence, read as when its editor gets the focus. */
export function presenceOf(peer: Peer) {
  peer.editor.dispatchCommand(FOCUS_COMMAND, new FocusEvent("focus"));
  return peer.presence;
}

/** The label with the name of a cursor that the peer draws. */
function labelOf(peer: Peer, name: string) {
  const root = peer.editor.getRootElement();
  const labels = root?.parentElement?.querySelectorAll("span") ?? [];
  const label = [...labels].find(
    (span) => span.childElementCount === 0 && span.textContent === name,
  );
  if (!label) throw new Error(`No cursor of ${name}`);
  return label;
}

/** Where the name of a cursor is in the window. */
export const nameOf = (peer: Peer, name: string) =>
  labelOf(peer, name).getBoundingClientRect();

/**
 * Where the peer draws the cursor of the person named `name`: the place of
 * its last highlight (see `cursorRendering.ts`).
 */
export function drawnCursorOf(peer: Peer, name: string) {
  const highlight = labelOf(peer, name).parentElement?.parentElement;
  if (!highlight) throw new Error(`No cursor of ${name}`);
  return { top: highlight.style.top, left: highlight.style.left };
}
