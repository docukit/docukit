import { syncLexicalWithDoc } from "@docukit/docnode-lexical";
import {
  $createParagraphNode,
  $createTextNode,
  $getRoot,
  createEditor,
  ElementNode,
} from "lexical";
import { expect, test, vi } from "vitest";

import {
  createLexicalDoc,
  createPeer,
  createPeers,
  syncTo,
  update,
  type Peer,
} from "../utils.js";

// The editor of an app of an older version does not have the class of a new
// node, and Lexical shows nothing of the update that has one.

class CalloutNode extends ElementNode {
  override $config() {
    return this.config("callout", { extends: ElementNode });
  }
}

const $callout = () =>
  $getRoot().append(
    new CalloutNode().append($createTextNode("Bring water")),
    $createParagraphNode().append($createTextNode("Meet at noon")),
  );

/** Writes in the editor as an app can: also in one that is read-only. */
const write = (peer: Peer) =>
  update(peer, () => $getRoot().append($createParagraphNode()));

test("a document with an unknown node is read-only, and stays as it is", () => {
  const [author] = createPeers($callout, 1, [CalloutNode]);
  const onError = vi.fn();
  const old = createPeer(author!.doc.toJSON(), [], { onError });
  expect(onError).toHaveBeenCalledOnce();
  expect(old.editor.isEditable()).toBe(false);
  write(old);
  expect(old.sent).toStrictEqual([]);
  expect(old.doc.toJSON()).toStrictEqual(author!.doc.toJSON());
});

test("a change with an unknown node makes the editor read-only", () => {
  const [author] = createPeers(() => undefined, 1, [CalloutNode]);
  const onError = vi.fn();
  const old = createPeer(author!.doc.toJSON(), [], { onError });
  expect(old.editor.isEditable()).toBe(true);
  update(author!, $callout);
  syncTo(author!, old);
  expect(onError).toHaveBeenCalledOnce();
  expect(old.editor.isEditable()).toBe(false);
  write(old);
  expect(old.sent).toStrictEqual([]);
  expect(old.doc.toJSON()).toStrictEqual(author!.doc.toJSON());
});

test("the editor can be edited again with another document", () => {
  const [author] = createPeers($callout, 1, [CalloutNode]);
  const editor = createEditor({ onError: vi.fn() });
  const unbind = syncLexicalWithDoc(editor, author!.doc);
  expect(editor.isEditable()).toBe(false);
  unbind();
  expect(editor.isEditable()).toBe(true);
});

test("an `onError` that throws leaves the editor as it was", () => {
  const [author] = createPeers($callout, 1, [CalloutNode]);
  const editor = createEditor({
    onError: (error) => {
      throw error;
    },
  });
  expect(() => syncLexicalWithDoc(editor, author!.doc)).toThrow("callout");
  expect(editor.isEditable()).toBe(true);
  const doc = createLexicalDoc();
  syncLexicalWithDoc(editor, doc);
  editor.update(() => $getRoot().append($createParagraphNode()), {
    discrete: true,
  });
  expect(doc.root.first).toBeDefined();
});
