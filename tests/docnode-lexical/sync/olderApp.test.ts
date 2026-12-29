import { syncLexicalWithDoc } from "@docukit/docnode-lexical";
import { $createHeadingNode } from "@lexical/rich-text";
import {
  $createParagraphNode,
  $createTextNode,
  $getRoot,
  createEditor,
  ElementNode,
  type Klass,
  type LexicalNode,
  type LexicalUpdateJSON,
  nodeSchema,
  type SerializedElementNode,
  stringValue,
  withField,
} from "lexical";
import { describe, expect, test, vi } from "vitest";

import {
  createLexicalDoc,
  createPeer,
  createPeers,
  storedAt,
  syncTo,
  update,
  type Peer,
} from "../utils.js";

// People with an older version of the app edit the document too. Their editor
// does not have the class of a new node, and Lexical shows nothing of the
// update that has one.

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

// Of a prop that the class of the older app does not have: a box has a
// `width`, and a `color` in the newer one.

class BoxNode extends ElementNode {
  __width = "";
  override $config() {
    const width = withField(stringValue(""), { field: "__width" });
    const json = nodeSchema<BoxNode>()({ width });
    return this.config("box", { extends: ElementNode, json });
  }
}
class NewBoxNode extends ElementNode {
  __width = "";
  __color = "";
  override $config() {
    const width = withField(stringValue(""), { field: "__width" });
    const color = withField(stringValue(""), { field: "__color" });
    const json = nodeSchema<NewBoxNode>()({ width, color });
    return this.config("box", { extends: ElementNode, json });
  }
}

type SerializedBox = SerializedElementNode & { width?: string; color?: string };

/** A box with its own `exportJSON`, which leaves out what it does not have. */
class WrittenBoxNode extends ElementNode {
  __width = "";
  static override getType() {
    return "box";
  }
  static override clone(node: WrittenBoxNode) {
    return new this(node.__key);
  }
  override afterCloneFrom(node: this) {
    super.afterCloneFrom(node);
    this.__width = node.__width;
  }
  static override importJSON(json: SerializedBox) {
    return new this().updateFromJSON(json);
  }
  override updateFromJSON(json: LexicalUpdateJSON<SerializedBox>) {
    const self = super.updateFromJSON(json).getWritable();
    self.__width = json.width ?? "";
    return self;
  }
  override exportJSON(): SerializedBox {
    const width = this.getLatest().__width;
    return { ...super.exportJSON(), ...(width && { width }) };
  }
}
class NewWrittenBoxNode extends WrittenBoxNode {
  __color = "";
  static override getType() {
    return "box";
  }
  static override clone(node: NewWrittenBoxNode) {
    return new this(node.__key);
  }
  override afterCloneFrom(node: this) {
    super.afterCloneFrom(node);
    this.__color = node.__color;
  }
  static override importJSON(json: SerializedBox) {
    return new this().updateFromJSON(json);
  }
  override updateFromJSON(json: LexicalUpdateJSON<SerializedBox>) {
    const self = super.updateFromJSON(json).getWritable();
    self.__color = json.color ?? "";
    return self;
  }
  override exportJSON(): SerializedBox {
    const color = this.getLatest().__color;
    return { ...super.exportJSON(), ...(color && { color }) };
  }
}

describe.each<[string, Klass<LexicalNode>, Klass<LexicalNode>]>([
  ["declared in its schema", BoxNode, NewBoxNode],
  ["that its class writes", WrittenBoxNode, NewWrittenBoxNode],
])("a prop %s that the older app does not know", (_, Old, New) => {
  const set = (peer: Peer, fields: { __width?: string; __color?: string }) =>
    update(peer, () => {
      Object.assign($getRoot().getFirstChildOrThrow().getWritable(), fields);
    });

  /** A person with each version of the app, in a document with a box. */
  function createVersions() {
    const [newer] = createPeers(
      () => {
        const box = Object.assign(new New(), { __width: "S", __color: "red" });
        $getRoot().append(box);
      },
      1,
      [New],
    );
    return { newer: newer!, older: createPeer(newer!.doc.toJSON(), [Old]) };
  }

  test("it stays when someone edits the node in the older app", () => {
    const { newer, older } = createVersions();
    set(older, { __width: "L" });
    syncTo(older, newer);
    expect(storedAt(newer, 0)).toMatchObject({ width: "L", color: "red" });
    // A prop that the older app does know is removed.
    set(older, { __width: "" });
    syncTo(older, newer);
    expect(storedAt(newer, 0)).toMatchObject({ color: "red" });
    expect(storedAt(newer, 0)).not.toHaveProperty("width");
  });

  test("it stays when the older app puts a node of the same type in its place", () => {
    const { newer, older } = createVersions();
    update(older, () => {
      const box = Object.assign(new Old(), { __width: "" });
      $getRoot().getFirstChildOrThrow().replace(box);
    });
    syncTo(older, newer);
    expect(storedAt(newer, 0)).toMatchObject({ color: "red" });
    expect(storedAt(newer, 0)).not.toHaveProperty("width");
  });

  test("the newer app removes it", () => {
    const { newer, older } = createVersions();
    set(newer, { __color: "" });
    syncTo(newer, older);
    expect(storedAt(older, 0)).not.toHaveProperty("color");
  });

  test("it leaves when the older app changes the type of the node", () => {
    const { newer, older } = createVersions();
    update(older, () => {
      $getRoot().getFirstChildOrThrow().replace($createHeadingNode("h1"));
    });
    syncTo(older, newer);
    expect(storedAt(newer, 0)).toStrictEqual({ k: "heading" });
  });
});
