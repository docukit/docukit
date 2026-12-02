import {
  Doc,
  _INTERNAL_decodeOperations as decodeOperations,
  type JsonDoc,
  type Operations,
} from "@docukit/docnode";
import {
  LexicalDocNode,
  createLexicalDocNodeConfig,
  syncLexicalWithDoc,
} from "@docukit/docnode-lexical";
import {
  $createParagraphNode,
  $createTextNode,
  $getRoot,
  $isParagraphNode,
  $isTextNode,
  createEditor,
  type LexicalEditor,
  type ParagraphNode,
  type TextNode,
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

const peerConfig = {
  ...createLexicalDocNodeConfig({ type: "root" }),
  id: "01kc52hq510g6y44jhq0wqrjb3",
};

function createPeer(json: JsonDoc): Peer {
  const doc = Doc.fromJSON(peerConfig, json);
  doc.forceCommit();
  const editor = createEditor({
    namespace: "test",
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

/** `count` replicas of the editor `$build` makes. */
export function createPeers($build: () => void, count = 2): Peer[] {
  const json = seedOf($build).doc.toJSON();
  return Array.from({ length: count }, () => createPeer(json));
}

/**
 * `createTextPeers` of a document stored before `t`: its text node has its
 * text in `j`, and `t` is empty.
 */
export function createLegacyTextPeers(text: string, count = 2): Peer[] {
  const seed = seedOf(() => {
    $getRoot().append($createParagraphNode().append($createTextNode(text)));
  });
  const node = seed.doc.root.first!.first!;
  if (!node.is(LexicalDocNode)) throw new Error("Expected a LexicalDocNode");
  node.state.j.set({ ...node.state.j.get(), text });
  node.state.t.set("");
  seed.doc.forceCommit();
  const json = seed.doc.toJSON();
  return Array.from({ length: count }, () => createPeer(json));
}

/** A replica of the editor `$build` makes. */
function seedOf($build: () => void) {
  const seed = createPeer(["root", {}]);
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
  const kinds = { 4: "insert", 5: "delete", 6: "move" };
  return peer.sent.flatMap((batch) =>
    decodeOperations(batch)[0].flatMap((operation) =>
      operation[0] === 4 || operation[0] === 5 || operation[0] === 6
        ? kinds[operation[0]]
        : [],
    ),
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
      const node = $getRoot()
        .getFirstChildOrThrow<ParagraphNode>()
        .getFirstChildOrThrow<TextNode>();
      node.select(start, end).insertText(text);
    },
    { discrete: true },
  );
}

/** Deletes the letters from `start` to `end` of the paragraph's first text node. */
export function deleteAt(peer: Peer, start: number, end: number) {
  peer.editor.update(
    () => {
      $getRoot()
        .getFirstChildOrThrow<ParagraphNode>()
        .getFirstChildOrThrow<TextNode>()
        .select(start, end)
        .removeText();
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
 * The text of the editor, and of the document, which must be the same: `t`,
 * or the `text` of `j` in a document stored before `t`.
 */
export function textOf(peer: Peer) {
  const editorText = peer.editor
    .getEditorState()
    .read(() => $getRoot().getTextContent());
  const node = peer.doc.root.first?.first;
  if (!node?.is(LexicalDocNode)) throw new Error("Expected a LexicalDocNode");
  const json = node.state.j.get();
  expect("text" in json ? json.text : node.state.t.get()).toBe(editorText);
  return editorText;
}
