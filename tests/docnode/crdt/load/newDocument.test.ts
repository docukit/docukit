import { crdt, defineNode, defineState, Doc } from "@docukit/docnode";
import { describe, expect, test, vi } from "vitest";
import { config, paragraph, Paragraph } from "../../text/utils.js";

describe("crdt(), a new document", () => {
  test("whose edits someone listens to does not write what they leave alone", () => {
    const toJSON = vi.fn((value: string) => value);
    const Photo = defineNode({
      type: "photo",
      state: { image: defineState({ fromJSON: String, toJSON }) },
    });
    const doc = new Doc({
      ...config,
      mode: crdt(),
      extensions: [{ nodes: [Photo, Paragraph] }],
    });
    doc.onChange(() => undefined);
    const photo = doc.createNode(Photo);
    photo.state.image.set("a photo");
    doc.root.append(photo);
    doc.forceCommit();
    toJSON.mockClear();
    paragraph(doc, "text");
    doc.forceCommit();
    expect(toJSON).not.toHaveBeenCalled();
  });

  test("does not take a node id generator with allNodes", () => {
    expect(
      () =>
        new Doc({
          type: "root",
          mode: crdt(),
          extensions: [{ nodes: [Paragraph] }],
          nodeIdGenerator: {
            generate: () => "ok-456",
            validate: () => true,
            allNodes: true,
          },
        }),
    ).toThrowError("In crdt(), node ids must be of the form session.clock.");
  });
});
