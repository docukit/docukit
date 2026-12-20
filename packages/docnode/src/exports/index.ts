export { Doc, DocNode } from "../main.js";
export {
  type Json,
  type JsonDoc,
  type DocConfig,
  type StateDefinition,
  type NodeDefinition,
  type StateRecord,
  type DeepImmutable,
  type Diff,
  type JsonDocNode,
  type DefaultStateMethods,
  type Extension,
  type ChangeEvent,
  type TransactionFlags,
  type NodeIdGenerator,
  type UndoManagerConfig,
} from "../types.js";
export { defineNode } from "../utils.js";
export { boolean, number, string, defineState } from "../stateDefinitions.js";
export { text } from "../text.js";
export type { TextMethods } from "../textMethods.js";
export { ordered } from "../ordered.js";
export { crdt } from "../crdt.js";
export type { Mode } from "../mode.js";
export { mergeOperations, type Operations } from "../operations.js";
export type { UndoHistory } from "../undoManager.js";
