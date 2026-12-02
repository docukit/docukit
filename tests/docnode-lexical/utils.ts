import { Doc, type JsonDoc, type Operations } from "@docukit/docnode";
import {
  LexicalDocNode,
  createLexicalDocNodeConfig,
  syncLexicalWithDoc,
} from "@docukit/docnode-lexical";
import {
  $createParagraphNode,
  $createTextNode,
  $getRoot,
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

/** A replica: a document, its editor, and the batches its own edits made. */
export type Peer = { doc: Doc; editor: LexicalEditor; sent: Operations[] };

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
  const peer: Peer = { doc, editor, sent: [] };
  doc.onChange(({ operations }) => {
    if (!applying.has(peer)) peer.sent.push(operations);
  });
  return peer;
}

const applying = new WeakSet<Peer>();

/** `count` replicas of a paragraph with one text node of `text`. */
export function createTextPeers(text: string, count = 2): Peer[] {
  const seed = createPeer(["root", {}]);
  seed.editor.update(
    () => {
      $getRoot().append($createParagraphNode().append($createTextNode(text)));
    },
    { discrete: true },
  );
  const json = seed.doc.toJSON();
  return Array.from({ length: count }, () => createPeer(json));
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
      for (const to of peers) {
        if (to === from) continue;
        applying.add(to);
        to.doc.applyOperations(batch);
        to.doc.forceCommit();
        applying.delete(to);
      }
    from.sent.length = 0;
  }
}

/** The text of the editor, and of the document, which must be the same. */
export function textOf(peer: Peer) {
  const editorText = peer.editor
    .getEditorState()
    .read(() => $getRoot().getTextContent());
  const node = peer.doc.root.first?.first;
  expect(node?.is(LexicalDocNode) && node.state.t.get()).toBe(editorText);
  return editorText;
}
