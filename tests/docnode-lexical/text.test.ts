import { $getRoot, type ParagraphNode, type TextNode } from "lexical";
import { describe, expect, test } from "vitest";

import { LexicalDocNode } from "@docukit/docnode-lexical";
import {
  createLegacyTextPeers,
  createTextPeers,
  deleteAt,
  serverOrder,
  sync,
  textOf,
  typeAt,
} from "./utils.js";

describe("the text of a text node is a text()", () => {
  test("it is stored in t, and j has the rest of the node", () => {
    const [a] = createTextPeers("Hello");
    typeAt(a!, 5, 5, "!");
    const node = a!.doc.root.first!.first!;
    expect(node.is(LexicalDocNode) && node.state.t.get()).toBe("Hello!");
    expect(node.is(LexicalDocNode) && node.state.j.get()).not.toHaveProperty(
      "text",
    );
  });

  test("two people typing in the same text node keep both edits", () => {
    const [a, b] = createTextPeers("Revenue grew 4% in Q3.");
    typeAt(a!, 13, 13, "by ");
    typeAt(b!, 22, 22, " Up YoY.");
    sync([a!, b!]);
    expect(textOf(a!)).toBe("Revenue grew by 4% in Q3. Up YoY.");
    expect(textOf(b!)).toBe("Revenue grew by 4% in Q3. Up YoY.");
  });

  test("a replaced selection keeps what another person typed", () => {
    const [a, b] = createTextPeers("Revenue grew 4% in Q3.");
    typeAt(a!, 22, 22, " Margins held.");
    typeAt(b!, 0, 7, "Sales");
    sync([a!, b!]);
    expect(textOf(a!)).toBe("Sales grew 4% in Q3. Margins held.");
    expect(textOf(b!)).toBe("Sales grew 4% in Q3. Margins held.");
  });

  test("a deleted letter keeps what another person typed", () => {
    const [a, b] = createTextPeers("Hello");
    deleteAt(a!, 4, 5);
    typeAt(b!, 0, 0, "Oh ");
    sync([a!, b!]);
    expect(textOf(a!)).toBe("Oh Hell");
    expect(textOf(b!)).toBe("Oh Hell");
  });

  test("the cursor says where text was typed when the text repeats", () => {
    // Without the cursor, "cat dog " typed at the start reads as " cat dog"
    // typed at the end, and A's " X" would land in the wrong copy.
    const [a, b] = createTextPeers("cat dog");
    typeAt(a!, 3, 3, " X");
    typeAt(b!, 0, 0, "cat dog ");
    sync([a!, b!]);
    expect(textOf(a!)).toBe("cat dog cat X dog");
    expect(textOf(b!)).toBe("cat dog cat X dog");
  });

  test("an emoji typed next to another one does not replace it", () => {
    // 😀 and 😎 start with the same half: an edit must not cut it, or the 😀
    // would be deleted and typed again, and B's delete would not find it.
    const [a, b] = createTextPeers("a😀b");
    typeAt(a!, 1, 1, "😎");
    typeAt(b!, 1, 3, "");
    sync([a!, b!]);
    expect(textOf(a!)).toBe("a😎b");
    expect(textOf(b!)).toBe("a😎b");
  });

  test("an emoji replaced by another one is one edit", () => {
    const [a] = createTextPeers("a😀b");
    typeAt(a!, 1, 3, "😎");
    expect(textOf(a!)).toBe("a😎b");
  });

  test("formatting a whole text node keeps what another person typed", () => {
    const [a, b] = createTextPeers("Hello");
    a!.editor.update(
      () => {
        $getRoot()
          .getFirstChildOrThrow<ParagraphNode>()
          .getFirstChildOrThrow<TextNode>()
          .select(0, 5)
          .formatText("bold");
      },
      { discrete: true },
    );
    typeAt(b!, 5, 5, " world");
    sync([a!, b!]);
    for (const peer of [a!, b!]) {
      expect(textOf(peer)).toBe("Hello world");
      peer.editor.getEditorState().read(() => {
        const node = $getRoot()
          .getFirstChildOrThrow<ParagraphNode>()
          .getFirstChildOrThrow<TextNode>();
        expect(node.hasFormat("bold")).toBe(true);
      });
    }
  });

  test("two inserts at the same point both stay in the server's order", () => {
    const [a, b] = createTextPeers("abc");
    typeAt(a!, 2, 2, "X");
    typeAt(b!, 2, 2, "Y");
    const server = serverOrder(a!, b!);
    expect(textOf(a!)).toBe(textOf(server));
    expect(["abXYc", "abYXc"]).toContain(textOf(a!));
  });
});

describe("a text node stored before t", () => {
  test("is read from j, which has its text", () => {
    const [a] = createLegacyTextPeers("Hello");
    const node = a!.doc.root.first!.first!;
    expect(node.is(LexicalDocNode) && node.state.t.get()).toBe("");
    expect(textOf(a!)).toBe("Hello");
  });

  test("keeps its text in j when edited", () => {
    const [a] = createLegacyTextPeers("Hello");
    typeAt(a!, 5, 5, "!");
    const node = a!.doc.root.first!.first!;
    expect(node.is(LexicalDocNode) && node.state.t.get()).toBe("");
    expect(textOf(a!)).toBe("Hello!");
  });

  test("two first edits at once do not write its text twice", () => {
    // The last write wins, as before t: one of the edits is lost.
    const [a, b] = createLegacyTextPeers("Hello");
    typeAt(a!, 5, 5, "!");
    typeAt(b!, 0, 0, "Oh ");
    const server = serverOrder(a!, b!);
    expect(textOf(a!)).toBe(textOf(server));
    expect(["Hello!", "Oh Hello"]).toContain(textOf(a!));
  });
});
