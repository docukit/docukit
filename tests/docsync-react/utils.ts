import { defineNode, string, type DocConfig } from "@docukit/docnode";
import { testMode } from "../utils/mode.js";

export const ChildNode = defineNode({
  type: "child",
  state: { value: string("") },
});

export const docConfig: DocConfig = {
  type: "test",
  mode: testMode(),
  extensions: [{ nodes: [ChildNode] }],
};

export const id = {
  ending: (ending: string) => `${7}${ending.padStart(25, "0")}`,
};
