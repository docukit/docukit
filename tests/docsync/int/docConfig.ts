import { defineNode, string } from "@docukit/docnode";
import { type ModeName, modes } from "../../utils/modes.js";

export const ChildNode = defineNode({
  type: "child",
  state: { value: string("") },
});

/** The documents of these tests: also of their server and their worker. */
export const docConfigOf = (mode: ModeName) => ({
  type: "test",
  mode: modes[mode](),
  extensions: [{ nodes: [ChildNode] }],
  // Integration tests assert individual undo steps, so do not merge adjacent
  // edits based on wall-clock timing.
  undoManager: { maxUndoSteps: 10, mergeInterval: 0 },
});
