import {
  Doc,
  _INTERNAL_decodeOperations as decodeOperations,
  type DocNode,
  type JsonDoc,
  type JsonDocNode,
  type Operations,
} from "@docukit/docnode";
import {
  LexicalDocNode,
  createLexicalDocNodeConfig,
  syncLexicalWithDoc,
} from "@docukit/docnode-lexical";
import { AutoLinkNode, LinkNode } from "@lexical/link";
import { ListItemNode, ListNode } from "@lexical/list";
import { MarkNode } from "@lexical/mark";
import { HeadingNode, QuoteNode } from "@lexical/rich-text";
import {
  $createParagraphNode,
  $createTextNode,
  $getRoot,
  $isParagraphNode,
  $isTextNode,
  $parseSerializedNode,
  createEditor,
  type Klass,
  type LexicalEditor,
  type LexicalNode,
} from "lexical";
import { expect } from "vitest";

export const createLexicalDoc = ({
  enableUndoManager = true,
  mergeInterval = 0,
}: { enableUndoManager?: boolean; mergeInterval?: number } = {}): Doc => {
  const doc = Doc.fromJSON(
    {
      ...createLexicalDocNodeConfig({
        type: "root",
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
 * document it started from.
 */
export type Peer = {
  doc: Doc;
  editor: LexicalEditor;
  sent: Operations[];
  start: JsonDoc;
};

/** What a replica has besides its editor: undo (`doc.undoManager`). */
type PeerOptions = { undo?: boolean };

const peerConfig = {
  ...createLexicalDocNodeConfig({ type: "root" }),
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
  { undo = false }: PeerOptions = {},
): Peer {
  const config = undo
    ? { ...peerConfig, undoManager: { maxUndoSteps: 100, mergeInterval: 0 } }
    : peerConfig;
  const doc = Doc.fromJSON(config, json);
  doc.forceCommit();
  const editor = createEditor({
    namespace: "test",
    nodes: [...CORE_NODES, ...nodes],
    onError: (error) => {
      throw error;
    },
  });
  syncLexicalWithDoc(editor, doc);
  const peer: Peer = { doc, editor, sent: [], start: json };
  doc.onChange(({ operations }) => {
    if (!applying.has(peer)) peer.sent.push(operations);
  });
  return peer;
}

const applying = new WeakSet<Peer>();

/** `count` replicas of a paragraph with one text node of `text`. */
export function createTextPeers(text: string, count = 2): Peer[] {
  return createParagraphPeers([text], count);
}

/** `count` replicas of one paragraph per text, each with one text node. */
export function createParagraphPeers(texts: string[], count = 2): Peer[] {
  return createPeers(() => {
    $getRoot().append(
      ...texts.map((text) =>
        $createParagraphNode().append($createTextNode(text)),
      ),
    );
  }, count);
}

/** `count` replicas of the editor `$build` makes, with `nodes`. */
export function createPeers(
  $build: () => void,
  count = 2,
  nodes: Klass<LexicalNode>[] = [],
  options: PeerOptions = {},
): Peer[] {
  const json = seedOf($build, nodes).doc.toJSON();
  return Array.from({ length: count }, () => createPeer(json, nodes, options));
}

/**
 * Writes the JSON of a Lexical node into a DocNode, as the binding stores
 * it: its compact JSON, with its type in `k` (but `text`), its text in `t`,
 * and each other prop under its name.
 */
export function setLexicalJson(
  docNode: DocNode,
  json: { type: string } & Record<string, unknown>,
) {
  if (!docNode.is(LexicalDocNode)) throw new Error("Expected a LexicalDocNode");
  let compact: Record<string, unknown> = {};
  jsonEditor.update(
    () => {
      compact = { ...$parseSerializedNode(json).exportJSON(true) };
    },
    { discrete: true },
  );
  const { type, text, children: _children, ...props } = compact;
  if (typeof type === "string" && type !== "text") docNode.state.k.set(type);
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

/** The inserts, deletes and moves of nodes the peer sent, in order. */
export function nodeOperationsSent(peer: Peer) {
  const kinds = ["insert", "delete", "move"];
  return peer.sent.flatMap((batch) =>
    decodeOperations(batch)[0].flatMap(
      (operation) => kinds[operation[0]] ?? [],
    ),
  );
}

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
 * The texts of the text nodes of each paragraph of the document. Letters
 * that move keep their ids, so a split or a merge does not change them.
 */
export function docTextsOf(peer: Peer) {
  const texts: string[][] = [];
  peer.doc.root.children().forEach((paragraph) => {
    const paragraphTexts: string[] = [];
    paragraph.children().forEach((node) => {
      if (node.is(LexicalDocNode)) paragraphTexts.push(node.state.t.get());
    });
    texts.push(paragraphTexts);
  });
  return texts;
}

/** The letter inserts, deletes and moves the peer sent, in order. */
export function letterOperationsSent(peer: Peer) {
  return peer.sent.flatMap((batch) =>
    decodeOperations(batch)[0].flatMap(([tag]) => {
      if (tag === 4 || tag === 5) return "insert";
      if (tag === 6) return "delete";
      return tag === 7 ? "move" : [];
    }),
  );
}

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
): Peer {
  const rebased = createPeer(second.start);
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

/** Applies a batch of another replica to `to`. */
function apply(to: Peer, batch: Operations) {
  applying.add(to);
  to.doc.applyOperations(batch);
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
  const node = peer.doc.root.first?.first;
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
  return peer.sent.flatMap((batch) =>
    [...decodeOperations(batch)[1].values()].map((patch) => Object.keys(patch)),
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
